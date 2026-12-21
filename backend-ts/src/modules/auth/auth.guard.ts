import {
  Injectable,
  CanActivate,
  ExecutionContext,
  UnauthorizedException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { Request, Response } from "express";
import { readCookie } from "../../common/utils/cookie.util";
import { IS_PUBLIC_KEY } from "./public.decorator";
import {
  AuthenticatorService,
  UNSUPPORTED_CREDENTIAL_MESSAGE,
} from "./authenticator.service";
import { SessionTokenService } from "./session-token.service";
import {
  SESSION_COOKIE_NAME,
  SessionCookieService,
  resolveSessionCookieSecure,
} from "./session-cookie.service";

/**
 * 鉴权守卫
 *
 * 以 APP_GUARD 全局注册（见 AuthModule）：所有控制器默认受保护，@Public() 是唯一的
 * 公开白名单。凭据只有一条通道：HttpOnly 会话 Cookie（`guada_session`）。
 * 不再接受 `Authorization: Bearer` 或 URL 里的 `?token=`——登录令牌不进 URL，
 * 也不交给页面脚本。
 *
 * 滑动续期：每个携带有效会话 Cookie 的 HTTP 请求都会重新签发一张有效期为
 * JWT_EXPIRES_IN（缺省 30 天）的令牌并刷新 Cookie，不设绝对上限；持续使用即持续续期。
 * 持久 Cookie / 浏览器会话 Cookie 的形态按令牌里的 persistent 载荷原样保留。
 *
 * 无凭据时是否放行由 provider 裁决（本地账户未设密码即免登录）。
 * 注意：这里只管「鉴权」，与「归属校验」是两件事——后者在单账户下无意义。
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private reflector: Reflector,
    private authenticator: AuthenticatorService,
    // 可选参数仅用于兼容只构造两项的既有单元测试；Nest DI 仍会注入这两个 provider
    private readonly sessionToken?: SessionTokenService,
    private readonly sessionCookie?: SessionCookieService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }

    // 只管 HTTP：两个 WebSocket 网关是裸 ws + 握手鉴权，各自调用 AuthenticatorService。
    if (context.getType() !== "http") {
      return true;
    }

    const request = context.switchToHttp().getRequest<Request>();
    const result = await this.authenticator.authenticate({
      cookie: request.headers.cookie,
      authorization: request.headers.authorization,
    });

    switch (result.status) {
      case "authenticated":
        request["user"] = result.principal;
        await this.renewSessionIfPresent(context, request);
        return true;
      case "missing":
        throw new UnauthorizedException("Missing authentication token");
      case "unsupported":
        throw new UnauthorizedException(UNSUPPORTED_CREDENTIAL_MESSAGE);
      default:
        throw new UnauthorizedException("Invalid session");
    }
  }

  /**
   * 会话滑动续期：对已通过鉴权的请求重签 JWT 并刷新 Cookie。
   * 只在凭据确实是有效会话 Cookie 时触发；免密匿名进入没有 Cookie，不处理。
   */
  private async renewSessionIfPresent(
    context: ExecutionContext,
    request: Request,
  ): Promise<void> {
    if (!this.sessionToken || !this.sessionCookie) return;

    // 登出请求由控制器清除 Cookie，不在这里续签（避免同一响应出现两条相反指令）
    const path = request.path || request.url?.split("?")[0] || "";
    if (request.method === "POST" && /\/auth\/logout\/?$/.test(path)) return;

    const token = readCookie(request.headers.cookie, SESSION_COOKIE_NAME);
    if (!token) return;

    const http = context.switchToHttp();
    const response = http.getResponse ? http.getResponse<Response>() : undefined;
    if (!response || typeof response.cookie !== "function") return;

    const state = await this.sessionToken.verifyState(token);
    if (!state) return;

    const renewed = this.sessionToken.sign(state.session, {
      persistent: state.persistent,
    });
    this.sessionCookie.set(response, renewed, {
      persistent: state.persistent,
      secure: resolveSessionCookieSecure(request),
    });
  }
}
