import type { RequestHandler } from "express";
import {
  firstHeader,
  isOriginAllowed,
  originFromHost,
  requestSchemeForHeaders,
} from "../utils/origin.util";

/**
 * CSRF 中间件（仅对 Cookie 会话生效的纵深防御）
 *
 * 主防线是会话 Cookie 的 `SameSite=Strict`（跨站请求根本不带 Cookie）。
 * 这里再加一层来源校验，覆盖需要显式写操作的场景：
 *
 * - 只检查会改状态的方法；GET/HEAD/OPTIONS 放行
 * - 不带 Origin（非浏览器客户端、同源表单提交的老式浏览器）→ 放行：
 *   没有会话 Cookie 时这条也走不到（见下），而浏览器跨站请求一定带 Origin
 *   （现代浏览器对 POST 均发送）
 * - `Origin: null`（沙箱 iframe / file: 页面）→ 拒绝
 * - `Sec-Fetch-Site: cross-site` → 拒绝
 * - Origin 必须与请求自身的 Host 同源，或在显式白名单内
 *
 * Cookie 会话的判定用 `SESSION_COOKIE` 名称；未来的 API Token 走 Authorization，
 * 属客户端自持凭据，天然免疫 CSRF，直接放行。
 */

/** 需要防 CSRF 的方法 */
const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export interface CsrfMiddlewareOptions {
  /** 额外允许的来源（反向代理 / 开发服务器），来自 ALLOWED_ORIGINS */
  allowedOrigins: readonly string[];
  /** 会话 Cookie 名称 */
  sessionCookieName: string;
}

function hasSessionCookie(cookieHeader: string | undefined, name: string): boolean {
  if (!cookieHeader) return false;
  return cookieHeader
    .split(";")
    .some((pair) => pair.split("=")[0]?.trim() === name && pair.includes("="));
}

export function createCsrfMiddleware(
  options: CsrfMiddlewareOptions,
): RequestHandler {
  return (req, res, next) => {
    if (!STATE_CHANGING_METHODS.has(req.method)) return next();
    // 非 Cookie 凭据（Authorization）不适用 CSRF；没有会话 Cookie 的请求也无从被跨站冒用
    if (req.headers.authorization) return next();
    if (!hasSessionCookie(req.headers.cookie, options.sessionCookieName)) {
      return next();
    }

    const secFetchSite = firstHeader(req.headers["sec-fetch-site"]);
    if (secFetchSite?.toLowerCase() === "cross-site") {
      return reject(res, "cross-site fetch");
    }

    const origin = firstHeader(req.headers.origin);
    if (!origin) return next();
    if (origin.trim().toLowerCase() === "null") {
      return reject(res, "opaque origin");
    }

    const expectedOrigin = originFromHost(
      req.headers.host,
      requestSchemeForHeaders(req.headers),
    );
    if (!isOriginAllowed(origin, expectedOrigin, options.allowedOrigins)) {
      return reject(res, "cross-origin request");
    }
    return next();
  };
}

function reject(res: Parameters<RequestHandler>[1], reason: string): void {
  res.status(403).json({
    statusCode: 403,
    message: `跨站请求已被拒绝（${reason}）`,
  });
}
