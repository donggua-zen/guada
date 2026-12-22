import * as os from "os";
import { BadRequestException } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { AuthService } from "../../src/modules/auth/auth.service";
import { AuthController } from "../../src/modules/auth/auth.controller";
import { AuthenticatorService } from "../../src/modules/auth/authenticator.service";
import { CredentialExtractor } from "../../src/modules/auth/credentials/credential-extractor.service";
import { SessionCookieVerifier } from "../../src/modules/auth/credentials/session-cookie.verifier";
import {
  __resetCredentialVerifiersForTest,
  registerCredentialVerifier,
} from "../../src/modules/auth/credentials/credential-verifier.registry";
import { SESSION_COOKIE_NAME } from "../../src/modules/auth/session-cookie.service";
import { LocalAuthProvider } from "../../src/modules/auth/providers/local-auth.provider";
import type {
  AuthPrincipal,
  AuthProviderPort,
} from "../../src/modules/auth/providers/auth-provider.port";
import { SessionTokenService } from "../../src/modules/auth/session-token.service";

/**
 * 跳转式登录的编排与入口（AuthService / AuthController）
 *
 * 每个入口一条正常路径 + 一条拒绝路径。provider 用替身，协议细节见 test/auth/oidc/。
 */

const PRINCIPAL: AuthPrincipal = {
  id: "https://idp.example.com|user-1",
  provider: "oidc",
  username: "alice",
  nickname: "Alice",
  avatarUrl: "https://idp.example.com/avatar/alice.png",
  wallpaperUrl: null,
};

function makeRedirectProvider() {
  const provider: AuthProviderPort = {
    descriptor: {
      id: "oidc",
      displayName: "公司 SSO",
      methods: [{ id: "oidc", kind: "redirect", label: "使用 公司 SSO 登录" }],
      managesPassword: false,
      editableProfile: false,
    },
    isAuthRequired: jest.fn(async () => true),
    resolveAnonymous: jest.fn(async () => null),
    resolvePrincipal: jest.fn(async (session) =>
      session.provider === "oidc" && session.sub === PRINCIPAL.id ? PRINCIPAL : null,
    ),
    beginRedirect: jest.fn(async (methodId: string) => ({
      authorizeUrl: `https://idp.example.com/authorize?state=st-${methodId}`,
      state: "st-1",
    })),
    completeRedirect: jest.fn(async (_methodId: string, callback: { code?: string }) => {
      if (callback.code !== "good") throw new BadRequestException("登录请求无效或已过期，请重新发起登录");
      return PRINCIPAL;
    }),
  };
  return provider;
}

function makeAccountStore() {
  return {
    getView: () => ({ username: "guada", nickname: null, avatarUrl: null, wallpaperUrl: null, passwordSet: false }),
    isPasswordSet: () => false,
  } as any;
}

function makeAuthService(provider: AuthProviderPort) {
  return new AuthService(
    provider,
    new SessionTokenService(new JwtService({ secret: "redirect-secret" })),
    makeAccountStore(),
    { toResourceAbsoluteUrl: (u: string) => u } as any,
  );
}

