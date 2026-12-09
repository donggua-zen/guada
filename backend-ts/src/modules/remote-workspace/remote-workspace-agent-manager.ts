/**
 * RemoteAgentManager — maps connection names to RemoteAgentProvider instances.
 *
 * Resolves connection config from RemoteSshService (DB/settings storage),
 * deploys/connects the Go agent via SSH, and caches active connections.
 */

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { Injectable, Logger, OnModuleDestroy, OnApplicationShutdown, Optional } from "@nestjs/common";
import * as iconv from "iconv-lite";
import { connectDockerAgent } from "./docker-agent-connect";
import { connectSshAgent } from "./ssh-agent-connect";
import { connectWslAgent } from "./wsl-agent-connect";
import { RpcClient, isUnknownMethodError, isTransportError } from "./rpc";
import { RemoteWorkspaceService, RemoteConnection } from "./remote-workspace.service";
import { StreamingSanitizer } from "../shell/stream-sanitizer";
import { EventBusService } from "../../common/events/event-bus.service";
import {
  RemoteLimitError,
  fileLimitError,
  formatBytes,
  getRemoteFileMaxBytes,
  getRemoteTransferMaxBytes,
  transferLimitError,
} from "./remote-limits";
import type { FileStat, DirEntry } from "../../common/workspace/workspace-provider.interface";

/** 远端 sudo 密码询问回调：返回密码，null = 用户拒绝/无人可应答 */
type AskpassHandler = (prompt: string) => Promise<string | null>;

interface CachedAgent {
  rpc: RpcClient;
  /** 远端 agent 版本（用于远程 Job 能力判定/诊断） */
  version: string;
  /** 传输是否仍可用（SSH: ws OPEN；Docker: stdio 子进程存活） */
  isOpen: () => boolean;
  /** 释放底层资源（关闭 ws/ssh 连接或结束 stdio 子进程）；不触碰目标容器/远端 */
  dispose: () => void;
  busy: boolean;
  /** 最近一次被使用的时间戳(ms),用于空闲回收判断 */
  lastActive: number;
  /**
   * 进行中的远程 execute → askpass 回调（key = agent 侧 execute requestId）。
   *
   * agent 的 SUDO_ASKPASS 助手只带 execId（不感知后端会话），由本表把请求
   * 路由回发起该次 execute 的工具调用；未命中时一律拒绝（fail-closed）。
   */
  askpassHandlers: Map<string, AskpassHandler>;
}

/** 后台命令可能在 execute 响应之后才触发 sudo：保留回调的兜底时长 */
const ASKPASS_BACKGROUND_TTL_MS = 30 * 60 * 1000;

/** 分块传输块大小(与 agent 端 chunkSize 一致):1MB,内存恒定 */
const CHUNK_SIZE = 1024 * 1024;

