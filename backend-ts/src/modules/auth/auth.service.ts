import { BadRequestException, Inject, Injectable } from "@nestjs/common";
import { UrlService } from "../../common/services/url.service";
import { AccountFileStore } from "./account-file.store";
import { AuthUserView, toUserView } from "./auth-user-view";
import {
  AUTH_PROVIDER_PORT,
  isLocalPasswordSet,
  type AuthMethodDescriptor,
  type AuthPrincipal,
  type AuthProviderDescriptor,
  type AuthProviderPort,
  type RedirectBegin,
  type RedirectCallback,
} from "./providers/auth-provider.port";
import {
  SessionTokenService,
  type SessionSignOptions,
} from "./session-token.service";

export interface AuthStatus {
  /** 是否设了本地密码（只有托管密码的 provider 才可能为 true；保留给前端的旧逻辑） */
  passwordSet: boolean;
  /** 无凭据的请求是否必须先登录 */
  authRequired: boolean;
  provider: AuthProviderDescriptor;
}

export interface AuthCredentials {
  accessToken: string;
  user: AuthUserView;
}

/**
 * 认证服务：登录入口的编排层
 *
 * 身份校验交给 AUTH_PROVIDER_PORT（见 providers/），这里只负责
 * 「校验通过 → 签发会话令牌 → 组装用户视图」。
 */
@Injectable()
export class AuthService {
  constructor(
    @Inject(AUTH_PROVIDER_PORT) private readonly provider: AuthProviderPort,
    private readonly sessionToken: SessionTokenService,
    private readonly accountStore: AccountFileStore,
    private readonly urlService: UrlService,
  ) {}

  /** 前端据此决定是直接进入、走登录页，还是跳转外部登录 */
  async getStatus(): Promise<AuthStatus> {
    const authRequired = await this.provider.isAuthRequired();
    return {
      passwordSet: isLocalPasswordSet(this.provider, authRequired),
      authRequired,
      provider: this.provider.descriptor,
    };
  }

  /** 账号密码登录；校验失败返回 null（不区分用户名或密码错误） */
  async loginWithPassword(
    username: string,
    password: string,
    options: SessionSignOptions = {},
  ): Promise<AuthCredentials | null> {
    const principal = await this.provider.verifyPassword?.({ username, password });
    return principal ? this.issueCredentials(principal, options) : null;
  }

  /** 跳转式登录（如 OIDC）：生成授权地址；前端带上 state 跳过去，回来后调 completeRedirect */
  async beginRedirect(methodId?: string): Promise<RedirectBegin> {
    const method = this.resolveRedirectMethod(methodId);
    return this.provider.beginRedirect!(method.id);
  }

  /** 跳转式登录回调：code + state 换成本应用凭据（与 loginWithPassword 同形） */
  async completeRedirect(
    methodId: string | undefined,
    callback: RedirectCallback,
  ): Promise<AuthCredentials> {
    const method = this.resolveRedirectMethod(methodId);
    const principal = await this.provider.completeRedirect!(method.id, callback);
    // 跳转登录没有「记住我」选项，沿用既有语义：浏览器会话 Cookie
    return this.issueCredentials(principal, { persistent: false });
  }

  /**
   * 不需要登录时的自动进入（取代原先独立的 autoLoginEnabled 开关）。
   * @returns 凭据；需要登录时返回 null（此时必须显式登录）
   */
  async autoLogin(): Promise<AuthCredentials | null> {
    const principal = await this.provider.resolveAnonymous();
    // 免密自动进入沿用既有语义：浏览器会话 Cookie
    return principal ? this.issueCredentials(principal, { persistent: false }) : null;
  }

  /** 为已通过校验的主体签发登录凭据 */
  async issueCredentials(
    principal: AuthPrincipal,
    options: SessionSignOptions = {},
  ): Promise<AuthCredentials> {
    const authRequired = await this.provider.isAuthRequired();
    return {
      accessToken: this.sessionToken.sign(
        {
          sub: principal.id,
          provider: principal.provider,
        },
        options,
      ),
      user: toUserView(
        principal,
        {
          passwordSet: isLocalPasswordSet(this.provider, authRequired),
          wallpaperUrl: this.accountStore.getView().wallpaperUrl,
        },
        this.urlService,
      ),
    };
  }

  /** 按 id 找跳转式登录方式；不传 id 时取第一个。provider 没有跳转方式 → 400 */
  private resolveRedirectMethod(methodId?: string): AuthMethodDescriptor {
    const methods = this.provider.descriptor.methods.filter((m) => m.kind === "redirect");
    const method = methodId ? methods.find((m) => m.id === methodId) : methods[0];
    if (!method || !this.provider.beginRedirect || !this.provider.completeRedirect) {
      throw new BadRequestException("当前登录方式不支持跳转登录");
    }
    return method;
  }
}

