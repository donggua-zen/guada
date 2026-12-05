/**
 * 来源（Origin）判定工具
 *
 * 用于 CSRF 中间件与 WebSocket 握手：浏览器发起的跨站请求会带 Origin 或
 * Sec-Fetch-Site，同源请求的 Origin 与 Host 一致；非浏览器客户端通常不带 Origin。
 * 反代场景下 Host 与协议由 X-Forwarded-* 还原（需配合 trust proxy）。
 */

export type RequestScheme = "http" | "https";

/** 取请求头的第一个值（Node 对重复头返回数组） */
export function firstHeader(
  value: string | string[] | undefined | null,
): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value ?? undefined;
}

/** 还原请求协议：优先 X-Forwarded-Proto，其次连接是否加密 */
export function requestSchemeForHeaders(
  headers: Record<string, string | string[] | undefined>,
  secureConnection = false,
): RequestScheme {
  const forwarded = firstHeader(headers["x-forwarded-proto"]);
  if (forwarded) {
    const proto = forwarded.split(",")[0].trim().toLowerCase();
    if (proto === "https") return "https";
    if (proto === "http") return "http";
  }
  return secureConnection ? "https" : "http";
}

/** 由 Host 头与协议拼出期望的来源，如 https://chat.example.com */
export function originFromHost(
  host: string | undefined,
  scheme: RequestScheme,
): string | undefined {
  if (!host) return undefined;
  const normalized = host.trim().toLowerCase();
  if (!normalized) return undefined;
  return `${scheme}://${normalized}`;
}

/** 规范化 Origin：去空白与尾斜杠；非 http(s) 或非法值返回 undefined */
export function normalizeOrigin(origin: string | null | undefined): string | undefined {
  if (!origin) return undefined;
  const trimmed = origin.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    return parsed.origin;
  } catch {
    return undefined;
  }
}

/**
 * 是否允许该来源：
 * - 没有 Origin（同源导航、主进程代理、非浏览器客户端）→ 放行，由其他层负责
 * - `Origin: null`（沙箱 iframe、file: 页面）→ 拒绝
 * - 与请求自身的 Origin 一致 → 放行
 * - 在显式白名单内 → 放行
 */
export function isOriginAllowed(
  origin: string | undefined,
  expectedOrigin: string | undefined,
  allowedOrigins: readonly string[],
): boolean {
  if (!origin) return true;
  if (origin.trim().toLowerCase() === "null") return false;
  const normalized = normalizeOrigin(origin);
  if (!normalized) return false;
  if (expectedOrigin && normalized === expectedOrigin) return true;
  return allowedOrigins.includes(normalized);
}

/** 读取 `ALLOWED_ORIGINS`（逗号分隔），非生产环境自动补上 Vite 开发源 */
export function allowedOriginsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const configured = (env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((entry) => normalizeOrigin(entry))
    .filter((entry): entry is string => !!entry);
  if (env.NODE_ENV === "production") return configured;
  return [...new Set([...configured, "http://localhost:5173", "http://127.0.0.1:5173"])];
}
