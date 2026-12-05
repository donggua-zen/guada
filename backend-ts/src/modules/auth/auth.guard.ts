import {
  Injectable,
  CanActivate,
  ExecutionContext,
  UnauthorizedException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { Request } from "express";
import { IS_PUBLIC_KEY } from "./public.decorator";
import { AuthenticatorService } from "./authenticator.service";

/**
 * 鉴权守卫
 *
 * 以 APP_GUARD 全局注册（见 AuthModule）：所有控制器默认受保护，@Public() 是唯一的
 * 公开白名单。两条放行路径：
 * 1. 带 token → 解析会话，挂载主体
 * 2. 不带 token 且 provider 不要求登录（本地账户未设密码）→ 直接放行并挂载主体
 *
 * 要求登录却没有有效 token → 401。
 * 注意：这里只管「鉴权」（能不能访问本服务），与已移除的
 * 「归属校验」（这条数据是不是你的）是两件事——后者在单账户下无意义。
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private reflector: Reflector,
    private authenticator: AuthenticatorService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // 检查是否标记为公开路由
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }

    // 只管 HTTP：两个 WebSocket 网关是裸 ws + 握手鉴权，各自调用 AuthenticatorService。
    // 日后若新增 @SubscribeMessage 处理器，也不会因为取不到 request 而报错。
    if (context.getType() !== "http") {
      return true;
    }

    const request = context.switchToHttp().getRequest();
    const token = this.extractTokenFromHeader(request);

    // 无 token 时不在这里直接拒绝：是否允许匿名进入由 provider 裁决
    const principal = await this.authenticator.authenticate(token);
    if (!principal) {
      throw new UnauthorizedException(
        token ? "Invalid token" : "Missing authentication token",
      );
    }
    request["user"] = principal;
    return true;
  }

  /**
   * token 来源（三种通道）：
   * - Authorization: Bearer（常规请求）
   * - query `?token=`（图片等资源请求）
   * - cookie `ws_token`（html-preview 子资源请求）
   */
  private extractTokenFromHeader(request: Request): string | undefined {
    const [type, token] = request.headers.authorization?.split(" ") ?? [];
    if (type === "Bearer" && token) {
      return token;
    }
    const queryToken = request.query?.token;
    if (typeof queryToken === "string" && queryToken) {
      return queryToken;
    }
    const cookies = (request as any).cookies;
    if (cookies?.ws_token) {
      return cookies.ws_token;
    }
    return undefined;
  }
}