@Injectable()
export class RemoteAgentManager
  implements OnModuleDestroy, OnApplicationShutdown
{
  private cache = new Map<string, CachedAgent>();

  /** 空闲回收阈值:连接超过该时长未被使用则主动关闭(默认 2 小时) */
  private static readonly IDLE_TIMEOUT_MS = 2 * 60 * 60 * 1000;
  /** 空闲扫描间隔(1 分钟) */
  private static readonly SCAN_INTERVAL_MS = 60 * 1000;
  private scanTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly service: RemoteWorkspaceService,
    @Optional() private readonly eventBus?: EventBusService,
  ) {
    // 启动空闲回收定时器:周期扫描缓存,关闭并清理长期未使用的连接
    this.scanTimer = setInterval(() => {
      this.reapIdleConnections();
    }, RemoteAgentManager.SCAN_INTERVAL_MS);
    this.scanTimer.unref?.();
  }

  /** 扫描并回收空闲超时的连接(关闭 ws/ssh 或 stdio 子进程并从缓存移除) */
  private reapIdleConnections(): void {
    const now = Date.now();
    for (const [name, cached] of this.cache) {
      if (now - cached.lastActive >= RemoteAgentManager.IDLE_TIMEOUT_MS) {
        this.logger.log(
          `Recycling idle agent connection '${name}' (idle > 2h)`,
        );
        try {
          cached.dispose();
        } catch {}
        this.cache.delete(name);
      }
    }
  }

  /**
   * 收割某会话所有远程连接上已完成的后台进程输出（turn.stopping 续跑钩子用）。
   * 只触达活跃连接；单连接失败不阻塞其他连接。
   * 返回原始 outputB64（未解码），由调用方（WorkspaceToolRouter）按进程登记的
   * encoding 逐行解码。
   */
  async drainSessionProcesses(
    sessionId: string,
  ): Promise<
    { connectionName: string; processId: string; status: string; exitCode: number | null; outputB64: string; truncated: boolean; logFile: string }[]
  > {
    const prefix = `${sessionId}::`;
    const out: {
      connectionName: string;
      processId: string;
      status: string;
      exitCode: number | null;
      outputB64: string;
      truncated: boolean;
      logFile: string;
    }[] = [];
    for (const [key, cached] of this.cache) {
      if (!key.startsWith(prefix)) continue;
      if (!cached.isOpen()) continue;
      const connectionName = key.slice(prefix.length);
      try {
        const rows = (await cached.rpc.call("drainCompleted", {
          outputBase64: true,
        })) || [];
        for (const r of rows) {
          out.push({
            connectionName,
            processId: r.processId,
            status: r.status,
            exitCode: r.exitCode,
            outputB64: r.outputB64 || "",
            truncated: !!r.truncated,
            logFile: r.logFile || "",
          });
        }
      } catch (err: any) {
        this.logger.warn(
          `drainCompleted failed for '${connectionName}' (session ${sessionId}): ${err?.message || err}`,
        );
      }
    }
    return out;
  }

  /**
   * Nest 的 onModuleDestroy 早于 onApplicationShutdown；远端 killAllProcesses
   * 必须在连接仍打开时执行，所以收尾放在这里，onApplicationShutdown 只兜底 dispose。
   */
  async onModuleDestroy(): Promise<void> {
    await this.reapRemoteJobs();
    this.dispose();
  }

  onApplicationShutdown(): void {
    this.dispose();
  }

  /**
   * 尽力终止远端已跟踪的后台进程，避免 app 退出后远端孤儿。
   * GUADA_KEEP_REMOTE_JOBS_ON_EXIT=1 时保留远端任务。
   */
  private async reapRemoteJobs(): Promise<void> {
    if (process.env.GUADA_KEEP_REMOTE_JOBS_ON_EXIT === "1") return;
    await Promise.all(
      [...this.cache.values()].map(async (cached) => {
        if (!cached.isOpen()) return;
        try {
          await cached.rpc.call(
            "killAllProcesses",
            {},
            undefined,
            1_000,
          );
        } catch (error: any) {
          this.logger.warn(
            `killAllProcesses on shutdown failed: ${error?.message || error}`,
          );
        }
      }),
    );
  }

  /** 停止空闲扫描并关闭所有缓存连接 */
  dispose(): void {
    this.disposed = true;
    if (this.scanTimer) {
      clearInterval(this.scanTimer);
      this.scanTimer = null;
    }
    for (const [name, cached] of this.cache) {
      try {
        cached.dispose();
      } catch {}
    }
    this.cache.clear();
    this.creating.clear();
    this.logger.log("RemoteAgentManager disposed: all cached connections closed");
  }

  private readonly logger = new Logger(RemoteAgentManager.name);
  /**
   * 同一 cacheKey 的在建连接（single-flight）。
   *
   * 没有它时，并发两个 getAgent 都会 cache miss 并各自 deployAndConnect，
   * 后写入的 cache 覆盖先前的连接，先前的 agent 就此失联（既不参与
   * idle 回收，也不参与 shutdown killAllProcesses），形成进程/连接泄漏。
   */
  private readonly creating = new Map<string, Promise<CachedAgent>>();
  /** dispose 后不再把迟到的连接写回缓存 */
  private disposed = false;

  /**
   * Get or create an agent connection for the given session + connection name.
   * 会话级隔离:每个 sessionId+连接名 独立缓存/独立进程,互不复用。
   * Only connections bound to the given session (via attachments['ssh-connection'])
   * are considered available. Connection is identified by name only (not ID).
   */
  async getAgent(
    connectionName: string,
    sessionId: string,
    sessionAttachments?: Record<string, string[]>,
  ): Promise<RemoteAgent> {
    const cacheKey = `${sessionId}::${connectionName}`;
    // Find connection config from session attachments
    const connectionIds: string[] = sessionAttachments?.["ssh-connection"] || [];
    if (connectionIds.length === 0) {
      throw new Error(
        "No remote or container connections bound to this session. Add one in the workspace picker first.",
      );
    }

    // Load all connections from service
    const allConnections = await this.service.getConnections();
    // Match by name only
    const conn = allConnections.find((c) => c.name === connectionName);
    if (!conn) {
      // List available connection names for the error message
      const available = allConnections
        .filter((c) => connectionIds.includes(c.id))
        .map((c) => c.name);
      throw new Error(
        `Connection '${connectionName}' not found. Available: ${available.join(", ") || "none"}`,
      );
    }

    // Verify this connection is bound to the session
    if (!connectionIds.includes(conn.id)) {
      // 用户已取消勾选该连接:关闭并清理该会话的缓存,防止任何残留路径继续访问
      const stale = this.cache.get(cacheKey);
      if (stale) {
        this.cache.delete(cacheKey);
        try {
          stale.dispose();
        } catch {}
      }
      throw new Error(
        `Connection '${connectionName}' is not bound to this session. ` +
          `Please re-select it in the connection picker if you want to use it.`,
      );
    }

    // Check cache
    const cached = this.cache.get(cacheKey);
    // 缓存命中但底层传输已断开(ws 关闭 / stdio 子进程退出) → 视为失效,清理并重建
    if (cached && !cached.busy) {
      if (!cached.isOpen()) {
        this.logger.warn(
          `Agent connection '${cacheKey}' transport closed, reconnecting...`,
        );
        try {
          cached.dispose();
        } catch {}
        this.cache.delete(cacheKey);
      } else {
        cached.lastActive = Date.now();
        return new RemoteAgent(cached.rpc, conn.config, cached.version, cached.askpassHandlers);
      }
    }

    // Deploy + connect（同一 cacheKey 只允许一个在建连接：并发调用共享同一个
    // pending，避免各建一条连接后互相覆盖缓存造成泄漏）
    const inflight = this.creating.get(cacheKey);
    if (inflight) {
      const shared = await inflight;
      return new RemoteAgent(
        shared.rpc,
        conn.config,
        shared.version,
        shared.askpassHandlers,
      );
    }

    const pending = this.connectAndPublish(
      conn,
      cacheKey,
      sessionId,
      connectionName,
    );
    this.creating.set(cacheKey, pending);
    try {
      const created = await pending;
      return new RemoteAgent(
        created.rpc,
        conn.config,
        created.version,
        created.askpassHandlers,
      );
    } finally {
      // 只清理自己那条：失败后允许下次重试，成功时也已无意义
      if (this.creating.get(cacheKey) === pending) {
        this.creating.delete(cacheKey);
      }
    }
  }

  /** 建立连接、安装推送回调并写入缓存（single-flight 的唯一执行体）。 */
  private async connectAndPublish(
    conn: any,
    cacheKey: string,
    sessionId: string,
    connectionName: string,
  ): Promise<CachedAgent> {
    const connInfo = await this.deployAndConnect(conn);
    const cached: CachedAgent = {
      rpc: connInfo.rpc,
      version: connInfo.version || "",
      isOpen: connInfo.isOpen,
      dispose: connInfo.dispose,
      busy: false,
      lastActive: Date.now(),
      askpassHandlers: new Map(),
    };

    // manager 已 dispose：迟到连接不能复活缓存，直接释放
    if (this.disposed) {
      try {
        cached.dispose();
      } catch {}
      throw new Error(
        `Agent connection '${cacheKey}' was disposed while connecting`,
      );
    }

    this.cache.set(cacheKey, cached);
    // 后台进程完成推送：按 jobId 映射回 WorkspaceToolRouter 的 JobRegistry。
    connInfo.rpc.onPush("process_done", (data) => {
      this.eventBus?.emit("remote.process.done", {
        sessionId,
        connectionName,
        ...(data && typeof data === "object" ? data : {}),
      });
    });
    // sudo 密码 askpass：按 execId 路由回发起该次 execute 的工具调用。
    // 密码只经 RPC 应答回 agent，绝不落日志/事件总线。
    connInfo.rpc.onPush("askpass", (data) => {
      void this.dispatchAskpass(connInfo.rpc, cached.askpassHandlers, data);
    });
    // 断线时自动清理该缓存,使下次调用走重建路径(自动恢复)
    connInfo.rpc.onDisconnect(() => {
      if (this.cache.get(cacheKey) === cached) {
        this.logger.warn(
          `Agent connection '${cacheKey}' disconnected, removing from cache`,
        );
        this.cache.delete(cacheKey);
      }
      this.eventBus?.emit("remote.process.disconnected", {
        sessionId,
        connectionName,
      });
    });
    return cached;
  }

  /**
   * 处理 agent 的 askpass push：按 execId 找到本次 execute 的回调。
   *
   * - 有回调 → 等用户输入（无超时，与审批一致）→ RPC `askpassRespond` 回传密码；
   * - 无回调/回调抛错/返回 null → 一律拒绝（fail-closed，命令侧 sudo 立即失败）；
   * - 全程不打印密码。
   */
  private async dispatchAskpass(
    rpc: RpcClient,
    handlers: Map<string, AskpassHandler>,
    data: any,
  ): Promise<void> {
    const requestId = typeof data?.requestId === "string" ? data.requestId : "";
    if (!requestId) return;
    const execId = typeof data?.execId === "string" ? data.execId : "";
    const prompt = typeof data?.prompt === "string" ? data.prompt : "";

    const respond = async (password: string | null, error?: string) => {
      try {
        await rpc.call(
          "askpassRespond",
          password
            ? { requestId, password }
            : {
                requestId,
                denied: true,
                error:
                  error ||
                  "sudo password prompt unavailable (no interactive UI attached, or the user denied it)",
              },
          undefined,
          15_000,
        );
      } catch (e: any) {
        // 密码已在参数里：只记录错误消息，绝不打印参数
        this.logger.warn(`askpassRespond failed (request ${requestId}): ${e?.message ?? e}`);
      }
    };

    const handler = execId ? handlers.get(execId) : undefined;
    if (!handler) {
      await respond(null, "no active command is waiting for a sudo password");
      return;
    }
    try {
      const password = await handler(prompt);
      await respond(password && password.length > 0 ? password : null);
    } catch {
      await respond(null, "sudo password authorization failed");
    }
  }

  /**
   * 按连接类型建立 agent 连接。
   * 返回的 isOpen/dispose 让缓存层（命中判定/空闲回收/解绑清理）与传输实现解耦。
   */
  private async deployAndConnect(conn: RemoteConnection): Promise<{
    rpc: RpcClient;
    isOpen: () => boolean;
    dispose: () => void;
    version: string;
  }> {
    if (conn.config.kind === "docker") return this.connectDocker(conn);
    if (conn.config.kind === "wsl") return this.connectWsl(conn);
    return this.connectSsh(conn);
  }

  /**
   * Docker 容器链路：docker cp 注入 agent → `docker exec -i <c> agent --stdio` 管道连接。
   * 无 SSH、无端口转发、无 token；连接生命周期随 stdio 管道，容器本身绝不停止/删除。
   */
  private async connectDocker(conn: RemoteConnection): Promise<{
    rpc: RpcClient;
    isOpen: () => boolean;
    dispose: () => void;
    version: string;
  }> {
    if (conn.config.kind !== "docker") throw new Error("connectDocker called with non-docker connection");
    const downloadUrl = await this.service.getAgentDownloadUrl();
    const latestVersionUrl = await this.service.getAgentLatestVersionUrl();
    const result = await connectDockerAgent(conn.config, { downloadUrl, latestVersionUrl });
    // RemoteAgent 的 basePath 取 config.path：容器未显式配置时以容器 WorkingDir 生效，
    // 此处回写生效值，保证后端侧相对路径解析与 agent --root 一致
    if (!conn.config.path) conn.config.path = result.rootPath;
    return {
      rpc: result.rpc,
      version: result.version || "",
      isOpen: () => result.transport.isOpen(),
      dispose: () => {
        try {
          result.rpc.close();
        } catch {}
      },
    };
  }

  /**
   * WSL 发行版链路：发行版内注入 agent → `wsl.exe -d <distro> --exec <agent> --stdio` 管道连接。
   * 无 sshd、无端口转发、无 token；已停止的发行版会被自动拉起（wsl.exe 语义），
   * 发行版本身绝不 terminate/shutdown/unregister。
   */
  private async connectWsl(conn: RemoteConnection): Promise<{
    rpc: RpcClient;
    isOpen: () => boolean;
    dispose: () => void;
    version: string;
  }> {
    if (conn.config.kind !== "wsl") throw new Error("connectWsl called with non-wsl connection");
    const downloadUrl = await this.service.getAgentDownloadUrl();
    const latestVersionUrl = await this.service.getAgentLatestVersionUrl();
    const result = await connectWslAgent(conn.config, { downloadUrl, latestVersionUrl });
    // 与 Docker 同构：未显式配置 path 时以发行版默认用户 $HOME 生效，回写保证
    // 后端侧相对路径解析与 agent --root 一致
    if (!conn.config.path) conn.config.path = result.rootPath;
    return {
      rpc: result.rpc,
      version: result.version || "",
      isOpen: () => result.transport.isOpen(),
      dispose: () => {
        try {
          result.rpc.close();
        } catch {}
      },
    };
  }

  /**
   * SSH 链路：供给（按需部署）后按远端 agent 版本选择传输——
   * agent ≥ 0.6.0 走 ssh exec + stdio（无需端口转发），旧版回退端口转发 + WebSocket。
   * 见 ssh-agent-connect.ts。
   */
  private async connectSsh(conn: RemoteConnection): Promise<{
    rpc: RpcClient;
    isOpen: () => boolean;
    dispose: () => void;
    version: string;
  }> {
    if (conn.config.kind !== "ssh") throw new Error("connectSsh called with non-ssh connection");
    const config = conn.config;
    const params = new URLSearchParams();
    if (config.authMethod === "password" && config.password) {
      params.set("password", config.password);
    }
    if (config.authMethod === "privateKey" && config.privateKeyPath) {
      params.set("privateKeyPath", config.privateKeyPath);
    }
    if (config.perm && config.perm !== "workspace") {
      params.set("perm", config.perm);
    }
    const query = params.toString();

    // 从 settings 读取 agent 下载地址模板与最新版本接口(未配置时为空,走本地缓存)
    const downloadUrl = await this.service.getAgentDownloadUrl();
    const latestVersionUrl = await this.service.getAgentLatestVersionUrl();

    const result = await connectSshAgent(
      {
        scheme: "ssh",
        host: config.host,
        port: config.port || 22,
        username: config.username || "root",
        password: config.password,
        path: config.path || "/",
        query: query ? Object.fromEntries(params) : undefined,
      },
      { downloadUrl, latestVersionUrl },
    );

    return {
      rpc: result.rpc,
      version: result.version || "",
      isOpen: result.isOpen,
      dispose: result.dispose,
    };
  }
}

