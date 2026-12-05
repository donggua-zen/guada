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

/** 登录凭据（与 LoginResponse 同形，后端不返回 tokenType） */
export interface AuthCredentials {
  accessToken: string;
  user: User;
}

/**
 * 认证与账户 API（单账户）
 *
 * 登录方式由后端的认证 provider 决定（见 GET /auth/status）：
 * - 不需要登录时 `/auth/auto-login` 直接签发凭据；
 * - 账号密码走 `/auth/login`；
 * - 跳转式登录（如 OIDC）先 `/auth/authorize` 拿授权地址，回来后 `/auth/callback` 换凭据。
 */
export interface AuthApi {
  getAuthStatus(): Promise<AuthStatus>;
  login(credentials: LoginRequest): Promise<LoginResponse>;
  autoLogin(): Promise<AuthCredentials>;
  authorize(methodId?: string): Promise<AuthorizeResult>;
  completeLogin(methodId: string, code: string, state: string): Promise<AuthCredentials>;
  getProfile(): Promise<User>;
  updateProfile(data: UpdateProfilePayload): Promise<User>;
  changePassword(
    oldPassword: string | undefined,
    newPassword: string,
  ): Promise<PasswordOperationResult>;
  clearPassword(): Promise<PasswordOperationResult>;
}

export const authApi: AuthApi = {
  async getAuthStatus(this: ApiContext) {
    return await this._request<AuthStatus>("/auth/status");
  },

  async login(this: ApiContext, credentials: LoginRequest) {
    return await this._request<LoginResponse>("/auth/login", {
      method: "POST",
      data: credentials,
    });
  },

  async autoLogin(this: ApiContext) {
    return await this._request<AuthCredentials>("/auth/auto-login", {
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
    return await this._request<AuthCredentials>("/auth/callback", {
      method: "POST",
      data: { methodId, code, state },
    });
  },

  async getProfile(this: ApiContext) {
    return await this._request<User>("/user/profile");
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
