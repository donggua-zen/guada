import { Inject, Injectable } from "@nestjs/common";
import { SessionTokenService } from "../session-token.service";
import {
  AUTH_PROVIDER_PORT,
  type AuthProviderPort,
} from "../providers/auth-provider.port";
import type {
  CredentialOutcome,
  CredentialVerifier,
} from "./credential-verifier.port";

/**
 * 会话 Cookie 验证器（浏览器）
 *
 * Cookie 值即 JWT：校验签名与有效期后，交给 provider 解析成主体。
 * provider 解析不出主体（例如 OIDC 镜像已换人）同样视为无效凭据。
 */
@Injectable()
export class SessionCookieVerifier implements CredentialVerifier {
  readonly kind = "session-cookie" as const;

  constructor(
    private readonly sessionToken: SessionTokenService,
    @Inject(AUTH_PROVIDER_PORT) private readonly provider: AuthProviderPort,
  ) {}

  async verify(value: string): Promise<CredentialOutcome> {
    const session = await this.sessionToken.verify(value);
    if (!session) return { status: "invalid" };
    const principal = await this.provider.resolvePrincipal(session);
    return principal
      ? { status: "authenticated", principal }
      : { status: "invalid" };
  }
}
