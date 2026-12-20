import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import Module from "module";
import { execFile as execFileCb, spawn } from "node:child_process";
import { promisify } from "node:util";
import fg from "fast-glob";
import * as yaml from "js-yaml";
import { PluginManager } from "../plugin.manager";
import { PluginBase } from "../base-plugin";
import { PluginManifest, PLUGIN_API_VERSION } from "../types/plugin.types";
import type { PluginPermission } from "../types/plugin.types";
import { NlsService } from "../i18n/nls.service";
import { EventBusService } from "../../../common/events/event-bus.service";
import {
  buildCloneCandidates,
  parsePluginSource,
  type CloneCandidate,
  type ParsedPluginSource,
} from "./plugin-source";
import { buildZipCandidates, downloadZipCandidates } from "./plugin-zip";
import { DataProviderPackPlugin } from "./data-provider-pack.plugin";
import {
  parseProviderTypeCard,
  type ProviderTypeCard,
} from "../../llm-core/bundled-catalog.service";
import { PROVIDER_API_VERSION } from "../../llm-core/types/provider-plugin.types";

const execFile = promisify(execFileCb);

/** 安装任务结果；interrupted = 后端中途重启导致任务失联（插件可能已装好） */
export interface InstallJobResult {
  success: boolean;
  id?: string;
  interrupted?: boolean;
  cancelled?: boolean;
  /** 失败原因（面向用户的一句话） */
  error?: string;
}

export type InstallJobEventLevel = "info" | "warn" | "error" | "success" | "progress";

export interface InstallJobEvent {
  level: InstallJobEventLevel;
  text: string;
  /** 原始技术输出（git stderr 等），前端默认折叠，仅排查时展开 */
  detail?: string;
}

export type InstallJobStage =
  | "preparing"
  | "downloading"
  | "verifying"
  | "installing"
  | "success"
  | "failed"
  | "cancelled";

export interface InstallJobAttempt {
  /** 1-based */
  index: number;
  total: number;
  kind: "git" | "zip";
  label: string;
  viaMirror: boolean;
  timeoutMs: number;
}

export interface InstallJobProgress {
  stage: InstallJobStage;
  /** 稳定的状态码，前端据此做 i18n 主状态文案 */
  code: string;
  attempt?: InstallJobAttempt;
  percent?: number;
  startedAt: number;
  attemptStartedAt?: number;
  updatedAt: number;
}

export interface InstallJobReporter {
  log: (line: string, level?: InstallJobEventLevel, detail?: string) => void;
  progress: (patch: Partial<InstallJobProgress>) => void;
}

/** 旧快照没有 events 字段时，按文案前缀恢复日志级别 */
function classifyInstallLogLevel(line: string): InstallJobEventLevel {
  if (/^\s*❌/.test(line)) return "error";
  if (/^\s*✅|\[done\]/.test(line)) return "success";
  if (/^\s*(⚠️|⛔)|^\[warn\]/.test(line)) return "warn";
  return "info";
}

/** 对用户展示的失败原因摘要（原始 git 输出在 detail 里） */
function summarizeGitError(err: any): string {
  const message = String(err?.message || err || "");
  const detail = String(err?.detail || "");
  const text = `${message}\n${detail}`;
  if (/aborted/i.test(message)) return "已取消";
  if (/未检测到 git/.test(message)) return message;
  if (/克隆超时/.test(message)) return message;
  if (/lowSpeed|operation too slow|speed/i.test(text)) return "连接过慢，已超时";
  if (/Remote branch .* not found|Couldn't find remote ref/i.test(text)) {
    return "仓库中找不到指定分支或版本";
  }
  if (/Repository not found|Authentication failed|could not read Username/i.test(text)) {
    return "仓库不存在或无权限访问";
  }
  if (
    /Could not resolve host|Failed to connect|Connection timed out|Connection refused|unable to access/i.test(
      text,
    )
  ) {
    return "无法连接下载源";
  }
  return message || "下载失败";
}

/** 单次克隆尝试的硬超时（镜像可能半死不活，必须能主动放弃换下一档） */
const CLONE_ATTEMPT_TIMEOUT_MS = 120_000;

/**
 * 镜像档克隆用的环境变量：剥掉全部代理变量。
 * 用户的代理若是死的（Clash 没开）或只对内网生效，留着它镜像就直接连不上，
 * 而镜像恰恰是给「直连不通」的场景准备的，所以这一档必须直连。
 */
function mirrorCloneEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
  ]) {
    delete env[key];
  }
  return env;
}

/** 去掉 git 输出里的 ANSI 颜色/光标控制序列 */
function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
}

/**
 * 从 git clone --progress 的输出行解析百分比。
 * 例：`Receiving objects:  45% (123/270), 1.2 MiB | 500 KiB/s`
 */
function parseGitProgressPercent(line: string): number | null {
  if (!/(Receiving objects|Resolving deltas|Compressing objects|Counting objects|Writing objects|Enumerating objects)/i.test(line)) {
    return null;
  }
  const m = line.match(/:\s*(\d{1,3})%/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : null;
}

interface ExternalManifest {
  id: string;
  name: string;
  version: string;
  description: string;
  author?: string;
  dependencies?: string[];
  category?: "system" | "core" | "extended" | "user";
  essential?: boolean;
  icon?: string;
  main?: string;
  /** v2：插件声明的 PluginApi 版本；缺省 1 */
  apiVersion?: number;
  /** v2：权限声明（安装确认/审计展示） */
  permissions?: PluginPermission[];
  /** v2：配置 schema（市场自动表单） */
  configSchema?: Record<string, any>;
  /**
   * 显式入口声明。
   * - `backend`：优先于 `main`（v4 起真正生效；此前该字段未被读取）
   * - `frontend`：前端产物目录，缺省 `frontend/dist`
   */
  entries?: {
    backend?: string;
    frontend?: string;
  };
  providerApi?: number;
  provides?: {
    providerTypes?: string[];
    providerAdapters?: string;
    assets?: string;
  };
}

/** 插件目录来源：builtin=随包分发（resources/plugins），dev=开发仓库目录，user=用户安装目录 */
type PluginSource = "builtin" | "dev" | "user";

/**
 * 判断 readdir 的一项是否是「应该是插件的目录」。
 *
 * **不能只用 `entry.isDirectory()`**：Windows 上 `readdir(withFileTypes)` 把
 * junction / 符号链接报成 `isSymbolicLink() === true`、`isDirectory() === false`
 * （实测：`mklink /J clay-skin <target>` 之后 `entry.isDirectory()` 为 false）。
 * 开发模式的插件目录（`ai_chat/plugins/`）恰恰是用 junction 把
 * `../guada_plugins/<repo>` 挂进来的（见 .gitignore 里 qi-dusk-skin / clay-skin 的注释），
 * 于是这些插件会被静默跳过、列表里根本看不到。
 *
 * 语义：点开头的目录仍然跳过；其余项统一 `statSync`（会跟随链接）确认真是目录。
 * 目标不存在时 statSync 抛错 → 视为不是目录，不中断整轮扫描。
 */
function isPluginDirEntry(entry: fs.Dirent, parentDir: string): boolean {
  if (entry.name.startsWith(".")) return false;
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return fs.statSync(path.join(parentDir, entry.name)).isDirectory();
  } catch {
    return false;
  }
}

/** 目录重扫结果：每个插件落到哪一个分组，前端据此提示 */
export interface PluginRescanResult {
  added: string[];
  reloaded: string[];
  removed: string[];
  unchanged: string[];
  errors: Array<{ pluginId?: string; dir?: string; message: string }>;
}

@Injectable()
export class ExternalPluginLoader implements OnModuleInit {
  private readonly logger = new Logger(ExternalPluginLoader.name);
  private pluginPaths = new Map<string, { dir: string; source: PluginSource }>();
  /**
   * 已加载插件的目录指纹（manifest + 入口文件 mtime/size）。
   * 只服务于 rescan：判断磁盘上的插件是否被改动过，避免每次重扫都重载全部插件。
   */
  private loadedFingerprints = new Map<string, string>();
  /** 重扫串行化：并发点击刷新不重复加载同一目录（registerPlugin 会跳过重复 id，但 require 会重复执行） */
  private rescanChain: Promise<unknown> = Promise.resolve();
  private requireQueue: Promise<void> = Promise.resolve();
  /** 安装 job 队列（前端轮询日志/取消） */
  private installJobs = new Map<
    string,
    {
      log: string[];
      events: InstallJobEvent[];
      progress: InstallJobProgress;
      done: boolean;
      result?: InstallJobResult;
      controller?: AbortController;
    }
  >();
  /** 每个 job 上次落盘时间（节流用：git 进度行很密，不能每行都写盘） */
  private installJobPersistedAt = new Map<string, number>();

