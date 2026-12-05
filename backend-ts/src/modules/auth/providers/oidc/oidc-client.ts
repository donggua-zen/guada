import {
  createHash,
  createPublicKey,
  randomBytes,
  webcrypto,
  type KeyObject,
} from "node:crypto";
import * as jsonwebtoken from "jsonwebtoken";

type NodeJwk = webcrypto.JsonWebKey;

/**
 * JWK（RFC 7517）。Node 自带的类型是 WebCrypto 核心定义，没有 kid / use 这些
 * 签名元数据，而选密钥恰恰要靠它们，所以这里自己声明。
 */
interface Jwk {
  kty: string;
  kid?: string;
  use?: string;
  alg?: string;
  crv?: string;
  x?: string;
  y?: string;
  n?: string;
  e?: string;
  k?: string;
}

/**
 * OIDC 协议客户端：授权码 + PKCE，自带发现文档、换令牌、ID 令牌校验。
 *
 * 为什么不用 openid-client / oauth4webapi / jose：这三个包当前都是纯 ESM，
 * 而后端是 CommonJS，开发（ts-node-dev）、测试（ts-jest）、生产（node dist/main）
 * 三条运行路径都得为动态 import 绕弯。协议本身只有三步，签名校验交给
 * CommonJS 的 jsonwebtoken，这里只实现流程。
 *
 * 安全要点（改动时不要放松）：
 * - `algorithms` 按发现文档限定，且只接受非对称算法：ID 令牌是 IdP 用私钥签的，
 *   本应用只持有公钥，任何「用公钥当 HMAC 密钥」的算法混淆都必须失败；
 * - `nonce` 必须与发起登录时一致，`iss` / `aud` / `exp` 由 jsonwebtoken 校验；
 * - 发现文档里的 issuer 必须与配置一致；
 * - 白名单在协议校验之后执行，为空即拒绝所有人（单用户模型下任何能登录的人
 *   都拥有本实例的全部权限：shell、终端、文件）。
 */

export type OidcErrorCode =
  | "config"
  | "network"
  | "discovery"
  | "exchange"
  | "invalid_id_token"
  | "not_allowed";

export class OidcError extends Error {
  constructor(
    readonly code: OidcErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "OidcError";
  }
}

/** OIDC provider 的环境变量名（部署期配置，重启生效） */
export const OIDC_ENV = {
  issuer: "GUADA_AUTH_OIDC_ISSUER_URL",
  clientId: "GUADA_AUTH_OIDC_CLIENT_ID",
  clientSecret: "GUADA_AUTH_OIDC_CLIENT_SECRET",
  redirectUri: "GUADA_AUTH_OIDC_REDIRECT_URI",
  allowedUsers: "GUADA_AUTH_OIDC_ALLOWED_USERS",
  displayName: "GUADA_AUTH_OIDC_DISPLAY_NAME",
} as const;

export interface OidcConfig {
  issuer: string;
  clientId: string;
  /** 机密客户端填写；不填即公开客户端，只靠 PKCE */
  clientSecret?: string;
  redirectUri: string;
  /** 允许登录的邮箱：精确匹配，或 `*@域名` */
  allowedUsers: string[];
  displayName: string;
}

/** 从环境变量读取配置；任何必填项缺失都抛 config 错误（启动即失败） */
export function loadOidcConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): OidcConfig {
  const issuer = (env[OIDC_ENV.issuer] ?? "").trim().replace(/\/+$/, "");
  const clientId = (env[OIDC_ENV.clientId] ?? "").trim();
  const clientSecret = (env[OIDC_ENV.clientSecret] ?? "").trim() || undefined;
  const redirectUri = (env[OIDC_ENV.redirectUri] ?? "").trim();
  const allowedUsers = (env[OIDC_ENV.allowedUsers] ?? "")
    .split(/[,\s]+/)
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  const displayName = (env[OIDC_ENV.displayName] ?? "").trim() || "SSO";

  const missing: string[] = [];
  if (!issuer) missing.push(OIDC_ENV.issuer);
  if (!clientId) missing.push(OIDC_ENV.clientId);
  if (!redirectUri) missing.push(OIDC_ENV.redirectUri);
  if (missing.length) {
    throw new OidcError("config", `OIDC 登录缺少环境变量：${missing.join("、")}`);
  }
  if (!/^https?:\/\//i.test(issuer)) {
    throw new OidcError("config", `${OIDC_ENV.issuer} 必须以 http:// 或 https:// 开头`);
  }
  if (!/^https?:\/\//i.test(redirectUri)) {
    throw new OidcError("config", `${OIDC_ENV.redirectUri} 必须以 http:// 或 https:// 开头`);
  }
  if (!allowedUsers.length) {
    throw new OidcError(
      "config",
      `${OIDC_ENV.allowedUsers} 为空：任何能登录该账号体系的人都将拥有本实例的全部权限，拒绝启动`,
    );
  }

  return { issuer, clientId, clientSecret, redirectUri, allowedUsers, displayName };
}