/**
 * 解码 agent 输出：agent >= 0.5.0 在 outputBase64 标志下返回 outputB64（原始字节
 * base64），按 encoding 本地解码——gbk 等非 UTF-8 输出不失真；旧版 agent 忽略该
 * 标志返回纯文本 output，原样透传。
 */
function decodeAgentOutput<T extends Record<string, any>>(
  result: T,
  encoding?: string,
): T & { output: string } {
  if (result && typeof result.outputB64 === "string") {
    const buf = Buffer.from(result.outputB64, "base64");
    const enc = (encoding || "utf-8").toLowerCase();
    let text: string;
    try {
      text = iconv.decode(buf, enc === "utf8" ? "utf-8" : enc);
    } catch {
      text = buf.toString("utf-8");
    }
    const rest = { ...result } as any;
    delete rest.outputB64;
    return { ...rest, output: text };
  }
  return result as T & { output: string };
}

/**
 * RemoteAgent — wraps RPC client, provides high-level methods for tools.
 *
 * 两层方法：
 * - 原语层（*Raw / stat / readdir / ...）：透传 agent RPC，供 AgentWorkspaceProvider
 *   （WorkspaceProvider 实现）与工具远程分支使用；
 * - 工具层（readFile/execute 等带输出加工）：供 legacy remote_* 工具使用。
 */