  constructor(
    private readonly pluginManager: PluginManager,
    private readonly configService: ConfigService,
    private readonly nlsService: NlsService,
    private readonly eventBus: EventBusService,
  ) {}

  async onModuleInit() {
    this.cleanupStaleInstallJobs();
    await this.loadAllExternalPlugins();
  }

  // ── 安装任务落盘（跨进程存活）──
  //
  // 为什么需要：安装是「后台任务 + 前端轮询」，但 job 只存在内存 Map 里。
  // 后端一旦重启（dev 下 ts-node-dev --respawn 会因文件变更/进程退出自动重启，
  // 生产下用户也可能重启应用），新进程 `install-log` 直接 404，前端只能报
  // 「连接中断」——即使插件其实已经装好了。落盘后重启也能继续汇报真实结果。

  /** 任务快照目录：放在插件目录下的点目录，扫描器会跳过（不会当成插件） */
  private installJobDir(): string {
    try {
      return path.join(this.userPluginDir(), ".install-jobs");
    } catch {
      return path.join(os.tmpdir(), "guada-install-jobs");
    }
  }

  private installJobFile(jobId: string): string {
    return path.join(this.installJobDir(), `${jobId.replace(/[^a-zA-Z0-9._-]/g, "_")}.json`);
  }

  /** 写快照；节流（默认 400ms），任务结束时强制写 */
  private persistInstallJob(
    jobId: string,
    job: {
      log: string[];
      events?: InstallJobEvent[];
      progress?: InstallJobProgress;
      done: boolean;
      result?: InstallJobResult;
      noticeAdded?: boolean;
    },
    force = false,
  ): void {
    const now = Date.now();
    const last = this.installJobPersistedAt.get(jobId) ?? 0;
    if (!force && now - last < 400) return;
    this.installJobPersistedAt.set(jobId, now);
    try {
      fs.mkdirSync(this.installJobDir(), { recursive: true });
      fs.writeFileSync(
        this.installJobFile(jobId),
        JSON.stringify({ jobId, updatedAt: now, ...job }),
        "utf-8",
      );
    } catch {
      /* 落盘失败不影响安装本身 */
    }
  }

  private readPersistedInstallJob(jobId: string): {
    log: string[];
    events?: InstallJobEvent[];
    progress?: InstallJobProgress;
    done: boolean;
    result?: InstallJobResult;
    noticeAdded?: boolean;
  } | null {
    try {
      const raw = fs.readFileSync(this.installJobFile(jobId), "utf-8");
      const data = JSON.parse(raw);
      return {
        log: Array.isArray(data?.log) ? data.log : [],
        events: Array.isArray(data?.events) ? data.events : undefined,
        progress:
          data?.progress && typeof data.progress === "object"
            ? data.progress
            : undefined,
        done: data?.done === true,
        result: data?.result,
        noticeAdded: data?.noticeAdded === true,
      };
    } catch {
      return null;
    }
  }

