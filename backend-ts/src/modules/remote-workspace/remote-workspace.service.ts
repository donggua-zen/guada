import { HttpException, HttpStatus, Injectable, Logger } from "@nestjs/common";
import { randomUUID } from "crypto";
import * as fs from "fs";
import { SettingsStorage } from "../../common/utils/settings-storage.util";
import { ID_PREFIXES, mintId } from "../../common/utils/id.util";
import { verifyAndDeployAgent, type DeployResult } from "./agent-deploy";
import {
  DockerConnectionConfig,
  listDockerContainers as listRunningDockerContainers,
  browseDockerPath,
  testDockerConnection,
  verifyAndDeployDockerAgent,
} from "./docker-agent-connect";
import {
  WslConnectionConfig,
  browseWslPath,
  listWslDistros as listInstalledWslDistros,
  testWslConnection,
  verifyAndDeployWslAgent,
} from "./wsl-agent-connect";
import { encryptSecret, decryptSecret } from "./secret-crypto.util";

/** SSH 连接配置（kind 判别字段与旧数据兼容：读时缺省归一为 "ssh"） */
export interface SshConnectionConfig {
  kind: "ssh";
  host: string;
  port: number;
  username: string;
  authMethod: "password" | "privateKey";
  password?: string;
  /** 私钥文件绝对路径(不再存储私钥内容明文) */
  privateKeyPath?: string;
  path: string;
  /** agent 权限模式:readonly | workspace | unrestricted(默认 workspace) */
  perm?: string;
}

/** 连接配置联合类型：SSH 远程主机 / Docker 容器 / WSL 发行版（判别字段 kind） */
export type RemoteConnectionConfig =
  | SshConnectionConfig
  | DockerConnectionConfig
  | WslConnectionConfig;

export interface RemoteConnection {
  id: string;
  name: string;
  config: RemoteConnectionConfig;
}

/** 连接类型（由 config.kind 派生） */
export type RemoteConnectionType = RemoteConnectionConfig["kind"];

/** 会话绑定选择器只需要这五个字段，不复用含凭据的连接 DTO。 */
export interface RemoteConnectionSummary {
  id: string;
  name: string;
  kind: RemoteConnectionType;
  path: string;
  perm: "readonly" | "workspace" | "unrestricted";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const SETTINGS_GROUP = "remote-workspace";
const SETTINGS_KEY = "connections";
/** agent 二进制下载地址模板(含 {os}/{arch}/{version} 占位符);未配置时走本地缓存/手动复制 */
const SETTINGS_KEY_AGENT_DOWNLOAD_URL = "agentDownloadUrl";
/** agent 最新版本接口(返回 {"version":"x.y.z"});配置后部署时自动检查并下载最新版 */
const SETTINGS_KEY_AGENT_LATEST_URL = "agentLatestVersionUrl";

const CONNECTION_NAME_CONFLICT_MESSAGE =
  "连接名称已存在，请换一个名称";

const normalizeConnectionName = (name: string): string =>
  String(name ?? "").trim();

@Injectable()
export class RemoteWorkspaceService {
  private readonly logger = new Logger(RemoteWorkspaceService.name);

  constructor(private readonly settingsStorage: SettingsStorage) {}

  async getConnections(): Promise<RemoteConnection[]> {
    const data = await this.settingsStorage.getSettingValue(
      SETTINGS_GROUP,
      SETTINGS_KEY,
      [],
    );
    const conns = Array.isArray(data) ? data : [];
    // 解密密码(磁盘上只存密文,内存/返回时解密);
    // 旧数据无 kind 字段 → 归一为 ssh(零迁移:JSON 文件存储,读时补齐)
    return conns.map((c: RemoteConnection) => {
      const raw: any = c.config || {};
      const config: RemoteConnectionConfig = { ...raw, kind: raw.kind || "ssh" };
      if (config.kind === "ssh" && config.password) {
        config.password = decryptSecret(config.password);
      }
      return { ...c, config };
    });
  }