/** 白名单匹配：邮箱精确匹配（大小写不敏感），或 `*@域名` */
export function isAllowedUser(allowedUsers: string[], email: string | null): boolean {
  if (!email) return false;
  const target = email.trim().toLowerCase();
  return allowedUsers.some((raw) => {
    const rule = raw.trim().toLowerCase();
    return rule.startsWith("*@") ? target.endsWith(rule.slice(1)) : rule === target;
  });
}

/** ID 令牌校验通过后，从声明里整理出的身份（不含任何令牌） */
export interface OidcIdentity {
  issuer: string;
  subject: string;
  email: string | null;
  username: string;
  nickname: string | null;
  avatarUrl: string | null;
}

export interface OidcStart {
  authorizeUrl: string;
  state: string;
  codeVerifier: string;
  nonce: string;
}

interface OidcProviderMetadata {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  idTokenSigningAlgs: string[];
}

const SCOPE = "openid profile email";
/**
 * 只接受非对称签名算法；HMAC 系列与 none 永远不在其中。
 *
 * 不含 EdDSA：jsonwebtoken 9.0.3 的密钥类型校验只认 ec / rsa / rsa-pss，
 * 遇到 Ed25519 公钥会直接抛错。只用 EdDSA 签名的 IdP 会在这里被明确拒绝，
 * 而不是死在一个含糊的报错上。主流 IdP 缺省都是 RS256 或 ES256。
 */
const SUPPORTED_ALGS = new Set([
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
]);
const JWKS_TTL_MS = 5 * 60 * 1000;
const HTTP_TIMEOUT_MS = 10_000;

export class OidcClient {
  private metadata?: Promise<OidcProviderMetadata>;
  private jwks?: { keys: Jwk[]; fetchedAt: number };

  /** fetch 可注入，测试时替换成桩 */
  constructor(
    private readonly fetchImpl: typeof fetch = (input, init) =>
      globalThis.fetch(input, init),
  ) {}

  /** 发起登录：生成 PKCE 与 nonce，返回授权地址 */
  async startLogin(config: OidcConfig, state: string): Promise<OidcStart> {
    const metadata = await this.discover(config.issuer);
    const codeVerifier = randomBytes(32).toString("base64url");
    const nonce = randomBytes(24).toString("base64url");
    const codeChallenge = createHash("sha256")
      .update(codeVerifier)
      .digest("base64url");

    const authorizeUrl = new URL(metadata.authorizationEndpoint);
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("client_id", config.clientId);
    authorizeUrl.searchParams.set("redirect_uri", config.redirectUri);
    authorizeUrl.searchParams.set("scope", SCOPE);
    authorizeUrl.searchParams.set("state", state);
    authorizeUrl.searchParams.set("nonce", nonce);
    authorizeUrl.searchParams.set("code_challenge", codeChallenge);
    authorizeUrl.searchParams.set("code_challenge_method", "S256");

    return { authorizeUrl: authorizeUrl.toString(), state, codeVerifier, nonce };
  }

  /** 完成登录：换令牌 → 校验 ID 令牌 → 过白名单 */
  async finishLogin(
    config: OidcConfig,
    code: string,
    start: { codeVerifier: string; nonce: string },
  ): Promise<OidcIdentity> {
    const metadata = await this.discover(config.issuer);
    const tokens = await this.exchangeCode(metadata.tokenEndpoint, config, code, start.codeVerifier);
    if (typeof tokens.id_token !== "string" || !tokens.id_token) {
      throw new OidcError(
        "invalid_id_token",
        "令牌端点没有返回 id_token（请确认申请了 openid scope）",
      );
    }

    const claims = await this.verifyIdToken(tokens.id_token, {
      issuer: metadata.issuer,
      audience: config.clientId,
      nonce: start.nonce,
      jwksUri: metadata.jwksUri,
      allowedAlgs: metadata.idTokenSigningAlgs,
    });

    const email = typeof claims.email === "string" ? claims.email.trim() : null;
    if (claims.email_verified !== undefined && claims.email_verified !== true) {
      throw new OidcError("not_allowed", "该账号的邮箱尚未验证");
    }
    if (!isAllowedUser(config.allowedUsers, email)) {
      throw new OidcError("not_allowed", "该账号不在允许登录的名单内");
    }

    const preferred =
      typeof claims.preferred_username === "string" && claims.preferred_username.trim()
        ? claims.preferred_username.trim()
        : null;
    const username = preferred ?? (email ? email.split("@")[0] : claims.sub!);
    const name = firstString(claims.name, claims.nickname, claims.display_name);
    return {
      issuer: metadata.issuer,
      subject: claims.sub as string,
      email,
      username,
      nickname: name ?? username,
      avatarUrl: firstString(claims.picture),
    };
  }

