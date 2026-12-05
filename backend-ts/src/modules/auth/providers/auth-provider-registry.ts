import { Logger } from "@nestjs/common";
import { BUILTIN_AUTH_PROVIDER } from "./auth-provider.port";

/**
 * 认证 provider 注册表
 *
 * 形状照搬存储驱动注册表（common/store/driver-registry.ts）：内置实现随核心发货，
 * 外部包在自己的入口模块里 registerAuthProvider(...)，**先于** Nest 容器创建；
 * GUADA_AUTH_PROVIDER 选择用哪一个，缺省 local。
 *
 * 与存储注册表的一处有意差异：fallback 只在解析结果就是内置缺省（local）时生效。
 * 鉴权里「静默退回本地账户」等于把要求 SSO 的部署悄悄变成免密可进，所以
 * GUADA_AUTH_PROVIDER 指向未注册的名字一律启动失败。
 */

/** provider 名（内置 local；外部包可注册任意名字） */
export type AuthProviderName = typeof BUILTIN_AUTH_PROVIDER | (string & {});

/** provider 工厂：返回该 provider 的实现实例。在 Nest provider 工厂内调用（此时 env 已就绪） */
export type AuthProviderFactory = () => unknown;

const logger = new Logger("AuthProviderRegistry");

/** 已注册的 provider：name -> factory */
const registry = new Map<string, AuthProviderFactory>();

/** 已构造的实例：name -> instance。同名只构造一次，避免 provider 内部状态（如待处理的跳转请求）分裂 */
const instances = new Map<string, unknown>();

/** 注册一个 provider 实现；返回注销函数（测试用） */
export function registerAuthProvider(
  name: AuthProviderName,
  factory: AuthProviderFactory,
): () => void {
  if (registry.has(name)) {
    throw new Error(`认证 provider 重复注册：${name}`);
  }
  registry.set(name, factory);
  return () => {
    registry.delete(name);
    // 注销时同步丢弃实例，避免「已注销但仍被复用」
    instances.delete(name);
  };
}

/** 当前应使用的 provider 名：GUADA_AUTH_PROVIDER > 内置 local */
export function resolveAuthProviderName(): AuthProviderName {
  return process.env.GUADA_AUTH_PROVIDER || BUILTIN_AUTH_PROVIDER;
}

/** 取 provider 工厂。未注册返回 undefined（由 createAuthProvider 决定是报错还是退回内置实现） */
export function getAuthProviderFactory(
  name?: AuthProviderName,
): AuthProviderFactory | undefined {
  return registry.get(name ?? resolveAuthProviderName());
}

/**
 * 构造当前应使用的 provider 实例。
 * @param fallback 内置实现（仅当解析结果就是内置缺省名、且没人覆盖注册时使用）
 * @throws 指定了非内置的名字却未注册（启动失败，不静默退化）
 */
export function createAuthProvider<T>(fallback?: () => T): T {
  const name = resolveAuthProviderName();
  const factory = getAuthProviderFactory(name);
  if (!factory) {
    if (fallback && name === BUILTIN_AUTH_PROVIDER) {
      logger.debug(`认证 provider ${name} 未注册，使用内置实现`);
      return fallback();
    }
    throw new Error(
      `认证 provider 未注册：${name}。` +
        `外部包需在应用启动前调用 registerAuthProvider('${name}', ...)。`,
    );
  }

  // 同名只构造一次（见上方 instances 注释）
  if (!instances.has(name)) {
    instances.set(name, factory());
  }
  return instances.get(name) as T;
}

/** 测试用：清空注册表（不用于生产） */
export function __resetAuthProvidersForTest(): void {
  registry.clear();
  instances.clear();
}
