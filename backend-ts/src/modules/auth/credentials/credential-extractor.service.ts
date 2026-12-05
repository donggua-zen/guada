import { Injectable } from "@nestjs/common";
import { readCookie } from "../../../common/utils/cookie.util";
import {
  type CredentialCandidate,
  type CredentialMaterials,
} from "./credential-verifier.port";
import { SESSION_COOKIE_NAME } from "../session-cookie.service";

/** Authorization 头的前缀（大小写不敏感匹配 "Bearer "） */
const BEARER_PREFIX = /^bearer\s+/i;

/**
 * 凭据提取器
 *
 * 只负责「请求里有哪些凭据」，不做校验。产出按优先级排序的候选列表：
 * 1. 会话 Cookie（浏览器）
 * 2. Authorization（非浏览器客户端；本次版本尚未支持，交由裁决点判为不支持）
 *
 * 提取与校验分开，是为了让 CSRF 中间件也能复用同一套判断（它只关心凭据类型），
 * 而未来加 Token 时只需要在这里多一条分支。
 */
@Injectable()
export class CredentialExtractor {
  extract(materials: CredentialMaterials): CredentialCandidate[] {
    const candidates: CredentialCandidate[] = [];

    const sessionCookie = readCookie(materials.cookie, SESSION_COOKIE_NAME);
    if (sessionCookie) {
      candidates.push({ kind: "session-cookie", value: sessionCookie });
    }

    const authorization = materials.authorization?.trim();
    if (authorization) {
      const bearer = BEARER_PREFIX.test(authorization)
        ? authorization.replace(BEARER_PREFIX, "").trim()
        : authorization;
      if (bearer) {
        candidates.push({ kind: "api-token", value: bearer });
      }
    }

    return candidates;
  }
}
