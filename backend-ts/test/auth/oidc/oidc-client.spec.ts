import { createHash, generateKeyPairSync, sign, webcrypto } from "node:crypto";
import * as jsonwebtoken from "jsonwebtoken";
import {
  OidcClient,
  isAllowedUser,
  loadOidcConfigFromEnv,
  type OidcConfig,
} from "../../../src/modules/auth/providers/oidc/oidc-client";

/**
 * OIDC 客户端：用假 IdP（发现文档 / 令牌端点 / JWKS）+ 真实密钥对，
 * 把授权码 + PKCE 流程和 ID 令牌校验的安全要点钉死。
 *
 * 重点在「必须失败」的用例：算法混淆、nonce 不匹配、密钥轮换、白名单。
 * 这些路径平时走不到，出事就是认证绕过。
 */

const ISSUER = "https://idp.example.com";
const CLIENT_ID = "guada-web";
const REDIRECT_URI = "https://chat.example.com/auth/callback";

const CONFIG: OidcConfig = {
  issuer: ISSUER,
  clientId: CLIENT_ID,
  clientSecret: "s3cret",
  redirectUri: REDIRECT_URI,
  allowedUsers: ["alice@example.com", "*@corp.example.com"],
  displayName: "公司 SSO",
};

/** 一对密钥：私钥 PEM 用来签 ID 令牌，公钥 JWK 放进 JWKS */
type TestKey = ReturnType<typeof makeKey>;

function makeKey(alg: "RS256" | "ES256" | "EdDSA", kid: string) {
  const pair =
    alg === "RS256"
      ? generateKeyPairSync("rsa", { modulusLength: 2048 })
      : alg === "ES256"
        ? generateKeyPairSync("ec", { namedCurve: "P-256" })
        : generateKeyPairSync("ed25519");
  const publicJwk = pair.publicKey.export({ format: "jwk" }) as webcrypto.JsonWebKey &
    Record<string, string>;
  return {
    kid,
    alg,
    privateKeyPem: pair.privateKey.export({ format: "pem", type: "pkcs8" }),
    publicJwk: { ...publicJwk, kid, use: "sig", alg },
  };
}

const RSA = makeKey("RS256", "rsa-1");
const OTHER_RSA = makeKey("RS256", "rsa-2");
const EC = makeKey("ES256", "ec-1");
const ED = makeKey("EdDSA", "ed-1");

const nowSeconds = () => Math.floor(Date.now() / 1000);

/** 假 IdP：按「方法 + 路径」路由，记录每次请求 */
function makeIdp() {
  const state = {
    keys: [RSA.publicJwk] as object[],
    metadata: {
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      jwks_uri: `${ISSUER}/jwks`,
      id_token_signing_alg_values_supported: ["RS256"],
    } as Record<string, unknown>,
    tokenResponse: {} as Record<string, unknown>,
    tokenStatus: 200,
    discoveryStatus: 200,
    discoveryBody: null as string | null,
    failWith: null as Error | null,
  };
  const calls: { path: string; method: string; body: URLSearchParams | null }[] = [];

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });

  const fetchImpl = jest.fn(async (input: any, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const rawBody = typeof init?.body === "string" ? init.body : null;
    const contentType =
      (init?.headers as Record<string, string> | undefined)?.["Content-Type"] ?? "";
    calls.push({
      path: url.pathname,
      method,
      body: rawBody && contentType.includes("form-urlencoded") ? new URLSearchParams(rawBody) : null,
    });
    if (state.failWith) throw state.failWith;

    if (method === "GET" && url.pathname === "/.well-known/openid-configuration") {
      return state.discoveryBody !== null
        ? new Response(state.discoveryBody, { status: state.discoveryStatus })
        : json(state.metadata, state.discoveryStatus);
    }
    if (method === "GET" && url.pathname === "/jwks") {
      return json({ keys: state.keys });
    }
    if (method === "POST" && url.pathname === "/token") {
      return json(state.tokenResponse, state.tokenStatus);
    }
    return json({ error: "not_found" }, 404);
  });

  return { fetchImpl: fetchImpl as any, calls, state };
}

