import { UnauthorizedException } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import {
  SessionTokenService,
  normalizeSessionPayload,
} from "../../src/modules/auth/session-token.service";
import { AuthGuard } from "../../src/modules/auth/auth.guard";
import {
  AuthenticatorService,
  UNSUPPORTED_CREDENTIAL_MESSAGE,
} from "../../src/modules/auth/authenticator.service";
import { CredentialExtractor } from "../../src/modules/auth/credentials/credential-extractor.service";
import { SessionCookieVerifier } from "../../src/modules/auth/credentials/session-cookie.verifier";
import {
  __resetCredentialVerifiersForTest,
  registerCredentialVerifier,
} from "../../src/modules/auth/credentials/credential-verifier.registry";
import {
  SESSION_COOKIE_NAME,
  SessionCookieService,
} from "../../src/modules/auth/session-cookie.service";
import type {
  AuthPrincipal,
  AuthProviderPort,
} from "../../src/modules/auth/providers/auth-provider.port";

/**
 * 鉴权守卫 + 裁决点 + 会话令牌。
 *
 * 三层各管一件事，这里用真实的 JwtService 把它们串起来验证：
 *   AuthGuard（@Public、凭据通道、错误码）
 *     → AuthenticatorService（凭据链 + 无凭据是否放行的唯一判断）
 *       → SessionTokenService（令牌签发 / 校验 / 旧载荷兼容）
 *
 * 令牌一律走 SessionTokenService.sign 签发。凭据只有 Cookie 一条通道：
 * Authorization 头存在时判为「不支持的凭据类型」而不是回退匿名或忽略。
 */
const SECRET = "guard-test-secret";

const PRINCIPAL: AuthPrincipal = {
  id: "local",
  provider: "local",
  username: "guada",
  nickname: "管理员",
  avatarUrl: null,
  wallpaperUrl: null,
};

function makeProvider(state: { authRequired: boolean }) {
  const provider: AuthProviderPort = {
    descriptor: {
      id: "local",
      displayName: "本地账户",
      methods: [{ id: "password", kind: "password", label: "账号密码登录" }],
      managesPassword: true,
      editableProfile: true,
    },
    isAuthRequired: jest.fn(async () => state.authRequired),
    resolveAnonymous: jest.fn(async () => (state.authRequired ? null : PRINCIPAL)),
    resolvePrincipal: jest.fn(async (session) =>
      session.provider === "local" && session.sub === "local" ? PRINCIPAL : null,
    ),
  };
  return { provider, state };
}

interface RequestOptions {
  isPublic?: boolean;
  type?: string;
  headers?: Record<string, string>;
  query?: Record<string, unknown>;
}

/** 把会话令牌包成请求头，锁住「Cookie 名 = 登录入口写入的名字」 */
function sessionCookie(token: string): string {
  return `${SESSION_COOKIE_NAME}=${token}`;
}

/**
 * 组装一套完整的请求场景：守卫、执行上下文、请求对象共用同一份 Reflector，
 * 保证 `isPublic` 真的会传到守卫手里。
 */
function setup(options: RequestOptions = {}, state: { authRequired?: boolean } = {}) {
  const authRequired = state.authRequired ?? true;
  const { provider } = makeProvider({ authRequired });
  const sessionToken = new SessionTokenService(new JwtService({ secret: SECRET }));

  // 注册表是模块级的：每个场景重建，避免跨用例互相影响或重复注册报错
  __resetCredentialVerifiersForTest();
  const verifier = new SessionCookieVerifier(sessionToken, provider);
  const authenticator = new AuthenticatorService(provider, new CredentialExtractor());
  registerCredentialVerifier(verifier);

  const handler = { isPublic: options.isPublic ?? false };
  const request: any = {
    headers: options.headers ?? {},
    query: options.query ?? {},
    method: "GET",
    path: "/probe/me",
  };
  const response = { cookie: jest.fn(), clearCookie: jest.fn() } as any;
  const context = {
    getType: () => options.type ?? "http",
    getHandler: () => handler,
    getClass: () => ({}),
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => response,
    }),
  };
  const reflector = { getAllAndOverride: jest.fn(() => handler.isPublic) };
  // 用真实 SessionCookieService 观察续期时写入的 Cookie 属性
  const sessionCookie = new SessionCookieService({
    get: jest.fn(() => undefined),
  } as any);
  const guard = new AuthGuard(
    reflector as any,
    authenticator,
    sessionToken,
    sessionCookie,
  );

  return {
    guard,
    context: context as any,
    request,
    response,
    provider,
    sessionToken,
    sessionCookie,
    authenticator,
    verifier,
  };
}

