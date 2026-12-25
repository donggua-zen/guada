import { buildRelayPublicUrl } from "./relay/relay-protocol";

/**
 * 移动访问（局域网 / 公网代理服务 / 旧 SSH 隧道）
 *
 * 配置存在 SETTINGS_DIR/mobile-access.json（SettingsStorage 组 "mobile-access"），
 * Electron 主进程在 spawn 后端前直接读同一文件决定监听地址与是否 serve 前端。
 * 凭据只以密文（passwordEnc / tokenEnc）或路径（privateKeyPath）落盘，读取接口一律脱敏。
 */

export type MobileAccessSshAuthMethod = "password" | "privateKey";
/** 远端（公网服务器）隧道监听地址：0.0.0.0 需要服务器 GatewayPorts 允许 */
export type MobileAccessRemoteBindAddress = "127.0.0.1" | "0.0.0.0";
/** 公网访问模式：relay 为独立代理服务（推荐）；ssh 为旧反向隧道（已弃用但保留） */
export type MobileAccessPublicMode = "relay" | "ssh";

export interface MobileAccessSshConfig {
  host: string;
  port: number;
  username: string;
  authMethod: MobileAccessSshAuthMethod;
  /** 仅 authMethod=password 使用；AES-256-GCM 密文，见 secret-crypto.util */
  passwordEnc: string;
  /** 仅 authMethod=privateKey 使用；只存路径，不存私钥内容 */
  privateKeyPath: string;
  remoteBindAddress: MobileAccessRemoteBindAddress;
  remotePort: number;
  /** 可选：自定义公网访问地址（如 https://guada.example.com），空则按 host:remotePort 推导 */
  publicUrl: string;
  /** TOFU：首次连接记录的主机指纹（sha256:...），变化时拒绝连接 */
  hostFingerprint: string;
}

export interface MobileAccessRelayConfig {
  /** relay 服务地址，如 https://relay.example.com 或 wss://relay.example.com */
  serverUrl: string;
  /** relay 接入令牌（<clientId>.<secret>），AES-256-GCM 密文，只写不读 */
  tokenEnc: string;
  /** 可选：覆盖 relay 下发的公网访问地址 */
  publicUrl: string;
}

export interface MobileAccessConfig {
  lanEnabled: boolean;
  publicEnabled: boolean;
  publicMode: MobileAccessPublicMode;
  ssh: MobileAccessSshConfig;
  relay: MobileAccessRelayConfig;
}

/** PUT /mobile-access/config 的请求体（password / token 为明文，仅写入，不回显） */
export interface MobileAccessConfigInput {
  lanEnabled?: boolean;
  publicEnabled?: boolean;
  publicMode?: MobileAccessPublicMode;
  ssh?: Partial<Omit<MobileAccessSshConfig, "passwordEnc">> & {
    password?: string;
    /** 显式清空主机指纹（用户确认服务器指纹变更后） */
    clearHostFingerprint?: boolean;
  };
  relay?: Partial<Omit<MobileAccessRelayConfig, "tokenEnc">> & {
    token?: string;
    /** 显式清空接入令牌 */
    clearToken?: boolean;
  };
}

export type TunnelState = "stopped" | "connecting" | "connected" | "error";

export interface MobileAccessStatus {
  /** 是否设了本地密码（只有托管密码的登录方式才可能为 true） */
  passwordSet: boolean;
  /** 是否有登录保护——开启任一入口的前提 */
  authRequired: boolean;
  port: number | null;
  lan: {
    enabled: boolean;
    /** 后端本次启动是否真的绑在 0.0.0.0（配置改了但未重启时为 false） */
    active: boolean;
    urls: string[];
  };
  public: {
    enabled: boolean;
    mode: MobileAccessPublicMode;
    status: TunnelState;
    url: string | null;
    lastError: string | null;
  };
}

export const MOBILE_ACCESS_SETTINGS_GROUP = "mobile-access";
export const DEFAULT_REMOTE_PORT = 8787;