describe("AuthService：只有跳转方式的 provider", () => {
  it("getStatus：需要登录，但没有本地密码", async () => {
    await expect(makeAuthService(makeRedirectProvider()).getStatus()).resolves.toMatchObject({
      authRequired: true,
      passwordSet: false,
      provider: { id: "oidc", managesPassword: false, editableProfile: false },
    });
  });

  it("账号密码登录与自动进入都不可用", async () => {
    const auth = makeAuthService(makeRedirectProvider());

    await expect(auth.loginWithPassword("alice", "pw")).resolves.toBeNull();
    await expect(auth.autoLogin()).resolves.toBeNull();
  });

  it("beginRedirect：不传方式 id 时取第一个跳转方式", async () => {
    const provider = makeRedirectProvider();

    await expect(makeAuthService(provider).beginRedirect()).resolves.toEqual({
      authorizeUrl: "https://idp.example.com/authorize?state=st-oidc",
      state: "st-1",
    });
    expect(provider.beginRedirect).toHaveBeenCalledWith("oidc");
  });

  it("beginRedirect：方式 id 不认识 → 400", async () => {
    await expect(makeAuthService(makeRedirectProvider()).beginRedirect("password")).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it("beginRedirect：provider 没有跳转方式（本地账户）→ 400", async () => {
    const local = new LocalAuthProvider(makeAccountStore());

    await expect(makeAuthService(local).beginRedirect()).rejects.toBeInstanceOf(BadRequestException);
  });

  it("completeRedirect：换成凭据，Cookie 里的令牌能被裁决点解析回同一个主体", async () => {
    const provider = makeRedirectProvider();
    const auth = makeAuthService(provider);

    const result = await auth.completeRedirect(undefined, { code: "good", state: "st-1" });

    expect(provider.completeRedirect).toHaveBeenCalledWith("oidc", { code: "good", state: "st-1" });
    expect(result.user).toEqual({
      username: "alice",
      nickname: "Alice",
      avatarUrl: "https://idp.example.com/avatar/alice.png",
      wallpaperUrl: null,
      passwordSet: false,
      provider: "oidc",
      hostname: os.hostname(),
      platform: process.platform,
    });
    // 控制器把 accessToken 写进会话 Cookie；这里验证裁决点能从 Cookie 认回同一主体
    const sessionToken = new SessionTokenService(
      new JwtService({ secret: "redirect-secret" }),
    );
    __resetCredentialVerifiersForTest();
    registerCredentialVerifier(new SessionCookieVerifier(sessionToken, provider));
    const authenticator = new AuthenticatorService(provider, new CredentialExtractor());
    await expect(
      authenticator.authenticate({
        cookie: `${SESSION_COOKIE_NAME}=${result.accessToken}`,
      }),
    ).resolves.toEqual({ status: "authenticated", principal: PRINCIPAL });
  });

  it("completeRedirect：provider 拒绝时原样抛出（400）", async () => {
    await expect(
      makeAuthService(makeRedirectProvider()).completeRedirect(undefined, { code: "replayed", state: "st-1" }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe("AuthController：跳转登录入口", () => {
  /** 控制器只依赖 set/clear 两个动作；Cookie 属性细节见 session-cookie 的测试 */
  function makeSessionCookie() {
    return { set: jest.fn(), clear: jest.fn() };
  }
  const req = { secure: false } as any;
  const res = {} as any;

  it("POST /auth/authorize → 授权地址与 state", async () => {
    const authService = { beginRedirect: jest.fn(async () => ({ authorizeUrl: "https://idp/x", state: "s" })) };

    await expect(
      new AuthController(authService as any, makeSessionCookie() as any).authorize({}),
    ).resolves.toEqual({
      authorizeUrl: "https://idp/x",
      state: "s",
    });
    expect(authService.beginRedirect).toHaveBeenCalledWith(undefined);
  });

  it("POST /auth/authorize：provider 不支持跳转 → 400", async () => {
    const authService = {
      beginRedirect: jest.fn(async () => {
        throw new BadRequestException("当前登录方式不支持跳转登录");
      }),
    };

    await expect(
      new AuthController(authService as any, makeSessionCookie() as any).authorize({}),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("POST /auth/callback → 写入 Cookie，响应只含 user", async () => {
    const credentials = { accessToken: "t", user: { username: "alice", provider: "oidc", passwordSet: false } };
    const authService = { completeRedirect: jest.fn(async () => credentials) };
    const sessionCookie = makeSessionCookie();

    await expect(
      new AuthController(authService as any, sessionCookie as any).callback(
        { code: "c", state: "s" },
        req,
        res,
      ),
    ).resolves.toEqual({ user: credentials.user });
    expect(authService.completeRedirect).toHaveBeenCalledWith(undefined, { code: "c", state: "s" });
    expect(sessionCookie.set).toHaveBeenCalledWith(res, "t", { persistent: false, secure: false });
  });

  it("POST /auth/callback：缺少 code / state 时原样交给 provider 裁决", async () => {
    const authService = {
      completeRedirect: jest.fn(async () => {
        throw new BadRequestException("登录请求无效或已过期，请重新发起登录");
      }),
    };

    await expect(
      new AuthController(authService as any, makeSessionCookie() as any).callback({}, req, res),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("POST /auth/login 与 /auth/auto-login 在跳转式 provider 上都是 400", async () => {
    const provider = makeRedirectProvider();
    const controller = new AuthController(
      makeAuthService(provider) as any,
      makeSessionCookie() as any,
    );

    await expect(
      controller.login({ username: "alice", password: "pw" }, req, res),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(controller.autoLogin(req, res)).rejects.toBeInstanceOf(BadRequestException);
  });
});