export class RemoteAgent {
  private readonly logger = new Logger(RemoteAgent.name);

  constructor(
    private rpc: RpcClient,
    private config: any,
    /** 远端 agent 版本（0.7 起支持远程后台 Job；旧连接可能为空） */
    readonly agentVersion = "",
    /** 进行中 execute → askpass 回调表（与连接缓存共享；测试可缺省） */
    private readonly askpassHandlers: Map<string, AskpassHandler> = new Map(),
  ) {}

  /** 连接的工作目录基准（相对路径解析用） */
  get basePath(): string {
    return this.config.path || "/";
  }

  /** 连接类型（ssh / docker / wsl）：供 provider.scheme 与展示层区分目标形态 */
  get connectionKind(): "ssh" | "docker" | "wsl" {
    const kind = this.config?.kind;
    if (kind === "docker") return "docker";
    if (kind === "wsl") return "wsl";
    return "ssh";
  }

  /** 相对路径 → 远端绝对路径（posix 语义；绝对路径原样返回） */
  resolveRemotePath(p: string): string {
    return p.startsWith("/") ? p : path.posix.join(this.basePath, p);
  }

  // ── 原语层 ──

  /**
   * 整文件读写入口闸门：先 stat，超过 REMOTE_FILE_MAX_MB 直接拒绝。
   *
   * read/write/edit 的远端分支仍是「整文件单条 RPC」（readFileRange 分块读尚未
   * 接进工具层），超大文件在 agent 与后端两侧都会放大 3~5 倍，且后端拼接 NDJSON
   * 行会撞 V8 单字符串上限。闸门在入口给出可执行错误，避免把极端输入交给链路去赌。
   *
   * stat 失败（文件不存在 / 旧版 agent）不改变原语自身的错误语义，交给后续调用。
   */
  private async assertWholeFileSize(
    absPath: string,
    action: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const max = getRemoteFileMaxBytes();
    try {
      const r = await this.rpc.call<{
        isFile: boolean;
        isDirectory: boolean;
        size: number;
      }>("stat", { path: absPath }, signal);
      if (r?.isFile && typeof r.size === "number" && r.size > max) {
        throw fileLimitError(r.size, max, action);
      }
    } catch (err) {
      if (err instanceof RemoteLimitError) throw err;
      // stat 不可用：保持原语自身的错误语义（readFile 会给出真实原因）
    }
  }

  /**
   * 读取远端文件原始内容。
   * utf-8 直接文本取回；其他编码按 base64 取回字节后用 iconv 本地解码
   * （agent 原语只产出 utf-8 文本或 base64 字节）。
   */
  async readFileRaw(
    filePath: string,
    encoding?: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const absPath = this.resolveRemotePath(filePath);
    await this.assertWholeFileSize(absPath, "Remote read", signal);
    const enc = (encoding || "utf-8").toLowerCase();
    if (enc === "utf-8" || enc === "utf8") {
      const result = await this.rpc.call<{ data: string | number[] }>(
        "readFile",
        { path: absPath, encoding: "utf-8" },
        signal,
      );
      return typeof result.data === "string"
        ? result.data
        : Buffer.from(result.data as number[]).toString("utf-8");
    }
    const result = await this.rpc.call<{ data: string }>(
      "readFile",
      { path: absPath },
      signal,
    );
    const buf = Buffer.from(result.data, "base64");
    try {
      return iconv.decode(buf, enc);
    } catch {
      return buf.toString("utf-8");
    }
  }

