import { Injectable } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import {
  BUILTIN_AUTH_PROVIDER,
  BUILTIN_PRINCIPAL_ID,
  type AuthSession,
} from "./providers/auth-provider.port";

/**
 * 会话令牌：签发与校验的唯一出口
 *
 * 令牌是自包含 JWT，沿用既有配置（JWT_SECRET / JWT_EXPIRES_IN，缺省 7 天）——
 * 它要经 `?token=`、WS 子协议、cookie 三条通道传输，换成需要查库的会话就得重做传输层。
 *
 * 兼容：升级前签发的载荷只有 { username }（没有 sub / provider）。那种令牌只可能出自
 * 内置本地账户，这里仍按本地主体解析，升级后已登录的用户不会被登出。
 */
@Injectable()
export class SessionTokenService {
  constructor(private readonly jwtService: JwtService) {}

  sign(session: AuthSession): string {
    return this.jwtService.sign({ sub: session.sub, provider: session.provider });
  }

  /** 校验并解析会话；无效或过期返回 null（不抛） */
  async verify(token: string): Promise<AuthSession | null> {
    let payload: unknown;
    try {
      payload = await this.jwtService.verifyAsync(token);
    } catch {
      return null;
    }
    return normalizeSessionPayload(payload);
  }
}

/** 把 JWT 载荷归一为会话；形态不合法返回 null */
export function normalizeSessionPayload(payload: unknown): AuthSession | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  if (typeof p.sub === "string" && p.sub && typeof p.provider === "string" && p.provider) {
    return { sub: p.sub, provider: p.provider };
  }
  if (typeof p.username === "string" && p.username) {
    return { sub: BUILTIN_PRINCIPAL_ID, provider: BUILTIN_AUTH_PROVIDER };
  }
  return null;
}