  // ============ 内部实现 ============

  /** 发现文档；成功后缓存，失败不缓存（下次请求重试） */
  private async discover(issuer: string): Promise<OidcProviderMetadata> {
    this.metadata ??= this.fetchMetadata(issuer).catch((err: unknown) => {
      this.metadata = undefined;
      throw err;
    });
    return this.metadata;
  }

  private async fetchMetadata(issuer: string): Promise<OidcProviderMetadata> {
    const url = `${issuer}/.well-known/openid-configuration`;
    const res = await this.request(url, { method: "GET", headers: { Accept: "application/json" } });
    if (!res.ok) {
      throw new OidcError("discovery", `发现文档请求失败：HTTP ${res.status} ${url}`);
    }
    let doc: Record<string, unknown>;
    try {
      doc = JSON.parse(res.body);
    } catch (err) {
      throw new OidcError("discovery", "发现文档不是合法的 JSON", err);
    }

    const docIssuer = typeof doc.issuer === "string" ? doc.issuer.replace(/\/+$/, "") : "";
    if (docIssuer !== issuer) {
      throw new OidcError(
        "discovery",
        `发现文档的 issuer（${docIssuer || "缺失"}）与配置的 ${OIDC_ENV.issuer} 不一致`,
      );
    }
    const authorizationEndpoint = requireHttpUrl(doc.authorization_endpoint, "authorization_endpoint");
    const tokenEndpoint = requireHttpUrl(doc.token_endpoint, "token_endpoint");
    const jwksUri = requireHttpUrl(doc.jwks_uri, "jwks_uri");
    const idTokenSigningAlgs = Array.isArray(doc.id_token_signing_alg_values_supported)
      ? doc.id_token_signing_alg_values_supported.filter(
          (alg): alg is string => typeof alg === "string",
        )
      : [];

    return { issuer, authorizationEndpoint, tokenEndpoint, jwksUri, idTokenSigningAlgs };
  }

  private async exchangeCode(
    tokenEndpoint: string,
    config: OidcConfig,
    code: string,
    codeVerifier: string,
  ): Promise<Record<string, unknown>> {
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: config.redirectUri,
      client_id: config.clientId,
      code_verifier: codeVerifier,
    });
    if (config.clientSecret) form.set("client_secret", config.clientSecret);

    const res = await this.request(tokenEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
    });
    // RFC 6749 规定令牌端点返回 JSON；个别实现返回表单编码，两种都认
    const data = parseTokenResponse(res.body, res.contentType);
    if (!res.ok || typeof data.error === "string") {
      const description =
        typeof data.error_description === "string" ? data.error_description : "";
      throw new OidcError(
        "exchange",
        `令牌端点返回错误：${data.error ?? `HTTP ${res.status}`}${description ? `（${description}）` : ""}`,
      );
    }
    return data;
  }

  private async verifyIdToken(
    idToken: string,
    options: {
      issuer: string;
      audience: string;
      nonce: string;
      jwksUri: string;
      allowedAlgs: string[];
    },
  ): Promise<jsonwebtoken.JwtPayload> {
    const decoded = jsonwebtoken.decode(idToken, { complete: true }) as
      | jsonwebtoken.Jwt
      | null;
    const header = decoded?.header;
    const alg = header?.alg;
    if (typeof alg !== "string") {
      throw new OidcError("invalid_id_token", "ID 令牌无法解析");
    }
    if (
      !SUPPORTED_ALGS.has(alg) ||
      (options.allowedAlgs.length > 0 && !options.allowedAlgs.includes(alg))
    ) {
      throw new OidcError("invalid_id_token", `ID 令牌使用了不被允许的签名算法：${alg}`);
    }

    const kid = typeof header?.kid === "string" ? header.kid : undefined;
    const key = await this.resolveKey(options.jwksUri, kid, alg);

    let payload: string | jsonwebtoken.JwtPayload;
    try {
      payload = jsonwebtoken.verify(idToken, key, {
        algorithms: [alg as jsonwebtoken.Algorithm],
        issuer: options.issuer,
        audience: options.audience,
        clockTolerance: 60,
      });
    } catch (err: any) {
      throw new OidcError("invalid_id_token", `ID 令牌校验失败：${err?.message || err}`, err);
    }
    if (typeof payload === "string" || !payload || typeof payload !== "object") {
      throw new OidcError("invalid_id_token", "ID 令牌载荷不是对象");
    }
    if (payload.nonce !== options.nonce) {
      throw new OidcError("invalid_id_token", "ID 令牌的 nonce 与发起登录时不一致");
    }
    if (typeof payload.sub !== "string" || !payload.sub) {
      throw new OidcError("invalid_id_token", "ID 令牌缺少 sub");
    }
    return payload;
  }

  /** 按 kid 取公钥；取不到时强制刷新一次 JWKS（IdP 轮换密钥） */
  private async resolveKey(jwksUri: string, kid: string | undefined, alg: string): Promise<KeyObject> {
    let jwk = selectJwk(await this.loadJwks(jwksUri, false), kid, alg);
    if (!jwk) jwk = selectJwk(await this.loadJwks(jwksUri, true), kid, alg);
    if (!jwk) {
      throw new OidcError("invalid_id_token", `JWKS 里找不到可用的公钥（kid=${kid ?? "未指定"}，alg=${alg}）`);
    }
    assertKeyMatchesAlg(jwk, alg);
    try {
      return createPublicKey({ key: keyMembers(jwk), format: "jwk" });
    } catch (err) {
      throw new OidcError("invalid_id_token", "JWKS 里的公钥无法导入", err);
    }
  }

  private async loadJwks(jwksUri: string, forceRefresh: boolean): Promise<Jwk[]> {
    if (!forceRefresh && this.jwks && Date.now() - this.jwks.fetchedAt < JWKS_TTL_MS) {
      return this.jwks.keys;
    }
    const res = await this.request(jwksUri, { method: "GET", headers: { Accept: "application/json" } });
    if (!res.ok) {
      throw new OidcError("invalid_id_token", `JWKS 请求失败：HTTP ${res.status}`);
    }
    let doc: { keys?: unknown };
    try {
      doc = JSON.parse(res.body);
    } catch (err) {
      throw new OidcError("invalid_id_token", "JWKS 不是合法的 JSON", err);
    }
    const keys = Array.isArray(doc?.keys)
      ? (doc.keys.filter(
          (k): k is Jwk => !!k && typeof k === "object" && typeof (k as Jwk).kty === "string",
        ) as Jwk[])
      : [];
    this.jwks = { keys, fetchedAt: Date.now() };
    return keys;
  }

  private async request(
    url: string,
    init: RequestInit,
  ): Promise<{ body: string; contentType: string; ok: boolean; status: number }> {
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        ...init,
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
    } catch (err) {
      let origin = url;
      try {
        origin = new URL(url).origin;
      } catch {
        /* 保留原样 */
      }
      throw new OidcError("network", `无法连接 ${origin}`, err);
    }
    const body = await res.text();
    return {
      body,
      contentType: res.headers.get("content-type") ?? "",
      ok: res.ok,
      status: res.status,
    };
  }
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function requireHttpUrl(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value)) {
    throw new OidcError("discovery", `发现文档缺少合法的 ${field}`);
  }
  return value;
}

