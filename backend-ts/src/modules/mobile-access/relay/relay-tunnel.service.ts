import { Injectable, Logger, OnModuleDestroy } from "@nestjs/common";
import { HttpAdapterHost } from "@nestjs/core";
import * as net from "net";
import WebSocket from "ws";
import { decryptSecret } from "../../remote-workspace/secret-crypto.util";
import type { MobileAccessConfig, MobileAccessRelayConfig, TunnelState } from "../mobile-access.types";
import { RelayMux, type RelayStream } from "./relay-mux";
import { resolveRelayIdentity, type RelayInstallationIdentity } from "./relay-identity";
import {
  RELAY_DEFAULT_HEARTBEAT_MS,
  RELAY_DEFAULT_WINDOW_BYTES,
  RELAY_PROTOCOL_VERSION,
  buildRelayPublicUrl,
  buildRelayTunnelUrl,
  parseRelayControlMessage,
  parseRelayToken,
  type RelayErrorMessage,
  type RelayWelcomeMessage,
} from "./relay-protocol";

/** 展示用地址：保留 query/hash，只在纯 origin 时补根斜杠（避免破坏 __relay_client） */
function normalizeRelayPublicUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (!url.pathname) url.pathname = "/";
    return url.toString();
  } catch {
    return raw;
  }
}

const RELAY_CLOSE_UNAUTHORIZED = 4401;
const RELAY_CLOSE_BUSY = 4409;
const RELAY_CLOSE_REPLACED = 4410;
const RELAY_CLOSE_VERSION = 4426;
const HANDSHAKE_TIMEOUT_MS = 10_000;

interface LocalWebTarget {
  host: string;
  port: number;
}

/**
 * 桌面端 relay 隧道客户端（取代 SSH 反向隧道的公网方案）。
 *
 * 主动通过 WSS 连到独立 relay 服务（无需 SSH / GatewayPorts / 远端端口），
 * 完成 hello/welcome 协商后，接收 relay 发来的流（原始字节管道），
 * 每条流接到本地 127.0.0.1 Web 入口（生产为后端端口，dev 为 Vite 5173）。
 */
@Injectable()
export class RelayTunnelService implements OnModuleDestroy {
  private readonly logger = new Logger("RelayTunnel");

  private ws: WebSocket | null = null;
  private mux: RelayMux | null = null;
  private welcome: RelayWelcomeMessage | null = null;
  private relay: MobileAccessRelayConfig | null = null;
  private signature = "";

  private status: TunnelState = "stopped";
  private lastError: string | null = null;
  private permanentFailure = false;
  private stopped = true;

  private retryTimer: NodeJS.Timeout | null = null;
  private retryDelayMs = 1000;
  private handshakeTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private alive = true;
  private identity: RelayInstallationIdentity | null | undefined;
  private static readonly MAX_RETRY_DELAY_MS = 30_000;

