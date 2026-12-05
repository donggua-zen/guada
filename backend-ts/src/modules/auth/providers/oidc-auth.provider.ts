import * as path from "node:path";
import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { randomBytes } from "node:crypto";
import {
  OidcAccountStore,
  type OidcAccountRecord,
} from "../oidc-account.store";
import {
  type AuthMethodDescriptor,
  type AuthPrincipal,
  type AuthProviderDescriptor,
  type AuthProviderPort,
  type AuthSession,
  type RedirectBegin,
  type RedirectCallback,
} from "./auth-provider.port";
import {
  OidcClient,
  OidcError,
  loadOidcConfigFromEnv,
  type OidcConfig,
  type OidcIdentity,
} from "./oidc/oidc-client";

export const OIDC_AUTH_PROVIDER_ID = "oidc";
export const OIDC_AUTH_METHOD_ID = "oidc";

/** 待处理的跳转登录请求：发起 → IdP → 回调，通常几十秒内完成 */
const REDIRECT_TTL_MS = 10 * 60 * 1000;
/** 未完成请求的上限：/auth/authorize 是公开接口，不能让人无限占内存 */
const MAX_PENDING_REDIRECTS = 1000;

interface PendingRedirect {
  codeVerifier: string;
  nonce: string;
  expiresAt: number;
}

const METHOD: AuthMethodDescriptor = {
  id: OIDC_AUTH_METHOD_ID,
  kind: "redirect",
  label: "使用统一登录",
};

/**
 * 外部登录 provider：OIDC / OAuth2 授权码流程
 *
 * 单用户模型：白名单内的任何一个外部账号登录成功，都映射为本实例的唯一用户。
 * 因此白名单是必填项（见 loadOidcConfigFromEnv）——能登录 IdP ≠ 应该拥有本实例。
 *
 * 流程：
 *   beginRedirect    生成 state / PKCE / nonce，在内存里记下，返回授权地址
 *   completeRedirect 校验 state（一次性、限时）→ 换令牌 → 校验 ID 令牌 → 过白名单
 *                    → 把资料写进本地镜像 → 返回主体
 * 之后由 AuthService 签发本应用的会话令牌，传输层与本地账户完全一致。
 */
export class OidcAuthProvider implements AuthProviderPort {
  readonly descriptor: AuthProviderDescriptor;
  private readonly pending = new Map<string, PendingRedirect>();

  constructor(
    private readonly config: OidcConfig,
    private readonly client: OidcClient,
    private readonly store: OidcAccountStore,
  ) {
    this.descriptor = {
      id: OIDC_AUTH_PROVIDER_ID,
      displayName: config.displayName,
      methods: [{ ...METHOD, label: `使用 ${config.displayName} 登录` }],
      managesPassword: false,
      editableProfile: false,
    };
  }

  /** 外部登录永远是「需要登录」 */
  async isAuthRequired(): Promise<boolean> {
    return true;
  }

  async resolveAnonymous(): Promise<AuthPrincipal | null> {
    return null;
  }

  async resolvePrincipal(session: AuthSession): Promise<AuthPrincipal | null> {
    if (session.provider !== OIDC_AUTH_PROVIDER_ID) return null;
    const record = await this.store.read();
    if (!record || record.id !== session.sub) return null;
    return toPrincipal(record);
  }

  async beginRedirect(_methodId: string): Promise<RedirectBegin> {
    const state = randomBytes(24).toString("base64url");
    const start = await this.client.startLogin(this.config, state);

    this.prunePending();
    this.pending.set(state, {
      codeVerifier: start.codeVerifier,
      nonce: start.nonce,
      expiresAt: Date.now() + REDIRECT_TTL_MS,
    });
    // Map 保持插入序：超限时淘汰最早的一条
    if (this.pending.size > MAX_PENDING_REDIRECTS) {
      const oldest = this.pending.keys().next().value;
      if (oldest !== undefined) this.pending.delete(oldest);
    }

    return { authorizeUrl: start.authorizeUrl, state };
  }

  async completeRedirect(
    _methodId: string,
    callback: RedirectCallback,
  ): Promise<AuthPrincipal> {
    const state = callback.state;
    const entry = state ? this.pending.get(state) : undefined;
    // 过期要在这里当场判断：prunePending 只在下一次发起登录时才跑
    if (!entry || entry.expiresAt <= Date.now()) {
      if (entry) this.pending.delete(state as string);
      throw new BadRequestException("登录请求无效或已过期，请重新发起登录");
    }
    // 一次性：无论成败都作废，阻止同一个授权码被重放
    this.pending.delete(state as string);
    if (!callback.code) {
      throw new BadRequestException("缺少授权码");
    }

    let identity: OidcIdentity;
    try {
      identity = await this.client.finishLogin(this.config, callback.code, {
        codeVerifier: entry.codeVerifier,
        nonce: entry.nonce,
      });
    } catch (err) {
      if (err instanceof OidcError) {
        if (err.code === "not_allowed") throw new ForbiddenException(err.message);
        throw new BadRequestException(err.message);
      }
      throw err;
    }

    const record: OidcAccountRecord = {
      id: principalIdOf(identity),
      issuer: identity.issuer,
      subject: identity.subject,
      username: identity.username,
      nickname: identity.nickname,
      avatarUrl: identity.avatarUrl,
      updatedAt: new Date().toISOString(),
    };
    await this.store.write(record);
    return toPrincipal(record);
  }

  private prunePending(): void {
    const now = Date.now();
    for (const [state, entry] of this.pending) {
      if (entry.expiresAt <= now) this.pending.delete(state);
    }
  }
}

function principalIdOf(identity: OidcIdentity): string {
  return `${identity.issuer}|${identity.subject}`;
}

function toPrincipal(record: OidcAccountRecord): AuthPrincipal {
  return {
    id: record.id,
    provider: OIDC_AUTH_PROVIDER_ID,
    username: record.username,
    nickname: record.nickname,
    avatarUrl: record.avatarUrl,
    // 壁纸是本机外观偏好，不属于外部体系的资料，始终取 account.json
    wallpaperUrl: null,
  };
}

/**
 * 按环境变量构造内置 OIDC provider（注册表的工厂在 Nest 装配 provider 时调用，
 * 此时 env 已就绪）。配置缺失在这里就抛，启动失败。
 */
export function createOidcAuthProviderFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): OidcAuthProvider {
  const settingsDir = env.SETTINGS_DIR || path.join(process.cwd(), ".config");
  return new OidcAuthProvider(
    loadOidcConfigFromEnv(env),
    new OidcClient(),
    new OidcAccountStore(settingsDir),
  );
}