type Idp = ReturnType<typeof makeIdp>;

function signIdToken(
  claims: Record<string, unknown>,
  key: TestKey = RSA,
  options: { alg?: string; kid?: string | null; hmacSecret?: string } = {},
) {
  const alg = options.alg ?? key.alg;
  const kid = options.kid === null ? undefined : (options.kid ?? key.kid);
  const secret = options.hmacSecret ?? key.privateKeyPem;

  if (alg === "EdDSA") {
    // jsonwebtoken.sign 只认 "Ed25519"，签出来的头是 alg=Ed25519；
    // 真实 IdP 按 RFC 8037 写的是 alg=EdDSA，所以这里手工拼一张标准形态的
    return signEdDsa(claims, kid, secret);
  }
  const signOptions: jsonwebtoken.SignOptions = { algorithm: alg as jsonwebtoken.Algorithm };
  if (kid !== undefined) signOptions.keyid = kid;
  return jsonwebtoken.sign(claims, secret, signOptions);
}

const b64url = (value: unknown) =>
  Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");

/** 手工签一张 alg=EdDSA 的 JWS：签名输入是 base64url(header).base64url(payload) */
function signEdDsa(
  claims: Record<string, unknown>,
  kid: string | undefined,
  privateKeyPem: string,
): string {
  const header: Record<string, string> = { alg: "EdDSA", typ: "JWT" };
  if (kid) header.kid = kid;
  const signingInput = `${b64url(header)}.${b64url(claims)}`;
  const signature = sign(null, Buffer.from(signingInput), privateKeyPem);
  return `${signingInput}.${signature.toString("base64url")}`;
}

/** 走一遍完整登录：发起 → 假 IdP 用发起时的 nonce 签一张 ID 令牌 → 完成 */
async function login(
  idp: Idp,
  claims: Record<string, unknown> = {},
  sign: { key?: TestKey; alg?: string; kid?: string | null; hmacSecret?: string } = {},
) {
  const client = new OidcClient(idp.fetchImpl);
  const start = await client.startLogin(CONFIG, "st-1");
  const nonce = new URL(start.authorizeUrl).searchParams.get("nonce")!;
  idp.state.tokenResponse = {
    id_token: signIdToken(
      {
        iss: ISSUER,
        aud: CLIENT_ID,
        sub: "user-1",
        iat: nowSeconds(),
        exp: nowSeconds() + 600,
        nonce,
        email: "alice@example.com",
        email_verified: true,
        ...claims,
      },
      sign.key ?? RSA,
      sign,
    ),
    access_token: "opaque-access-token",
  };
  return client.finishLogin(CONFIG, "the-code", start);
}

