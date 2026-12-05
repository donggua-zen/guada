import type { AuthPrincipal } from "../providers/auth-provider.port";

/**
 * 凭据验证器端口
 *
 * 「凭据」指请求携带的可证明身份的材料。本次只有浏览器会话 Cookie 一种；
 * 未来的非浏览器客户端（CLI、原生 App、第三方）会新增不透明 API Token，
 * 届时只需：
 * 1. 在 CredentialExtractor 里把 `Authorization` 分支接入（产出 `api-token` 候选）；
 * 2. 实现并注册一个 `kind: "api-token"` 的 CredentialVerifier。
 * 守卫、裁决点、CSRF、WebSocket 都不需要改。
 */

/** 凭据类型；新增类型时在这里扩展联合类型 */
export type CredentialKind = "session-cookie" | "api-token";

/** 从请求里提取出的一条候选凭据 */
export interface CredentialCandidate {
  kind: CredentialKind;
  /** 原始凭据值（Cookie 值 / Token 值） */
  value: string;
}

/** 请求携带的凭据原材料（各通道的原始请求头值，未解析） */
export interface CredentialMaterials {
  /** Cookie 请求头原文 */
  cookie?: string;
  /** Authorization 请求头原文 */
  authorization?: string;
}

/** 一条凭据的校验结果 */
export type CredentialOutcome =
  | { status: "authenticated"; principal: AuthPrincipal }
  | { status: "invalid" };

/** 验证器：把某种凭据的值换成主体 */
export interface CredentialVerifier {
  readonly kind: CredentialKind;
  verify(value: string): Promise<CredentialOutcome>;
}