  /** 从存储行按白名单投影。不能调用会解密密码的 getConnections，也不探测目标。 */
  async getConnectionSummaries(): Promise<RemoteConnectionSummary[]> {
    const rows: unknown = await this.settingsStorage.getSettingValue(
      SETTINGS_GROUP,
      SETTINGS_KEY,
      [],
    );
    if (!Array.isArray(rows)) return [];

    const items: RemoteConnectionSummary[] = [];
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const { id, name, config } = row;
      if (
        typeof id !== "string" || !id.trim() ||
        typeof name !== "string" || !name.trim() ||
        !isRecord(config)
      ) continue;

      const { kind = "ssh", perm = "workspace" } = config;
      if (kind !== "ssh" && kind !== "docker" && kind !== "wsl") continue;
      if (perm !== "readonly" && perm !== "workspace" && perm !== "unrestricted") continue;

      // Docker / WSL 允许省略路径，实际默认目录要等连接时才知道。
      const path = config.path === undefined && kind !== "ssh" ? "" : config.path;
      if (typeof path !== "string") continue;
      items.push({ id, name, kind, path, perm });
    }
    return items;
  }

  async createConnection(
    name: string,
    config: RemoteConnection["config"],
  ): Promise<RemoteConnection> {
    const normalizedName = normalizeConnectionName(name);
    const conns = await this.getConnections();
    if (
      conns.some(
        (c) => normalizeConnectionName(c.name) === normalizedName,
      )
    ) {
      throw new HttpException(
        CONNECTION_NAME_CONFLICT_MESSAGE,
        HttpStatus.CONFLICT,
      );
    }
    const conn: RemoteConnection = {
      id: mintId(ID_PREFIXES.conn),
      name: normalizedName,
      config,
    };
    conns.push(conn);
    await this.save(conns);
    return conn;
  }

  async updateConnection(
    id: string,
    updates: { name?: string; config?: RemoteConnection["config"] },
  ): Promise<RemoteConnection | null> {
    const conns = await this.getConnections();
    const idx = conns.findIndex((c) => c.id === id);
    if (idx === -1) return null;
    if (updates.name !== undefined) {
      const normalizedName = normalizeConnectionName(updates.name);
      // 兼容旧行为：空名称不覆盖已有名称，避免 API 直接调用产生无名连接
      if (normalizedName) {
        if (
          conns.some(
            (c) =>
              c.id !== id &&
              normalizeConnectionName(c.name) === normalizedName,
          )
        ) {
          throw new HttpException(
            CONNECTION_NAME_CONFLICT_MESSAGE,
            HttpStatus.CONFLICT,
          );
        }
        conns[idx].name = normalizedName;
      }
    }
    if (updates.config) {
      conns[idx].config = updates.config;
    }
    await this.save(conns);
    return conns[idx];
  }

  async deleteConnection(id: string): Promise<boolean> {
    const conns = await this.getConnections();
    const filtered = conns.filter((c) => c.id !== id);
    if (filtered.length === conns.length) return false;
    await this.save(filtered);
    return true;
  }

  async testConnection(
    config: RemoteConnection["config"],
  ): Promise<{ success: boolean; error?: string; log?: string }> {
    // Docker 容器：inspect + 注入校验 + stdio 握手（同一入口按 kind 分派）
    if (config.kind === "docker") {
      const downloadUrl = await this.getAgentDownloadUrl();
      const latestVersionUrl = await this.getAgentLatestVersionUrl();
      return testDockerConnection(config, { downloadUrl, latestVersionUrl });
    }
    // WSL 发行版：探测 + 注入校验 + stdio 握手（已停止的发行版会自动拉起）
    if (config.kind === "wsl") {
      const downloadUrl = await this.getAgentDownloadUrl();
      const latestVersionUrl = await this.getAgentLatestVersionUrl();
      return testWslConnection(config, { downloadUrl, latestVersionUrl });
    }
    try {
      const { Client } = require("ssh2");
      const client = new Client();
      const log: string[] = [];

      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          client.end();
          resolve({ success: false, error: "Connection timeout (15s)", log: log.join("\n") });
        }, 15000);

        log.push(`Connecting to ${config.username}@${config.host}:${config.port || 22}...`);

        client.on("ready", () => {
          clearTimeout(timer);
          log.push("SSH connection established successfully.");
          log.push("Authentication OK.");
          // Run a simple command to verify shell access
          client.exec("echo CONNECTION_OK && uname -a", (err, stream) => {
            if (err) {
              client.end();
              log.push(`Exec failed: ${err.message}`);
              resolve({ success: true, log: log.join("\n") });
              return;
            }
            let output = "";
            stream.on("data", (data: Buffer) => { output += data.toString(); });
            stream.stderr.on("data", (data: Buffer) => { log.push("[stderr] " + data.toString()); });
            stream.on("close", () => {
              client.end();
              log.push(output.trim());
              resolve({ success: true, log: log.join("\n") });
            });
          });
        });

