import { createParamDecorator, ExecutionContext } from "@nestjs/common";
import type { AuthPrincipal } from "./providers/auth-provider.port";

/**
 * 注入当前请求的主体（由 AuthGuard 挂到 request.user）。
 * 公开路由上没有守卫挂载，值为 undefined。
 */
export const CurrentUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthPrincipal | undefined =>
    ctx.switchToHttp().getRequest()?.user,
);