  /**
   * 写入远端文件。utf-8 直接写；其他编码本地编码为字节后走分块上传（二进制安全，
   * agent 的 writeFile 原语只接受 UTF-8 文本）。
   *
   * 两条分支都受 REMOTE_FILE_MAX_MB 约束：write 的入参来自模型，正常远小于阈值；
   * 真正会撞上的是「edit 读整文件 → 改写 → 写整文件」的路径（read 侧已先拦截）。
   */
  async writeFileRaw(
    filePath: string,
    content: string,
    encoding?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const absPath = this.resolveRemotePath(filePath);
    const enc = (encoding || "utf-8").toLowerCase();
    if (enc === "utf-8" || enc === "utf8") {
      const bytes = Buffer.byteLength(content, "utf8");
      const max = getRemoteFileMaxBytes();
      if (bytes > max) throw fileLimitError(bytes, max, "Remote write");
      await this.rpc.call("writeFile", { path: absPath, content }, signal);
      return;
    }
    const bytes = iconv.encode(content, enc);
    const max = getRemoteFileMaxBytes();
    if (bytes.length > max) throw fileLimitError(bytes.length, max, "Remote write");
    await this.uploadBuffer(absPath, bytes, signal);
  }

  /** 分块上传内存字节（1MB/块，内存恒定）；异常时通知远端清理半成品 */
  async uploadBuffer(
    remotePath: string,
    data: Buffer,
    signal?: AbortSignal,
  ): Promise<void> {
    // 本 API 的入参已经是完整 Buffer（调用方内存里已有全量），按整文件上限约束；
    // 真正流式的大文件传输走 upload(localPath)。
    const max = getRemoteFileMaxBytes();
    if (data.length > max) throw fileLimitError(data.length, max, "Remote write");
    const start = await this.rpc.call<{ uploadId: string }>(
      "uploadStart",
      { remotePath, totalBytes: data.length },
      signal,
    );
    try {
      for (let offset = 0; offset < data.length; offset += CHUNK_SIZE) {
        const end = Math.min(offset + CHUNK_SIZE, data.length);
        await this.rpc.call(
          "uploadChunk",
          { uploadId: start.uploadId, data: data.subarray(offset, end).toString("base64") },
          signal,
        );
      }
      await this.rpc.call("uploadEnd", { uploadId: start.uploadId }, signal);
    } catch (e) {
      try {
        await this.rpc.call("uploadAbort", { uploadId: start.uploadId });
      } catch {}
      throw e;
    }
  }

  /** 轮询远端后台进程；agent 端进程不存在时返回 null（对齐本地 poll 语义） */
  async pollRaw(
    processId: string,
    timeoutMs: number,
    signal?: AbortSignal,
    encoding?: string,
  ): Promise<{
    processId: string;
    status: string;
    exitCode: number | null;
    output: string;
    uptimeMs: number;
    waitMs?: number;
    /** 输出超限被截断（完整内容在 logFile） */
    truncated?: boolean;
    logFile?: string;
  } | null> {
    try {
      const result = await this.rpc.call(
        "poll",
        { processId, timeout: timeoutMs, outputBase64: true },
        signal,
        timeoutMs + 10000,
      );
      return decodeAgentOutput(result, encoding);
    } catch (e: any) {
      if (String(e?.message || e).includes("not found")) return null;
      throw e;
    }
  }

  async writeStdinRaw(processId: string, text: string): Promise<void> {
    await this.rpc.call("writeStdin", { processId, input: text });
  }

  async killRaw(processId: string): Promise<{ status: string }> {
    return this.rpc.call("kill", { processId });
  }

  /** 收割远端已完成的后台进程（并从 agent 进程表移除）；encoding 用于 outputB64 解码 */
  async drainCompletedRaw(encoding?: string): Promise<
    {
      processId: string;
      status: string;
      exitCode: number | null;
      output: string;
      uptimeMs: number;
      truncated?: boolean;
      logFile?: string;
    }[]
  > {
    const rows = await this.rpc.call<
      Record<string, any>[] | undefined
    >("drainCompleted", { outputBase64: true });
    return (rows || []).map((r) =>
      decodeAgentOutput(r, encoding),
    ) as {
      processId: string;
      status: string;
      exitCode: number | null;
      output: string;
      uptimeMs: number;
    }[];
  }

  /** 非破坏性读取后台进程日志（offset=-1 表示尾部）；0.7+ agent 提供。 */
  async readProcessRaw(
    processId: string,
    opts: { offset?: number; maxBytes?: number } = {},
    encoding?: string,
  ): Promise<{
    processId: string;
    jobId?: string;
    status: string;
    exitCode: number | null;
    output: string;
    offset: number;
    nextOffset: number;
    size: number;
    truncated: boolean;
    logFile?: string;
    uptimeMs: number;
  }> {
    const result = await this.rpc.call<Record<string, any>>(
      "readProcess",
      {
        processId,
        offset: opts.offset ?? -1,
        maxBytes: opts.maxBytes,
        outputBase64: true,
      },
      undefined,
      30_000,
    );
    return decodeAgentOutput(result, encoding) as any;
  }

  /** 列出 agent 内存中的后台进程（诊断/未来重连）；0.7+。 */
  async listProcessesRaw(): Promise<Record<string, any>[]> {
    const rows = await this.rpc.call<Record<string, any>[] | undefined>(
      "listProcesses",
      {},
    );
    return rows || [];
  }

  /** 终止 agent 当前跟踪的全部后台进程（后端退出收尾）；0.7+。 */
  async killAllProcessesRaw(): Promise<{ killed: number }> {
    return this.rpc.call<{ killed: number }>("killAllProcesses", {});
  }

