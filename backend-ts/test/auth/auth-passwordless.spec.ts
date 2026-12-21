import { BadRequestException, UnauthorizedException } from "@nestjs/common";
import { LocalAuthProvider } from "../../src/modules/auth/providers/local-auth.provider";
import { AuthService } from "../../src/modules/auth/auth.service";
import { AuthController } from "../../src/modules/auth/auth.controller";

/**
 * 免密（passwordHash=null）登录语义。
 *
 * 背景：免密实例上 /auth/login 曾对任何密码都返回 401，
 * 一旦前端落到登录页用户就被永久锁在门外（见 docs/design/single-account.md
 * "不该有把用户锁在门外自己的数据之外的设计"）。
 * 这里锁定修复后的语义：未设密码时用户名匹配即放行。
 *
 * 抽出 AuthProviderPort 之后，这些语义分两层守护：
 * - LocalAuthProvider：身份校验本身（用户名 / 密码 / 是否需要登录）
 * - AuthService / AuthController：编排与入口（签发凭据、状态查询、错误码）
 */

function makeAccountStore(overrides: Record<string, unknown> = {}) {
  return {
    get: jest.fn(),
    isPasswordSet: jest.fn(),
    verifyPassword: jest.fn(),
    getView: jest.fn(() => ({
      username: "guada",
      nickname: null,
      avatarUrl: null,
      wallpaperUrl: null,
      passwordSet: false,
    })),
    ensureReady: jest.fn(),
    ...overrides,
  };
}

function makeProvider(store: ReturnType<typeof makeAccountStore>) {
  return new LocalAuthProvider(store as any);
}

function makeAuthService(provider: any) {
  return new AuthService(
    provider,
    { sign: jest.fn(() => "signed-token") } as any,
    makeAccountStore() as any,
    { toResourceAbsoluteUrl: (u: string) => u } as any,
  );
}

describe("LocalAuthProvider 免密模式", () => {
  it("未设密码：用户名匹配即放行（任意密码，不校验密码）", async () => {
    const store = makeAccountStore({
      get: jest.fn(() => ({ username: "guada", passwordHash: null })),
      isPasswordSet: jest.fn(() => false),
    });

    await expect(
      makeProvider(store).verifyPassword!({ username: "guada", password: "whatever" }),
    ).resolves.toMatchObject({ username: "guada", provider: "local" });
    // 免密分支不应触碰密码校验
    expect(store.verifyPassword).not.toHaveBeenCalled();
  });

  it("未设密码：用户名不匹配仍拒绝", async () => {
    const store = makeAccountStore({
      get: jest.fn(() => ({ username: "guada", passwordHash: null })),
      isPasswordSet: jest.fn(() => false),
    });

    await expect(
      makeProvider(store).verifyPassword!({ username: "someone", password: "x" }),
    ).resolves.toBeNull();
  });

  it("用户名大小写不敏感（沿用既有行为）", async () => {
    const store = makeAccountStore({
      get: jest.fn(() => ({ username: "guada", passwordHash: null })),
      isPasswordSet: jest.fn(() => false),
    });

    await expect(
      makeProvider(store).verifyPassword!({ username: "GUADA", password: "" }),
    ).resolves.toMatchObject({ username: "guada" });
  });

  it("已设密码：委托 verifyPassword 校验", async () => {
    const store = makeAccountStore({
      get: jest.fn(() => ({ username: "guada", passwordHash: "hash" })),
      isPasswordSet: jest.fn(() => true),
      verifyPassword: jest.fn(async (p: string) => p === "secret"),
    });
    const provider = makeProvider(store);

    await expect(
      provider.verifyPassword!({ username: "guada", password: "secret" }),
    ).resolves.toMatchObject({ username: "guada" });
    await expect(
      provider.verifyPassword!({ username: "guada", password: "wrong" }),
    ).resolves.toBeNull();
  });

  it("未设密码：不需要登录，匿名可进入；判断前必须先等账户加载", async () => {
    const store = makeAccountStore({ isPasswordSet: jest.fn(() => false) });
    const provider = makeProvider(store);

    await expect(provider.isAuthRequired()).resolves.toBe(false);
    await expect(provider.resolveAnonymous()).resolves.toMatchObject({
      id: "local",
      provider: "local",
      username: "guada",
    });
    // 预热前读到空账户会把「已设密码」误判为免密而放行——ensureReady 必须先于判断
    expect(store.ensureReady).toHaveBeenCalled();
    expect(store.isPasswordSet.mock.invocationCallOrder[0]).toBeGreaterThan(
      store.ensureReady.mock.invocationCallOrder[0],
    );
  });

  it("已设密码：需要登录，匿名不可进入", async () => {
    const store = makeAccountStore({ isPasswordSet: jest.fn(() => true) });
    const provider = makeProvider(store);

    await expect(provider.isAuthRequired()).resolves.toBe(true);
    await expect(provider.resolveAnonymous()).resolves.toBeNull();
  });

  it("主体只能由本地会话解析（外部体系的 sub 一律拒绝）", async () => {
    const provider = makeProvider(makeAccountStore());

    await expect(
      provider.resolvePrincipal({ sub: "local", provider: "local" }),
    ).resolves.toMatchObject({ id: "local", provider: "local", username: "guada" });
    await expect(
      provider.resolvePrincipal({ sub: "https://idp.example.com|u1", provider: "oidc" }),
    ).resolves.toBeNull();
    await expect(
      provider.resolvePrincipal({ sub: "someone-else", provider: "local" }),
    ).resolves.toBeNull();
  });

  it("描述：本地账户托管密码、资料可改、唯一登录方式是账号密码", () => {
    expect(makeProvider(makeAccountStore()).descriptor).toEqual({
      id: "local",
      displayName: "本地账户",
      methods: [{ id: "password", kind: "password", label: "账号密码登录" }],
      managesPassword: true,
      editableProfile: true,
    });
  });
});