        client.on("error", (err: Error) => {
          clearTimeout(timer);
          log.push(`Error: ${err.message}`);
          resolve({ success: false, error: err.message, log: log.join("\n") });
        });

        client.on("close", () => {
          log.push("Connection closed.");
        });

        const sshConfig: any = {
          host: config.host,
          port: config.port || 22,
          username: config.username || "root",
        };
        if (config.authMethod === "password" && config.password) {
          sshConfig.password = config.password;
        }
        if (config.authMethod === "privateKey" && config.privateKeyPath) {
          sshConfig.privateKey = fs.readFileSync(config.privateKeyPath, "utf-8");
        }
        client.connect(sshConfig);
      });
    } catch (err: any) {
      return { success: false, error: err.message || String(err) };
    }
  }

  /**
   * 读取 agent 二进制下载地址模板(settings 可配置)。
   * 模板支持 {os}/{arch}/{version} 占位符,例如:
   *   https://example.com/releases/guada-agent-{os}-{arch}-v{version}
   * 未配置时返回空字符串,部署走本地缓存(调试阶段手动复制二进制)。
   */
  async getAgentDownloadUrl(): Promise<string> {
    const url = await this.settingsStorage.getSettingValue(
      SETTINGS_GROUP,
      SETTINGS_KEY_AGENT_DOWNLOAD_URL,
      "",
    );
    return typeof url === "string" ? url : "";
  }

  /**
   * 读取 agent 最新版本接口地址(settings 可配置)。
   * 该接口返回 {"version":"x.y.z"};部署时自动检查本地缓存是否落后,
   * 落后则用接口返回的下载地址模板拉取最新版 — 无需升级主程序即可更新 agent。
   * 未配置时使用官方默认地址 https://ai.dingd.cn/plugins/latest.json。
   */
  async getAgentLatestVersionUrl(): Promise<string> {
    const DEFAULT_AGENT_LATEST_URL =
      "https://ai.dingd.cn/plugins/latest.json";
    const url = await this.settingsStorage.getSettingValue(
      SETTINGS_GROUP,
      SETTINGS_KEY_AGENT_LATEST_URL,
      "",
    );
    return typeof url === "string" && url ? url : DEFAULT_AGENT_LATEST_URL;
  }

  /**
   * 部署任务状态(内存中保存,供前端轮询日志 + 取消)
   */
  private readonly deployJobs = new Map<
    string,
    { log: string[]; done: boolean; result?: DeployResult; controller?: AbortController }
  >();

  /**
   * Deploy/verify agent on the remote host — 后台执行,立即返回 jobId,
   * 前端通过 getDeployLog 轮询实时日志,避免部署期间无反馈。
   */
  async deployConnection(
    config: RemoteConnection["config"],
  ): Promise<{ jobId: string }> {
    const jobId = `deploy-${randomUUID()}`;
    const job: { log: string[]; done: boolean; result?: DeployResult; controller?: AbortController } =
      { log: [], done: false };
    const controller = new AbortController();
    job.controller = controller;
    this.deployJobs.set(jobId, job);

    const params = new URLSearchParams();
    if (config.kind === "ssh") {
      if (config.authMethod === "password" && config.password) {
        params.set("password", config.password);
      }
      if (config.authMethod === "privateKey" && config.privateKeyPath) {
        params.set("privateKeyPath", config.privateKeyPath);
      }
    }
    const query = params.toString();

    // 异步执行,不阻塞响应
    void (async () => {
      try {
        const downloadUrl = await this.getAgentDownloadUrl();
        const latestVersionUrl = await this.getAgentLatestVersionUrl();
        const onLog = (line: string) => job.log.push(line);
        let result: DeployResult;
        if (config.kind === "docker") {
          result = await verifyAndDeployDockerAgent(
            config,
            downloadUrl,
            latestVersionUrl,
            onLog,
            controller.signal,
          );
        } else if (config.kind === "wsl") {
          result = await verifyAndDeployWslAgent(
            config,
            downloadUrl,
            latestVersionUrl,
            onLog,
            controller.signal,
          );
        } else {
          result = await verifyAndDeployAgent(
            {
              scheme: "ssh",
              host: config.host,
              port: config.port || 22,
              username: config.username || "root",
              password: config.password,
              path: config.path || "/",
              query: query ? Object.fromEntries(params) : undefined,
            },
            downloadUrl,
            latestVersionUrl,
            onLog,
            controller.signal,
          );
        }
        job.result = result;
        job.done = true;
      } catch (err: any) {
        // 多行错误(可能含 agent 原始输出)按行展开,前端部署日志逐行渲染更易读
        const lines = String(err?.message || err).split("\n");
        job.log.push(`Deployment failed: ${lines[0]}`);
        for (const line of lines.slice(1)) job.log.push(`  | ${line}`);
        job.result = { success: false, installed: false, version: "", log: job.log };
        job.done = true;
      }
    })();

    return { jobId };
  }

  /** 查询部署任务日志(前端轮询) */
  async getDeployLog(
    jobId: string,
  ): Promise<{ log: string[]; done: boolean; result?: DeployResult } | null> {
    const job = this.deployJobs.get(jobId);
    if (!job) return null;
    return { log: job.log, done: job.done, result: job.result };
  }

  /** 取消部署任务(窗口关闭/组件卸载时调用,立即中止下载/上传/SSH) */
  async cancelDeploy(jobId: string): Promise<{ cancelled: boolean }> {
    const job = this.deployJobs.get(jobId);
    if (!job || job.done) return { cancelled: false };
    job.controller?.abort();
    job.log.push("Deployment cancelled by client");
    job.result = { success: false, installed: false, version: "", log: job.log };
    job.done = true;
    return { cancelled: true };
  }

  /**
   * Browse remote directories via SSH — 返回被浏览的路径、该路径是否存在目录、以及目录项。
   * Used by the frontend directory picker.
   *
   * dirPath 为空时由远端解析为 $HOME(前端不需要硬编码 /home/<user>,root 与 macOS 也正确)。
   */
  async browsePath(
    config: RemoteConnection["config"],
    dirPath: string,
  ): Promise<RemoteBrowseResult> {
    // Docker 容器：复用同一 POSIX browse 命令，经 docker exec 在容器内执行
    if (config.kind === "docker") {
      return browseDockerPath(config, buildBrowseCommand, parseBrowseOutput, dirPath);
    }
    // WSL 发行版：同一 POSIX browse 命令，经 wsl.exe --exec sh -c 在发行版内执行
    if (config.kind === "wsl") {
      return browseWslPath(config, buildBrowseCommand, parseBrowseOutput, dirPath);
    }
    const { Client } = require("ssh2");
    const client = new Client();

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        client.end();
        reject(new Error("Connection timeout (15s)"));
      }, 15000);

      client.on("ready", () => {
        clearTimeout(timer);
        const cmd = buildBrowseCommand(dirPath);
        client.exec(cmd, (err, stream) => {
          if (err) {
            client.end();
            reject(err);
            return;
          }
          let output = "";
          stream.on("data", (data: Buffer) => { output += data.toString(); });
          stream.stderr.on("data", (data: Buffer) => { /* ignore stderr */ });
          stream.on("close", () => {
            client.end();
            resolve(parseBrowseOutput(output));
          });
        });
      });

      client.on("error", (err: Error) => {
        clearTimeout(timer);
        reject(err);
      });

      const sshConfig: any = {
        host: config.host,
        port: config.port || 22,
        username: config.username || "root",
      };
      if (config.authMethod === "password" && config.password) {
        sshConfig.password = config.password;
      }
      if (config.authMethod === "privateKey" && config.privateKeyPath) {
        sshConfig.privateKey = fs.readFileSync(config.privateKeyPath, "utf-8");
      }
      client.connect(sshConfig);
    });
  }

  /** 列出运行中的 Docker 容器（连接向导的容器选择器用） */
  async listContainers(
    dockerHost?: string,
  ): Promise<{ name: string; image: string; status: string }[]> {
    return listRunningDockerContainers(dockerHost ? { dockerHost } : {});
  }

  /**
   * 列出已安装的 WSL 发行版（连接向导的发行版选择器用）。
   * 非 Windows 宿主 / 未安装 WSL 时返回 `available:false` + reason（不抛错，供 UI 隐藏入口并提示）。
   */
  async listWslDistros(): Promise<{
    available: boolean;
    reason?: string;
    distros: { name: string; state: string; version: number; isDefault: boolean }[];
  }> {
    return listInstalledWslDistros();
  }

  private async save(connections: RemoteConnection[]): Promise<void> {
    // 保存前加密密码(encryptSecret 对已是密文的值幂等:仅加密明文/旧数据)
    const encrypted = connections.map((c) => {
      if (c.config.kind === "ssh" && c.config.password) {
        return { ...c, config: { ...c.config, password: encryptSecret(c.config.password) } };
      }
      return c;
    });
    await this.settingsStorage.updateSettings(SETTINGS_GROUP, {
      [SETTINGS_KEY]: encrypted,
    });
  }
}

