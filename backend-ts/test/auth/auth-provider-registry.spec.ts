import {
  __resetAuthProvidersForTest,
  createAuthProvider,
  getAuthProviderFactory,
  registerAuthProvider,
  resolveAuthProviderName,
} from "../../src/modules/auth/providers/auth-provider-registry";

/**
 * 认证 provider 选择机制回归测试
 *
 * 体例照 test/store/driver-selection.spec.ts：把「选择 → 解析 → 实例」这一段钉死，
 * 防止端口和注册表都写好了、装配路径却漏接一处。
 *
 * 与存储驱动多锁一条契约：指定了非内置的名字却未注册时必须启动失败。
 * 鉴权里静默退回本地账户 = 把要求 SSO 的部署悄悄变成免密可进。
 */
const ENV_KEY = "GUADA_AUTH_PROVIDER";

describe("认证 provider 选择机制", () => {
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env[ENV_KEY];
    delete process.env[ENV_KEY];
    __resetAuthProvidersForTest();
  });

  afterEach(() => {
    if (saved === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = saved;
    __resetAuthProvidersForTest();
  });

  it("缺省 provider 是内置 local", () => {
    expect(resolveAuthProviderName()).toBe("local");
  });

  it("GUADA_AUTH_PROVIDER 覆盖缺省；空串视为未设置", () => {
    process.env[ENV_KEY] = "oidc";
    expect(resolveAuthProviderName()).toBe("oidc");

    process.env[ENV_KEY] = "";
    expect(resolveAuthProviderName()).toBe("local");
  });

  it("内置 local 未被覆盖注册时，退回调用方给的内置实现", () => {
    const builtin = { id: "builtin-local" };

    expect(createAuthProvider(() => builtin)).toBe(builtin);
  });

  it("未注册的非内置名字 → 抛错并提示注册方式（即使传了 fallback 也不退回本地）", () => {
    process.env[ENV_KEY] = "oidc";
    const fallback = jest.fn(() => ({ id: "builtin-local" }));

    expect(() => createAuthProvider(fallback)).toThrow(/认证 provider 未注册：oidc/);
    expect(() => createAuthProvider(fallback)).toThrow(/registerAuthProvider\('oidc'/);
    // 绝不能把「要求 SSO」的部署悄悄变成免密可进
    expect(fallback).not.toHaveBeenCalled();
  });

  it("注册后 createAuthProvider 返回注册实现的实例", () => {
    const custom = { id: "custom-provider" };
    registerAuthProvider("oidc", () => custom);
    process.env[ENV_KEY] = "oidc";

    expect(getAuthProviderFactory()).toBeDefined();
    expect(createAuthProvider()).toBe(custom);
  });

  it("显式覆盖内置 local 也会被装配路径解析到", () => {
    const replacement = { id: "replacement-local" };
    registerAuthProvider("local", () => replacement);

    expect(createAuthProvider(() => ({ id: "builtin-local" }))).toBe(replacement);
  });

  it("同名只构造一次（provider 内部状态不能分裂）", () => {
    const factory = jest.fn(() => ({ id: "custom-provider" }));
    registerAuthProvider("custom", factory);
    process.env[ENV_KEY] = "custom";

    const first = createAuthProvider();
    const second = createAuthProvider();

    expect(second).toBe(first);
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it("重复注册 → 抛错", () => {
    registerAuthProvider("custom", () => ({}));

    expect(() => registerAuthProvider("custom", () => ({}))).toThrow(
      /认证 provider 重复注册：custom/,
    );
  });

  it("注销函数移除注册，并丢弃已构造的实例", () => {
    const factory = jest.fn(() => ({ id: "custom-provider" }));
    const unregister = registerAuthProvider("custom", factory);
    process.env[ENV_KEY] = "custom";

    createAuthProvider();
    unregister();
    registerAuthProvider("custom", () => ({ id: "custom-provider-v2" }));

    expect(createAuthProvider()).toEqual({ id: "custom-provider-v2" });
    expect(factory).toHaveBeenCalledTimes(1);
  });
});