  /** 读取远端文件字节区间（二进制安全）。主路径 readFileRange RPC；旧版 agent（< 0.5.0）降级 downloadChunk。 */
  async readFileRangeRaw(
    filePath: string,
    offset: number,
    length: number,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    const absPath = this.resolveRemotePath(filePath);
    try {
      const r = await this.rpc.call<{ data: string }>(
        "readFileRange",
        { path: absPath, offset, length },
        signal,
      );
      return Buffer.from(r.data, "base64");
    } catch (e: any) {
      if (!isUnknownMethodError(e)) throw e;
      // 旧版 agent：经 downloadChunk 变通（downloadStart 定位会话后单块读取）
      const start = await this.rpc.call<{ downloadId: string }>(
        "downloadStart",
        { remotePath: absPath },
        signal,
      );
      try {
        const chunk = await this.rpc.call<{ data: string }>(
          "downloadChunk",
          { downloadId: start.downloadId, offset, size: length },
          signal,
        );
        return Buffer.from(chunk.data, "base64");
      } finally {
        try {
          await this.rpc.call("downloadEnd", { downloadId: start.downloadId });
        } catch {}
      }
    }
  }

  /**
   * 原生 glob RPC（agent >= 0.5.0）：服务端模式匹配，返回相对 cwd 的文件清单。
   * 旧版 agent 抛 unknown method，由 AgentWorkspaceProvider 降级到 find|wc 模拟。
   */
  async globRaw(
    pattern: string,
    cwd: string | undefined,
    ignore: string[] | undefined,
    limit: number,
    deep: number | undefined,
    signal?: AbortSignal,
  ): Promise<{ files: { path: string; size: number }[]; hasMore: boolean }> {
    // 唯一 requestId：见 grepRaw（agent 侧取消注册表 + 多连接共享 RPCHandler）
    const requestId = `glob-${crypto.randomUUID()}`;
    const r = await this.rpc.call<{
      files?: { path: string; size: number }[];
      hasMore?: boolean;
    }>(
      "glob",
      {
        pattern,
        cwd: cwd ? this.resolveRemotePath(cwd) : this.basePath,
        ignore: ignore || [],
        limit,
        deep,
      },
      signal,
      undefined,
      requestId,
    );
    return { files: r?.files ?? [], hasMore: !!r?.hasMore };
  }

  async stat(filePath: string, signal?: AbortSignal): Promise<FileStat> {
    const r = await this.rpc.call<{
      isFile: boolean;
      isDirectory: boolean;
      size: number;
      mtime: number;
    }>("stat", { path: this.resolveRemotePath(filePath) }, signal);
    return {
      isFile: r.isFile,
      isDirectory: r.isDirectory,
      size: r.size,
      mtime: new Date(r.mtime),
    };
  }

  async readdir(dirPath: string, signal?: AbortSignal): Promise<DirEntry[]> {
    const rows = await this.rpc.call<
      | { name: string; isDirectory: boolean; size: number; mtime: number }[]
      | undefined
    >("readdir", { path: this.resolveRemotePath(dirPath) }, signal);
    return (rows || []).map((e) => ({
      name: e.name,
      isDirectory: e.isDirectory,
      size: e.size,
      mtime: new Date(e.mtime),
    }));
  }

  async mkdir(
    dirPath: string,
    opts?: { recursive?: boolean },
    signal?: AbortSignal,
  ): Promise<void> {
    await this.rpc.call(
      "mkdir",
      { path: this.resolveRemotePath(dirPath), recursive: !!opts?.recursive },
      signal,
    );
  }

  async unlink(
    targetPath: string,
    opts?: { recursive?: boolean },
    signal?: AbortSignal,
  ): Promise<void> {
    await this.rpc.call(
      "unlink",
      { path: this.resolveRemotePath(targetPath), recursive: !!opts?.recursive },
      signal,
    );
  }

  async rename(
    oldPath: string,
    newPath: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.rpc.call(
      "rename",
      {
        oldPath: this.resolveRemotePath(oldPath),
        newPath: this.resolveRemotePath(newPath),
      },
      signal,
    );
  }

  /**
   * 原始 grep：返回 agent grep RPC 的原始行（`path:line:content`，远端路径形态）。
   * smart-case 与 agent 端一致（全小写 → -i）。
   */
  async grepRaw(
    pattern: string,
    searchPath?: string,
    maxResults = 50,
    ignore?: string[],
    signal?: AbortSignal,
  ): Promise<string[]> {
    const absPath = searchPath
      ? this.resolveRemotePath(searchPath)
      : this.basePath;
    // 唯一 requestId：agent 侧可取消请求注册表按 id 索引，且 WS 的 RPCHandler
    // 由多连接共享；默认 r{N} 在重连后会复用，可能与未清理的取消墓碑/在途请求相撞。
    const requestId = `grep-${crypto.randomUUID()}`;
    const results = await this.rpc.call<string[]>(
      "grep",
      { pattern, path: absPath, maxResults, ignore: ignore || [] },
      signal,
      undefined,
      requestId,
    );
    return results || [];
  }

