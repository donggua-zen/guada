import {
  Injectable,
  CanActivate,
  ExecutionContext,
  UnauthorizedException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { Request } from "express";
import { IS_PUBLIC_KEY } from "./public.decorator";
import {
  AuthenticatorService,
  UNSUPPORTED_CREDENTIAL_MESSAGE,
} from "./authenticator.service";

/**
 * 鉴权守卫
 *
 * 以 APP_GUARD 全局注册（见 AuthModule）：所有控制器默认受保护，@Public() 是唯一的
 * 公开白名单。凭据只有一条通道：HttpOnly 会话 Cookie（`guada_session`）。
 * 不再接受 `Authorization: Bearer` 或 URL 里的 `?token=`——登录令牌不进 URL，
 * 也不交给页面脚本。
 *
 * 无凭据时是否放行由 provider 裁决（本地账户未设密码即免登录）。
 * 注意：这里只管「鉴权」，与「归属校验」是两件事——后者在单账户下无意义。
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private reflector: Reflector,
    private authenticator: AuthenticatorService,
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
        return true;
      case "missing":
        throw new UnauthorizedException("Missing authentication token");
      case "unsupported":
        throw new UnauthorizedException(UNSUPPORTED_CREDENTIAL_MESSAGE);
      default:
        throw new UnauthorizedException("Invalid session");
    }
  }
}
