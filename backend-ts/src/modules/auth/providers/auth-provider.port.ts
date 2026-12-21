/**
 * 认证 provider 端口
 *
 * 把「怎么证明是你」从单账户实现里抽出来：内置 local（account.json + 可选密码）
 * 是缺省实现；外部包通过 registerAuthProvider 注册自己的实现（对接已有的账户体系），
 * 用 GUADA_AUTH_PROVIDER 选择，见 auth-provider-registry.ts。
 *
 * 三件事刻意分开：
 * - 登录流程与身份来源 → 本端口（可替换）
 * - 会话令牌的签发与校验 → SessionTokenService（所有 provider 共用；外部登录成功后
 *   仍签发本应用 JWT，`?token=` / WS 子协议 / cookie 三条传输通道因此不用改）
 * - 请求主体 → AuthPrincipal（取代「永远是单例账户」的 request.user）
 *
 * 依赖方向单向：核心源码不出现任何外部包名；外部包 import 核心。
 * 设计文档：docs/design/auth-provider-architecture.md
 */

export const AUTH_PROVIDER_PORT = "AuthProviderPort";

/** 内置缺省 provider 的名字（也是 GUADA_AUTH_PROVIDER 的缺省值） */
export const BUILTIN_AUTH_PROVIDER = "local";

/** 内置本地账户的主体 id：单账户没有主键，用固定值 */
export const BUILTIN_PRINCIPAL_ID = "local";

/** 请求主体：守卫解析后挂到 request.user */
export interface AuthPrincipal {
  /** 稳定主体 id：本地账户为 BUILTIN_PRINCIPAL_ID；外部体系为 "<issuer>|<sub>" */
  id: string;
  provider: string;
  username: string;
  nickname: string | null;
  avatarUrl: string | null;
  wallpaperUrl: string | null;
}

/** 会话令牌载荷 */
export interface AuthSession {
  sub: string;
  provider: string;
  /**
   * 会话 Cookie 是否为持久 Cookie（「记住我」）。
   * 续期时沿用同一形态；旧令牌缺省该字段时按持久 Cookie 处理，避免升级后丢掉桌面端登录态。
   */
  persistent?: boolean;
}

export type AuthMethodKind = "password" | "redirect";

/** 登录方式描述：登录页据此渲染账号密码表单或跳转按钮 */
export interface AuthMethodDescriptor {
  id: string;
  kind: AuthMethodKind;
  /** 登录入口的文案 */
  label: string;
}

export interface AuthProviderDescriptor {
  id: string;
  displayName: string;
  methods: AuthMethodDescriptor[];
  /** 设 / 改 / 清除密码是否有意义（密码由外部体系托管时为 false） */
  managesPassword: boolean;
  /** 用户名 / 昵称 / 头像是否本地可改 */
  editableProfile: boolean;
}

export interface PasswordInput {
  username: string;
  password: string;
}

export interface RedirectBegin {
  authorizeUrl: string;
  state: string;
}

export interface RedirectCallback {
  code?: string;
  state?: string;
  [key: string]: string | undefined;
}

export interface AuthProviderPort {
  readonly descriptor: AuthProviderDescriptor;

  /** 无凭据的请求是否必须先登录（取代散落各处的 isPasswordSet() 判断） */
  isAuthRequired(): Promise<boolean>;

  /** 免登录直通：provider 允许匿名进入时返回主体，否则返回 null */
  resolveAnonymous(): Promise<AuthPrincipal | null>;

  /** 会话令牌 → 主体；令牌无效或主体已不可用时返回 null */
  resolvePrincipal(session: AuthSession): Promise<AuthPrincipal | null>;

  /** 账号密码登录：校验失败返回 null（不抛，由调用方统一回 401） */
  verifyPassword?(input: PasswordInput): Promise<AuthPrincipal | null>;

  /** 跳转式登录：生成授权地址与 state */
  beginRedirect?(methodId: string): Promise<RedirectBegin>;

  /** 跳转式登录：回调换取主体；state / code 非法或不被允许时抛 400 / 403 */
  completeRedirect?(methodId: string, callback: RedirectCallback): Promise<AuthPrincipal>;
}

/**
 * 「是否设了本地密码」——只有托管密码的 provider 才有这个概念。
 * 外部体系下恒为 false：那边「需要登录」为真，但密码不归本应用管。
 */
export function isLocalPasswordSet(
  provider: AuthProviderPort,
  authRequired: boolean,
): boolean {
  return authRequired && provider.descriptor.managesPassword;
}
