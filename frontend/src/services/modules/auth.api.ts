import type { ApiContext } from "./api-context";
import type {
  AuthStatus,
  LoginRequest,
  LoginResponse,
  User,
} from "@/types/service";

/** updateProfile 请求体（镜像后端 user.service.updateProfile 参数表） */
export interface UpdateProfilePayload {
  username?: string
  nickname?: string
  avatarUrl?: string
  wallpaperUrl?: string | null
}

/** 密码操作结果（changePassword / clearPassword 共用） */
export interface PasswordOperationResult {
  success: boolean
  passwordSet: boolean
}

/** 跳转式登录：后端给出的授权地址与 state（原样带回回调） */
export interface AuthorizeResult {
  authorizeUrl: string;
  state: string;
}

/** 登录/跳转回调结果：凭据在 HttpOnly Cookie 里，响应体只有用户视图 */
export interface AuthResult {
  user: User;
}

/** 认证探测的超时覆盖：移动端回前台时半开连接可能一直挂到全局 60s */
export interface AuthProbeOptions {
  timeout?: number;
}

/**
 * 认证与账户 API（单账户）
 *
 * 登录方式由后端的认证 provider 决定（见 GET /auth/status）：
 * - 不需要登录时 `/auth/auto-login` 直接下发会话 Cookie；
 * - 账号密码走 `/auth/login`；
 * - 跳转式登录（如 OIDC）先 `/auth/authorize` 拿授权地址，回来后 `/auth/callback` 换 Cookie。
 *
 * 浏览器侧不持有任何令牌：请求自动携带会话 Cookie，登出由服务端清除 Cookie。
 */
export interface AuthApi {
  getAuthStatus(options?: AuthProbeOptions): Promise<AuthStatus>;
  login(credentials: LoginRequest): Promise<LoginResponse>;
  autoLogin(): Promise<AuthResult>;
  /** 退出登录：服务端清除会话 Cookie（无状态 JWT，不做吊销） */
  logout(): Promise<{ success: boolean }>;
  authorize(methodId?: string): Promise<AuthorizeResult>;
  completeLogin(methodId: string, code: string, state: string): Promise<AuthResult>;
  getProfile(options?: AuthProbeOptions): Promise<User>;
  updateProfile(data: UpdateProfilePayload): Promise<User>;
  changePassword(
    oldPassword: string | undefined,
    newPassword: string,
  ): Promise<PasswordOperationResult>;
  clearPassword(): Promise<PasswordOperationResult>;
}

export const authApi: AuthApi = {
  async getAuthStatus(this: ApiContext, options?: AuthProbeOptions) {
    return await this._request<AuthStatus>("/auth/status", options);
  },

  async login(this: ApiContext, credentials: LoginRequest) {
    return await this._request<LoginResponse>("/auth/login", {
      method: "POST",
      data: credentials,
    });
  },

  async autoLogin(this: ApiContext) {
    return await this._request<AuthResult>("/auth/auto-login", {
      method: "POST",
    });
  },

  async logout(this: ApiContext) {
    return await this._request<{ success: boolean }>("/auth/logout", {
      method: "POST",
    });
  },

  async authorize(this: ApiContext, methodId?: string) {
    return await this._request<AuthorizeResult>("/auth/authorize", {
      method: "POST",
      data: { methodId },
    });
  },

  async completeLogin(this: ApiContext, methodId: string, code: string, state: string) {
    return await this._request<AuthResult>("/auth/callback", {
      method: "POST",
      data: { methodId, code, state },
    });
  },

  async getProfile(this: ApiContext, options?: AuthProbeOptions) {
    return await this._request<User>("/user/profile", options);
  },

  async updateProfile(this: ApiContext, data: UpdateProfilePayload) {
    return await this._request<User>("/user/profile", { method: "PUT", data });
  },

  async changePassword(
    this: ApiContext,
    oldPassword: string | undefined,
    newPassword: string,
  ) {
    return await this._request<PasswordOperationResult>("/user/password/change", {
      method: "POST",
      data: { oldPassword, newPassword },
    });
  },

  /** 清除密码 → 回到免登录模式 */
  async clearPassword(this: ApiContext) {
    return await this._request<PasswordOperationResult>("/user/password", { method: "DELETE" });
  },
};