export interface RemoteDirEntry {
  name: string;
  isDirectory: boolean;
  size: number;
}

export interface RemoteBrowseResult {
  /** 实际浏览的目录(空路径由远端解析为主目录后回传) */
  path: string;
  /** 该路径是否为存在的目录 */
  exists: boolean;
  entries: RemoteDirEntry[];
}

/** browse 命令的分段标记:与文件列表同行输出,解析时先摘出再处理其余行 */
const BROWSE_PATH_PREFIX = "GUADA_PATH:";
const BROWSE_EXISTS_MARK = "GUADA_EXISTS";
const BROWSE_MISSING_MARK = "GUADA_MISSING";

/**
 * 构造 browse 命令:一次 SSH exec 同时得到「解析后的路径 / 是否存在 / 目录项」。
 * 路径用单引号包裹(内嵌单引号转义),避免远端 shell 展开路径里的 $ 与反引号。
 * 未指定路径时按 $HOME → 登录目录 → / 回退:部分 NAS 账号的 $HOME 指向不存在的目录,
 * 直接拿它当起点只会得到「目录不存在」而无法选择工作目录。
 * 注意:不要用 --time-style(GNU 专属),macOS BSD ls 不支持会导致命令失败;
 * BSD/GNU 的 -l 输出中 size 始终是 $5、文件名始终是 $NF,兼容两者。
 */
