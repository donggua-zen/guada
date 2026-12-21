import { Injectable } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import {
  BUILTIN_AUTH_PROVIDER,
  BUILTIN_PRINCIPAL_ID,
  type AuthSession,
} from "./providers/auth-provider.port";

/** 签发选项：persistent 决定续期时 Cookie 延续持久还是浏览器会话形态 */
export interface SessionSignOptions {
  persistent?: boolean;
}

/** 校验后的会话令牌状态（用于滑动续期时保留 Cookie 形态） */
export interface SessionTokenState {
  session: AuthSession;
  /** 持久 Cookie = true；旧令牌缺 persistent 载荷时按 true 处理 */
  persistent: boolean;
  /** 签发时间（epoch 秒） */
  issuedAt?: number;
  /** 过期时间（epoch 秒） */
  expiresAt?: number;
}

/**
 * 会话令牌：签发与校验的唯一出口
 *
 * 令牌是自包含 JWT，沿用既有配置（JWT_SECRET / JWT_EXPIRES_IN，缺省 30 天）——
 * 它要经 `?token=`、WS 子协议、cookie 三条通道传输，换成需要查库的会话就得重做传输层。
 *
 * 滑动续期：每次已认证请求（见 AuthGuard）都会用当前时间重新签发一张有效期为
 * JWT_EXPIRES_IN 的新令牌并刷新 Cookie，不设绝对上限；只要在有效期内继续使用，
 * 会话就会一直续下去。载荷不记录首次登录时间，因此不存在「最多登录 N 天」的硬上限。
 *
 * 兼容：升级前签发的载荷只有 { username }（没有 sub / provider）。那种令牌只可能出自
 * 内置本地账户，这里仍按本地主体解析，升级后已登录的用户不会被登出。
 */
@Injectable()
export class SessionTokenService {
  constructor(private readonly jwtService: JwtService) {}

  sign(session: AuthSession, options: SessionSignOptions = {}): string {
    const persistent = options.persistent ?? session.persistent;
    const payload: Record<string, unknown> = {
      sub: session.sub,
      provider: session.provider,
    };
    if (typeof persistent === "boolean") payload.persistent = persistent;
    return this.jwtService.sign(payload);
  }

  /** 校验并解析会话；无效或过期返回 null（不抛） */
  async verify(token: string): Promise<AuthSession | null> {
    const state = await this.verifyState(token);
    return state?.session ?? null;
  }

  /** 校验并返回续期所需的令牌状态；无效或过期返回 null（不抛） */
  async verifyState(token: string): Promise<SessionTokenState | null> {
    let payload: unknown;
    try {
      payload = await this.jwtService.verifyAsync(token);
    } catch {
      return null;
    }
    const session = normalizeSessionPayload(payload);
    if (!session) return null;
    const p = payload as Record<string, unknown>;
    return {
      session,
      persistent: typeof p.persistent === "boolean" ? p.persistent : true,
      issuedAt: typeof p.iat === "number" ? p.iat : undefined,
      expiresAt: typeof p.exp === "number" ? p.exp : undefined,
    };
  }
}

/** 把 JWT 载荷归一为会话；形态不合法返回 null */
export function normalizeSessionPayload(payload: unknown): AuthSession | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  const persistent = typeof p.persistent === "boolean" ? { persistent: p.persistent } : {};
  if (typeof p.sub === "string" && p.sub && typeof p.provider === "string" && p.provider) {
    return { sub: p.sub, provider: p.provider, ...persistent };
  }
  if (typeof p.username === "string" && p.username) {
    return { sub: BUILTIN_PRINCIPAL_ID, provider: BUILTIN_AUTH_PROVIDER, ...persistent };
  }
  return null;
}