  /**
   * 原始命令执行（不加工输出）。超时转后台语义由 agent 端保证（60s 默认）；
   * RPC 兜底超时 = 命令超时 + 30s。
   * 抛出的错误分两类（见 rpc.ts isTransportError）：传输类（超时/断线/agent 退出，
   * 命令可能已在远端运行）与 agent 明确拒绝（如工作目录不存在，进程未启动）。
   */
  async executeRaw(
    command: string,
    opts?: {
      timeoutMs?: number;
      signal?: AbortSignal;
      /** true = 显式后台执行（agent 立即返回 processId，输出落日志文件） */
      background?: boolean;
      /** 输出编码（outputB64 原始字节的本地解码目标；缺省 utf-8） */
      encoding?: string;
      /** 远端 sudo 密码询问回调（agent >= 0.8.0；未传 = 不支持） */
      onAskpass?: AskpassHandler;
    },
  ): Promise<{
    kind: string;
    output: string;
    exitCode: number | null;
    uptimeMs: number;
    processId?: string;
    /** 后端生成的稳定作业 id（0.7+ agent 原样回传） */
    jobId?: string;
    logFile?: string;
    /** 输出超限被 head+tail 截断（完整内容在 logFile） */
    truncated?: boolean;
  }> {
    const timeoutMs = opts?.timeoutMs ?? 60000;
    // uuid 后缀：同一毫秒内并发多次 execute 也不会撞 reqId（它同时是远端日志名
    // 与 askpass 的 execId，必须唯一）
    const reqId = `exec-${Date.now()}-${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const askpassHandler = opts?.onAskpass;
    if (askpassHandler) this.askpassHandlers.set(reqId, askpassHandler);
    // 后台命令可能在 execute 响应之后才触发 sudo → 保留回调一段时间
    let keepHandler = false;
    try {
      const result = await this.rpc.call(
        "execute",
        {
          command,
          cwd: this.basePath,
          timeout: timeoutMs,
          background: opts?.background === true,
          // agent >= 0.5.0 返回 outputB64 原始字节；旧版忽略此标志返回纯文本 output
          outputBase64: true,
        },
        opts?.signal,
        timeoutMs + 30000,
        reqId,
      );
      const decoded = decodeAgentOutput(result, opts?.encoding);
      keepHandler = askpassHandler !== undefined && decoded.kind === "backgrounded";
      return decoded;
    } catch (e: any) {
      if (e?.name === "AbortError") throw e;
      // 不在此处给错误"化妆":传输类失败(超时/断连)由 rpc.ts 打 transport 标记,
      // agent 明确拒绝(如 invalid_cwd)则不带标记 —— 由调用方按 isTransportError 分流,
      // 避免把"命令根本没启动"说成"未按时返回、去读日志"。
      throw e;
    } finally {
      if (askpassHandler) {
        if (keepHandler) {
          const timer = setTimeout(
            () => this.askpassHandlers.delete(reqId),
            ASKPASS_BACKGROUND_TTL_MS,
          );
          timer.unref?.();
        } else {
          this.askpassHandlers.delete(reqId);
        }
      }
    }
  }

  // ── 工具层（legacy remote_* 工具）──

  private sanitizeOutput(text: string): string {
    if (!text) return "";
    const s = new StreamingSanitizer();
    return s.feed(text) + s.flush();
  }

  /**
   * 清洗命令输出:复用 shell 插件的 StreamingSanitizer,
   * 擦除 ANSI 转义、归一化 \r\r\n/\r\n、折叠 \r 进度条帧(每行保留最后 \r 后内容)
   */

  async readFile(filePath: string, offset = 0, limit = 200, signal?: AbortSignal): Promise<string> {
    const content = await this.readFileRaw(filePath, "utf-8", signal);
    const lines = content.split("\n");
    const start = Math.min(offset, lines.length);
    const end = Math.min(start + limit, lines.length);
    const selected = lines.slice(start, end);
    const padWidth = String(end).length;
    const formatted = selected.map(
      (line, i) => `${String(start + i + 1).padStart(padWidth, " ")}\t${line}`,
    );
    let result2 = formatted.join("\n");
    if (end < lines.length) {
      result2 += `\n(${lines.length - end} more lines remain. To continue: offset=${end}, limit=${limit})`;
    }
    return result2;
  }

  async writeFile(filePath: string, content: string, signal?: AbortSignal): Promise<void> {
    const absPath = filePath.startsWith("/")
      ? filePath
      : path.posix.join(this.basePath, filePath);
    const bytes = Buffer.byteLength(content, "utf8");
    const max = getRemoteFileMaxBytes();
    if (bytes > max) throw fileLimitError(bytes, max, "Remote write");
    await this.rpc.call("writeFile", { path: absPath, content }, signal);
  }

  async replaceInFile(
    filePath: string,
    oldText: string,
    newText: string,
    signal?: AbortSignal,
  ): Promise<{ matched: boolean; count: number }> {
    const absPath = filePath.startsWith("/")
      ? filePath
      : path.posix.join(this.basePath, filePath);
    return this.rpc.call("replaceInFile", {
      path: absPath,
      oldText,
      newText,
    }, signal);
  }

  async grep(pattern: string, searchPath?: string, maxResults = 50, signal?: AbortSignal): Promise<string> {
    const absPath = searchPath
      ? searchPath.startsWith("/")
        ? searchPath
        : path.posix.join(this.basePath, searchPath)
      : this.basePath;
    const results = await this.rpc.call<string[]>("grep", {
      pattern,
      path: absPath,
      maxResults,
    }, signal);
    if (results.length === 0) return "No matches found.";
    return results.join("\n");
  }

  async execute(command: string, signal?: AbortSignal): Promise<string> {
    // 失败分流(见 rpc.ts isTransportError):
    // - 传输类(超时/断线/agent 退出):命令可能已在远端运行,输出落在 agent 日志目录;
    // - agent 明确拒绝(如工作目录不存在):进程未启动,日志必然为空,直接把原因说清楚。
    let result: {
      kind: string;
      output: string;
      exitCode: number | null;
      uptimeMs: number;
      logFile?: string;
    };
    try {
      result = await this.executeRaw(command, { timeoutMs: 60000, signal });
    } catch (e: any) {
      // abort:原样抛出(由上层处理)
      if (e?.name === "AbortError") throw e;
      if (!isTransportError(e)) {
        return `[Remote command failed: ${e?.message || e}]`;
      }
      return (
        `[Command did not return in time (${e?.message || e}). ` +
        `It may still be running in the background on the remote server. ` +
        `Its output (if any) is written to the agent's log directory (guada-logs under the remote temp dir) — ` +
        `inspect it with remote_bash ('ls -la "$TMPDIR"/guada-logs' or 'tail -f').]`
      );
    }