describe("AuthService 免密语义", () => {
  it("autoLogin：未设密码签发凭据", async () => {
    const provider = makeProvider(makeAccountStore({ isPasswordSet: jest.fn(() => false) }));

    await expect(makeAuthService(provider).autoLogin()).resolves.toMatchObject({
      accessToken: "signed-token",
      user: { username: "guada", passwordSet: false },
    });
  });

  it("autoLogin：已设密码返回 null", async () => {
    const provider = makeProvider(makeAccountStore({ isPasswordSet: jest.fn(() => true) }));

    await expect(makeAuthService(provider).autoLogin()).resolves.toBeNull();
  });

  it("getStatus：未设密码 → 不需要登录", async () => {
    const provider = makeProvider(makeAccountStore({ isPasswordSet: jest.fn(() => false) }));

    const status = await makeAuthService(provider).getStatus();

    expect(status).toMatchObject({ authRequired: false, passwordSet: false });
    expect(status.provider.id).toBe("local");
  });

  it("getStatus：已设密码 → 需要登录", async () => {
    const provider = makeProvider(makeAccountStore({ isPasswordSet: jest.fn(() => true) }));

    await expect(makeAuthService(provider).getStatus()).resolves.toMatchObject({
      authRequired: true,
      passwordSet: true,
    });
  });
});

