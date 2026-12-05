import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from "@nestjs/common";
import { HttpAdapterHost } from "@nestjs/core";
import { WebSocket, WebSocketServer } from "ws";
import { AuthenticatorService } from "../auth/authenticator.service";
import { SessionEventsService, type EventConnection } from "./session-events.service";
import { SessionReplayService } from "./session-replay.service";
import { SessionService } from "./session.service";
import { SidebarStateService } from "./sidebar-state.service";
import { WorkspaceService } from "../../common/services/workspace.service";
import {
  WorkspaceWatcherService,
  normalizeWatchScope,
  type FileChangeEvent,
} from "../../common/services/workspace-watcher.service";
import {
  WS_EVENTS_PATH,
  WS_EVENTS_PROTOCOL,
  type WsClientMessage,
  type WsServerMessage,
} from "./ws-events.types";
import {
  allowedOriginsFromEnv,
  firstHeader,
  isOriginAllowed,
  originFromHost,
  requestSchemeForHeaders,
} from "../../common/utils/origin.util";

/** 服务端 ping 间隔；连续两个周期没有 pong 即判定半开并断开 */
const WS_HEARTBEAT_INTERVAL_MS = 30_000;

/**
 * permessage-deflate 的 zlib 等级。
 *
 * 流式帧只有 ~380B，等级对压缩率影响很小；等级过高主要是拖慢大会话快照
 * （1.7MB 一次性压缩）的 CPU。默认 4，可用 WS_DEFLATE_LEVEL 覆盖。
 */
const WS_DEFLATE_LEVEL = (() => {
  const raw = Number(process.env.WS_DEFLATE_LEVEL);
  return Number.isFinite(raw) && raw >= 0 && raw <= 9 ? raw : 4;
})();

interface ConnectionState {
  connection: EventConnection;
  ws: WebSocket;
  alive: boolean;
  heartbeatTimer: ReturnType<typeof setInterval>;
  /** sessionId → 释放函数（workspace 监听 + scope） */
  workspaceReleases: Map<string, () => void>;
  closed: boolean;
}

/**
 * 实时事件网关：一条 WebSocket 承载会话流 + workspace 流。
 *
 * 用 raw `ws` 挂在现有 HTTP server 上（与 TerminalGateway 同模式），不引入
 * Nest WS adapter——避免改变现有全局 HTTP 管线。鉴权在握手阶段完成：读升级请求
 * 的会话 Cookie（经验证器链），并校验 `Origin` 与 Host 同源；子协议只用于版本
 * 协商（`guada.events.v1`），不承载凭据。
 */
