import { Inject, Injectable } from "@nestjs/common";
import {
  AUTH_PROVIDER_PORT,
  type AuthPrincipal,
  type AuthProviderPort,
} from "./providers/auth-provider.port";
import { CredentialExtractor } from "./credentials/credential-extractor.service";
import { getCredentialVerifier } from "./credentials/credential-verifier.registry";
import type { CredentialMaterials } from "./credentials/credential-verifier.port";

/**
 * 「请求 → 主体」的唯一裁决点
 *
 * HTTP 守卫、事件 WebSocket、终端 WebSocket 都走这里；「不需要登录时无凭据也放行」
 * 只在本处判断一次。凭据校验交给注册表里的验证器（本次只有会话 Cookie）。
 *
 * 结果区分四种情况，调用方据此给出准确的错误码，绝不把
 * 「带了凭据但不可用」降级成「匿名」：
 * - authenticated：拿到主体
 * - missing：没有凭据且当前部署要求登录
 * - invalid：凭据存在但无效/主体不可用
 * - unsupported：凭据类型本次版本不支持（例如 Authorization: Bearer，未来给客户端用）
 */
export type AuthenticationResult =
  | { status: "authenticated"; principal: AuthPrincipal }
  | { status: "missing" }
  | { status: "invalid" }
  | { status: "unsupported" };

/** 凭据类型不受支持时的统一提示（守卫与 WebSocket 共用） */
export const UNSUPPORTED_CREDENTIAL_MESSAGE =
  "不支持的认证方式：浏览器请使用登录后的会话 Cookie；非浏览器客户端暂未开放";

@Injectable()
export class AuthenticatorService {
  constructor(
    @Inject(AUTH_PROVIDER_PORT) private readonly provider: AuthProviderPort,
    private readonly extractor: CredentialExtractor,
  ) {}

  async authenticate(materials: CredentialMaterials): Promise<AuthenticationResult> {
    const candidates = this.extractor.extract(materials);

    if (candidates.length === 0) {
      const principal = await this.provider.resolveAnonymous();
      return principal
        ? { status: "authenticated", principal }
        : { status: "missing" };
    }

    let sawUnsupported = false;
    for (const candidate of candidates) {
      const verifier = getCredentialVerifier(candidate.kind);
      if (!verifier) {
        sawUnsupported = true;
        continue;
      }
      const outcome = await verifier.verify(candidate.value);
      if (outcome.status === "authenticated") return outcome;
      if (outcome.status === "invalid") return { status: "invalid" };
    }

    return sawUnsupported ? { status: "unsupported" } : { status: "invalid" };
  }
}