export function buildBrowseCommand(dirPath: string): string {
  const quoted = `'${(dirPath || "").replace(/'/g, `'\\''`)}'`;
  return (
    `d=${quoted}; ` +
    `if [ -z "$d" ]; then d="$HOME"; [ -d "$d" ] || d="$PWD"; [ -d "$d" ] || d=/; fi; ` +
    `echo "${BROWSE_PATH_PREFIX}$d"; ` +
    `if [ -d "$d" ]; then echo ${BROWSE_EXISTS_MARK}; ` +
    `ls -la "$d" 2>/dev/null | awk 'NR>1 {print $NF "/" ($1 ~ /^d/ ? "1" : "0") "/" $5}'; ` +
    `else echo ${BROWSE_MISSING_MARK}; fi`
  );
}

/**
 * 解析 browse 命令输出。条目行格式 name/isDir/size;标记行单独摘出,
 * 因此目录内存在同名文件(如 GUADA_EXISTS/0/12)也不会被误判。
 */
export function parseBrowseOutput(raw: string): RemoteBrowseResult {
  let path = "";
  let exists = false;
  const entries: RemoteDirEntry[] = [];
  for (const line of raw.split("\n")) {
    if (!line) continue;
    if (line.startsWith(BROWSE_PATH_PREFIX)) {
      path = line.slice(BROWSE_PATH_PREFIX.length);
      continue;
    }
    if (line === BROWSE_EXISTS_MARK) {
      exists = true;
      continue;
    }
    if (line === BROWSE_MISSING_MARK) {
      exists = false;
      continue;
    }
    const parts = line.split("/");
    if (parts.length < 3) continue;
    const name = parts.slice(0, -2).join("/");
    const isDir = parts[parts.length - 2] === "1";
    const size = parseInt(parts[parts.length - 1], 10) || 0;
    if (name === "." || name === "..") continue;
    entries.push({ name, isDirectory: isDir, size });
  }
  // Sort: directories first, then alphabetically
  entries.sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return { path, exists, entries };
}
