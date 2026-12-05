/**
 * Cookie 头解析与读取
 *
 * 项目刻意不引入 cookie-parser：WebSocket 升级请求、裸 IncomingMessage 等
 * 非 Express 场景也需要同一套解析，用一个纯函数比给每种请求装中间件更省事。
 * 只做读取；写入统一走 Express 的 res.cookie / clearCookie（见 SessionCookieService）。
 */

/** 解析 Cookie 请求头为键值表（同名取第一个，值做 URL 解码，容忍非法编码） */
export function parseCookieHeader(
  header: string | undefined | null,
): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const pair of header.split(";")) {
    const idx = pair.indexOf("=");
    if (idx <= 0) continue;
    const key = pair.substring(0, idx).trim();
    if (!key) continue;
    const rawValue = pair.substring(idx + 1).trim();
    try {
      cookies[key] = decodeURIComponent(rawValue);
    } catch {
      cookies[key] = rawValue;
    }
  }
  return cookies;
}

/** 读取指定名称的 Cookie；不存在或为空时返回 undefined */
export function readCookie(
  header: string | undefined | null,
  name: string,
): string | undefined {
  const value = parseCookieHeader(header)[name];
  return value ? value : undefined;
}
