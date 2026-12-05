import { Injectable, Logger } from "@nestjs/common";
import { AccountFileStore } from "../account-file.store";
import {
  BUILTIN_AUTH_PROVIDER,
  BUILTIN_PRINCIPAL_ID,
  type AuthMethodDescriptor,
  type AuthPrincipal,
  type AuthProviderDescriptor,
  type AuthProviderPort,
  type AuthSession,
  type PasswordInput,
} from "./auth-provider.port";

const METHODS: AuthMethodDescriptor[] = [
  { id: "password", kind: "password", label: "账号密码登录" },
];

/**
 * 内置 provider：本地单账户（account.json + 可选密码）
 *
 * 行为与抽出接口之前一致：
 * - 未设密码 → 不需要登录，无凭据的请求直接放行
 * - 设了密码 → 必须用户名 + 密码登录
 * - 免密状态下 /auth/login 用户名匹配即放行（任意密码）
 */
@Injectable()
export class LocalAuthProvider implements AuthProviderPort {
  private readonly logger = new Logger(LocalAuthProvider.name);

  readonly descriptor: AuthProviderDescriptor = {
    id: BUILTIN_AUTH_PROVIDER,
    displayName: "本地账户",
    methods: METHODS,
    managesPassword: true,
    editableProfile: true,
  };

  constructor(private readonly accountStore: AccountFileStore) {}

  /** 是否必须登录（= 是否设了密码） */
  async isAuthRequired(): Promise<boolean> {
    // 必须先等账户加载：预热前读到空账户会把「已设密码」误判为免密而放行
    await this.accountStore.ensureReady();
    return this.accountStore.isPasswordSet();
  }

  async resolveAnonymous(): Promise<AuthPrincipal | null> {
    if (await this.isAuthRequired()) return null;
    return this.principal();
  }

  async resolvePrincipal(session: AuthSession): Promise<AuthPrincipal | null> {
    await this.accountStore.ensureReady();
    if (
      session.provider !== BUILTIN_AUTH_PROVIDER ||
      session.sub !== BUILTIN_PRINCIPAL_ID
    ) {
      return null;
    }
    return this.principal();
  }

  async verifyPassword(input: PasswordInput): Promise<AuthPrincipal | null> {
    await this.accountStore.ensureReady();
    const account = this.accountStore.get();
    if (!account) {
      this.logger.warn("登录失败：账户未初始化");
      return null;
    }
    // 用户名与密码均大小写不敏感，沿用既有行为
    if (account.username.toLowerCase() !== input.username.toLowerCase()) {
      this.logger.warn(`登录失败：用户名不匹配 - ${input.username}`);
      return null;
    }
    // 未设密码（免密模式）：用户名匹配即放行。
    // 免密实例不该有"任何密码都失败"的死路——这与 /auth/auto-login 的放行语义一致。
    if (!this.accountStore.isPasswordSet()) {
      this.logger.debug(`免密模式登录放行 - ${input.username}`);
      return this.principal();
    }
    const ok = await this.accountStore.verifyPassword(input.password);
    if (!ok) {
      this.logger.warn(`登录失败：密码错误 - ${input.username}`);
      return null;
    }
    return this.principal();
  }

  private principal(): AuthPrincipal {
    const view = this.accountStore.getView();
    return {
      id: BUILTIN_PRINCIPAL_ID,
      provider: BUILTIN_AUTH_PROVIDER,
      username: view.username,
      nickname: view.nickname,
      avatarUrl: view.avatarUrl,
      wallpaperUrl: view.wallpaperUrl,
    };
  }
}
