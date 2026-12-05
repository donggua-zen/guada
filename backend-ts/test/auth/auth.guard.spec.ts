import { UnauthorizedException } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import {
  SessionTokenService,
  normalizeSessionPayload,
} from "../../src/modules/auth/session-token.service";
import { AuthGuard } from "../../src/modules/auth/auth.guard";
import { AuthenticatorService } from "../../src/modules/auth/authenticator.service";
import type {
  AuthPrincipal,
  AuthProviderPort,
} from "../../src/modules/auth/providers/auth-provider.port";

/**
 * 鉴权守卫 + 裁决点 + 会话令牌 —— 此前零测试。
 *
 * 三层各管一件事，这里用真实的 JwtService 把它们串起来验证：
 *   AuthGuard（取 token、@Public、错误码）
 *     → AuthenticatorService（无 token 是否放行的唯一判断）
 *       → SessionTokenService（令牌签发 / 校验 / 旧载荷兼容）
 *
 * 令牌一律走 SessionTokenService.sign 签发，而不是手写 jwtService.sign({ username })：
 * 锁住「守卫接受的令牌 = 登录入口签发的令牌」这条链路本身。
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
  cookies?: Record<string, string>;
}

/**
 * 组装一套完整的请求场景：守卫、执行上下文、请求对象共用同一份 Reflector，
 * 保证 `isPublic` 真的会传到守卫手里。
 */
function setup(options: RequestOptions = {}, state: { authRequired?: boolean } = {}) {
  const authRequired = state.authRequired ?? true;
  const { provider } = makeProvider({ authRequired });
  const sessionToken = new SessionTokenService(new JwtService({ secret: SECRET }));
  const authenticator = new AuthenticatorService(provider, sessionToken);

  const handler = { isPublic: options.isPublic ?? false };
  const request: any = {
    headers: options.headers ?? {},
    query: options.query ?? {},
  };
  if (options.cookies) request.cookies = options.cookies;
  const context = {
    getType: () => options.type ?? "http",
    getHandler: () => handler,
    getClass: () => ({}),
    switchToHttp: () => ({ getRequest: () => request }),
  };
  const reflector = { getAllAndOverride: jest.fn(() => handler.isPublic) };
  const guard = new AuthGuard(reflector as any, authenticator);

  return { guard, context: context as any, request, provider, sessionToken, authenticator };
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
      headers: { authorization: `Bearer ${legacy}` },
    });

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(request.user).toEqual(PRINCIPAL);
  });
});

describe("AuthenticatorService（请求 → 主体的唯一裁决点）", () => {
  it("不需要登录 + 无 token → 匿名主体", async () => {
    const { authenticator } = setup({}, { authRequired: false });

    await expect(authenticator.authenticate(undefined)).resolves.toEqual(PRINCIPAL);
    await expect(authenticator.authenticate(null)).resolves.toEqual(PRINCIPAL);
  });

  it("需要登录 + 无 token → null", async () => {
    const { authenticator } = setup();

    await expect(authenticator.authenticate(undefined)).resolves.toBeNull();
  });

  it("有效 token → 主体", async () => {
    const { authenticator, sessionToken } = setup();
    const token = sessionToken.sign({ sub: "local", provider: "local" });

    await expect(authenticator.authenticate(token)).resolves.toEqual(PRINCIPAL);
  });

  it("token 有效但主体不可用（外部体系的 sub）→ null", async () => {
    const { authenticator, sessionToken } = setup();
    const token = sessionToken.sign({ sub: "https://idp.example.com|u1", provider: "oidc" });

    await expect(authenticator.authenticate(token)).resolves.toBeNull();
  });

  it("token 无效 → null，且不去解析主体", async () => {
    const { authenticator, provider } = setup();

    await expect(authenticator.authenticate("bad-token")).resolves.toBeNull();
    expect(provider.resolvePrincipal).not.toHaveBeenCalled();
  });

  it("不需要登录时，带了无效 token 仍然拒绝（不会降级成匿名放行）", async () => {
    const { authenticator } = setup({}, { authRequired: false });

    await expect(authenticator.authenticate("bad-token")).resolves.toBeNull();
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

  it("需要登录 + 无 token → 401 Missing authentication token", async () => {
    const { guard, context } = setup();

    await expect(guard.canActivate(context)).rejects.toMatchObject({
      message: "Missing authentication token",
    });
  });

  it("需要登录 + 无效 token → 401 Invalid token", async () => {
    const { guard, context } = setup({ headers: { authorization: "Bearer bad" } });

    const attempt = guard.canActivate(context);

    await expect(attempt).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(attempt).rejects.toMatchObject({ message: "Invalid token" });
  });

  it("不需要登录 + 无 token → 放行并挂载匿名主体", async () => {
    const { guard, context, request } = setup({}, { authRequired: false });

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(request.user).toEqual(PRINCIPAL);
  });

  it("有效 token → 放行并把主体挂到 request.user", async () => {
    const { guard, context, request, sessionToken } = setup();
    const token = sessionToken.sign({ sub: "local", provider: "local" });
    request.headers.authorization = `Bearer ${token}`;

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(request.user).toEqual(PRINCIPAL);
  });

  describe("三条 token 通道", () => {
    it("Authorization: Bearer", async () => {
      const { guard, context, request, sessionToken } = setup();
      const token = sessionToken.sign({ sub: "local", provider: "local" });
      request.headers.authorization = `Bearer ${token}`;

      await guard.canActivate(context);

      expect(request.user).toEqual(PRINCIPAL);
    });

    it("query ?token=（图片等资源请求）", async () => {
      const { guard, context, request, sessionToken } = setup();
      const token = sessionToken.sign({ sub: "local", provider: "local" });
      request.query.token = token;

      await guard.canActivate(context);

      expect(request.user).toEqual(PRINCIPAL);
    });

    it("cookie ws_token（html-preview 子资源请求）", async () => {
      const { guard, context, request, sessionToken } = setup();
      const token = sessionToken.sign({ sub: "local", provider: "local" });
      request.cookies = { ws_token: token };

      await guard.canActivate(context);

      expect(request.user).toEqual(PRINCIPAL);
    });

    it("优先级：Bearer 高于 query", async () => {
      const { guard, context, request, sessionToken } = setup();
      const good = sessionToken.sign({ sub: "local", provider: "local" });
      request.headers.authorization = `Bearer ${good}`;
      request.query.token = "bad-token";

      await guard.canActivate(context);

      expect(request.user).toEqual(PRINCIPAL);
    });

    it("非 Bearer 的 Authorization 头不当作 token", async () => {
      const { guard, context, request, sessionToken } = setup();
      const token = sessionToken.sign({ sub: "local", provider: "local" });
      request.headers.authorization = `Basic ${token}`;

      await expect(guard.canActivate(context)).rejects.toMatchObject({
        message: "Missing authentication token",
      });
    });
  });
});