@Injectable()
export class WsEventsGateway implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(WsEventsGateway.name);
  private server?: WebSocketServer;
  private upgradeHandler?: (
    req: import("node:http").IncomingMessage,
    socket: import("node:stream").Duplex,
    head: Buffer,
  ) => void;
  private readonly states = new Map<WebSocket, ConnectionState>();
  /** 握手 Origin 白名单（同源之外额外允许的来源，见 ALLOWED_ORIGINS） */
  private readonly allowedOrigins = allowedOriginsFromEnv();

  constructor(
    private readonly adapterHost: HttpAdapterHost,
    private readonly authenticator: AuthenticatorService,
    private readonly sessionEvents: SessionEventsService,
    private readonly sidebarState: SidebarStateService,
    private readonly replayService: SessionReplayService,
    private readonly sessionService: SessionService,
    private readonly workspaceService: WorkspaceService,
    private readonly workspaceWatcher: WorkspaceWatcherService,
  ) {}

  onApplicationBootstrap(): void {
    const httpServer = this.adapterHost.httpAdapter?.getHttpServer?.();
    if (!httpServer) {
      this.logger.warn("[ws-events] HTTP server unavailable, gateway disabled");
      return;
    }
    // 同一 HTTP server 上可能还有别的 ws 实例（终端网关）。带 path 的 ws 会对
    // 不匹配的升级请求直接 abort(400)，两个实例会互相打 400；必须 noServer +
    // 各自按 pathname 接管。
    this.server = new WebSocketServer({
      noServer: true,
      // permessage-deflate：这条 WS 上绝大部分是重复键的 JSON 帧（单条 delta ~380B，
      // 信封占 98%），上下文接管能把连续帧压到几十字节。低带宽中转（手机/SSH 隧道）
      // 是最直接的受益方。WS_DEFLATE=off 可整条关闭（纯 loopback 时是纯开销）。
      perMessageDeflate:
        process.env.WS_DEFLATE === "off"
          ? false
          : {
              // 上下文接管生效时 ws 不比较 threshold（sender.js:382），显式给 0
              // 表明「小帧也要压」——否则 380B 的 delta 会被跳过。
              threshold: 0,
              concurrencyLimit: 10,
              zlibDeflateOptions: {
                level: WS_DEFLATE_LEVEL,
                memLevel: 8,
                chunkSize: 16 * 1024,
              },
              serverNoContextTakeover: false,
              clientNoContextTakeover: false,
            },
      // 代理可能剥离子协议：此时不选协议照常握手（鉴权回退 query token）；
      // 客户端明确提供了其它协议但不含我们的 → 拒绝。
      handleProtocols: (protocols) =>
        protocols.size === 0
          ? (undefined as unknown as string)
          : protocols.has(WS_EVENTS_PROTOCOL)
            ? WS_EVENTS_PROTOCOL
            : false,
    });
    this.server.on("connection", (ws, req) => {
      void this.handleConnection(ws, req);
    });
    this.upgradeHandler = (req, socket, head) => {
      if (pathnameOf(req.url) !== WS_EVENTS_PATH) return;
      this.server?.handleUpgrade(req, socket, head, (ws) => {
        this.server?.emit("connection", ws, req);
      });
    };
    httpServer.on("upgrade", this.upgradeHandler);
    this.logger.log(
      `[ws-events] listening on ${WS_EVENTS_PATH}` +
        (process.env.WS_DEFLATE === "off"
          ? " (permessage-deflate off)"
          : ` (permessage-deflate level ${WS_DEFLATE_LEVEL})`),
    );
  }

  onModuleDestroy(): void {
    for (const state of this.states.values()) {
      state.closed = true;
      clearInterval(state.heartbeatTimer);
      this.releaseWorkspace(state);
      try {
        state.ws.terminate();
      } catch {
        /* 已断开 */
      }
    }
    this.states.clear();
    const httpServer = this.adapterHost.httpAdapter?.getHttpServer?.();
    if (httpServer && this.upgradeHandler) {
      httpServer.off("upgrade", this.upgradeHandler);
    }
    this.upgradeHandler = undefined;
    this.server?.close();
    this.server = undefined;
  }

  // ── 握手 ──

  private async handleConnection(ws: WebSocket, req: any): Promise<void> {
    const clientId = this.parseClientId(req);
    if (!this.isAllowedHandshake(req)) {
      this.logger.warn(`[ws-events] rejected handshake from a disallowed origin: ${clientId}`);
      ws.close(4401, "unauthorized");
      return;
    }
    const account = await this.authenticate(req);
    if (!account) {
      this.logger.warn(`[ws-events] unauthorized connection from ${clientId}`);
      ws.close(4401, "unauthorized");
      return;
    }
    if (ws.readyState !== WebSocket.OPEN) return;

    const connectionId = this.sessionEvents.createConnectionId();
    const connection = this.sessionEvents.registerConnection(
      clientId,
      connectionId,
      (data) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(data);
      },
    );

    const state: ConnectionState = {
      connection,
      ws,
      alive: true,
      heartbeatTimer: setInterval(() => this.heartbeat(state), WS_HEARTBEAT_INTERVAL_MS),
      workspaceReleases: new Map(),
      closed: false,
    };
    this.states.set(ws, state);

    this.send(ws, {
      kind: "ready",
      connectionId,
      protocol: WS_EVENTS_PROTOCOL,
      // 侧栏修订号基线：客户端重连后与本机已知值比较，决定是否重拉对账
      state: this.sidebarState.snapshot(),
    });

    ws.on("pong", () => {
      state.alive = true;
    });
    ws.on("message", (raw) => {
      state.alive = true;
      void this.handleMessage(state, raw);
    });
    ws.on("close", () => this.handleClose(state));
    ws.on("error", (error) => {
      this.logger.debug(`[ws-events] socket error: ${String(error)}`);
    });
  }

  private parseClientId(req: any): string {
    try {
      const url = new URL(req?.url ?? "", "http://localhost");
      return url.searchParams.get("clientId") || `ws_${Date.now()}`;
    } catch {
      return `ws_${Date.now()}`;
    }
  }

  /**
   * 握手来源校验：浏览器握手必带 Origin；没有 Origin 的非浏览器客户端本次版本不支持。
   * 跨站 WebSocket 劫持靠这一条挡住（SameSite 对升级请求的保护并不完整）。
   */
  private isAllowedHandshake(req: any): boolean {
    const headers: Record<string, string | string[] | undefined> = req?.headers ?? {};
    const origin = firstHeader(headers.origin);
    if (!origin) return false;
    const expected = originFromHost(
      firstHeader(headers.host),
      requestSchemeForHeaders(headers, !!req?.socket?.encrypted),
    );
    return isOriginAllowed(origin, expected, this.allowedOrigins);
  }

  /**
   * 与 HTTP 守卫同一裁决点：凭据只认会话 Cookie（无凭据时由 provider 决定能否匿名）。
   * 未来接入 API Token 时这里不需要改——提取器与验证器链已经覆盖。
   */
  private async authenticate(req: any): Promise<boolean> {
    const headers: Record<string, string | string[] | undefined> = req?.headers ?? {};
    const result = await this.authenticator.authenticate({
      cookie: firstHeader(headers.cookie),
      authorization: firstHeader(headers.authorization),
    });
    return result.status === "authenticated";
  }

  private heartbeat(state: ConnectionState): void {
    if (state.closed) return;
    if (!state.alive) {
      this.logger.debug(
        `[ws-events] heartbeat timeout for ${state.connection.clientId}`,
      );
      state.ws.terminate();
      return;
    }
    state.alive = false;
    try {
      state.ws.ping();
    } catch {
      state.ws.terminate();
    }
  }

  private handleClose(state: ConnectionState): void {
    if (state.closed) return;
    state.closed = true;
    clearInterval(state.heartbeatTimer);
    this.releaseWorkspace(state);
    this.sessionEvents.unsubscribe(state.connection);
    this.states.delete(state.ws);
  }

  private releaseWorkspace(state: ConnectionState): void {
    for (const release of state.workspaceReleases.values()) {
      try {
        release();
      } catch {
        /* 忽略释放失败 */
      }
    }
    state.workspaceReleases.clear();
  }

  private send(ws: WebSocket, message: WsServerMessage): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(message));
  }

  // ── 消息 ──

  private async handleMessage(state: ConnectionState, raw: unknown): Promise<void> {
    let message: WsClientMessage;
    try {
      message = JSON.parse(String(raw)) as WsClientMessage;
    } catch {
      return;
    }
    if (!message || typeof message.kind !== "string") return;

    try {
      await this.dispatchMessage(state, message);
    } catch (error) {
      this.logger.warn(
        `[ws-events] message failed (${message.kind}): ${String(error)}`,
      );
    }
  }

  private async dispatchMessage(
    state: ConnectionState,
    message: WsClientMessage,
  ): Promise<void> {
    switch (message.kind) {
      case "watch":
        this.sessionEvents.watchSessions(
          state.connection,
          asSessionIds(message.sessionIds),
        );
        return;
      case "unwatch":
        this.sessionEvents.unwatchSessions(
          state.connection,
          asSessionIds(message.sessionIds),
        );
        return;
      case "ping":
        this.send(state.ws, { kind: "pong", ts: message.ts });
        return;
      case "state/ping":
        // 周期兜底：客户端只需知道当前修订号，不需要服务端维护每连接 ack
        this.send(state.ws, { kind: "state", ...this.sidebarState.snapshot() });
        return;
      case "open":
        await this.handleOpen(state, message);
        return;
      case "workspace/watch":
        await this.handleWorkspaceWatch(state, message);
        return;
      default:
        return;
    }
  }

  private async handleOpen(
    state: ConnectionState,
    message: Extract<WsClientMessage, { kind: "open" }>,
  ): Promise<void> {
    const requestId = typeof message.requestId === "string" ? message.requestId : "";
    const sessionId = typeof message.sessionId === "string" ? message.sessionId : "";
    if (!requestId || !sessionId) {
      this.send(state.ws, {
        kind: "ack",
        requestId,
        ok: false,
        reason: "bad-request",
      });
      return;
    }
    const turns = Math.min(Math.max(1, Number(message.turns) || 30), 100);
    const beforeSeq =
      typeof message.beforeSeq === "number" && Number.isFinite(message.beforeSeq)
        ? message.beforeSeq
        : undefined;

    const result = await this.sessionEvents.openSnapshot(
      state.connection,
      sessionId,
      requestId,
      () => this.replayService.getEventPage(sessionId, { turns, beforeSeq }),
    );
    this.send(state.ws, {
      kind: "ack",
      requestId,
      ok: result.ok,
      ...(result.reason ? { reason: result.reason } : {}),
    });
  }

  private async handleWorkspaceWatch(
    state: ConnectionState,
    message: Extract<WsClientMessage, { kind: "workspace/watch" }>,
  ): Promise<void> {
    const sessionId = typeof message.sessionId === "string" ? message.sessionId : "";
    if (!sessionId || state.closed) return;

    if (!state.workspaceReleases.has(sessionId)) {
      const session = await this.sessionService.getSessionById(sessionId);
      if (!session) return;
      const workspacePath =
        await this.workspaceService.resolveSessionWorkspaceDir(session);
      const releaseWatching = this.workspaceWatcher.startWatching(
        sessionId,
        workspacePath,
        state.connection.clientId,
        () => state.ws.close(4408, "workspace closed"),
      );
      const unsubscribe = this.workspaceWatcher.onFileChange(
        sessionId,
        (event: FileChangeEvent) => {
          if (state.closed || state.ws.readyState !== WebSocket.OPEN) return;
          state.ws.send(JSON.stringify({ kind: "workspace", data: event }));
        },
      );
      state.workspaceReleases.set(sessionId, () => {
        unsubscribe();
        releaseWatching();
      });
    }

    for (const rawScope of asScopes(message.scopes)) {
      const scope = normalizeWatchScope(rawScope);
      if (!scope) continue;
      this.workspaceWatcher.setWatchScope(
        sessionId,
        state.connection.clientId,
        scope,
        message.enabled !== false,
      );
    }
  }
}

function pathnameOf(url: string | undefined): string {
  try {
    return new URL(url ?? "", "http://localhost").pathname;
  } catch {
    return "";
  }
}

function asSessionIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string" && v.length > 0);
}

function asScopes(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string");
}