describe("loadOidcConfigFromEnv", () => {
  const base = {
    GUADA_AUTH_OIDC_ISSUER_URL: "https://idp.example.com/",
    GUADA_AUTH_OIDC_CLIENT_ID: "guada-web",
    GUADA_AUTH_OIDC_REDIRECT_URI: REDIRECT_URI,
    GUADA_AUTH_OIDC_ALLOWED_USERS: "Alice@example.com, *@corp.example.com",
  };

  it("读取并归一化：issuer 去尾斜杠，白名单小写，displayName 缺省为 SSO", () => {
    expect(loadOidcConfigFromEnv(base)).toEqual({
      issuer: "https://idp.example.com",
      clientId: "guada-web",
      clientSecret: undefined,
      redirectUri: REDIRECT_URI,
      allowedUsers: ["alice@example.com", "*@corp.example.com"],
      displayName: "SSO",
    });
  });

  it("必填项缺失 → config 错误，并点名缺的是哪个变量", () => {
    expect(() => loadOidcConfigFromEnv({})).toThrow(/GUADA_AUTH_OIDC_ISSUER_URL/);
    const missingBoth = () =>
      loadOidcConfigFromEnv({
        ...base,
        GUADA_AUTH_OIDC_CLIENT_ID: "",
        GUADA_AUTH_OIDC_REDIRECT_URI: " ",
      });
    expect(missingBoth).toThrow(/GUADA_AUTH_OIDC_CLIENT_ID/);
    expect(missingBoth).toThrow(/GUADA_AUTH_OIDC_REDIRECT_URI/);
  });

  it("白名单为空 → 拒绝（能登录 IdP ≠ 应该拥有本实例）", () => {
    expect(() =>
      loadOidcConfigFromEnv({ ...base, GUADA_AUTH_OIDC_ALLOWED_USERS: " , " }),
    ).toThrow(/GUADA_AUTH_OIDC_ALLOWED_USERS 为空/);
  });

  it("issuer / redirectUri 必须是 http(s) 地址", () => {
    expect(() =>
      loadOidcConfigFromEnv({ ...base, GUADA_AUTH_OIDC_ISSUER_URL: "idp.example.com" }),
    ).toThrow(/GUADA_AUTH_OIDC_ISSUER_URL 必须以 http/);
    expect(() =>
      loadOidcConfigFromEnv({ ...base, GUADA_AUTH_OIDC_REDIRECT_URI: "guada://auth/callback" }),
    ).toThrow(/GUADA_AUTH_OIDC_REDIRECT_URI 必须以 http/);
  });

  it("clientSecret 与 displayName 可选", () => {
    const config = loadOidcConfigFromEnv({
      ...base,
      GUADA_AUTH_OIDC_CLIENT_SECRET: "s3cret",
      GUADA_AUTH_OIDC_DISPLAY_NAME: "公司门户",
    });

    expect(config.clientSecret).toBe("s3cret");
    expect(config.displayName).toBe("公司门户");
  });
});

describe("isAllowedUser", () => {
  const rules = ["alice@example.com", "*@corp.example.com"];

  it("邮箱精确匹配，大小写不敏感", () => {
    expect(isAllowedUser(rules, "Alice@Example.com")).toBe(true);
    expect(isAllowedUser(rules, "bob@example.com")).toBe(false);
  });

  it("@域名：只匹配该域名本身，不匹配子域名", () => {
    expect(isAllowedUser(rules, "bob@corp.example.com")).toBe(true);
    expect(isAllowedUser(rules, "bob@sub.corp.example.com")).toBe(false);
  });

  it("没有邮箱 → 拒绝", () => {
    expect(isAllowedUser(rules, null)).toBe(false);
    expect(isAllowedUser(rules, "")).toBe(false);
  });
});

describe("OidcClient.discover", () => {
  it("从 {issuer}/.well-known/openid-configuration 读取并缓存（多次发起只请求一次）", async () => {
    const idp = makeIdp();
    const client = new OidcClient(idp.fetchImpl);

    await client.startLogin(CONFIG, "st");
    await client.startLogin(CONFIG, "st");

    expect(
      idp.calls.filter((c) => c.path === "/.well-known/openid-configuration"),
    ).toHaveLength(1);
  });

  it("发现文档的 issuer 与配置不一致 → discovery 错误", async () => {
    const idp = makeIdp();
    idp.state.metadata.issuer = "https://other.example.com";

    await expect(new OidcClient(idp.fetchImpl).startLogin(CONFIG, "st")).rejects.toMatchObject({
      code: "discovery",
      message: expect.stringContaining("不一致"),
    });
  });

  it("缺少端点 / 非 JSON / HTTP 错误 → discovery 错误", async () => {
    const missing = makeIdp();
    missing.state.metadata.token_endpoint = "not-a-url";
    await expect(new OidcClient(missing.fetchImpl).startLogin(CONFIG, "st")).rejects.toMatchObject({
      code: "discovery",
    });

    const broken = makeIdp();
    broken.state.discoveryBody = "<html>oops</html>";
    await expect(new OidcClient(broken.fetchImpl).startLogin(CONFIG, "st")).rejects.toMatchObject({
      code: "discovery",
    });

    const down = makeIdp();
    down.state.discoveryStatus = 503;
    await expect(new OidcClient(down.fetchImpl).startLogin(CONFIG, "st")).rejects.toMatchObject({
      code: "discovery",
    });
  });

  it("连不上 → network 错误；失败不缓存，恢复后可重试", async () => {
    const idp = makeIdp();
    idp.state.failWith = new Error("ECONNREFUSED");
    const client = new OidcClient(idp.fetchImpl);

    await expect(client.startLogin(CONFIG, "st")).rejects.toMatchObject({ code: "network" });

    idp.state.failWith = null;
    await expect(client.startLogin(CONFIG, "st")).resolves.toMatchObject({ state: "st" });
  });
});