describe("SessionTokenService", () => {
  const sessionToken = new SessionTokenService(new JwtService({ secret: SECRET }));

  it("签发 → 校验 往返得到同一会话", async () => {
    const token = sessionToken.sign({ sub: "local", provider: "local" });

    expect(typeof token).toBe("string");
    await expect(sessionToken.verify(token)).resolves.toEqual({
      sub: "local",
      provider: "local",
    });
  });

  it("persistent 载荷随校验结果返回", async () => {
    const token = sessionToken.sign(
      { sub: "local", provider: "local" },
      { persistent: true },
    );

    await expect(sessionToken.verify(token)).resolves.toEqual({
      sub: "local",
      provider: "local",
      persistent: true,
    });
    await expect(sessionToken.verifyState(token)).resolves.toMatchObject({
      persistent: true,
      session: { sub: "local", provider: "local", persistent: true },
    });
  });

  it("旧令牌没有 persistent 载荷 → verifyState 按持久 Cookie 兼容处理", async () => {
    const legacy = new JwtService({ secret: SECRET }).sign(
      { username: "guada" },
      { expiresIn: "30d" },
    );

    const state = await sessionToken.verifyState(legacy);

    expect(state).toMatchObject({
      persistent: true,
      session: { sub: "local", provider: "local" },
    });
    expect(state?.issuedAt).toEqual(expect.any(Number));
    expect(state?.expiresAt).toEqual(expect.any(Number));
  });

  it("另一个密钥签的令牌 → null", async () => {
    const foreign = new JwtService({ secret: "another-secret" }).sign({
      sub: "local",
      provider: "local",
    });

    await expect(sessionToken.verify(foreign)).resolves.toBeNull();
  });

  it("过期令牌 → null", async () => {
    const expired = new JwtService({ secret: SECRET }).sign(
      { sub: "local", provider: "local" },
      { expiresIn: -1 },
    );

    await expect(sessionToken.verify(expired)).resolves.toBeNull();
  });

  it("乱码 → null（不抛）", async () => {
    await expect(sessionToken.verify("not-a-jwt")).resolves.toBeNull();
  });

  it("载荷缺 sub 或 provider → null", () => {
    expect(normalizeSessionPayload({ sub: "local" })).toBeNull();
    expect(normalizeSessionPayload({ provider: "local" })).toBeNull();
    expect(normalizeSessionPayload({ sub: "", provider: "local" })).toBeNull();
    expect(normalizeSessionPayload(null)).toBeNull();
    expect(normalizeSessionPayload("string")).toBeNull();
  });
});

describe("升级前签发的旧载荷 { username }", () => {
  const sessionToken = new SessionTokenService(new JwtService({ secret: SECRET }));

  it("按内置本地账户解析，升级后已登录的用户不会被登出", async () => {
    const legacy = new JwtService({ secret: SECRET }).sign({ username: "guada" });

    await expect(sessionToken.verify(legacy)).resolves.toEqual({
      sub: "local",
      provider: "local",
    });
  });

  it("经守卫走通：旧令牌在本地账户下仍然放行", async () => {
    const legacy = new JwtService({ secret: SECRET }).sign({ username: "guada" });
    const { guard, context, request } = setup({
      headers: { cookie: sessionCookie(legacy) },
    });

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(request.user).toEqual(PRINCIPAL);
  });
});

