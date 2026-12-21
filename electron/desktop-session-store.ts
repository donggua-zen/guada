/**
 * 桌面会话 Cookie 的解析 / 序列化 / 过期判定（纯函数，无 Electron 依赖）
 *
 * 拆成独立模块的原因：主进程的 `DesktopSessionJar` 依赖 safeStorage 与文件系统，
 * 难以在无 GUI 环境下测试；这里只保留可单测的纯逻辑（Set-Cookie 解析、信封读写、
 * 过期过滤），由 `desktop-session-store.test.ts` 直接覆盖。
 */

/** 一条待落盘的 Cookie */
export interface CookieRecord {
  name: string;
  value: string;
  /** epoch ms；undefined = 浏览器会话 Cookie（只留在内存，不落盘） */
  expiresAt?: number;
}

export interface SessionEnvelope {
  v: 1;
  savedAt: number;
  cookies: CookieRecord[];
}

/** Set-Cookie 一行的解析结果 */
export interface ParsedSetCookie {
  name: string;
  value: string;
  /** 是否带明确的持久化属性（Max-Age / Expires）；会话 Cookie 为 false */
  persistent: boolean;
  /** epoch ms；persistent=true 时一定有值（无法解析时回退 JWT exp 或 30 天） */
  expiresAt?: number;
}

/** JWT 默认有效期（与后端 JWT_EXPIRES_IN 缺省值一致），仅作持久 Cookie 的兜底 */
const DEFAULT_PERSIST_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** 从 JWT（会话 Cookie 的值）里读 exp；不是 JWT 或解析失败返回 undefined */
export function decodeJwtExpiry(token: string): number | undefined {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const payload = JSON.parse(
      Buffer.from(parts[1], "base64url").toString("utf8"),
    ) as { exp?: unknown };
    return typeof payload.exp === "number" && Number.isFinite(payload.exp)
      ? payload.exp * 1000
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 解析一行 Set-Cookie。
 *
 * - 只关心 name/value 与「是否持久」：值语义由调用方判断（空值 = 删除）；
 * - Max-Age 优先于 Expires；两者都没有 = 浏览器会话 Cookie（不落盘）；
 * - 声明了持久但过期时间不可解析时，回退 JWT exp，再回退 30 天，避免「永久有效」。
 */
export function parseSetCookie(
  line: string,
  now: number = Date.now(),
): ParsedSetCookie | null {
  if (typeof line !== "string" || !line) return null;
  const pair = line.split(";")[0];
  const eq = pair.indexOf("=");
  if (eq <= 0) return null;

  const name = pair.slice(0, eq).trim();
  const value = pair.slice(eq + 1).trim();
  if (!name) return null;

  let persistent = false;
  let expiresAt: number | undefined;

  const maxAge = /(?:^|;)\s*max-age\s*=\s*(-?\d+)/i.exec(line);
  if (maxAge) {
    persistent = true;
    const seconds = Number(maxAge[1]);
    expiresAt = now + seconds * 1000;
  } else {
    const expires = /(?:^|;)\s*expires\s*=\s*([^;]+)/i.exec(line);
    if (expires) {
      persistent = true;
      const at = Date.parse(expires[1]);
      if (Number.isFinite(at)) expiresAt = at;
    }
  }

  if (persistent && expiresAt === undefined) {
    expiresAt = decodeJwtExpiry(value) ?? now + DEFAULT_PERSIST_TTL_MS;
  }

  return { name, value, persistent, expiresAt };
}

/** 是否已过期（没有 expiresAt 的会话 Cookie 视为不过期，仅由内存生命周期决定） */
export function isCookieExpired(
  cookie: CookieRecord,
  now: number = Date.now(),
): boolean {
  return cookie.expiresAt !== undefined && cookie.expiresAt <= now;
}

/**
 * 生成落盘信封：只收持久且未过期的 Cookie。
 * 空数组也返回合法信封（调用方据此删除文件）。
 */
export function serializeSession(
  cookies: CookieRecord[],
  now: number = Date.now(),
): string {
  const persisted = cookies.filter(
    (cookie) =>
      cookie.name !== "" &&
      cookie.value !== "" &&
      cookie.expiresAt !== undefined &&
      cookie.expiresAt > now,
  );
  const envelope: SessionEnvelope = { v: 1, savedAt: now, cookies: persisted };
  return JSON.stringify(envelope);
}

/**
 * 解析落盘信封。任何结构不符 / 版本未知都返回 null（调用方丢弃文件）。
 * 恢复时顺手过滤已过期项，避免把死 Cookie 注入下一次启动。
 */
export function deserializeSession(
  raw: string,
  now: number = Date.now(),
): CookieRecord[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;

  const envelope = parsed as Partial<SessionEnvelope>;
  if (envelope.v !== 1 || !Array.isArray(envelope.cookies)) return null;

  const cookies: CookieRecord[] = [];
  for (const entry of envelope.cookies) {
    if (!entry || typeof entry !== "object") continue;
    const { name, value, expiresAt } = entry as Partial<CookieRecord>;
    if (typeof name !== "string" || !name) continue;
    if (typeof value !== "string" || !value) continue;
    if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) continue;
    if (expiresAt <= now) continue;
    cookies.push({ name, value, expiresAt });
  }
  return cookies;
}
