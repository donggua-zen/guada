import { Logger } from "@nestjs/common";
import type {
  CredentialKind,
  CredentialVerifier,
} from "./credential-verifier.port";

/**
 * 凭据验证器注册表
 *
 * 形状沿用 providers/auth-provider-registry.ts：模块加载期 / 模块初始化期注册，
 * 裁决点按种类查找。内置只注册 session-cookie；未来接入 Token 时注册
 * `kind: "api-token"` 的验证器即可，不需要改裁决点本身。
 */
const logger = new Logger("CredentialVerifierRegistry");

const registry = new Map<CredentialKind, CredentialVerifier>();

/** 注册一个验证器；同一种凭据只允许一个验证器（重复注册直接报错） */
export function registerCredentialVerifier(verifier: CredentialVerifier): () => void {
  if (registry.has(verifier.kind)) {
    throw new Error(`凭据验证器重复注册：${verifier.kind}`);
  }
  registry.set(verifier.kind, verifier);
  logger.debug(`已注册凭据验证器：${verifier.kind}`);
  return () => {
    registry.delete(verifier.kind);
  };
}

/** 取某类凭据的验证器；未注册返回 undefined（由裁决点判为「不支持」） */
export function getCredentialVerifier(
  kind: CredentialKind,
): CredentialVerifier | undefined {
  return registry.get(kind);
}

/** 测试用：清空注册表 */
export function __resetCredentialVerifiersForTest(): void {
  registry.clear();
}
