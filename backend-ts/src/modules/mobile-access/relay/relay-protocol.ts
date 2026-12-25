/**
 * GuaDa Relay 极简隧道协议（桌面端 TS 实现）。
 *
 * 与 ../guada/guada-relay 的 Go 实现保持完全一致，详见 Go 侧 internal/protocol：
 * - 控制面：JSON 文本帧（hello / welcome / error），仅握手阶段；
 * - 数据面：二进制帧，5 字节头 [type:u8][streamId:u32be] + payload；
 *   DATA=1 / END=2 / RESET=3 / WINDOW=4。
 * 一条流 = 一条原始 TCP 字节管道；未知 streamId 的首个 DATA 隐式创建流。
 * 压缩完全由本地 GuaDa 后端处理，relay 与桌面端都不做二次压缩。
 */

export const RELAY_PROTOCOL_VERSION = 1;
export const RELAY_TUNNEL_PATH = "/__relay/tunnel";
export const RELAY_HEALTH_PATH = "/__relay/health";

export const RELAY_DEFAULT_HEARTBEAT_MS = 15_000;
export const RELAY_DEFAULT_WINDOW_BYTES = 512 * 1024;
export const RELAY_DEFAULT_MAX_FRAME_BYTES = 32 * 1024;

export enum RelayFrameType {
  Data = 1,
  End = 2,
  Reset = 3,
  Window = 4,
}

const FRAME_HEADER_BYTES = 5;

export interface RelayWelcomeMessage {
  type: "welcome";
  protocolVersion: number;
  clientId: string;
  /** relay 派生的稳定路由 key（桌面端当前仅预留，二维码用 publicUrl） */
  route?: string;
  publicUrl?: string;
  heartbeatIntervalMs?: number;
  maxStreams?: number;
  streamWindowBytes?: number;
  serverVersion?: string;
}

export interface RelayErrorMessage {
  type: "error";
  code: string;
  message: string;
}

export type RelayControlMessage = RelayWelcomeMessage | RelayErrorMessage | { type: string };

export interface DecodedRelayFrame {
  type: RelayFrameType;
  streamId: number;
  payload: Buffer;
}

export function encodeRelayFrame(
  type: RelayFrameType,
  streamId: number,
  payload?: Buffer,
): Buffer {
  if (!Number.isInteger(streamId) || streamId <= 0 || streamId > 0xffffffff) {
    throw new Error(`invalid relay streamId: ${streamId}`);
  }
  const body = payload ?? Buffer.alloc(0);
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + body.length);
  frame[0] = type;
  frame.writeUInt32BE(streamId >>> 0, 1);
  if (body.length) body.copy(frame, FRAME_HEADER_BYTES);
  return frame;
}

export function encodeRelayDataFrame(streamId: number, data: Buffer): Buffer {
  return encodeRelayFrame(RelayFrameType.Data, streamId, data);
}

export function encodeRelayEndFrame(streamId: number): Buffer {
  return encodeRelayFrame(RelayFrameType.End, streamId);
}

export function encodeRelayResetFrame(streamId: number, reason = "stream reset"): Buffer {
  return encodeRelayFrame(
    RelayFrameType.Reset,
    streamId,
    Buffer.from(reason.slice(0, 512), "utf8"),
  );
}

export function encodeRelayWindowFrame(streamId: number, increment: number): Buffer {
  const payload = Buffer.allocUnsafe(4);
  payload.writeUInt32BE(Math.min(Math.max(Math.floor(increment), 0), 0xffffffff) >>> 0, 0);
  return encodeRelayFrame(RelayFrameType.Window, streamId, payload);
}

export function decodeRelayFrame(data: Buffer): DecodedRelayFrame | null {
  if (!Buffer.isBuffer(data) || data.length < FRAME_HEADER_BYTES) return null;
  const type = data[0] as RelayFrameType;
  if (type < RelayFrameType.Data || type > RelayFrameType.Window) return null;
  const streamId = data.readUInt32BE(1);
  if (streamId === 0) return null;
  return { type, streamId, payload: data.subarray(FRAME_HEADER_BYTES) };
}

export function parseRelayControlMessage(text: string): RelayControlMessage | null {
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || typeof parsed.type !== "string") return null;
    return parsed as RelayControlMessage;
  } catch {
    return null;
  }
}

/** 令牌格式 `<clientId>.<secret>` */
export function parseRelayToken(token: string): { clientId: string; secret: string } | null {
  if (!token) return null;
  const dot = token.indexOf(".");
  if (dot <= 0 || dot === token.length - 1) return null;
  const clientId = token.slice(0, dot);
  const secret = token.slice(dot + 1);
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(clientId) || !secret) return null;
  return { clientId, secret };
}

function parseRelayUrl(raw: string): URL | null {
  const value = (raw || "").trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) return null;
    if (!url.hostname) return null;
    return url;
  } catch {
    return null;
  }
}

/** 规范化 relay 基础地址（仅保留 origin，忽略尾斜杠与粘贴进来的路径） */
export function normalizeRelayServerUrl(raw: string): string | null {
  const url = parseRelayUrl(raw);
  if (!url) return null;
  return url.origin;
}

/** relay 地址 → 桌面端连接的 WSS/WS 隧道 URL */
export function buildRelayTunnelUrl(serverUrl: string): string | null {
  const url = parseRelayUrl(serverUrl);
  if (!url) return null;
  const protocol = url.protocol === "https:" || url.protocol === "wss:" ? "wss:" : "ws:";
  const host = url.host;
  return `${protocol}//${host}${RELAY_TUNNEL_PATH}`;
}

/** relay 地址 → 公网访问地址（welcome 未到时的兜底展示） */
export function buildRelayPublicUrl(serverUrl: string): string | null {
  const url = parseRelayUrl(serverUrl);
  if (!url) return null;
  const protocol = url.protocol === "https:" || url.protocol === "wss:" ? "https:" : "http:";
  return `${protocol}//${url.host}/`;
}