describe("CredentialExtractor", () => {
  it("只读会话 Cookie：其他 Cookie 同名片段不会误判", () => {
    const extractor = new CredentialExtractor();

    expect(extractor.extract({ cookie: sessionCookie("abc") })).toEqual([
      { kind: "session-cookie", value: "abc" },
    ]);
    expect(extractor.extract({ cookie: "other=abc" })).toEqual([]);
    expect(extractor.extract({ cookie: `${SESSION_COOKIE_NAME}=` })).toEqual([]);
    expect(extractor.extract({})).toEqual([]);
  });

  it("Authorization 产出 api-token 候选（本次未注册验证器，故不支持）", () => {
    const extractor = new CredentialExtractor();

    expect(extractor.extract({ authorization: "Bearer tok" })).toEqual([
      { kind: "api-token", value: "tok" },
    ]);
    expect(extractor.extract({ authorization: "tok" })).toEqual([
      { kind: "api-token", value: "tok" },
    ]);
  });

  it("Cookie 优先于 Authorization", () => {
    const extractor = new CredentialExtractor();

    expect(
      extractor.extract({ cookie: sessionCookie("c"), authorization: "Bearer t" }),
    ).toEqual([
      { kind: "session-cookie", value: "c" },
      { kind: "api-token", value: "t" },
    ]);
  });
});

describe("AuthenticatorService（请求 → 主体的唯一裁决点）", () => {
  it("不需要登录 + 无凭据 → 匿名主体", async () => {
    const { authenticator } = setup({}, { authRequired: false });

    await expect(authenticator.authenticate({})).resolves.toEqual({
      status: "authenticated",
      principal: PRINCIPAL,
    });
  });

  it("需要登录 + 无凭据 → missing", async () => {
    const { authenticator } = setup();

    await expect(authenticator.authenticate({})).resolves.toEqual({ status: "missing" });
  });

  it("有效会话 Cookie → 主体", async () => {
    const { authenticator, sessionToken } = setup();
    const token = sessionToken.sign({ sub: "local", provider: "local" });

    await expect(
      authenticator.authenticate({ cookie: sessionCookie(token) }),
    ).resolves.toEqual({ status: "authenticated", principal: PRINCIPAL });
  });

  it("令牌有效但主体不可用（外部体系的 sub）→ invalid", async () => {
    const { authenticator, sessionToken } = setup();
    const token = sessionToken.sign({ sub: "https://idp.example.com|u1", provider: "oidc" });

    await expect(
      authenticator.authenticate({ cookie: sessionCookie(token) }),
    ).resolves.toEqual({ status: "invalid" });
  });

  it("Cookie 无效 → invalid，且不去解析主体", async () => {
    const { authenticator, provider } = setup();

    await expect(
      authenticator.authenticate({ cookie: sessionCookie("bad-token") }),
    ).resolves.toEqual({ status: "invalid" });
    expect(provider.resolvePrincipal).not.toHaveBeenCalled();
  });

  it("不需要登录时，带了无效 Cookie 仍然拒绝（不会降级成匿名放行）", async () => {
    const { authenticator } = setup({}, { authRequired: false });

    await expect(
      authenticator.authenticate({ cookie: sessionCookie("bad-token") }),
    ).resolves.toEqual({ status: "invalid" });
  });

  it("仅 Authorization: Bearer（本次不支持）→ unsupported，不回退匿名", async () => {
    const { authenticator, provider } = setup({}, { authRequired: false });

    await expect(
      authenticator.authenticate({ authorization: "Bearer some-token" }),
    ).resolves.toEqual({ status: "unsupported" });
    expect(provider.resolveAnonymous).not.toHaveBeenCalled();
  });
});