  constructor(private readonly httpAdapterHost: HttpAdapterHost) {}

  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }

  /** 按最新配置收敛隧道：非 relay 模式/未开启则停，配置未变则不动，变化则重连 */
  async apply(config: MobileAccessConfig): Promise<void> {
    if (!config.publicEnabled || config.publicMode !== "relay") {
      await this.stop();
      return;
    }
    const nextSignature = this.signatureOf(config);
    if (!this.stopped && this.signature === nextSignature) return;
    await this.restart(config);
  }

  /** 强制重连（配置保存后、用户点击重连或宿主唤醒后） */
  async restart(config: MobileAccessConfig): Promise<void> {
    await this.stop();
    if (!config.publicEnabled || config.publicMode !== "relay") return;
    this.stopped = false;
    this.permanentFailure = false;
    this.relay = { ...config.relay };
    this.signature = this.signatureOf(config);
    this.retryDelayMs = 1000;
    this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.permanentFailure = false;
    this.clearRetryTimer();
    this.clearHeartbeat();
    this.clearHandshakeTimer();
    const mux = this.mux;
    this.mux = null;
    this.welcome = null;
    const ws = this.ws;
    this.ws = null;
    if (mux) mux.destroy("relay stopped");
    if (ws) {
      try {
        ws.removeAllListeners();
        ws.terminate();
      } catch {
        /* 已断开 */
      }
    }
    this.status = "stopped";
    this.lastError = null;
    this.signature = "";
    this.relay = null;
  }

  getSnapshot(): { status: TunnelState; url: string | null; lastError: string | null } {
    return {
      status: this.status,
      url: this.resolvePublicUrl(),
      lastError: this.lastError,
    };
  }

  // ── 内部实现 ──

  private signatureOf(config: MobileAccessConfig): string {
    return JSON.stringify([
      config.relay.serverUrl,
      config.relay.tokenEnc,
      config.relay.publicUrl,
    ]);
  }

  private resolvePublicUrl(): string | null {
    const override = this.relay?.publicUrl?.trim();
    if (override) return normalizeRelayPublicUrl(override);
    if (this.welcome?.publicUrl) return normalizeRelayPublicUrl(this.welcome.publicUrl);
    if (this.relay?.serverUrl) return buildRelayPublicUrl(this.relay.serverUrl);
    return null;
  }

  private connect(): void {
    if (this.stopped || !this.relay) return;
    const relay = this.relay;
    const token = decryptSecret(relay.tokenEnc);
    if (!token) {
      this.failPermanent("接入令牌缺失或无法解密，请重新填写");
      return;
    }
    const parsed = parseRelayToken(token);
    if (!parsed) {
      this.failPermanent("接入令牌格式不正确（应为 <clientId>.<secret>）");
      return;
    }
    const tunnelUrl = buildRelayTunnelUrl(relay.serverUrl);
    if (!tunnelUrl) {
      this.failPermanent("relay 地址格式不正确（需以 https://、http://、wss:// 或 ws:// 开头）");
      return;
    }

    this.status = "connecting";
    this.lastError = null;

    let ws: WebSocket;
    try {
      ws = new WebSocket(tunnelUrl, {
        headers: { Authorization: `Bearer ${token}` },
        handshakeTimeout: 20_000,
        maxPayload: 1024 * 1024,
      });
    } catch (err: any) {
      this.status = "error";
      this.lastError = err?.message || String(err);
      this.scheduleRetry();
      return;
    }
    this.ws = ws;
    this.mux = null;
    this.welcome = null;

    ws.on("open", () => {
      if (this.ws !== ws) return;
      const identity = this.getIdentity();
      try {
        ws.send(
          JSON.stringify({
            type: "hello",
            protocolVersion: RELAY_PROTOCOL_VERSION,
            clientId: parsed.clientId,
            clientVersion: process.env.APP_VERSION || process.env.GUADA_APP_VERSION || "",
            capabilities: ["http", "websocket"],
            ...(identity
              ? {
                  installationId: identity.installationId,
                  dataDirKey: identity.dataDirKey,
                }
              : {}),
          }),
        );
      } catch {
        /* close 事件会收尾 */
      }
      this.handshakeTimer = setTimeout(() => {
        if (this.ws !== ws || this.mux) return;
        this.lastError = "relay 握手超时";
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
      }, HANDSHAKE_TIMEOUT_MS);
      this.handshakeTimer.unref?.();
    });

    ws.on("message", (data, isBinary) => {
      if (this.ws !== ws) return;
      const buffer = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data as ArrayBuffer);
      if (isBinary) {
        this.mux?.handleBinary(buffer);
        return;
      }
      const message = parseRelayControlMessage(buffer.toString("utf8"));
      if (!message) return;
      if (message.type === "welcome") {
        this.handleWelcome(ws, message as RelayWelcomeMessage);
      } else if (message.type === "error") {
        this.handleServerError(ws, message as RelayErrorMessage);
      }
    });

    ws.on("pong", () => {
      if (this.ws === ws) this.alive = true;
    });

    ws.on("error", (err) => {
      if (this.ws !== ws) return;
      this.lastError = err instanceof Error ? err.message : String(err);
    });

    ws.on("close", (code, reason) => {
      if (this.ws !== ws) return;
      this.handleSocketClosed(ws, code, reason?.toString() || "");
    });
  }

  private handleWelcome(ws: WebSocket, message: RelayWelcomeMessage): void {
    if (this.ws !== ws || this.mux) return;
    if (message.protocolVersion !== RELAY_PROTOCOL_VERSION) {
      this.failPermanent(
        `relay 协议版本不匹配：桌面端 v${RELAY_PROTOCOL_VERSION}，服务端 v${message.protocolVersion}`,
      );
      return;
    }
    this.clearHandshakeTimer();
    this.welcome = message;
    const windowBytes =
      message.streamWindowBytes && message.streamWindowBytes > 0
        ? message.streamWindowBytes
        : RELAY_DEFAULT_WINDOW_BYTES;
    this.mux = new RelayMux(ws, {
      initialWindowBytes: windowBytes,
      maxStreams: message.maxStreams && message.maxStreams > 0 ? message.maxStreams : 128,
      onStream: (stream) => this.forwardStream(stream),
      onError: (err) => this.logger.warn(`relay 流错误: ${err.message}`),
    });
    this.status = "connected";
    this.lastError = null;
    this.retryDelayMs = 1000;
    this.logger.log(
      `relay 隧道已连接: ${message.publicUrl || this.resolvePublicUrl() || "(unknown)"} (client=${message.clientId}${message.route ? `, route=${message.route}` : ""})`,
    );
    this.startHeartbeat(ws, message.heartbeatIntervalMs || RELAY_DEFAULT_HEARTBEAT_MS);
  }

  private handleServerError(ws: WebSocket, message: RelayErrorMessage): void {
    if (this.ws !== ws) return;
    const permanentCodes = new Set([
      "unauthorized",
      "protocol_version",
      "relay_busy",
      "route_conflict",
      "replaced",
    ]);
    if (permanentCodes.has(message.code)) {
      this.failPermanent(message.message || `relay 拒绝连接: ${message.code}`);
      return;
    }
    // 服务端主动关闭（如 server_shutdown）等：记录原因，由 close 事件退避重连
    this.lastError = message.message || message.code;
  }

  private handleSocketClosed(ws: WebSocket, code: number, reason: string): void {
    if (this.ws !== ws) return;
    this.clearHeartbeat();
    this.clearHandshakeTimer();
    const mux = this.mux;
    this.mux = null;
    this.welcome = null;
    this.ws = null;
    if (mux) mux.destroy("relay connection closed");

    if (this.stopped || this.permanentFailure) return;

    const permanentClose: Record<number, string> = {
      [RELAY_CLOSE_UNAUTHORIZED]: "relay 接入令牌无效或已被重置",
      [RELAY_CLOSE_VERSION]: "relay 协议版本不兼容，请升级 GuaDa 或 relay 服务",
      [RELAY_CLOSE_BUSY]: "relay 当前已被其他客户端占用",
      [RELAY_CLOSE_REPLACED]: "relay 连接已被同一个客户端的新连接顶替",
    };
    if (permanentClose[code]) {
      this.failPermanent(this.lastError || permanentClose[code]);
      return;
    }

    if (code === 1000 && !this.lastError) {
      this.lastError = "relay 连接已关闭";
    } else if (!this.lastError) {
      this.lastError = reason || `relay 连接已断开 (code=${code})`;
    }
    this.status = "error";
    this.logger.warn(`relay 隧道断开: ${this.lastError}，将自动重连`);
    this.scheduleRetry();
  }

  /** 安装身份只解析一次；失败时降级到旧 clientId 路由（不阻塞连接） */
  private getIdentity(): RelayInstallationIdentity | null {
    if (this.identity !== undefined) return this.identity;
    try {
      this.identity = resolveRelayIdentity();
    } catch (err: any) {
      this.logger.warn(`读取 relay 安装身份失败，降级为 clientId 路由: ${err?.message || err}`);
      this.identity = null;
    }
    return this.identity;
  }

  /**
   * 一次性握手测试：不修改当前运行中的隧道与配置，直接用表单传入的地址与令牌
   * 连接 relay，拿到 welcome 后断开。
   */
  static testConnection(serverUrl: string, token: string, timeoutMs = 10_000): Promise<{
    ok: boolean;
    publicUrl: string | null;
    route: string | null;
    error?: string;
  }> {
    return new Promise((resolve) => {
      const tunnelUrl = buildRelayTunnelUrl(serverUrl);
      const parsed = parseRelayToken(token);
      if (!tunnelUrl || !parsed) {
        resolve({
          ok: false,
          publicUrl: null,
          route: null,
          error: !tunnelUrl ? "relay 服务地址格式不正确" : "接入令牌格式不正确（应为 <clientId>.<secret>）",
        });
        return;
      }
      let ws: WebSocket;
      try {
        ws = new WebSocket(tunnelUrl, {
          headers: { Authorization: `Bearer ${token}` },
          handshakeTimeout: 8_000,
          maxPayload: 1024 * 1024,
        });
      } catch (err: any) {
        resolve({ ok: false, publicUrl: null, route: null, error: err?.message || String(err) });
        return;
      }
      let done = false;
      const finish = (result: { ok: boolean; publicUrl: string | null; route: string | null; error?: string }) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
        resolve(result);
      };
      const timer = setTimeout(() => {
        finish({ ok: false, publicUrl: null, route: null, error: "连接超时，请确认 relay 已启动且端口可达" });
      }, timeoutMs);
      timer.unref?.();

      let lastError: string | null = null;
      ws.on("open", () => {
        try {
          ws.send(
            JSON.stringify({
              type: "hello",
              protocolVersion: RELAY_PROTOCOL_VERSION,
              clientId: parsed.clientId,
              clientVersion: process.env.APP_VERSION || "",
              capabilities: ["http", "websocket"],
            }),
          );
        } catch (err: any) {
          finish({ ok: false, publicUrl: null, route: null, error: err?.message || String(err) });
        }
      });
      ws.on("message", (data, isBinary) => {
        if (isBinary) return;
        const msg = parseRelayControlMessage(data.toString("utf8"));
        if (!msg) return;
        if (msg.type === "welcome") {
          const welcome = msg as RelayWelcomeMessage;
          finish({
            ok: true,
            publicUrl: welcome.publicUrl ?? null,
            route: welcome.route ?? parsed.clientId,
          });
        } else if (msg.type === "error") {
          const errMsg = msg as RelayErrorMessage;
          lastError = errMsg.message || errMsg.code;
          finish({ ok: false, publicUrl: null, route: null, error: lastError });
        }
      });
      ws.on("error", (err: any) => {
        lastError = err?.message || String(err);
      });
      ws.on("close", (code, reason) => {
        finish({
          ok: false,
          publicUrl: null,
          route: null,
          error: lastError || reason.toString() || `连接被拒绝（code=${code}）`,
        });
      });
    });
  }

  private startHeartbeat(ws: WebSocket, heartbeatMs: number): void {
    this.clearHeartbeat();
    this.alive = true;
    const interval = Math.min(Math.max(heartbeatMs, 5_000), 120_000);
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== ws) return;
      if (!this.alive) {
        this.logger.warn("relay 心跳超时，重建连接");
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
        return;
      }
      this.alive = false;
      try {
        ws.ping();
      } catch {
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
      }
    }, interval);
    this.heartbeatTimer.unref?.();
  }

  private failPermanent(message: string): void {
    this.permanentFailure = true;
    this.status = "error";
    this.lastError = message;
    this.logger.error(message);
    this.clearRetryTimer();
    this.clearHeartbeat();
    this.clearHandshakeTimer();
    const mux = this.mux;
    this.mux = null;
    this.welcome = null;
    const ws = this.ws;
    this.ws = null;
    if (mux) mux.destroy(message);
    if (ws) {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    }
  }

  private scheduleRetry(): void {
    if (this.stopped || this.permanentFailure || this.retryTimer) return;
    const jitter = Math.floor(Math.random() * 1000);
    const delay = this.retryDelayMs + jitter;
    this.retryDelayMs = Math.min(this.retryDelayMs * 2, RelayTunnelService.MAX_RETRY_DELAY_MS);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
    this.retryTimer.unref?.();
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private clearHandshakeTimer(): void {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  /** 把 relay 打开的一条流接到本地 Web 入口（原始 TCP 字节管道） */
  private forwardStream(stream: RelayStream): void {
    const target = this.getWebTarget();
    if (!target) {
      this.logger.warn("收到 relay 请求但本地 Web 入口未知，拒绝");
      stream.reset("local web target unavailable");
      return;
    }
    const socket = net.connect({ host: target.host, port: target.port });
    let connected = false;
    socket.setTimeout(15_000, () => {
      if (!connected) socket.destroy(new Error("连接本地 Web 入口超时"));
    });
    socket.once("connect", () => {
      connected = true;
      socket.setTimeout(0);
      stream.pipe(socket);
      socket.pipe(stream);
    });
    let closeGraceTimer: NodeJS.Timeout | null = null;
    const clearCloseGrace = () => {
      if (closeGraceTimer) {
        clearTimeout(closeGraceTimer);
        closeGraceTimer = null;
      }
    };
    socket.on("error", () => {
      // 本地后端错误关闭 socket 时，正常结束流而不是一直挂着
      if (!stream.destroyed && !stream.writableEnded) stream.end();
    });
    socket.on("close", () => {
      // Connection: close 或后端主动断开时 socket 常只触发 close 不触发 end；
      // 必须显式结束写方向并发送 END，否则对端流与本端流都会泄漏到 maxStreams。
      if (!stream.destroyed) {
        if (!stream.writableEnded) stream.end();
        stream.resume();
        closeGraceTimer = setTimeout(() => {
          if (!stream.destroyed) stream.destroy();
        }, 10_000);
        closeGraceTimer.unref?.();
      }
    });
    stream.on("error", () => socket.destroy());
    stream.on("end", () => {
      if (!socket.destroyed && !socket.writableEnded) socket.end();
    });
    stream.on("close", () => {
      clearCloseGrace();
      socket.destroy();
    });
  }

  /**
   * 隧道转发的 Web 入口（与 SSH 隧道一致）：
   * - dev（Electron 传 MOBILE_WEB_PORT=5173）→ Vite dev server；
   * - 生产（未传）→ 后端自身端口。
   */
  private getWebTarget(): LocalWebTarget | null {
    const overridePort = parseInt(process.env.MOBILE_WEB_PORT || "", 10);
    if (Number.isFinite(overridePort) && overridePort > 0) {
      return { host: process.env.MOBILE_WEB_HOST || "127.0.0.1", port: overridePort };
    }
    try {
      const address = this.httpAdapterHost.httpAdapter?.getHttpServer()?.address();
      if (address && typeof address === "object") {
        return { host: "127.0.0.1", port: address.port };
      }
    } catch {
      /* 未监听 */
    }
    return null;
  }
}