    if (result.kind === "completed") {
      const parts: string[] = [];
      if (result.output) parts.push(`Output:\n---\n${this.sanitizeOutput(result.output)}\n---`);
      parts.push(`[exit code: ${result.exitCode}, uptime: ${Math.round(result.uptimeMs / 1000)}s]`);
      return parts.join("\n\n");
    }
    // 超时转后台 / background:进程仍在远端运行,输出写入远端日志文件,
    // 不阻塞后续命令;AI 用 remote_read 读日志文件监控进度
    const parts: string[] = [];
    if (result.output) parts.push(`Partial output:\n---\n${this.sanitizeOutput(result.output)}\n---`);
    if (result.logFile) {
      parts.push(
        `[Command is still running in the background on the remote server. Output is being written to log file: ${result.logFile}. ` +
          `Use remote_read (file_path: "${result.logFile}") or remote_bash ('tail -f ${result.logFile}') to read the log. ` +
          `Other commands are not blocked and can be executed normally.]`,
      );
    } else {
      parts.push(
        `[Command is still running in the background on the remote server. Use remote_bash to run 'ps -ef' or 'tail -f' to check progress.]`,
      );
    }
    return parts.join("\n\n");
  }

  /**
   * 给传输中断错误补上进度（已传/总量），并保留原错误码与 transport 标记。
   * 大文件断链的现场往往只剩一行工具错误：带进度才能区分"刚开始就断"与
   * "传到最后几 MB 才断"（前者查连接，后者查目标端内存/磁盘/超时）。
   */
  private withTransferProgress(
    err: any,
    action: "upload" | "download",
    done: number,
    total: number,
  ): Error {
    const base = err?.message || String(err);
    const message = `${base} [remote_transfer ${action} interrupted after ${formatBytes(done)} of ${formatBytes(total)}]`;
    this.logger.warn(message);
    const wrapped = new Error(message);
    // 保留调用方依赖的语义：AbortError 名称、错误码、传输类标记
    if (err?.name && err.name !== "Error") wrapped.name = err.name;
    if (err?.code) (wrapped as any).code = err.code;
    if (err?.transport === true) (wrapped as any).transport = true;
    return wrapped;
  }

  async upload(
    localPath: string,
    remotePath: string,
    signal?: AbortSignal,
    onProgress?: (transferred: number, total: number) => void,
  ): Promise<string> {
    const absRemote = remotePath.startsWith("/")
      ? remotePath
      : path.posix.join(this.basePath, remotePath);
    // 分块上传:本地文件分块读(1MB),逐块发送,内存恒定,避免大文件 OOM
    const handle = await fs.promises.open(localPath, "r");
    try {
      const stat = await handle.stat();
      // 大小闸门：分块本身内存恒定，但大文件传输耗时长、断链概率高；入口先给
      // 可执行拒绝，避免用户把几十 GB 的输入交给链路去赌（env 可调）。
      const maxBytes = getRemoteTransferMaxBytes();
      if (stat.size > maxBytes) {
        throw transferLimitError(stat.size, maxBytes, "remote_transfer upload");
      }
      this.logger.log(
        `remote_transfer upload: ${formatBytes(stat.size)} ${localPath} → ${absRemote}`,
      );
      const start = await this.rpc.call<{ uploadId: string }>(
        "uploadStart",
        { remotePath: absRemote, totalBytes: stat.size },
        signal,
      );
      const uploadId = start.uploadId;
      const buf = Buffer.alloc(CHUNK_SIZE);
      let position = 0;
      try {
        while (position < stat.size) {
          const { bytesRead } = await handle.read(buf, 0, CHUNK_SIZE, position);
          if (bytesRead <= 0) break;
          const chunk = buf.subarray(0, bytesRead);
          await this.rpc.call(
            "uploadChunk",
            { uploadId, data: chunk.toString("base64") },
            signal,
          );
          position += bytesRead;
          onProgress?.(position, stat.size);
        }
        const end = await this.rpc.call<{ bytes: number }>("uploadEnd", { uploadId }, signal);
        return `Uploaded: ${localPath} → ${absRemote} (${end.bytes} bytes)`;
      } catch (e) {
        // 异常/中止:通知远端清理半成品
        try {
          await this.rpc.call("uploadAbort", { uploadId });
        } catch {}
        throw this.withTransferProgress(e, "upload", position, stat.size);
      }
    } finally {
      await handle.close();
    }
  }

  async download(
    remotePath: string,
    localPath: string,
    signal?: AbortSignal,
    onProgress?: (transferred: number, total?: number) => void,
  ): Promise<string> {
    const absRemote = remotePath.startsWith("/")
      ? remotePath
      : path.posix.join(this.basePath, remotePath);
    // 分块下载:逐块拉取并写入本地文件(1MB),内存恒定,避免大文件 OOM
    const start = await this.rpc.call<{ downloadId: string; totalBytes: number }>(
      "downloadStart",
      { remotePath: absRemote },
      signal,
    );
    const downloadId = start.downloadId;
    // 大小闸门在打开本地文件之前：超限时先释放远端下载会话，避免句柄/半成品残留
    const maxBytes = getRemoteTransferMaxBytes();
    if (typeof start.totalBytes === "number" && start.totalBytes > maxBytes) {
      try {
        await this.rpc.call("downloadEnd", { downloadId });
      } catch {}
      throw transferLimitError(start.totalBytes, maxBytes, "remote_transfer download");
    }
    this.logger.log(
      `remote_transfer download: ${formatBytes(start.totalBytes)} ${absRemote} → ${localPath}`,
    );
    await fs.promises.mkdir(path.dirname(localPath), { recursive: true });
    const handle = await fs.promises.open(localPath, "w");
    let offset = 0;
    let received = 0;
    try {
      while (true) {
        const chunk = await this.rpc.call<{ data: string; isLast: string }>(
          "downloadChunk",
          { downloadId, offset, size: CHUNK_SIZE },
          signal,
        );
        const buf = Buffer.from(chunk.data, "base64");
        if (buf.length === 0) break;
        await handle.write(buf, 0, buf.length, received);
        received += buf.length;
        offset += buf.length;
        onProgress?.(received, start.totalBytes);
        if (chunk.isLast === "true") break;
      }
      await this.rpc.call("downloadEnd", { downloadId }, signal);
      return `Downloaded: ${absRemote} → ${localPath} (${received} bytes)`;
    } catch (e) {
      // 异常/中止:通知远端释放会话
      try {
        await this.rpc.call("downloadEnd", { downloadId });
      } catch {}
      throw this.withTransferProgress(e, "download", received, start.totalBytes);
    } finally {
      await handle.close();
    }
  }
}