describe("AuthGuard", () => {
  it("@Public 路由直接放行，不做任何鉴权", async () => {
    const { guard, context, request, provider } = setup({ isPublic: true });

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(request.user).toBeUndefined();
    expect(provider.resolveAnonymous).not.toHaveBeenCalled();
  });

  it("非 HTTP 上下文直接放行（WebSocket 网关自己做握手鉴权）", async () => {
    const { guard, context, provider } = setup({ type: "ws" });

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(provider.resolveAnonymous).not.toHaveBeenCalled();
  });

  it("需要登录 + 无凭据 → 401 Missing authentication token", async () => {
    const { guard, context } = setup();

    await expect(guard.canActivate(context)).rejects.toMatchObject({
      message: "Missing authentication token",
    });
  });

  it("需要登录 + 无效 Cookie → 401 Invalid session", async () => {
    const { guard, context } = setup({ headers: { cookie: sessionCookie("bad") } });

    const attempt = guard.canActivate(context);

    await expect(attempt).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(attempt).rejects.toMatchObject({ message: "Invalid session" });
  });

  it("Authorization 头存在但不受支持 → 401 并说明原因（不当作匿名）", async () => {
    const { guard, context } = setup({
      headers: { authorization: "Bearer some-token" },
    });

    await expect(guard.canActivate(context)).rejects.toMatchObject({
      message: UNSUPPORTED_CREDENTIAL_MESSAGE,
    });
  });

  it("不需要登录 + 无凭据 → 放行并挂载匿名主体", async () => {
    const { guard, context, request } = setup({}, { authRequired: false });

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(request.user).toEqual(PRINCIPAL);
  });

  it("有效 Cookie → 放行并把主体挂到 request.user", async () => {
    const { guard, context, request, sessionToken } = setup();
    const token = sessionToken.sign({ sub: "local", provider: "local" });
    request.headers.cookie = sessionCookie(token);

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(request.user).toEqual(PRINCIPAL);
  });

  it("Cookie 里混有其它键仍能取到会话", async () => {
    const { guard, context, request, sessionToken } = setup();
    const token = sessionToken.sign({ sub: "local", provider: "local" });
    request.headers.cookie = `theme=dark; ${sessionCookie(token)}; tz=UTC`;

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(request.user).toEqual(PRINCIPAL);
  });

  it("URL 里的 ?token= 不再被接受（唯一的凭据通道是 Cookie）", async () => {
    const { guard, context, request, sessionToken } = setup({
      query: { token: "placeholder" },
    });
    const token = sessionToken.sign({ sub: "local", provider: "local" });
    request.query.token = token;

    await expect(guard.canActivate(context)).rejects.toMatchObject({
      message: "Missing authentication token",
    });
  });

  it("有效 Cookie 访问受保护接口 → 重签令牌并刷新持久 Cookie", async () => {
    const { guard, context, request, response, sessionToken } = setup();
    const token = sessionToken.sign(
      { sub: "local", provider: "local" },
      { persistent: true },
    );
    request.headers.cookie = sessionCookie(token);

    await expect(guard.canActivate(context)).resolves.toBe(true);

    expect(response.cookie).toHaveBeenCalledTimes(1);
    const [name, renewed, options] = response.cookie.mock.calls[0];
    expect(name).toBe(SESSION_COOKIE_NAME);
    expect(options).toMatchObject({
      httpOnly: true,
      sameSite: "strict",
      path: "/",
      secure: false,
      maxAge: 30 * 24 * 60 * 60 * 1000,
    });
    const state = await sessionToken.verifyState(renewed);
    expect(state?.persistent).toBe(true);
    expect(state?.session).toMatchObject({
      sub: "local",
      provider: "local",
      persistent: true,
    });
  });

  it("会话 Cookie 续期后仍为会话 Cookie（不写 Max-Age）", async () => {
    const { guard, context, request, response, sessionToken } = setup();
    const token = sessionToken.sign(
      { sub: "local", provider: "local" },
      { persistent: false },
    );
    request.headers.cookie = sessionCookie(token);

    await expect(guard.canActivate(context)).resolves.toBe(true);

    const [, renewed, options] = response.cookie.mock.calls[0];
    expect(options.maxAge).toBeUndefined();
    const state = await sessionToken.verifyState(renewed);
    expect(state?.persistent).toBe(false);
  });

  it("免密匿名进入（无 Cookie）→ 不做续期", async () => {
    const { guard, context, response } = setup({}, { authRequired: false });

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(response.cookie).not.toHaveBeenCalled();
  });

  it("登出请求不续签（由控制器统一清除 Cookie）", async () => {
    const { guard, context, request, response, sessionToken } = setup();
    const token = sessionToken.sign(
      { sub: "local", provider: "local" },
      { persistent: true },
    );
    request.method = "POST";
    request.path = "/api/v1/auth/logout";
    request.headers.cookie = sessionCookie(token);

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(response.cookie).not.toHaveBeenCalled();
  });
});