describe("AuthController.login 免密放行", () => {
  function makeAuthServiceStub(authRequired: boolean) {
    return {
      getStatus: jest.fn(async () => ({
        authRequired,
        passwordSet: authRequired,
        provider: { id: "local", displayName: "本地账户", methods: [{ id: "password", kind: "password" }], managesPassword: true, editableProfile: true },
      })),
      loginWithPassword: jest.fn(async () => ({
        accessToken: "t",
        user: { username: "guada", passwordSet: false },
      })),
    };
  }

  /** 会话 Cookie 由控制器写入：测试只观察调用参数（属性细节见 session-cookie spec） */
  function makeController(auth: any) {
    const sessionCookie = { set: jest.fn(), clear: jest.fn() };
    return {
      controller: new AuthController(auth, sessionCookie as any),
      sessionCookie,
    };
  }

  const req = { secure: false } as any;
  const res = {} as any;

  it("免密模式：不传密码也放行（用户名 + 空密码交给 provider），响应只含 user", async () => {
    const auth = makeAuthServiceStub(false);
    const { controller, sessionCookie } = makeController(auth);

    await expect(controller.login({ username: "guada" }, req, res)).resolves.toEqual({
      user: { username: "guada", passwordSet: false },
    });
    expect(auth.loginWithPassword).toHaveBeenCalledWith("guada", "", {
      persistent: false,
    });
    // 凭据只进 Cookie，不进响应体
    expect(sessionCookie.set).toHaveBeenCalledWith(res, "t", { persistent: false, secure: false });
  });

  it("记住我 → 持久 Cookie", async () => {
    const { controller, sessionCookie } = makeController(makeAuthServiceStub(false));

    await controller.login({ username: "guada", rememberMe: true }, req, res);

    expect(sessionCookie.set).toHaveBeenCalledWith(res, "t", { persistent: true, secure: false });
  });

  it("HTTPS 请求 → Secure Cookie", async () => {
    const { controller, sessionCookie } = makeController(makeAuthServiceStub(false));

    await controller.login({ username: "guada" }, { secure: true } as any, res);

    expect(sessionCookie.set).toHaveBeenCalledWith(res, "t", { persistent: false, secure: true });
  });

  it("已设密码：缺密码 → 400", async () => {
    const auth = makeAuthServiceStub(true);
    const { controller } = makeController(auth);

    await expect(controller.login({ username: "guada" }, req, res)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(auth.loginWithPassword).not.toHaveBeenCalled();
  });

  it("缺用户名 → 400", async () => {
    const { controller } = makeController(makeAuthServiceStub(false));

    await expect(controller.login({ password: "x" }, req, res)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it("校验失败 → 401（不区分用户名或密码错误）", async () => {
    const auth = makeAuthServiceStub(true);
    auth.loginWithPassword = jest.fn(async () => null);
    const { controller } = makeController(auth);

    await expect(
      controller.login({ username: "guada", password: "wrong" }, req, res),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it("登录方式不含账号密码 → 400，且不去校验凭据", async () => {
    const auth = makeAuthServiceStub(true);
    auth.getStatus = jest.fn(async () => ({
      authRequired: true,
      passwordSet: false,
      provider: { id: "oidc", displayName: "SSO", methods: [{ id: "oidc", kind: "redirect" }], managesPassword: false, editableProfile: false },
    }));
    const { controller } = makeController(auth);

    await expect(
      controller.login({ username: "guada", password: "x" }, req, res),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(auth.loginWithPassword).not.toHaveBeenCalled();
  });
});

describe("AuthController.autoLogin", () => {
  const req = { secure: false } as any;
  const res = {} as any;

  it("不需要登录 → 写入 Cookie，响应只含 user", async () => {
    const sessionCookie = { set: jest.fn(), clear: jest.fn() };
    const controller = new AuthController(
      { autoLogin: jest.fn(async () => ({ accessToken: "t", user: { username: "guada" } })) } as any,
      sessionCookie as any,
    );

    await expect(controller.autoLogin(req, res)).resolves.toEqual({
      user: { username: "guada" },
    });
    expect(sessionCookie.set).toHaveBeenCalledWith(res, "t", { persistent: false, secure: false });
  });

  it("需要登录 → 400（前端据此转到登录页）", async () => {
    const controller = new AuthController(
      { autoLogin: jest.fn(async () => null) } as any,
      { set: jest.fn(), clear: jest.fn() } as any,
    );

    await expect(controller.autoLogin(req, res)).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe("AuthController.logout", () => {
  const res = {} as any;

  it("清除 Cookie；服务端不吊销（无状态会话）", async () => {
    const sessionCookie = { set: jest.fn(), clear: jest.fn() };
    const controller = new AuthController({} as any, sessionCookie as any);

    await expect(controller.logout({ secure: false } as any, res)).resolves.toEqual({
      success: true,
    });
    expect(sessionCookie.clear).toHaveBeenCalledWith(res, { secure: false });
  });
});
