import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { OidcAccountStore } from "../../src/modules/auth/oidc-account.store";
import type { OidcIdentity } from "../../src/modules/auth/providers/oidc/oidc-client";
import { OidcError } from "../../src/modules/auth/providers/oidc/oidc-client";
import {
  OIDC_AUTH_METHOD_ID,
  OIDC_AUTH_PROVIDER_ID,
  OidcAuthProvider,
  createOidcAuthProviderFromEnv,
} from "../../src/modules/auth/providers/oidc-auth.provider";

/**
 * OIDC provider：跳转登录的编排层。
 *
 * 协议本身由 OidcClient 负责（见 oidc-client.spec.ts），这里用替身，
 * 聚焦编排层自己的契约：state 一次性且限时、错误码映射、资料镜像的持久化。
 */

const ISSUER = "https://idp.example.com";

const IDENTITY: OidcIdentity = {
  issuer: ISSUER,
  subject: "user-1",
  email: "alice@example.com",
  username: "alice",
  nickname: "Alice Lee",
  avatarUrl: "https://idp.example.com/avatar/alice.png",
};

function makeClient() {
  return {
    startLogin: jest.fn(async (_config: unknown, state: string) => ({
      authorizeUrl: `${ISSUER}/authorize?state=${state}`,
      state,
      codeVerifier: "verifier",
      nonce: "nonce",
    })),
    finishLogin: jest.fn(async (): Promise<OidcIdentity> => IDENTITY),
  };
}

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function makeProvider(options: { config?: Record<string, unknown>; settingsDir?: string } = {}) {
  const settingsDir =
    options.settingsDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "oidc-provider-"));
  if (!tempDirs.includes(settingsDir)) tempDirs.push(settingsDir);
  const client = makeClient();
  const store = new OidcAccountStore(settingsDir);
  const provider = new OidcAuthProvider(
    {
      issuer: ISSUER,
      clientId: "guada-web",
      redirectUri: "https://chat.example.com/auth/callback",
      allowedUsers: ["alice@example.com"],
      displayName: "公司 SSO",
      ...options.config,
    },
    client as any,
    store,
  );
  return { provider, client, store, settingsDir };
}

describe("OidcAuthProvider 描述", () => {
  it("id=oidc，唯一的登录方式是跳转，不托管密码，资料不可改", () => {
    const { provider } = makeProvider();

    expect(provider.descriptor).toEqual({
      id: OIDC_AUTH_PROVIDER_ID,
      displayName: "公司 SSO",
      methods: [{ id: OIDC_AUTH_METHOD_ID, kind: "redirect", label: "使用 公司 SSO 登录" }],
      managesPassword: false,
      editableProfile: false,
    });
  });

  it("永远需要登录，匿名进不来", async () => {
    const { provider } = makeProvider();

    await expect(provider.isAuthRequired()).resolves.toBe(true);
    await expect(provider.resolveAnonymous()).resolves.toBeNull();
  });
});

describe("OidcAuthProvider.beginRedirect", () => {
  it("返回授权地址与 state；每次的 state 都不同", async () => {
    const { provider, client } = makeProvider();

    const first = await provider.beginRedirect(OIDC_AUTH_METHOD_ID);
    const second = await provider.beginRedirect(OIDC_AUTH_METHOD_ID);

    expect(first.authorizeUrl).toContain(`${ISSUER}/authorize?state=${first.state}`);
    expect(first.state.length).toBeGreaterThanOrEqual(32);
    expect(second.state).not.toBe(first.state);
    expect(client.startLogin).toHaveBeenCalledTimes(2);
  });

  it("未完成的请求有上限：超出后淘汰最早的一条", async () => {
    const { provider, client } = makeProvider();
    const states: string[] = [];
    for (let i = 0; i < 1001; i++) {
      states.push((await provider.beginRedirect(OIDC_AUTH_METHOD_ID)).state);
    }

    // 最早的那条已被淘汰
    await expect(
      provider.completeRedirect(OIDC_AUTH_METHOD_ID, { code: "c", state: states[0] }),
    ).rejects.toBeInstanceOf(BadRequestException);
    // 最新的一条仍然有效
    await expect(
      provider.completeRedirect(OIDC_AUTH_METHOD_ID, { code: "c", state: states[1000] }),
    ).resolves.toMatchObject({ username: "alice" });
    expect(client.finishLogin).toHaveBeenCalledTimes(1);
  });
});