  /** 启动时清掉过期的任务快照（1 天前的直接丢弃） */
  private cleanupStaleInstallJobs(): void {
    const dir = this.installJobDir();
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return; // 目录不存在 = 从没安装过
    }
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const name of entries) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(dir, name);
      try {
        if (fs.statSync(file).mtimeMs < cutoff) fs.rmSync(file, { force: true });
      } catch {
        /* 单个文件失败不影响启动 */
      }
    }
  }

  private getScanDirs(): Array<{ dir: string; source: PluginSource }> {
    const dirs: Array<{ dir: string; source: PluginSource }> = [];

    // 随包分发目录（生产为 resources/plugins，由 electron 注入 PLUGINS_BUILTIN_DIR）。
    // 排在最前：官方插件（如内置主题）不被用户目录里的副本遮蔽。
    const builtinDir = this.configService.get<string>("PLUGINS_BUILTIN_DIR");
    if (builtinDir) dirs.push({ dir: builtinDir, source: "builtin" });

    // 用户安装目录（始终扫描）
    const userDir = this.configService.get<string>("PLUGINS_USER_DIR");
    if (userDir) dirs.push({ dir: userDir, source: "user" });

    // 开发目录（仅 dev 模式有值）
    const devDir = this.configService.get<string>("PLUGINS_DEV_DIR");
    if (devDir) dirs.push({ dir: devDir, source: "dev" });

    return dirs;
  }

  async loadAllExternalPlugins(): Promise<void> {
    for (const { dir, source } of this.getScanDirs()) {
      if (!fs.existsSync(dir)) {
        this.logger.log(`Plugin directory not found, skipping: ${dir} (${source})`);
        continue;
      }

      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch (err: any) {
        this.logger.error(`Failed to read plugin directory ${dir}: ${err.message}`);
        continue;
      }

      for (const entry of entries) {
        if (!isPluginDirEntry(entry, dir)) continue;
        const pluginDir = path.join(dir, entry.name);
        try {
          await this.loadExternalPlugin(pluginDir, source);
        } catch (err: any) {
          this.logger.error(
            `Failed to load external plugin from ${pluginDir}: ${err.message}`,
          );
        }
      }
    }
  }

  /**
   * 重新扫描插件目录，把磁盘状态同步到运行态。
   *
   * 启动时只扫描一次，之后新增/删除/修改目录都不会自动生效。此前前端「刷新」
   * 只重拉 `/plugins/query`（读内存注册表），于是刚拷进 plugins/ 的插件永远看不到。
   * 本方法补齐这一段：
   *
   * - 新增：目录里出现但运行态没有 → 加载；
   * - 变更：已在运行态但目录指纹变了（manifest 或入口文件 mtime/size）→ 卸载后重载；
   * - 删除：运行态有但磁盘上找不到（且来源不是 builtin）→ 注销并从列表移除。
   *
   * 单个插件失败不影响其余插件——结果里带上 errors，前端可提示。
   */
  async rescanExternalPlugins(): Promise<PluginRescanResult> {
    const run = (): Promise<PluginRescanResult> => this.doRescan();
    // 串行化：前一次扫描结束后再开始，避免两个并发请求同时 require 同一入口
    const chained = this.rescanChain.then(run, run);
    this.rescanChain = chained.then(
      () => undefined,
      () => undefined,
    );
    return chained;
  }

  private async doRescan(): Promise<PluginRescanResult> {
    const result: PluginRescanResult = {
      added: [],
      reloaded: [],
      removed: [],
      unchanged: [],
      errors: [],
    };

    /** 磁盘上仍然存在的插件目录（manifest.id → 目录） */
    const onDisk = new Map<string, { dir: string; source: PluginSource }>();

    for (const { dir, source } of this.getScanDirs()) {
      if (!fs.existsSync(dir)) continue;

      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch (err: any) {
        result.errors.push({ dir, message: `无法读取目录：${err.message}` });
        continue;
      }

      for (const entry of entries) {
        if (!isPluginDirEntry(entry, dir)) continue;
        const pluginDir = path.join(dir, entry.name);

        // 读 manifest 只为判断"这一目录是否已加载过"；真正的校验在 loadExternalPlugin
        const manifest = this.readManifest(pluginDir);
        const pluginId = manifest?.id ? String(manifest.id).trim() : "";
        if (!pluginId) continue; // 没有 manifest 的目录由 loadExternalPlugin 记日志，这里静默跳过

        // 同名 id 只认第一个（扫描顺序即优先级：builtin > user > dev）；
        // 已被内建插件占用的 id 也不重复加载（loadExternalPlugin 内部还会再兜一次）
        const builtinOccupied =
          !this.pluginPaths.has(pluginId) && !!this.pluginManager.getPlugin(pluginId);
        if (onDisk.has(pluginId) || builtinOccupied) continue;
        onDisk.set(pluginId, { dir: pluginDir, source });
      }
    }

    // ── 1. 新增 / 变更 ──
    for (const [pluginId, info] of onDisk) {
      const loaded = this.pluginPaths.get(pluginId);
      const fingerprint = this.computeFingerprint(info.dir);

      if (!loaded) {
        // 运行态没有：新增。id 与内建插件冲突时 loadExternalPlugin 会跳过并记 warn
        try {
          await this.loadExternalPlugin(info.dir, info.source);
          if (this.pluginPaths.has(pluginId)) {
            result.added.push(pluginId);
            this.loadedFingerprints.set(pluginId, fingerprint);
          }
        } catch (err: any) {
          result.errors.push({ pluginId, dir: info.dir, message: err?.message ?? String(err) });
        }
        continue;
      }

      // 运行态已有：只有目录确实变了才重载（避免每次刷新都跑 onUnload/onLoad）
      const before = this.loadedFingerprints.get(pluginId);
      if (before === fingerprint) {
        result.unchanged.push(pluginId);
        continue;
      }
      try {
        await this.reloadExternalPlugin(pluginId);
        this.loadedFingerprints.set(pluginId, fingerprint);
        result.reloaded.push(pluginId);
        this.logger.log(`External plugin reloaded by rescan: ${pluginId}`);
      } catch (err: any) {
        result.errors.push({ pluginId, dir: info.dir, message: err?.message ?? String(err) });
      }
    }

    // ── 2. 删除：运行态有、磁盘上没有 ──
    for (const [pluginId, info] of [...this.pluginPaths]) {
      if (onDisk.has(pluginId)) continue;
      // 目录被删/移走后注销；builtin 随包分发，不因扫描目录变化而卸载
      if (info.source === "builtin") continue;
      if (fs.existsSync(info.dir)) continue; // 目录还在（只是本轮没扫到），保守保留
      try {
        await this.pluginManager.unregisterPlugin(pluginId);
        this.pluginPaths.delete(pluginId);
        this.loadedFingerprints.delete(pluginId);
        result.removed.push(pluginId);
        this.logger.log(`External plugin removed by rescan (dir gone): ${pluginId}`);
      } catch (err: any) {
        result.errors.push({ pluginId, dir: info.dir, message: err?.message ?? String(err) });
      }
    }

    if (result.added.length || result.reloaded.length || result.removed.length) {
      this.eventBus.emit("plugins.changed", {
        pluginId: "*",
        action: "rescan",
        added: result.added,
        reloaded: result.reloaded,
        removed: result.removed,
      });
    }

    this.logger.log(
      `Plugin rescan: +${result.added.length} ~${result.reloaded.length} -${result.removed.length} ` +
        `(${result.unchanged.length} unchanged, ${result.errors.length} error(s))`,
    );
    return result;
  }

  /**
   * 目录指纹：manifest.json 与入口文件的 mtime/size。
   *
   * 用 mtime+size 而不是内容哈希：重扫要快，且改代码必然更新 mtime；
   * 复制安装（保留 mtime 的工具）场景下 manifest 名称/id 变化也能被捕捉到。
   */
  private computeFingerprint(pluginDir: string): string {
    const parts: string[] = [];
    const manifestPath = path.join(pluginDir, "manifest.json");
    const manifest = this.readManifest(pluginDir);
    parts.push(`manifest:${this.statStamp(manifestPath)}`);

    const entryCandidates = [
      manifest?.provides?.providerAdapters,
      manifest?.main,
      "index.js",
      "index.ts",
    ].filter((x): x is string => typeof x === "string" && x.length > 0);

    for (const entry of entryCandidates) {
      const abs = path.join(pluginDir, entry);
      if (fs.existsSync(abs)) {
        parts.push(`entry:${entry}:${this.statStamp(abs)}`);
        break;
      }
    }
    return parts.join("|");
  }

  private statStamp(absPath: string): string {
    try {
      const stat = fs.statSync(absPath);
      return `${stat.mtimeMs}-${stat.size}`;
    } catch {
      return "missing";
    }
  }

  async loadExternalPlugin(
    pluginDir: string,
    source: PluginSource,
  ): Promise<void> {
    // 绝对化插件目录：scanDirs 来自 env（可为相对路径，如 ../plugins），
    // 后续 path.join / require 均基于此；require 相对路径会按当前模块文件
    // （src/modules/plugins/external/）解析导致 Cannot find module。
    pluginDir = path.resolve(pluginDir);

    // 1. 读取 manifest.json
    const manifestPath = path.join(pluginDir, "manifest.json");
    if (!fs.existsSync(manifestPath)) {
      this.logger.warn(`No manifest.json in ${pluginDir}, skipping`);
      return;
    }

    let manifest: ExternalManifest;
    try {
      manifest = JSON.parse(
        await fs.promises.readFile(manifestPath, "utf-8"),
      );
    } catch (err: any) {
      throw new Error(`Invalid manifest.json: ${err.message}`);
    }

    // 2. 校验 manifest
    this.validateManifest(manifest);

    // 3. 检查 id 冲突（内建插件优先）
    if (this.pluginManager.getPlugin(manifest.id)) {
      this.logger.warn(
        `Plugin ${manifest.id} already registered (builtin?), skipping external`,
      );
      return;
    }

    // 4. 检查依赖
    if (manifest.dependencies && manifest.dependencies.length > 0) {
      for (const depId of manifest.dependencies) {
        if (!this.pluginManager.getPlugin(depId)) {
          throw new Error(`Missing dependency: ${depId}`);
        }
      }
    }

    // 5. 供应商包声明式类型卡（可选；纯数据包与代码包都可声明）
    const providerTypeCards = await this.loadProviderTypeCards(pluginDir, manifest);

    // 6. 确定代码入口：provides.providerAdapters > entries.backend > main
    //    entries 是 v2 就写进契约的字段，但历史上两端都不读（写了不生效）。
    //    现在后端侧真正支持：显式声明入口优先于 main，便于插件把入口放到子目录。
    const explicitEntry =
      manifest.provides?.providerAdapters || manifest.entries?.backend || manifest.main;
    const adapterEntryFile =
      explicitEntry ||
      (providerTypeCards.length === 0 ? "index.js" : undefined);
    const entryPath = adapterEntryFile
      ? this.resolveEntry(pluginDir, adapterEntryFile, source)
      : null;
    if (!entryPath && providerTypeCards.length === 0) {
      throw new Error(
        adapterEntryFile
          ? `Entry file not found: tried ${adapterEntryFile}`
          : "No entry file and no provides.providerTypes; nothing to load",
      );
    }

    // 7. 实例化：代码包 require；纯数据包用通用包装插件
    let instance: PluginBase;
    if (entryPath) {
      // 动态加载（清除缓存以支持热重载）：必须清掉插件目录下的**全部**模块，
      // 不只是入口 —— 只删入口时 `require("./lib/xxx")` 仍命中 require.cache，
      // 更新插件后后端跑的还是旧子模块（例如旧版归一化逻辑）。
      // 冷启动首次加载时该目录还没有任何模块进缓存，用 O(1) 的入口命中判断跳过全量扫描。
      let cachedEntryKey = "";
      try {
        cachedEntryKey = require.resolve(entryPath);
      } catch {
        // 首次加载时 require.resolve 可能尚未缓存，忽略
      }
      if (cachedEntryKey && require.cache[cachedEntryKey]) {
        this.clearRequireCacheInDir(pluginDir);
      }
      if (cachedEntryKey) delete require.cache[cachedEntryKey];

      // 临时 patch 模块解析：外部插件无法找到 backend-ts 的 node_modules，
      // 添加 backend-ts/node_modules 作为 fallback 搜索路径
      const pluginModule = await this.requireWithFallback(entryPath);

      // v6：函数/对象插件直接导出 apply(ctx) / inject；不要求 class。
      // 必须先看 manifest.apiVersion：v5 插件即使碰巧带一个 apply 属性，
      // 也不能被误判成 v6（否则会绕过 onLoad）。
      const v6Export =
        Number(manifest.apiVersion ?? 0) >= 6
          ? findV6PluginExport(pluginModule)
          : undefined;
      if (v6Export) {
        instance = createV6PluginInstance(v6Export);
      } else {
        // 支持 default 导出 / 命名导出 / CommonJS 直出类（module.exports = class）
        let PluginClass = pluginModule?.default;
        if (!PluginClass && typeof pluginModule === "function" && pluginModule.prototype) {
          // CommonJS 直出类：module.exports = class Valid { ... }
          PluginClass = pluginModule;
        }
        if (!PluginClass) {
          PluginClass = pluginModule[Object.keys(pluginModule).find((k) => {
            const val = pluginModule[k];
            return typeof val === "function" && val.prototype;
          }) || ""];
        }

        if (!PluginClass) {
          throw new Error("No plugin class export found in entry file");
        }
        instance = new PluginClass();
        // v6 类插件常用 static inject；把声明复制到实例，PluginRuntime 只读实例。
        const staticInject = (PluginClass as any).inject;
        if (
          !Array.isArray((instance as any).inject) &&
          Array.isArray(staticInject)
        ) {
          (instance as any).inject = [...staticInject];
        }
      }
    } else {
      instance = new DataProviderPackPlugin(
        {
          id: manifest.id,
          name: manifest.name,
          version: manifest.version,
          description: manifest.description,
        },
        providerTypeCards,
      );
    }

    // 8. 合并 manifest（manifest.json 覆盖类内 manifest，注入 source 和 pluginPath）
    const mergedManifest: PluginManifest = {
      ...instance.manifest,
      ...manifest,
      // provides 存在即供应商包；缺省版本按当前契约版本归一，
      // 便于前端徽标与 PluginManager 的「默认启用」判定使用同一字段。
      ...(manifest.provides
        ? { providerApi: manifest.providerApi ?? PROVIDER_API_VERSION }
        : {}),
      source,
      pluginPath: pluginDir,
    };
    instance.manifest = mergedManifest;

    // 8.1. 外部供应商包不得自封 system/essential（否则可绕过禁用）；
    //      随包分发的 builtin 包保留原始声明。
    if (source !== "builtin" && mergedManifest.providerApi) {
      if (mergedManifest.category === "system") {
        this.logger.warn(
          `Provider pack ${mergedManifest.id} declares category=system; downgraded to user`,
        );
        mergedManifest.category = "user";
      }
      mergedManifest.essential = false;
    }

    // 8.2. 代码包 + manifest 声明的类型卡：在插件 onLoad / v6 apply 前注入
    //（纯数据包的 onLoad 已由 DataProviderPackPlugin 负责）
    if (entryPath && providerTypeCards.length > 0) {
      const originalOnLoad = instance.onLoad?.bind(instance);
      instance.onLoad = async (api) => {
        for (const card of providerTypeCards) api.registerProviderType(card);
        await originalOnLoad?.(api);
      };

      const v6Plugin = instance as any;
      if (
        Number(mergedManifest.apiVersion ?? 0) >= 6 &&
        typeof v6Plugin.apply === "function"
      ) {
        const originalApply = v6Plugin.apply.bind(v6Plugin);
        v6Plugin.apply = async (ctx: any) => {
          for (const card of providerTypeCards) {
            ctx?.providers?.registerType?.(card);
          }
          return originalApply(ctx);
        };
      }
    }

    // 8.5. 加载外部插件语言包 (lang/zh.json)
    const langFile = path.join(pluginDir, "lang", "zh.json");
    if (fs.existsSync(langFile)) {
      try {
        const messages = JSON.parse(
          await fs.promises.readFile(langFile, "utf-8"),
        );
        this.nlsService.registerBundle(manifest.id, "zh", messages);
        this.logger.debug(
          `Loaded NLS bundle for external plugin: ${manifest.id}`,
        );
      } catch (err: any) {
        this.logger.warn(
          `Failed to load NLS bundle for ${manifest.id}: ${err.message}`,
        );
      }
    }

    // 9. 注册到 PluginManager
    await this.pluginManager.registerPlugin(instance);

    // 10. 记录路径（供 icon/uninstall 使用）
    this.pluginPaths.set(manifest.id, { dir: pluginDir, source });
    // 10.1 记录指纹基线：rescan 据此判断目录是否被改动过
    this.loadedFingerprints.set(manifest.id, this.computeFingerprint(pluginDir));

    this.logger.log(
      `External plugin loaded: ${manifest.name} (${manifest.id}) from ${source}` +
        (providerTypeCards.length > 0
          ? ` [provider pack: ${providerTypeCards.length} type card(s)${entryPath ? ", code adapter" : ", declarative"}]`
          : ""),
    );
  }

  /**
   * 加载 manifest 声明的供应商类型卡。
   *
   * 路径相对插件根，支持 glob；解析后必须仍在插件目录内（防目录穿越）。
   */
  private async loadProviderTypeCards(
    pluginDir: string,
    manifest: ExternalManifest,
  ): Promise<ProviderTypeCard[]> {
    const patterns = manifest.provides?.providerTypes;
    if (!Array.isArray(patterns) || patterns.length === 0) return [];

    const root = await fs.promises.realpath(pluginDir);
    const files = await fg(patterns, {
      cwd: pluginDir,
      absolute: true,
      onlyFiles: true,
      unique: true,
    });

    const cards: ProviderTypeCard[] = [];
    for (const file of files) {
      // 用 realpath 解析符号链接后再做目录包含判定（防 symlink 指向目录外）
      const abs = await fs.promises.realpath(path.resolve(file));
      const rel = path.relative(root, abs);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new Error(`providerTypes path escapes plugin directory: ${file}`);
      }
      const ext = path.extname(abs).toLowerCase();
      if (ext !== ".yaml" && ext !== ".yml" && ext !== ".json") {
        throw new Error(`Unsupported provider type card format: ${file}`);
      }
      const content = await fs.promises.readFile(abs, "utf-8");
      const raw =
        ext === ".json" ? JSON.parse(content) : yaml.load(content);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error(`Provider type card must be a mapping: ${file}`);
      }
      cards.push(
        parseProviderTypeCard(
          raw as Record<string, any>,
          path.basename(abs, ext),
        ),
      );
    }
    return cards;
  }

  /**
   * 解析入口文件路径
   * dev 模式优先 .ts，回退 .js；builtin/user 模式仅按 manifest 声明（随包/安装产物均为 .js）
   */
  private resolveEntry(
    pluginDir: string,
    mainFile: string,
    source: PluginSource,
  ): string | null {
    // dev 模式：如果指定了 .ts，直接用
    if (source === "dev") {
      if (mainFile.endsWith(".ts")) {
        const p = path.join(pluginDir, mainFile);
        return fs.existsSync(p) ? p : null;
      }
      // 尝试 .ts 变体
      const tsVariant = mainFile.replace(/\.js$/, ".ts");
      const tsPath = path.join(pluginDir, tsVariant);
      if (fs.existsSync(tsPath)) return tsPath;
    }

    // 通用：直接用 mainFile
    const directPath = path.join(pluginDir, mainFile);
    return fs.existsSync(directPath) ? directPath : null;
  }

  /**
   * 动态 require 插件入口文件，同时让插件内部能解析到后端的 node_modules。
   *
   * 外部插件目录没有自己的 node_modules，import zod 等依赖时 Node 会从插件目录
   * 逐级向上搜索，找不到就报错。这里临时 patch Module._resolveFilename，
   * 把后端依赖目录作为 fallback 搜索路径，require 完成后立即恢复。
   *
   * 打包版后端依赖在 app.asar 内，真实目录里没有 node_modules —— 主进程用 NODE_PATH
   * 给后端进程指路（见 electron/main.ts 的 getBackendNodeModulesPath），这里直接复用
   * 同一份来源，避免两处各自硬编码路径。
   */
  private async requireWithFallback(entryPath: string): Promise<any> {
    const backendNodeModules = [
      ...(process.env.NODE_PATH || "").split(path.delimiter).filter(Boolean),
      path.resolve(process.cwd(), "node_modules"),
    ];
    const mod = Module as any;

    const doRequire = (): any => {
      const originalResolveFilename = mod._resolveFilename;

      mod._resolveFilename = function (
        request: string,
        parent: NodeJS.Module | undefined,
        isMain?: boolean,
        options?: any,
      ): string {
        try {
          return originalResolveFilename.call(
            this,
            request,
            parent,
            isMain,
            options,
          );
        } catch {
          return originalResolveFilename.call(
            this,
            request,
            {
              ...parent,
              paths: [...(parent?.paths || []), ...backendNodeModules],
            },
            isMain,
            options,
          );
        }
      };

      try {
        return require(entryPath);
      } finally {
        mod._resolveFilename = originalResolveFilename;
      }
    };

    const result = this.requireQueue.then(() => doRequire());
    this.requireQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  /**
   * 删除插件目录下所有已缓存模块（入口 + lib/ 等子模块）。
   *
   * 热重载（重扫 / 更新 / 重新安装）时必须连子模块一起清：Node 的 require.cache
   * 按文件路径缓存，只删入口的话子模块仍是旧代码，插件更新后行为不会变。
   * 目录可能经符号链接挂入（dev 模式），所以真实路径也一并比对。
   */
  private clearRequireCacheInDir(
    dir: string,
    cache: Record<string, unknown> = require.cache,
  ): void {
    const prefixes = new Set<string>([path.resolve(dir) + path.sep]);
    try {
      prefixes.add(fs.realpathSync(dir) + path.sep);
    } catch {
      /* 目录不存在时只用 resolve 结果 */
    }
    for (const key of Object.keys(cache)) {
      for (const prefix of prefixes) {
        if (key.startsWith(prefix)) {
          delete cache[key];
          break;
        }
      }
    }
  }

  private validateManifest(m: ExternalManifest): void {
    if (!m.id || typeof m.id !== "string")
      throw new Error("manifest.json: id is required");
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(m.id)) {
      throw new Error(
        "manifest.json: id must match [A-Za-z0-9][A-Za-z0-9._-]* (no path separators)",
      );
    }
    if (!m.name || typeof m.name !== "string")
      throw new Error("manifest.json: name is required");
    if (!m.version) throw new Error("manifest.json: version is required");
    if (!m.description)
      throw new Error("manifest.json: description is required");

    // v2：PluginApi 版本兼容性。缺省按 1（历史行为），高于宿主则拒绝加载。
    if (m.apiVersion !== undefined) {
      const v = Number(m.apiVersion);
      if (!Number.isInteger(v) || v < 1) {
        throw new Error("manifest.json: apiVersion must be a positive integer");
      }
      if (v > PLUGIN_API_VERSION) {
        throw new Error(
          `manifest.json: apiVersion ${v} is newer than supported ${PLUGIN_API_VERSION}; upgrade GuaDa or use an older plugin build`,
        );
      }
    }

    const provides = m.provides;
    if (provides !== undefined) {
      if (!provides || typeof provides !== "object" || Array.isArray(provides)) {
        throw new Error("manifest.json: provides must be an object");
      }
      const api = m.providerApi ?? PROVIDER_API_VERSION;
      if (!Number.isInteger(api) || api < 1) {
        throw new Error("manifest.json: providerApi must be a positive integer");
      }
      if (api > PROVIDER_API_VERSION) {
        throw new Error(
          `manifest.json: providerApi ${api} is newer than supported ${PROVIDER_API_VERSION}`,
        );
      }
      if (provides.providerTypes !== undefined) {
        if (
          !Array.isArray(provides.providerTypes) ||
          provides.providerTypes.some((p) => typeof p !== "string" || !p.trim())
        ) {
          throw new Error(
            "manifest.json: provides.providerTypes must be a non-empty string array",
          );
        }
      }
      if (
        provides.providerAdapters !== undefined &&
        (typeof provides.providerAdapters !== "string" ||
          !provides.providerAdapters.trim())
      ) {
        throw new Error(
          "manifest.json: provides.providerAdapters must be a non-empty string",
        );
      }
      if (
        provides.assets !== undefined &&
        (typeof provides.assets !== "string" || !provides.assets.trim())
      ) {
        throw new Error(
          "manifest.json: provides.assets must be a non-empty string",
        );
      }
      const hasTypes = (provides.providerTypes?.length || 0) > 0;
      const hasAdapters =
        !!provides.providerAdapters || !!m.main;
      if (!hasTypes && !hasAdapters) {
        throw new Error(
          "manifest.json: provider pack must declare provides.providerTypes or a code entry (main/provides.providerAdapters)",
        );
      }
    }
    // 无 provides 的普通插件保持历史行为：缺省入口为 index.js，
    // 是否真实存在由 loadExternalPlugin 的 resolveEntry 判定。
  }

  /** 获取插件目录路径（供 icon 接口使用） */
  getPluginPath(pluginId: string): string | undefined {
    return this.pluginPaths.get(pluginId)?.dir;
  }

  /** 获取插件来源 */
  getPluginSource(pluginId: string): PluginSource | undefined {
    return this.pluginPaths.get(pluginId)?.source;
  }

  /** 卸载外部插件：从 PluginManager 注销 + 删除目录 */
  async uninstallPlugin(pluginId: string): Promise<void> {
    const info = this.pluginPaths.get(pluginId);
    if (!info) {
      throw new Error(`External plugin not found: ${pluginId}`);
    }

    await this.pluginManager.unregisterPlugin(pluginId);

    await fs.promises.rm(info.dir, { recursive: true, force: true });
    this.pluginPaths.delete(pluginId);
    this.loadedFingerprints.delete(pluginId);

    this.logger.log(`External plugin uninstalled: ${pluginId}`);
  }

  /** 重载外部插件（dev 调试用） */
  async reloadExternalPlugin(pluginId: string): Promise<void> {
    const info = this.pluginPaths.get(pluginId);
    if (!info) {
      throw new Error(`External plugin not found: ${pluginId}`);
    }

    await this.pluginManager.unregisterPlugin(pluginId);
    this.pluginPaths.delete(pluginId);
    await this.loadExternalPlugin(info.dir, info.source);
  }

  // ── 分发安装（分发体系）──

  /** 用户插件安装目录 */
  private userPluginDir(): string {
    const dir = this.configService.get<string>("PLUGINS_USER_DIR");
    if (!dir) throw new Error("PLUGINS_USER_DIR is not configured; cannot install plugins");
    return dir;
  }

  /**
   * 从分发源安装插件（github:/gitee:/git:/local:）
   * 下载到用户插件目录 → 加载 → 广播 plugins.changed。onLog 实时推送进度行。
   *
   * 目录命名：一律用 **manifest.id**，不用源路径/仓库名。
   * 否则「仓库叫 guada-plugin-purge、插件 id 叫 guada-purge」会出现两个名字，
   * 卸载/更新按 id 找不到目录、同 id 装两份时后一份被静默跳过。
   *
   * 两阶段：先落到 `.staging-*`（扫描器跳过 `.` 开头目录）→ 读 manifest 定名 → rename 落地。
   *
   * overwrite：同 id 已安装时覆盖安装（市场「重新安装」）。旧版本在下载成功后才移除，
   * 克隆失败时现有插件原样保留。
   *
   * useMirror：GitHub 源是否走镜像加速（前端弹窗的「使用镜像」开关，缺省开启）。
   * 只影响克隆地址，分发源记录仍是规范形式，换镜像不影响更新/溯源。
   */
  private async doInstall(
    source: string,
    onLog?: (line: string) => void,
    signal?: AbortSignal,
    options?: {
      overwrite?: boolean;
      useMirror?: boolean;
      expectVersion?: string;
      reporter?: InstallJobReporter;
    },
  ): Promise<{ id: string; dir: string }> {
    const parsed = parsePluginSource(source);
    const userDir = this.userPluginDir();
    const push = (
      line: string,
      level: InstallJobEventLevel = "info",
      detail?: string,
    ) => {
      if (options?.reporter) options.reporter.log(line, level, detail);
      else onLog?.(line);
    };
    const setProgress = (patch: Partial<InstallJobProgress>) => {
      options?.reporter?.progress(patch);
    };
    setProgress({
      stage: "preparing",
      code: "preparing",
      attempt: undefined,
      attemptStartedAt: undefined,
      percent: undefined,
    });
    const stagingDir = path.join(
      userDir,
      `.staging-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );

    try {
      // 1) 下载 / 复制到暂存目录
      if (parsed.protocol === "local") {
        if (!fs.existsSync(parsed.localPath)) {
          throw new Error(`本地插件路径不存在: ${parsed.localPath}`);
        }
        setProgress({ stage: "downloading", code: "copy_local" });
        push(`[local] 复制本地插件: ${parsed.localPath}`);
        await fs.promises.cp(parsed.localPath, stagingDir, { recursive: true });
      } else {
        // useMirror !== false 即开启；非 GitHub 源内部会自动退化成直连单档
        const useMirror = options?.useMirror !== false;
        const candidates = buildCloneCandidates(parsed.cloneUrl!, useMirror);
        push(`[git] 克隆 ${parsed.display}${parsed.ref ? ` @${parsed.ref}` : ""}`);
        if (candidates.length > 1) {
          push(`[git] 加速源: ${candidates.filter((c) => c.viaMirror).map((c) => c.label).join(" → ")}（失败自动回退直连）`);
        }
        try {
          await this.gitClone(
            candidates,
            parsed.ref,
            stagingDir,
            push,
            signal,
            setProgress,
          );
          push(`[git] 下载完成`);
        } catch (err: any) {
          if (signal?.aborted) throw err;
          // git 克隆失败（常见：本机没装 git → ENOENT）→ 改用仓库归档 ZIP，不需要 git
          const zipCandidates = buildZipCandidates(parsed, useMirror);
          if (zipCandidates.length === 0) throw err;
          const reason = summarizeGitError(err);
          push(`[git] 不可用（${reason}），改用 ZIP 下载`, "warn");
          await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
          setProgress({
            stage: "downloading",
            code: "fallback_zip",
            attempt: undefined,
            attemptStartedAt: undefined,
            percent: undefined,
          });
          await downloadZipCandidates(zipCandidates, stagingDir, {
            onLog: push,
            signal,
            onAttempt: (attempt) => {
              setProgress({
                stage: "downloading",
                code: "trying_source",
                attempt: {
                  index: attempt.index,
                  total: attempt.total,
                  kind: "zip",
                  label: attempt.label,
                  viaMirror: attempt.viaMirror,
                  timeoutMs: attempt.timeoutMs,
                },
                attemptStartedAt: Date.now(),
                percent: undefined,
              });
            },
          });
          push(`[zip] 下载完成`);
        }
      }

      setProgress({
        stage: "verifying",
        code: "verifying",
        attempt: undefined,
        attemptStartedAt: undefined,
        percent: undefined,
      });

      // 2) 读 manifest 决定最终目录名（id 必须在暂存阶段就确定）
      const manifest = this.readManifest(stagingDir);
      const pluginId = manifest?.id ? String(manifest.id).trim() : "";
      if (!pluginId) {
        throw new Error(
          `插件清单缺失或缺少 id（${parsed.display}）：安装目录根下必须有合法的 manifest.json`,
        );
      }

      // 2.5) 版本校验：请求装 vX 就必须拿到 manifest.version === X
      // （防止 tag 打错位置/写错版本号时悄悄装成别的版本；此刻旧版本还没被移除）
      const expectVersion = String(options?.expectVersion || "").trim();
      if (expectVersion && String(manifest?.version || "").trim() !== expectVersion) {
        throw new Error(
          `版本校验失败：请求 v${expectVersion}，但 ${parsed.display} 的 manifest.version 是 ${manifest?.version ?? "(缺失)"}`,
        );
      }

      setProgress({ stage: "installing", code: "installing" });

      // 3) 同 id 是否已安装（含旧版按源名命名的目录）
      const existing = await this.findInstalledDir(userDir, pluginId);
      if (existing) {
        if (!options?.overwrite) {
          const existingName = path.basename(existing);
          throw new Error(
            existingName === pluginId
              ? `插件 ${pluginId} 已安装，请先卸载或使用更新`
              : `插件 ${pluginId} 已安装（目录 ${existingName}），请先卸载或使用更新`,
          );
        }
        push(`[replace] 移除已安装的旧版本: ${path.basename(existing)}`);
        await this.removeInstalledDir(pluginId, existing);
      }

      // 4) 落地到 userDir/<id>
      const targetDir = path.join(userDir, pluginId);
      await fs.promises.rename(stagingDir, targetDir);

      await this.finalizeInstall(
        targetDir,
        source,
        pluginId,
        manifest,
        push,
        setProgress,
      );
      return { id: pluginId, dir: targetDir };
    } catch (err) {
      await fs.promises
        .rm(stagingDir, { recursive: true, force: true })
        .catch(() => undefined);
      throw this.enhanceInstallError(err, parsed, options);
    }
  }

  /**
   * 把「版本 tag 在仓库里不存在」的底层错误翻成人话。
   *
   * 锁版本安装走 `github:owner/repo#v0.2.0`：tag 没打/没推时 git 报
   * `Remote branch v0.2.0 not found`，ZIP 回退报 `HTTP 404` —— 这两种都应该告诉
   * 用户「这个版本在仓库里不存在」，而不是让他对着 404 猜。
   */
  private enhanceInstallError(
    err: unknown,
    parsed: ParsedPluginSource,
    options?: { expectVersion?: string },
  ): unknown {
    const msg = String((err as any)?.message ?? err);
    const detail = String((err as any)?.detail ?? "");
    const text = `${msg}\n${detail}`;
    const expect = String(options?.expectVersion || "").trim();
    const ref = parsed.ref || (expect ? `v${expect}` : "");
    if (!ref) return err;
    if (/Remote branch .* not found|Couldn't find remote ref|HTTP 404/i.test(text)) {
      const enhanced = new Error(
        `仓库 ${parsed.display} 中找不到版本 ${ref}（发布时需打 tag ${ref} 并推送）`,
      );
      (enhanced as any).detail = detail || msg;
      return enhanced;
    }
    return err;
  }

  /** 安装落地后的收尾：记录分发源 → 加载 → 广播 */
  private async finalizeInstall(
    targetDir: string,
    source: string,
    pluginId: string,
    manifest: ExternalManifest | null,
    push: (
      line: string,
      level?: InstallJobEventLevel,
      detail?: string,
    ) => void,
    setProgress?: (patch: Partial<InstallJobProgress>) => void,
  ): Promise<void> {
    // 记录分发源（供 update/溯源）
    try {
      await fs.promises.writeFile(path.join(targetDir, ".gd-source"), source, "utf-8");
    } catch {
      /* 记录失败不致命 */
    }

    const isProviderPack = !!manifest?.provides;
    if (isProviderPack) {
      push(`[info] 供应商包：安装后可在 设置 → 模型供应商 中添加`, "info");
      if (manifest?.main || manifest?.provides?.providerAdapters) {
        push(`[warn] 该包包含代码适配器，将在后端主进程内执行`, "warn");
      }
    }
    setProgress?.({ stage: "installing", code: "loading_plugin" });
    push(`[load] 加载插件 ${pluginId} …`);
    await this.loadExternalPlugin(targetDir, "user");
    this.eventBus.emit("plugins.changed", { pluginId, action: "installed" });
    this.logger.log(`Plugin installed: ${pluginId} from ${source}`);
    push(
      isProviderPack
        ? `[done] 供应商包已安装: ${pluginId}`
        : `[done] 插件已安装: ${pluginId}`,
      "success",
    );
  }

  /**
   * 在用户插件目录里按 manifest.id 查找已安装目录。
   *
   * 需要遍历而不是直接拼 `<id>`：历史版本按源名建目录
   * （如 `guada-plugin-purge/` 里装着 id=`guada-purge`），
   * 只查 `<id>` 会漏掉它们，导致同一插件装成两份。
   */
  private async findInstalledDir(
    userDir: string,
    pluginId: string,
  ): Promise<string | null> {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(userDir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const entry of entries) {
      if (!isPluginDirEntry(entry, userDir)) continue;
      const dir = path.join(userDir, entry.name);
      const manifest = this.readManifest(dir);
      if (manifest && String(manifest.id || "").trim() === pluginId) return dir;
    }
    return null;
  }

  /**
   * 覆盖安装时移除旧版本：删目录，并在运行态指向的就是这个目录时注销——
   * 不注销的话 loadExternalPlugin 会以「id 已注册」跳过新版本；
   * 同 id 若被内建/开发目录的副本占用，那一份不该被连带卸掉。
   */
  private async removeInstalledDir(pluginId: string, dir: string): Promise<void> {
    const loaded = this.pluginPaths.get(pluginId);
    if (loaded && path.resolve(loaded.dir) === path.resolve(dir)) {
      await this.pluginManager.unregisterPlugin(pluginId);
      this.pluginPaths.delete(pluginId);
      this.loadedFingerprints.delete(pluginId);
    }
    await fs.promises.rm(dir, { recursive: true, force: true });
  }

  /** 同步安装（内部/测试用），无日志回调 */
  async installPlugin(source: string): Promise<{ id: string; dir: string }> {
    return this.doInstall(source);
  }

  /**
   * 启动一个安装/更新后台任务：立即返回 jobId，前端轮询 getInstallLog 实时显示进度。
   * 安装与更新共用日志、取消、落盘快照（区别只在 jobId 前缀与失败文案）。
   */
  private startInstallJob(
    kind: "install" | "update",
    run: (
      append: (
        line: string,
        level?: InstallJobEventLevel,
        detail?: string,
      ) => void,
      signal: AbortSignal,
      reporter: InstallJobReporter,
    ) => Promise<{ id: string; dir: string }>,
  ): string {
    const jobId = `plugin-${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const startedAt = Date.now();
    const job: {
      log: string[];
      events: InstallJobEvent[];
      progress: InstallJobProgress;
      done: boolean;
      result?: InstallJobResult;
      controller?: AbortController;
    } = {
      log: [],
      events: [],
      progress: {
        stage: "preparing",
        code: "preparing",
        startedAt,
        updatedAt: startedAt,
      },
      done: false,
    };
    const controller = new AbortController();
    job.controller = controller;
    this.installJobs.set(jobId, job);
    this.persistInstallJob(jobId, job, true);

    const append = (
      line: string,
      level: InstallJobEventLevel = "info",
      detail?: string,
    ) => {
      job.log.push(line);
      const event: InstallJobEvent = detail
        ? { level, text: line, detail }
        : { level, text: line };
      job.events.push(event);
      this.persistInstallJob(jobId, job);
    };
    const reporter: InstallJobReporter = {
      log: append,
      progress: (patch) => {
        job.progress = {
          ...job.progress,
          ...patch,
          updatedAt: Date.now(),
        };
        this.persistInstallJob(jobId, job);
      },
    };

    void (async () => {
      try {
        const res = await run(append, controller.signal, reporter);
        if (job.done || controller.signal.aborted) return;
        job.progress = {
          ...job.progress,
          stage: "success",
          code: "success",
          attempt: undefined,
          attemptStartedAt: undefined,
          percent: undefined,
          updatedAt: Date.now(),
        };
        job.result = { success: true, id: res.id };
        job.done = true;
      } catch (err: any) {
        // 已取消的 job 由 cancelInstall 收尾，不要把取消写成「安装失败」
        if (job.done || controller.signal.aborted) {
          job.done = true;
          return;
        }
        const message = String(err?.message || err || "未知错误");
        append(
          `❌ ${kind === "update" ? "更新" : "安装"}失败: ${message}`,
          "error",
          err?.detail,
        );
        job.progress = {
          ...job.progress,
          stage: "failed",
          code: "failed",
          updatedAt: Date.now(),
        };
        job.result = { success: false, error: message };
        job.done = true;
      }
      this.persistInstallJob(jobId, job, true);
    })();

    return jobId;
  }

  /**
   * 后台任务安装：立即返回 jobId，前端轮询 getInstallLog 实时显示进度。
   */
  async installPluginJob(
    source: string,
    options?: { overwrite?: boolean; useMirror?: boolean; expectVersion?: string },
  ): Promise<{ jobId: string }> {
    const jobId = this.startInstallJob("install", (append, signal, reporter) =>
      this.doInstall(source, append, signal, { ...options, reporter }),
    );
    return { jobId };
  }

  /**
   * 查询安装任务日志（前端轮询）。
   *
   * 内存里没有这个 job 时回落到磁盘快照——这是「后端重启后任务仍在」的关键：
   *  - 快照已 done：原样返回（补一句重启提示，只加一次）
   *  - 快照未 done：说明进程在安装途中没了，标记 interrupted 而不是谎报成功/失败
   */
  async getInstallLog(jobId: string): Promise<{
    log: string[];
    events: InstallJobEvent[];
    progress: InstallJobProgress;
    done: boolean;
    result?: InstallJobResult;
  } | null> {
    const job = this.installJobs.get(jobId);
    if (job) {
      return {
        log: job.log,
        events: job.events,
        progress: job.progress,
        done: job.done,
        result: job.result,
      };
    }

    const persisted = this.readPersistedInstallJob(jobId);
    if (!persisted) return null;

    const fallbackStartedAt =
      typeof persisted.progress?.startedAt === "number"
        ? persisted.progress.startedAt
        : Date.now();
    const fallbackProgress: InstallJobProgress = persisted.progress ?? {
      stage: persisted.done ? (persisted.result?.success ? "success" : "failed") : "failed",
      code: persisted.done
        ? persisted.result?.success
          ? "success"
          : "failed"
        : "interrupted",
      startedAt: fallbackStartedAt,
      updatedAt: Date.now(),
    };
    const persistedEvents: InstallJobEvent[] =
      persisted.events && persisted.events.length > 0
        ? persisted.events
        : persisted.log.map((text) => ({
            level: classifyInstallLogLevel(text),
            text,
          }));

    if (persisted.done) {
      if (!persisted.noticeAdded) {
        const notice = "（后端重启过，以上为重启前的安装日志）";
        persisted.log.push(notice);
        persisted.events = [...persistedEvents, { level: "warn", text: notice }];
        persisted.noticeAdded = true;
        this.persistInstallJob(jobId, persisted, true);
      }
      return {
        log: persisted.log,
        events: persisted.events ?? persistedEvents,
        progress: fallbackProgress,
        done: true,
        result: persisted.result,
      };
    }

    // 未完成 + 不在内存 = 上一个进程没来得及收尾
    const interruptedLine =
      "⚠️ 后端在安装过程中重启，任务已中断（插件可能已经装好，请刷新插件列表确认）";
    persisted.done = true;
    persisted.noticeAdded = true;
    persisted.result = { success: false, interrupted: true };
    persisted.log.push(interruptedLine);
    persisted.events = [
      ...persistedEvents,
      { level: "warn", text: interruptedLine },
    ];
    persisted.progress = {
      ...fallbackProgress,
      stage: "failed",
      code: "interrupted",
      attempt: undefined,
      updatedAt: Date.now(),
    };
    this.persistInstallJob(jobId, persisted, true);
    return {
      log: persisted.log,
      events: persisted.events,
      progress: persisted.progress,
      done: true,
      result: persisted.result,
    };
  }

  /** 取消安装任务（窗口关闭/组件卸载时调用） */
  async cancelInstall(jobId: string): Promise<{ cancelled: boolean }> {
    const job = this.installJobs.get(jobId);
    if (!job || job.done) return { cancelled: false };
    // 先落 done 再 abort：避免 abort 触发的 catch 把状态改写成「安装失败」
    job.done = true;
    job.result = { success: false, cancelled: true };
    job.progress = {
      ...job.progress,
      stage: "cancelled",
      code: "cancelled",
      attempt: undefined,
      percent: undefined,
      updatedAt: Date.now(),
    };
    job.log.push("⛔ 已取消安装");
    job.events.push({ level: "warn", text: "⛔ 已取消安装" });
    this.persistInstallJob(jobId, job, true);
    job.controller?.abort();
    return { cancelled: true };
  }

  /**
   * 后台任务更新已安装插件（重新拉取分发源并重载）。仅 git 分发的插件可更新。
   *
   * 走 overwrite 语义：先克隆到暂存目录，成功落地时才移除旧版本（失败时旧版原样保留，
   * 不再像旧实现那样先删目录再拉——拉取失败会让插件直接消失）。
   * 复用 install job 的日志/取消/落盘快照与前端的 install-log 轮询。
   */
  async updatePluginJob(
    pluginId: string,
    options?: { useMirror?: boolean },
  ): Promise<{ jobId: string; source: string }> {
    const info = this.pluginPaths.get(pluginId);
    if (!info) throw new Error(`外部插件不存在: ${pluginId}`);

    const sourceFile = path.join(info.dir, ".gd-source");
    const source = fs.existsSync(sourceFile)
      ? (await fs.promises.readFile(sourceFile, "utf-8")).trim()
      : "";
    if (!source) {
      throw new Error(`${pluginId} 无分发源记录，无法更新（仅 git 安装的插件可更新）`);
    }

    const jobId = this.startInstallJob("update", (append, signal, reporter) =>
      this.doInstall(source, append, signal, {
        overwrite: true,
        useMirror: options?.useMirror,
        reporter,
      }),
    );
    return { jobId, source };
  }

  /**
   * git 浅克隆，支持分支/tag/commit
   *
   * candidates 按优先级排列（镜像 → 直连兜底）：逐个尝试，前一个失败先清掉
   * 半成品目录再换下一个。每次尝试通过 reporter.progress 汇报当前源与进度，
   * 失败原因只输出一行摘要，原始 git 输出放进 detail 供前端折叠查看。
   */
  private async gitClone(
    candidates: CloneCandidate[],
    ref: string | undefined,
    dir: string,
    onLog?: (
      line: string,
      level?: InstallJobEventLevel,
      detail?: string,
    ) => void,
    signal?: AbortSignal,
    onProgress?: (patch: Partial<InstallJobProgress>) => void,
  ): Promise<void> {
    let lastError: unknown;
    const failures: string[] = [];
    const details: string[] = [];
    const total = candidates.length;
    for (let i = 0; i < total; i += 1) {
      if (signal?.aborted) throw new Error("aborted");
      const cand = candidates[i];
      if (i > 0) {
        // 失败尝试可能留下半成品（.git 破损），不清掉下一次 clone 会因目录非空失败
        await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
      const attemptStartedAt = Date.now();
      onProgress?.({
        stage: "downloading",
        code: "trying_source",
        attempt: {
          index: i + 1,
          total,
          kind: "git",
          label: cand.label,
          viaMirror: cand.viaMirror,
          timeoutMs: CLONE_ATTEMPT_TIMEOUT_MS,
        },
        attemptStartedAt,
        percent: undefined,
      });
      onLog?.(
        cand.viaMirror
          ? `[git] 正在通过镜像 ${cand.label} 下载（${i + 1}/${total}）…`
          : `[git] 正在直连 ${cand.label} 下载（${i + 1}/${total}）…`,
        "info",
      );
      try {
        await this.cloneOnce(cand, ref, dir, signal, (percent) => {
          onProgress?.({ percent });
        });
        if (cand.viaMirror) {
          onLog?.(`[git] 经镜像下载成功: ${cand.label}`, "success");
        }
        return;
      } catch (err: any) {
        if (signal?.aborted) throw new Error("aborted");
        // git 可执行文件不存在：换镜像/直连也一样，直接抛给上层（会回退 ZIP 下载）
        if (err?.code === "ENOENT") throw err;
        lastError = err;
        const summary = summarizeGitError(err);
        const detail = String(err?.detail || err?.message || err || "");
        failures.push(`${cand.label}（${summary}）`);
        details.push(`[${cand.label}]\n${detail}`);
        const next = candidates[i + 1];
        onLog?.(
          next
            ? `[warn] ${cand.label} 不可用（${summary}），切换下载源: ${next.label}（${i + 2}/${total}）`
            : `[warn] ${cand.label} 不可用（${summary}）`,
          "warn",
          detail,
        );
      }
    }
    // 全部源都失败时只给一行摘要，每一档的原始输出挂在 detail 上
    if (failures.length > 0) {
      const error = new Error(`所有下载源均失败：${failures.join("；")}`);
      (error as any).detail = details.join("\n\n");
      throw error;
    }
    throw lastError instanceof Error ? lastError : new Error("git clone 失败");
  }

  /**
   * 单次克隆。
   *
   * 超时是必需的：git 没有内建超时，DNAT 黑洞/镜像半死不活时会一直挂着，
   * 用户看到的就是「进度条不动、取消也没反应」。两道保险：
   *  - http.lowSpeedTime=20：速度长期低于 1KB/s 由 git 自己放弃
   *  - 硬定时器：单次 clone 最多 CLONE_ATTEMPT_TIMEOUT_MS，到点 kill
   *
   * 镜像这一档**不走用户 git 配置里的代理**：镜像本来就是给「国内直连不通」的人
   * 用的，若此时用户配的代理是死的（Clash 没开、公司代理只对内），请求会 1ms 内
   * 就失败，镜像等于白给。直连档仍然沿用用户代理配置，所以在必须走代理才能出网的
   * 环境里，兜底那一次照样能成功。
   */
  private async cloneOnce(
    candidate: CloneCandidate,
    ref: string | undefined,
    dir: string,
    signal?: AbortSignal,
    onProgress?: (percent: number) => void,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const args = [
        "-c",
        "http.lowSpeedLimit=1000",
        "-c",
        "http.lowSpeedTime=20",
      ];
      if (candidate.viaMirror) {
        // 空值 = 不用代理；同时清掉 env 里的 *_proxy，两端都堵死才真的直连
        args.push("-c", "http.proxy=", "-c", "https.proxy=");
      }
      args.push("clone", "--depth", "1", "--single-branch", "--progress");
      if (ref) {
        args.push("-b", ref);
      }
      args.push(candidate.url, dir);
      const child = spawn("git", args, {
        windowsHide: true,
        env: candidate.viaMirror ? mirrorCloneEnv() : process.env,
      });
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: () => void = () => undefined;
      const detailLines: string[] = [];
      const recordDetail = (line: string) => {
        if (!line) return;
        detailLines.push(line);
        if (detailLines.length > 80) detailLines.shift();
      };
      const withDetail = (err: Error & { code?: string }) => {
        if (detailLines.length > 0) (err as any).detail = detailLines.join("\n");
        return err;
      };
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        fn();
      };
      // 取消安装：立刻 kill git，而不是等它把整包拉完（否则「取消」看起来没反应）
      onAbort = () => {
        child.kill();
        finish(() => reject(withDetail(new Error("aborted"))));
      };
      timer = setTimeout(() => {
        // Windows 上 git 会 fork git-remote-https 子进程，kill 父进程即可让管道断开
        child.kill();
        finish(() =>
          reject(
            withDetail(
              new Error(`克隆超时（${Math.round(CLONE_ATTEMPT_TIMEOUT_MS / 1000)}s）`),
            ),
          ),
        );
      }, CLONE_ATTEMPT_TIMEOUT_MS);
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      const handleChunk = (d: Buffer) => {
        // git 的进度条用 \r 刷新，不带 --progress 时非 TTY 几乎没有输出；
        // 这里按 \r / \n 拆行，进度行转成 percent 事件，原始错误行只进 detail 缓冲。
        for (const rawLine of d.toString().split(/[\r\n]+/)) {
          const line = stripAnsi(rawLine).trim();
          if (!line) continue;
          const percent = parseGitProgressPercent(line);
          if (percent !== null) {
            onProgress?.(percent);
            continue;
          }
          recordDetail(line);
        }
      };
      child.stdout?.on("data", handleChunk);
      child.stderr?.on("data", handleChunk); // git 进度/错误走 stderr
      child.on("error", (e: NodeJS.ErrnoException) =>
        finish(() =>
          reject(
            withDetail(
              e?.code === "ENOENT"
                ? Object.assign(new Error("未检测到 git（未安装或不在 PATH 中）"), {
                    code: "ENOENT",
                  })
                : e,
            ),
          ),
        ),
      );
      child.on("close", (code) => {
        if (signal?.aborted) return finish(() => reject(new Error("aborted")));
        if (code === 0) finish(resolve);
        else finish(() => reject(withDetail(new Error(`git clone 退出码 ${code}`))));
      });
    });
  }

  /** 读取插件目录 manifest（供安装提示/安全告警使用；失败返回 null） */
  private readManifest(dir: string): ExternalManifest | null {
    try {
      return JSON.parse(
        fs.readFileSync(path.join(dir, "manifest.json"), "utf-8"),
      ) as ExternalManifest;
    } catch {
      return null;
    }
  }
}

/**
 * 识别 v6 函数/对象插件导出。
 *
 * 不能用 `typeof c.apply === "function"` 单独判断：class 函数继承
 * Function.prototype.apply。这里要求 `apply` 是对象自有属性，
 * class（含 static inject）仍走原来的 class 实例化路径。
 */
function findV6PluginExport(mod: any): any | undefined {
  const candidates = [mod?.default, mod].filter(Boolean);
  return candidates.find(
    (candidate) =>
      candidate &&
      typeof candidate.apply === "function" &&
      (typeof candidate === "object" ||
        Object.prototype.hasOwnProperty.call(candidate, "apply")),
  );
}

/** 把 v6 函数/对象插件包装成 PluginBase 结构；manifest 随后会被 manifest.json 覆盖。 */
function createV6PluginInstance(mod: any): PluginBase {
  const manifest = mod.manifest ?? {
    id: "",
    name: "",
    description: "",
    version: "0.0.0",
    category: "user",
  };
  return {
    manifest,
    _enabled: true,
    apply: mod.apply.bind(mod),
    inject: Array.isArray(mod.inject) ? [...mod.inject] : undefined,
    onStart:
      typeof mod.onStart === "function" ? mod.onStart.bind(mod) : undefined,
    onStop:
      typeof mod.onStop === "function" ? mod.onStop.bind(mod) : undefined,
    onUnload:
      typeof mod.onUnload === "function" ? mod.onUnload.bind(mod) : undefined,
  } as unknown as PluginBase;
}
