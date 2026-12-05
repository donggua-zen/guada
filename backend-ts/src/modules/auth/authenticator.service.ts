import { Inject, Injectable } from "@nestjs/common";
import {
  AUTH_PROVIDER_PORT,
  type AuthPrincipal,
  type AuthProviderPort,
} from "./providers/auth-provider.port";
import { SessionTokenService } from "./session-token.service";

/**
 * 「请求 → 主体」的唯一裁决点
 *
 * HTTP 守卫、事件 WebSocket、终端 WebSocket、html-preview 的手写校验都走这里；
 * 「不需要登录时无凭据也放行」只在本处判断一次，不再散落到各个入口。
 */
@Injectable()
export class AuthenticatorService {
  constructor(
    @Inject(AUTH_PROVIDER_PORT) private readonly provider: AuthProviderPort,
    private readonly sessionToken: SessionTokenService,
  ) {}

  /**
   * @param token 请求携带的令牌，可以没有
   * @returns 主体；凭据缺失且需要登录、令牌无效、或主体已不可用时返回 null
   */
  async authenticate(token?: string | null): Promise<AuthPrincipal | null> {
    if (!token) {
      return this.provider.resolveAnonymous();
    }
    const session = await this.sessionToken.verify(token);
    if (!session) return null;
    return this.provider.resolvePrincipal(session);
  }
}