describe("OidcAuthProvider.completeRedirect", () => {
  it("正常回调：用发起时记下的 verifier / nonce 换取主体，并把资料写进镜像", async () => {
    const { provider, client, store } = makeProvider();
    const { state } = await provider.beginRedirect(OIDC_AUTH_METHOD_ID);

    const principal = await provider.completeRedirect(OIDC_AUTH_METHOD_ID, {
      code: "auth-code",
      state,
    });

    expect(client.finishLogin).toHaveBeenCalledWith(
      expect.anything(),
      "auth-code",
      { codeVerifier: "verifier", nonce: "nonce" },
    );
    expect(principal).toEqual({
      id: `${ISSUER}|user-1`,
      provider: "oidc",
      username: "alice",
      nickname: "Alice Lee",
      avatarUrl: "https://idp.example.com/avatar/alice.png",
      wallpaperUrl: null,
    });
    const onDisk = JSON.parse(fs.readFileSync(store.getFilePath(), "utf8"));
    expect(onDisk).toMatchObject({ id: `${ISSUER}|user-1`, username: "alice" });
    // 镜像里不落任何令牌
    expect(JSON.stringify(onDisk)).not.toMatch(/token|verifier|nonce/);
  });

  it("state 未知 / 缺失 → 400，不去找 IdP", async () => {
    const { provider, client } = makeProvider();

    await expect(
      provider.completeRedirect(OIDC_AUTH_METHOD_ID, { code: "c", state: "forged" }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      provider.completeRedirect(OIDC_AUTH_METHOD_ID, { code: "c" }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(client.finishLogin).not.toHaveBeenCalled();
  });

  it("state 只能用一次：重放同一个回调 → 400", async () => {
    const { provider, client } = makeProvider();
    const { state } = await provider.beginRedirect(OIDC_AUTH_METHOD_ID);
    const callback = { code: "auth-code", state };

    await provider.completeRedirect(OIDC_AUTH_METHOD_ID, callback);

    await expect(provider.completeRedirect(OIDC_AUTH_METHOD_ID, callback)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(client.finishLogin).toHaveBeenCalledTimes(1);
  });

  it("state 过期（10 分钟）→ 400", async () => {
    const { provider } = makeProvider();
    const { state } = await provider.beginRedirect(OIDC_AUTH_METHOD_ID);
    const now = jest.spyOn(Date, "now"); // spy 默认仍调用真实实现
    const issuedAt = Date.now();
    now.mockReturnValue(issuedAt + 11 * 60 * 1000);

    await expect(
      provider.completeRedirect(OIDC_AUTH_METHOD_ID, { code: "c", state }),
    ).rejects.toBeInstanceOf(BadRequestException);
    now.mockRestore();
  });

  it("缺授权码 → 400，且 state 已作废", async () => {
    const { provider, client } = makeProvider();
    const { state } = await provider.beginRedirect(OIDC_AUTH_METHOD_ID);

    await expect(
      provider.completeRedirect(OIDC_AUTH_METHOD_ID, { state }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      provider.completeRedirect(OIDC_AUTH_METHOD_ID, { code: "late", state }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(client.finishLogin).not.toHaveBeenCalled();
  });

  it("不在白名单 → 403；其它协议错误 → 400 并带出原因", async () => {
    const { provider, client } = makeProvider();
    const first = await provider.beginRedirect(OIDC_AUTH_METHOD_ID);
    client.finishLogin.mockRejectedValueOnce(new OidcError("not_allowed", "该账号不在允许登录的名单内"));

    await expect(
      provider.completeRedirect(OIDC_AUTH_METHOD_ID, { code: "c", state: first.state }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    const second = await provider.beginRedirect(OIDC_AUTH_METHOD_ID);
    client.finishLogin.mockRejectedValueOnce(new OidcError("exchange", "令牌端点返回错误"));

    await expect(
      provider.completeRedirect(OIDC_AUTH_METHOD_ID, { code: "c", state: second.state }),
    ).rejects.toMatchObject({ status: 400, message: "令牌端点返回错误" });
  });

  it("意料之外的异常原样抛出（不吞）", async () => {
    const { provider, client } = makeProvider();
    const { state } = await provider.beginRedirect(OIDC_AUTH_METHOD_ID);
    const boom = new TypeError("disk full");
    client.finishLogin.mockRejectedValueOnce(boom);

    await expect(
      provider.completeRedirect(OIDC_AUTH_METHOD_ID, { code: "c", state }),
    ).rejects.toBe(boom);
  });

  it("登录失败时不写镜像", async () => {
    const { provider, client, store } = makeProvider();
    const { state } = await provider.beginRedirect(OIDC_AUTH_METHOD_ID);
    client.finishLogin.mockRejectedValueOnce(new OidcError("invalid_id_token", "bad"));

    await provider.completeRedirect(OIDC_AUTH_METHOD_ID, { code: "c", state }).catch(() => undefined);

    expect(fs.existsSync(store.getFilePath())).toBe(false);
  });
});

describe("OidcAuthProvider.resolvePrincipal（会话 → 主体）", () => {
  it("登录前没有镜像 → null（令牌解析不出主体，回到登录页）", async () => {
    const { provider } = makeProvider();

    await expect(
      provider.resolvePrincipal({ sub: `${ISSUER}|user-1`, provider: "oidc" }),
    ).resolves.toBeNull();
  });

  it("登录后能解析；别的 provider 的会话 / 不认识的主体 → null", async () => {
    const { provider } = makeProvider();
    const { state } = await provider.beginRedirect(OIDC_AUTH_METHOD_ID);
    const principal = await provider.completeRedirect(OIDC_AUTH_METHOD_ID, { code: "c", state });

    await expect(
      provider.resolvePrincipal({ sub: principal.id, provider: "oidc" }),
    ).resolves.toEqual(principal);
    await expect(
      provider.resolvePrincipal({ sub: principal.id, provider: "local" }),
    ).resolves.toBeNull();
    await expect(
      provider.resolvePrincipal({ sub: `${ISSUER}|somebody-else`, provider: "oidc" }),
    ).resolves.toBeNull();
  });

  it("镜像落盘：后端重启（新的实例读同一个目录）后旧令牌仍能解析出主体", async () => {
    const { provider, settingsDir } = makeProvider();
    const { state } = await provider.beginRedirect(OIDC_AUTH_METHOD_ID);
    const principal = await provider.completeRedirect(OIDC_AUTH_METHOD_ID, { code: "c", state });

    const restarted = new OidcAuthProvider(
      { issuer: ISSUER, clientId: "c", redirectUri: "https://x/cb", allowedUsers: ["a@b.c"], displayName: "SSO" },
      makeClient() as any,
      new OidcAccountStore(settingsDir),
    );

    await expect(
      restarted.resolvePrincipal({ sub: principal.id, provider: "oidc" }),
    ).resolves.toEqual(principal);
  });

  it("镜像损坏 → null（fail closed，不像 account.json 那样回到免登录）", async () => {
    const { provider, store } = makeProvider();
    fs.mkdirSync(path.dirname(store.getFilePath()), { recursive: true });
    fs.writeFileSync(store.getFilePath(), "{ not json");

    await expect(
      provider.resolvePrincipal({ sub: `${ISSUER}|user-1`, provider: "oidc" }),
    ).resolves.toBeNull();
  });

  it("换了一个外部账号登录：镜像被覆盖，旧账号的会话随之失效", async () => {
    const { provider, client } = makeProvider();
    const first = await provider.beginRedirect(OIDC_AUTH_METHOD_ID);
    const alice = await provider.completeRedirect(OIDC_AUTH_METHOD_ID, { code: "c", state: first.state });

    client.finishLogin.mockResolvedValueOnce({ ...IDENTITY, subject: "user-2", username: "bob" });
    const second = await provider.beginRedirect(OIDC_AUTH_METHOD_ID);
    await provider.completeRedirect(OIDC_AUTH_METHOD_ID, { code: "c", state: second.state });

    await expect(
      provider.resolvePrincipal({ sub: alice.id, provider: "oidc" }),
    ).resolves.toBeNull();
    await expect(
      provider.resolvePrincipal({ sub: `${ISSUER}|user-2`, provider: "oidc" }),
    ).resolves.toMatchObject({ username: "bob" });
  });
});

describe("createOidcAuthProviderFromEnv", () => {
  const saved: Record<string, string | undefined> = {};
  const keys = [
    "GUADA_AUTH_OIDC_ISSUER_URL",
    "GUADA_AUTH_OIDC_CLIENT_ID",
    "GUADA_AUTH_OIDC_REDIRECT_URI",
    "GUADA_AUTH_OIDC_ALLOWED_USERS",
    "GUADA_AUTH_OIDC_DISPLAY_NAME",
    "SETTINGS_DIR",
  ];

  beforeEach(() => {
    for (const key of keys) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it("按环境变量构造，镜像落在 SETTINGS_DIR 下", () => {
    const settingsDir = fs.mkdtempSync(path.join(os.tmpdir(), "oidc-env-"));
    process.env.GUADA_AUTH_OIDC_ISSUER_URL = ISSUER;
    process.env.GUADA_AUTH_OIDC_CLIENT_ID = "guada-web";
    process.env.GUADA_AUTH_OIDC_REDIRECT_URI = "https://chat.example.com/auth/callback";
    process.env.GUADA_AUTH_OIDC_ALLOWED_USERS = "alice@example.com";
    process.env.SETTINGS_DIR = settingsDir;

    const provider = createOidcAuthProviderFromEnv();

    expect(provider).toBeInstanceOf(OidcAuthProvider);
    expect(provider.descriptor.displayName).toBe("SSO");
    expect(fs.existsSync(path.join(settingsDir, "auth"))).toBe(false); // 懒创建，登录成功才写
    fs.rmSync(settingsDir, { recursive: true, force: true });
  });

  it("配置缺失 → 抛 config 错误（注册表的工厂在启动期调用，等于启动失败）", () => {
    expect(() => createOidcAuthProviderFromEnv({} as NodeJS.ProcessEnv)).toThrow(
      /OIDC 登录缺少环境变量/,
    );
  });
});