describe("OidcClient.startLogin（授权码 + PKCE）", () => {
  it("授权地址带齐 PKCE 与 nonce，challenge = base64url(sha256(verifier))", async () => {
    const idp = makeIdp();
    const client = new OidcClient(idp.fetchImpl);

    const start = await client.startLogin(CONFIG, "st-1");
    const url = new URL(start.authorizeUrl);

    expect(`${url.origin}${url.pathname}`).toBe(`${ISSUER}/authorize`);
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(url.searchParams.get("redirect_uri")).toBe(REDIRECT_URI);
    expect(url.searchParams.get("scope")).toBe("openid profile email");
    expect(url.searchParams.get("state")).toBe("st-1");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("nonce")).toBe(start.nonce);
    expect(url.searchParams.get("code_challenge")).toBe(
      createHash("sha256").update(start.codeVerifier).digest("base64url"),
    );

    // verifier 与 nonce 每次都是新的随机值
    const again = await client.startLogin(CONFIG, "st-1");
    expect(again.codeVerifier).not.toBe(start.codeVerifier);
    expect(again.nonce).not.toBe(start.nonce);
  });
});

describe("OidcClient.finishLogin", () => {
  it("正常流程：换令牌 → 校验 → 过白名单，整理出身份（不含任何令牌）", async () => {
    const identity = await login(makeIdp(), {
      preferred_username: "alice",
      name: "Alice Lee",
      picture: "https://idp.example.com/avatar/alice.png",
    });

    expect(identity).toEqual({
      issuer: ISSUER,
      subject: "user-1",
      email: "alice@example.com",
      username: "alice",
      nickname: "Alice Lee",
      avatarUrl: "https://idp.example.com/avatar/alice.png",
    });
    expect(JSON.stringify(identity)).not.toContain("opaque-access-token");
  });

  it("令牌请求：表单编码，带 code / redirect_uri / client_id / code_verifier / client_secret", async () => {
    const idp = makeIdp();
    const client = new OidcClient(idp.fetchImpl);
    const start = await client.startLogin(CONFIG, "st");
    idp.state.tokenResponse = { id_token: "irrelevant" };
    await client.finishLogin(CONFIG, "the-code", start).catch(() => undefined);

    const call = idp.calls.find((c) => c.path === "/token")!;
    expect(call.method).toBe("POST");
    expect(call.body!.get("grant_type")).toBe("authorization_code");
    expect(call.body!.get("code")).toBe("the-code");
    expect(call.body!.get("redirect_uri")).toBe(REDIRECT_URI);
    expect(call.body!.get("client_id")).toBe(CLIENT_ID);
    expect(call.body!.get("code_verifier")).toBe(start.codeVerifier);
    expect(call.body!.get("client_secret")).toBe("s3cret");
  });

  it("公开客户端（没有 clientSecret）不带 client_secret", async () => {
    const idp = makeIdp();
    const client = new OidcClient(idp.fetchImpl);
    const config = { ...CONFIG, clientSecret: undefined };
    const start = await client.startLogin(config, "st");
    idp.state.tokenResponse = { id_token: "irrelevant" };
    await client.finishLogin(config, "the-code", start).catch(() => undefined);

    expect(idp.calls.find((c) => c.path === "/token")!.body!.has("client_secret")).toBe(false);
  });

  it("令牌端点报错 → exchange，带出错误码与描述", async () => {
    const idp = makeIdp();
    const client = new OidcClient(idp.fetchImpl);
    const start = await client.startLogin(CONFIG, "st");
    idp.state.tokenStatus = 400;
    idp.state.tokenResponse = { error: "invalid_grant", error_description: "code expired" };

    await expect(client.finishLogin(CONFIG, "the-code", start)).rejects.toMatchObject({
      code: "exchange",
      message: expect.stringContaining("invalid_grant"),
    });
  });

  it("没有 id_token → invalid_id_token", async () => {
    const idp = makeIdp();
    const client = new OidcClient(idp.fetchImpl);
    const start = await client.startLogin(CONFIG, "st");
    idp.state.tokenResponse = { access_token: "only-access-token" };

    await expect(client.finishLogin(CONFIG, "the-code", start)).rejects.toMatchObject({
      code: "invalid_id_token",
      message: expect.stringContaining("id_token"),
    });
  });

  describe("ID 令牌校验（必须失败的用例）", () => {
    it("nonce 与发起登录时不一致 → 拒绝", async () => {
      await expect(login(makeIdp(), { nonce: "attacker-nonce" })).rejects.toMatchObject({
        code: "invalid_id_token",
        message: expect.stringContaining("nonce"),
      });
    });

    it("audience / issuer 不对 → 拒绝", async () => {
      await expect(login(makeIdp(), { aud: "another-app" })).rejects.toMatchObject({
        code: "invalid_id_token",
      });
      await expect(login(makeIdp(), { iss: "https://evil.example.com" })).rejects.toMatchObject({
        code: "invalid_id_token",
      });
    });

    it("已过期 → 拒绝", async () => {
      await expect(
        login(makeIdp(), { exp: nowSeconds() - 600, iat: nowSeconds() - 900 }),
      ).rejects.toMatchObject({ code: "invalid_id_token" });
    });

    it("缺 sub → 拒绝", async () => {
      await expect(login(makeIdp(), { sub: "" })).rejects.toMatchObject({
        code: "invalid_id_token",
      });
    });

    it("alg=none（无签名）→ 拒绝", async () => {
      const idp = makeIdp();
      const client = new OidcClient(idp.fetchImpl);
      const start = await client.startLogin(CONFIG, "st");
      const nonce = new URL(start.authorizeUrl).searchParams.get("nonce")!;
      const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const forged = [
        encode({ alg: "none", typ: "JWT" }),
        encode({
          iss: ISSUER,
          aud: CLIENT_ID,
          sub: "user-1",
          exp: nowSeconds() + 600,
          nonce,
          email: "alice@example.com",
        }),
        "",
      ].join(".");
      idp.state.tokenResponse = { id_token: forged };

      await expect(client.finishLogin(CONFIG, "the-code", start)).rejects.toMatchObject({
        code: "invalid_id_token",
        message: expect.stringContaining("none"),
      });
    });

    it("算法混淆：拿公钥的公开取值当 HMAC 密钥签 HS256 → 拒绝", async () => {
      await expect(
        login(makeIdp(), {}, { alg: "HS256", kid: null, hmacSecret: RSA.publicJwk.n }),
      ).rejects.toMatchObject({
        code: "invalid_id_token",
        message: expect.stringContaining("HS256"),
      });
    });

    it("RS256 令牌，但 JWKS 里该 kid 是 EC 密钥 → 拒绝（密钥类型不匹配）", async () => {
      const idp = makeIdp();
      idp.state.keys = [{ ...EC.publicJwk, kid: "rsa-1", alg: "RS256" }];

      await expect(login(idp)).rejects.toMatchObject({
        code: "invalid_id_token",
        message: expect.stringContaining("不匹配"),
      });
    });

    it("签名密钥不对（同一个 kid，换了私钥）→ 拒绝", async () => {
      await expect(
        login(makeIdp(), {}, { key: OTHER_RSA, kid: "rsa-1" }),
      ).rejects.toMatchObject({ code: "invalid_id_token" });
    });

    it("发现文档声明的算法之外的签名 → 拒绝", async () => {
      const idp = makeIdp();
      idp.state.keys = [...idp.state.keys, EC.publicJwk];

      await expect(login(idp, {}, { key: EC, kid: "ec-1" })).rejects.toMatchObject({
        code: "invalid_id_token",
        message: expect.stringContaining("ES256"),
      });
    });
  });

  it("ES256（EC P-256）能校验", async () => {
    const idp = makeIdp();
    idp.state.metadata.id_token_signing_alg_values_supported = ["ES256"];
    idp.state.keys = [EC.publicJwk];

    await expect(login(idp, {}, { key: EC, kid: "ec-1" })).resolves.toMatchObject({
      subject: "user-1",
    });
  });

  it("EdDSA → 明确拒绝（当前依赖 jsonwebtoken 9.0.3 不支持 Ed25519 密钥，不在支持列表里）", async () => {
    const idp = makeIdp();
    idp.state.metadata.id_token_signing_alg_values_supported = ["EdDSA"];
    idp.state.keys = [ED.publicJwk];

    await expect(login(idp, {}, { key: ED, kid: "ed-1" })).rejects.toMatchObject({
      code: "invalid_id_token",
      message: expect.stringContaining("EdDSA"),
    });
  });

  it("kid 未知：强制刷新一次 JWKS，仍找不到才拒绝；密钥轮换后重新发起即成功", async () => {
    const idp = makeIdp();

    await expect(login(idp, {}, { key: OTHER_RSA, kid: "rsa-2" })).rejects.toMatchObject({
      code: "invalid_id_token",
    });
    // 每轮「发起 + 完成」里 JWKS 只在完成时取；第一次用缓存，kid 未知后强制刷新
    const jwksCallsAfterFirstLogin = idp.calls.filter((c) => c.path === "/jwks").length;
    expect(jwksCallsAfterFirstLogin).toBe(2);

    idp.state.keys = [...idp.state.keys, OTHER_RSA.publicJwk];
    await expect(login(idp, {}, { key: OTHER_RSA, kid: "rsa-2" })).resolves.toMatchObject({
      subject: "user-1",
    });
  });

  describe("白名单（协议校验之后）", () => {
    it("邮箱不在名单 → not_allowed", async () => {
      await expect(login(makeIdp(), { email: "mallory@example.com" })).rejects.toMatchObject({
        code: "not_allowed",
      });
    });

    it("@域名规则放行该域名下的账号", async () => {
      await expect(
        login(makeIdp(), { email: "bob@corp.example.com" }),
      ).resolves.toMatchObject({ email: "bob@corp.example.com" });
    });

    it("email_verified=false → not_allowed", async () => {
      await expect(login(makeIdp(), { email_verified: false })).rejects.toMatchObject({
        code: "not_allowed",
      });
    });

    it("没有 email 声明 → not_allowed", async () => {
      await expect(login(makeIdp(), { email: undefined })).rejects.toMatchObject({
        code: "not_allowed",
      });
    });

    it("没有 preferred_username 时用邮箱前缀；没有 name 时用用户名；没有 picture 时为 null", async () => {
      const identity = await login(makeIdp(), { preferred_username: undefined, name: undefined });

      expect(identity.username).toBe("alice");
      expect(identity.nickname).toBe("alice");
      expect(identity.avatarUrl).toBeNull();
    });
  });

  it("令牌端点返回表单编码也能解析", async () => {
    const idp = makeIdp();
    const client = new OidcClient(idp.fetchImpl);
    const start = await client.startLogin(CONFIG, "st");
    const nonce = new URL(start.authorizeUrl).searchParams.get("nonce")!;
    const idToken = signIdToken({
      iss: ISSUER,
      aud: CLIENT_ID,
      sub: "user-1",
      exp: nowSeconds() + 600,
      nonce,
      email: "alice@example.com",
    });
    const defaultImpl = idp.fetchImpl.getMockImplementation();
    idp.fetchImpl.mockImplementation(async (input: any, init?: any) => {
      if (String(input).endsWith("/token")) {
        return new Response(new URLSearchParams({ id_token: idToken, access_token: "at" }).toString(), {
          status: 200,
          headers: { "content-type": "application/x-www-form-urlencoded" },
        });
      }
      return defaultImpl(input, init);
    });

    await expect(client.finishLogin(CONFIG, "the-code", start)).resolves.toMatchObject({
      subject: "user-1",
    });
  });
});