export function defaultMobileAccessConfig(): MobileAccessConfig {
  return {
    lanEnabled: false,
    publicEnabled: false,
    publicMode: "relay",
    ssh: {
      host: "",
      port: 22,
      username: "",
      authMethod: "privateKey",
      passwordEnc: "",
      privateKeyPath: "",
      remoteBindAddress: "127.0.0.1",
      remotePort: DEFAULT_REMOTE_PORT,
      publicUrl: "",
      hostFingerprint: "",
    },
    relay: {
      serverUrl: "",
      tokenEnc: "",
      publicUrl: "",
    },
  };
}

function asBool(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function asPort(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : parseInt(String(value ?? ""), 10);
  return Number.isFinite(n) && n >= 1 && n <= 65535 ? Math.floor(n) : fallback;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

/** 把磁盘上的任意形态归一为完整配置（缺字段补默认值，非法值回落） */
export function normalizeMobileAccessConfig(raw: unknown): MobileAccessConfig {
  const defaults = defaultMobileAccessConfig();
  if (!raw || typeof raw !== "object") return defaults;
  const obj = raw as Record<string, any>;
  const sshRaw = obj.ssh && typeof obj.ssh === "object" ? obj.ssh : {};
  const relayRaw = obj.relay && typeof obj.relay === "object" ? obj.relay : {};
  const sshHost = asString(sshRaw.host).trim();
  // 旧配置没有 publicMode：已填过 SSH 主机的沿用 SSH，其余新配置默认 relay
  const publicMode: MobileAccessPublicMode =
    obj.publicMode === "relay" || obj.publicMode === "ssh"
      ? obj.publicMode
      : sshHost
        ? "ssh"
        : "relay";
  return {
    lanEnabled: asBool(obj.lanEnabled),
    publicEnabled: asBool(obj.publicEnabled),
    publicMode,
    ssh: {
      host: sshHost,
      port: asPort(sshRaw.port, defaults.ssh.port),
      username: asString(sshRaw.username).trim(),
      authMethod: sshRaw.authMethod === "password" ? "password" : "privateKey",
      passwordEnc: asString(sshRaw.passwordEnc),
      privateKeyPath: asString(sshRaw.privateKeyPath).trim(),
      remoteBindAddress: sshRaw.remoteBindAddress === "0.0.0.0" ? "0.0.0.0" : "127.0.0.1",
      remotePort: asPort(sshRaw.remotePort, defaults.ssh.remotePort),
      publicUrl: asString(sshRaw.publicUrl).trim(),
      hostFingerprint: asString(sshRaw.hostFingerprint).trim(),
    },
    relay: {
      serverUrl: asString(relayRaw.serverUrl).trim(),
      tokenEnc: asString(relayRaw.tokenEnc).trim(),
      publicUrl: asString(relayRaw.publicUrl).trim(),
    },
  };
}

/** 公网访问地址（未收到 relay welcome 时的兜底）：按模式分别推导 */
export function buildMobileAccessPublicUrl(config: MobileAccessConfig): string | null {
  if (config.publicMode === "relay") {
    if (config.relay.publicUrl) return config.relay.publicUrl.replace(/\/+$/, "") + "/";
    return buildRelayPublicUrl(config.relay.serverUrl);
  }
  return buildPublicAccessUrl(config.ssh);
}

/** 公网访问地址：优先自定义 publicUrl，否则按 SSH 主机 + 远端端口推导 */
export function buildPublicAccessUrl(ssh: MobileAccessSshConfig): string | null {
  if (ssh.publicUrl) return ssh.publicUrl.replace(/\/+$/, "") + "/";
  if (!ssh.host || !ssh.remotePort) return null;
  const host = ssh.host.includes(":") && !ssh.host.startsWith("[") ? `[${ssh.host}]` : ssh.host;
  return `http://${host}:${ssh.remotePort}/`;
}