function parseTokenResponse(body: string, contentType: string): Record<string, any> {
  try {
    if (contentType.includes("application/x-www-form-urlencoded")) {
      return Object.fromEntries(new URLSearchParams(body));
    }
    return JSON.parse(body || "{}");
  } catch {
    return {};
  }
}

function selectJwk(keys: Jwk[], kid: string | undefined, alg: string): Jwk | undefined {
  const usable = keys.filter(
    (key) =>
      (key.use === undefined || key.use === "sig") &&
      (key.alg === undefined || key.alg === alg),
  );
  if (kid !== undefined) return usable.find((key) => key.kid === kid);
  // 令牌头没带 kid：只有当 JWKS 里恰好一把可用密钥时才能唯一确定
  return usable.length === 1 ? usable[0] : undefined;
}

/** JWK 的 kty / crv 必须与 alg 对得上（纵深防御：签名校验本身也会拒绝错配的密钥） */
function assertKeyMatchesAlg(jwk: Jwk, alg: string): void {
  let expected: { kty: string; crv?: string } | undefined;
  if (/^(RS|PS)\d+$/.test(alg)) expected = { kty: "RSA" };
  else if (alg === "ES256") expected = { kty: "EC", crv: "P-256" };
  else if (alg === "ES384") expected = { kty: "EC", crv: "P-384" };
  else if (alg === "ES512") expected = { kty: "EC", crv: "P-521" };
  if (!expected || jwk.kty !== expected.kty || (expected.crv !== undefined && jwk.crv !== expected.crv)) {
    throw new OidcError("invalid_id_token", `JWKS 公钥的类型（${jwk.kty}/${jwk.crv ?? "-"}）与算法 ${alg} 不匹配`);
  }
}

/** 只保留密钥成员再导入：kid / use / alg 等元数据不是密钥的一部分 */
function keyMembers(jwk: Jwk): NodeJwk {
  const out: Record<string, string> = { kty: jwk.kty };
  for (const member of ["n", "e", "crv", "x", "y", "k"] as const) {
    const value = jwk[member];
    if (typeof value === "string") out[member] = value;
  }
  return out as NodeJwk;
}
