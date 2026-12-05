import { JwtService } from "@nestjs/jwt";
import {
  AuthenticatorService,
  UNSUPPORTED_CREDENTIAL_MESSAGE,
} from "../../src/modules/auth/authenticator.service";
import { CredentialExtractor } from "../../src/modules/auth/credentials/credential-extractor.service";
import { SessionCookieVerifier } from "../../src/modules/auth/credentials/session-cookie.verifier";
import {
  __resetCredentialVerifiersForTest,
  getCredentialVerifier,
  registerCredentialVerifier,
} from "../../src/modules/auth/credentials/credential-verifier.registry";
import { SESSION_COOKIE_NAME } from "../../src/modules/auth/session-cookie.service";
import { SessionTokenService } from "../../src/modules/auth/session-token.service";
import type {
  AuthPrincipal,
  AuthProviderPort,
} from "../../src/modules/auth/providers/auth-provider.port";

/**
 * 凭据验证器链的可扩展性
 *
 * 本次只实现浏览器会话 Cookie；未来的非浏览器客户端（CLI / 原生 App / 第三方）
 * 只需要注册一个 `api-token` 验证器。这里用一个假验证器证明：
 * - 注册后 Authorization 头立即生效，裁决点、提取器都不用改；
 * - 未注册时同一请求被判为「不支持」，不会静默降级成匿名；
 * - 同种凭据只允许一个验证器（重复注册早失败）。
 */
const PRINCIPAL: AuthPrincipal = {
  id: "local",
  provider: "local",
  username: "guada",
  nickname: null,
  avatarUrl: null,
  wallpaperUrl: null,
};

const TOKEN_PRINCIPAL: AuthPrincipal = {
  ...PRINCIPAL,
  id: "token-client",
  username: "cli",
};

function makeProvider() {
  const provider: AuthProviderPort = {
    descriptor: {
      id: "local",
      displayName: "本地账户",
      methods: [{ id: "password", kind: "password", label: "账号密码登录" }],
      managesPassword: true,
      editableProfile: true,
    },
    isAuthRequired: jest.fn(async () => true),
    resolveAnonymous: jest.fn(async () => null),
    resolvePrincipal: jest.fn(async (session) =>
      session.sub === "local" && session.provider === "local" ? PRINCIPAL : null,
    ),
  };
  return provider;
}

function makeAuthenticator(provider: AuthProviderPort) {
  return new AuthenticatorService(provider, new CredentialExtractor());
}

describe("凭据验证器注册表", () => {
  beforeEach(() => __resetCredentialVerifiersForTest());
  afterEach(() => __resetCredentialVerifiersForTest());

  it("同一种凭据重复注册 → 立即报错", () => {
    const verifier = { kind: "api-token" as const, verify: jest.fn() };

    registerCredentialVerifier(verifier);

    expect(() => registerCredentialVerifier(verifier)).toThrow(/重复注册/);
  });

  it("注销后不再命中", () => {
    const verifier = { kind: "api-token" as const, verify: jest.fn() };
    const unregister = registerCredentialVerifier(verifier);

    unregister();

    expect(getCredentialVerifier("api-token")).toBeUndefined();
  });
});

describe("注册 api-token 验证器后，Authorization 通道立即生效", () => {
  beforeEach(() => __resetCredentialVerifiersForTest());
  afterEach(() => __resetCredentialVerifiersForTest());

  it("Authorization: Bearer <opaque token> → 主体", async () => {
    const provider = makeProvider();
    registerCredentialVerifier({
      kind: "api-token",
      verify: async (value) =>
        value === "tok-good"
          ? { status: "authenticated", principal: TOKEN_PRINCIPAL }
          : { status: "invalid" },
    });
    const authenticator = makeAuthenticator(provider);

    await expect(
      authenticator.authenticate({ authorization: "Bearer tok-good" }),
    ).resolves.toEqual({ status: "authenticated", principal: TOKEN_PRINCIPAL });
  });

  it("Token 无效 → invalid（不再判为 unsupported）", async () => {
    const provider = makeProvider();
    registerCredentialVerifier({
      kind: "api-token",
      verify: async () => ({ status: "invalid" }),
    });
    const authenticator = makeAuthenticator(provider);

    await expect(
      authenticator.authenticate({ authorization: "Bearer tok-bad" }),
    ).resolves.toEqual({ status: "invalid" });
  });

  it("未注册时同一请求 → unsupported", async () => {
    const provider = makeProvider();

    await expect(
      makeAuthenticator(provider).authenticate({ authorization: "Bearer tok-good" }),
    ).resolves.toEqual({ status: "unsupported" });
  });

  it("Cookie 与 Token 同时存在：按提取器优先级，Cookie 先裁决", async () => {
    const provider = makeProvider();
    const sessionToken = new SessionTokenService(new JwtService({ secret: "chain-secret" }));
    registerCredentialVerifier(new SessionCookieVerifier(sessionToken, provider));
    registerCredentialVerifier({
      kind: "api-token",
      verify: async () => ({ status: "authenticated", principal: TOKEN_PRINCIPAL }),
    });
    const authenticator = makeAuthenticator(provider);

    const cookieSession = sessionToken.sign({ sub: "local", provider: "local" });

    await expect(
      authenticator.authenticate({
        cookie: `${SESSION_COOKIE_NAME}=${cookieSession}`,
        authorization: "Bearer tok-good",
      }),
    ).resolves.toEqual({ status: "authenticated", principal: PRINCIPAL });
  });

  it("Cookie 无效时不回退 Token（存在但不可用的凭据一律拒绝）", async () => {
    const provider = makeProvider();
    const sessionToken = new SessionTokenService(new JwtService({ secret: "chain-secret" }));
    registerCredentialVerifier(new SessionCookieVerifier(sessionToken, provider));
    registerCredentialVerifier({
      kind: "api-token",
      verify: async () => ({ status: "authenticated", principal: TOKEN_PRINCIPAL }),
    });
    const authenticator = makeAuthenticator(provider);

    await expect(
      authenticator.authenticate({
        cookie: `${SESSION_COOKIE_NAME}=bad`,
        authorization: "Bearer tok-good",
      }),
    ).resolves.toEqual({ status: "invalid" });
  });
});

describe("不支持的凭据提示", () => {
  beforeEach(() => __resetCredentialVerifiersForTest());
  afterEach(() => __resetCredentialVerifiersForTest());

  it("提示语说明浏览器用 Cookie、客户端暂未开放", () => {
    expect(UNSUPPORTED_CREDENTIAL_MESSAGE).toContain("Cookie");
    expect(UNSUPPORTED_CREDENTIAL_MESSAGE).toContain("暂未开放");
  });
});
