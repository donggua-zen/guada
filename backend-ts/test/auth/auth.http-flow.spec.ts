import "reflect-metadata";
import { Controller, Get, Global, Module, Post, Req } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";
import { Test } from "@nestjs/testing";
import type { INestApplication } from "@nestjs/common";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { createCsrfMiddleware } from "../../src/common/middleware/csrf.middleware";
import { UrlService } from "../../src/common/services/url.service";
import { PasswordHashUtil } from "../../src/common/utils/password-hash.util";
import { AuthModule } from "../../src/modules/auth/auth.module";
import {
  SESSION_COOKIE_NAME,
  SessionCookieService,
  sessionTtlSecondsFromEnv,
} from "../../src/modules/auth/session-cookie.service";
import { __resetCredentialVerifiersForTest } from "../../src/modules/auth/credentials/credential-verifier.registry";
import { __resetAuthProvidersForTest } from "../../src/modules/auth/providers/auth-provider-registry";

/**
 * HTTP 级鉴权流程（真实 Nest 容器 + 真实 HTTP）
 *
 * 单测里手工 new 的服务绕过了管线；这里把「登录 → Set-Cookie → 受保护接口 → 登出」
 * 走一遍真实请求，锁住三件端到端契约：
 * - 响应体里没有 accessToken，凭据只在 Set-Cookie
 * - Cookie 属性（HttpOnly / SameSite=Strict / 会话 vs 持久）
 * - 无 Cookie 401、Authorization 不受支持 401、跨站写请求 403
 *
 * 不引入 supertest：用 node:http 发请求可以拿到原始 set-cookie，也少一个依赖。
 */

@Controller("probe")
class ProbeController {
  @Get("me")
  me(@Req() req: any) {
    return { user: req.user?.username ?? null };
  }

  @Post("write")
  write() {
    return { ok: true };
  }
}

@Module({ controllers: [ProbeController] })
class ProbeModule {}

/** UrlService 在真实应用里由全局 SharedModule 提供；这里只需要直通行为 */
@Global()
@Module({
  providers: [{ provide: UrlService, useValue: { toResourceAbsoluteUrl: (u: string) => u } }],
  exports: [UrlService],
})
class UrlServiceStubModule {}

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function request(
  port: number,
  method: string,
  urlPath: string,
  options: { headers?: Record<string, string>; body?: unknown } = {},
): Promise<RawResponse> {
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: urlPath,
        headers: {
          ...(payload ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) } : {}),
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk as Buffer));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function setCookies(response: RawResponse): string[] {
  const raw = response.headers["set-cookie"];
  return raw ? (Array.isArray(raw) ? raw : [raw]) : [];
}

describe("HTTP 鉴权流程（真实容器）", () => {
  let app: INestApplication;
  let port: number;
  let tmpDir: string;
  const password = "correct horse battery staple";

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "auth-http-"));
    process.env.SETTINGS_DIR = tmpDir;
    process.env.JWT_SECRET = "http-flow-secret";
    process.env.JWT_EXPIRES_IN = "30d";
    delete process.env.GUADA_AUTH_PROVIDER;

    // 已设密码 → authRequired=true
    fs.writeFileSync(
      path.join(tmpDir, "account.json"),
      JSON.stringify({
        username: "guada",
        passwordHash: await PasswordHashUtil.hash(password),
        nickname: "管理员",
        avatarUrl: null,
        wallpaperUrl: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );

    __resetAuthProvidersForTest();
    __resetCredentialVerifiersForTest();

    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        UrlServiceStubModule,
        AuthModule,
        ProbeModule,
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    // 与 main.ts 同一条中间件装配（白名单留空：只允许同源）
    app.use(
      createCsrfMiddleware({
        allowedOrigins: [],
        sessionCookieName: SESSION_COOKIE_NAME,
      }),
    );
    await app.init();
    await app.listen(0, "127.0.0.1");
    port = (app.getHttpServer().address() as { port: number }).port;
  });

  afterAll(async () => {
    await app?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.SETTINGS_DIR;
    delete process.env.JWT_SECRET;
    delete process.env.JWT_EXPIRES_IN;
    __resetCredentialVerifiersForTest();
  });

  it("GET /auth/status：公开，报出需要登录", async () => {
    const res = await request(port, "GET", "/auth/status");

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({
      authRequired: true,
      passwordSet: true,
      provider: { id: "local" },
    });
  });

  it("无 Cookie 访问受保护接口 → 401", async () => {
    const res = await request(port, "GET", "/probe/me");

    expect(res.status).toBe(401);
    expect(JSON.parse(res.body).message).toBe("Missing authentication token");
  });

  it("Authorization 不受支持 → 401 并说明原因", async () => {
    const res = await request(port, "GET", "/probe/me", {
      headers: { authorization: "Bearer some-token" },
    });

    expect(res.status).toBe(401);
    expect(JSON.parse(res.body).message).toContain("暂未开放");
  });

  it("密码错误 → 401 且不下发 Cookie", async () => {
    const res = await request(port, "POST", "/auth/login", {
      body: { username: "guada", password: "wrong" },
    });

    expect(res.status).toBe(401);
    expect(setCookies(res)).toHaveLength(0);
  });

  describe("登录 → 受保护接口 → 登出", () => {
    let cookie: string;

    it("登录成功：响应只含 user，凭据进 HttpOnly 会话 Cookie", async () => {
      const res = await request(port, "POST", "/auth/login", {
        body: { username: "guada", password },
      });

      expect(res.status).toBe(201);
      const body = JSON.parse(res.body);
      expect(body).toEqual({
        user: expect.objectContaining({ username: "guada", provider: "local" }),
      });
      expect(body.accessToken).toBeUndefined();

      const cookies = setCookies(res);
      expect(cookies).toHaveLength(1);
      expect(cookies[0]).toContain(`${SESSION_COOKIE_NAME}=`);
      expect(cookies[0]).toContain("HttpOnly");
      expect(cookies[0]).toContain("SameSite=Strict");
      expect(cookies[0]).toContain("Path=/");
      // 不勾选记住我 → 会话 Cookie（没有 Max-Age）
      expect(cookies[0]).not.toContain("Max-Age");

      cookie = cookies[0].split(";")[0];
    });

    it("带 Cookie 访问受保护接口 → 200 且挂上了主体", async () => {
      const res = await request(port, "GET", "/probe/me", {
        headers: { cookie },
      });

      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ user: "guada" });
    });

    it("同源写请求 → 放行", async () => {
      const res = await request(port, "POST", "/probe/write", {
        headers: { cookie, origin: `http://127.0.0.1:${port}` },
        body: {},
      });

      expect(res.status).toBe(201);
    });

    it("跨站写请求（带会话 Cookie）→ 403", async () => {
      const res = await request(port, "POST", "/probe/write", {
        headers: { cookie, origin: "https://evil.example" },
        body: {},
      });

      expect(res.status).toBe(403);
      expect(JSON.parse(res.body).message).toContain("cross-origin");
    });

    it("Origin: null → 403", async () => {
      const res = await request(port, "POST", "/probe/write", {
        headers: { cookie, origin: "null" },
        body: {},
      });

      expect(res.status).toBe(403);
    });

    it("登出 → 清除 Cookie（属性与写入时一致）", async () => {
      const res = await request(port, "POST", "/auth/logout", {
        headers: { cookie },
      });

      expect(res.status).toBe(201);
      const cleared = setCookies(res);
      expect(cleared).toHaveLength(1);
      expect(cleared[0]).toContain(`${SESSION_COOKIE_NAME}=;`);
      expect(cleared[0]).toContain("HttpOnly");
      expect(cleared[0]).toContain("SameSite=Strict");
    });

    it("浏览器丢弃 Cookie 后 → 401", async () => {
      const res = await request(port, "GET", "/probe/me");

      expect(res.status).toBe(401);
    });
  });

  it("记住我 → 持久 Cookie（Max-Age 来自 JWT_EXPIRES_IN）", async () => {
    const res = await request(port, "POST", "/auth/login", {
      body: { username: "guada", password, rememberMe: true },
    });

    expect(res.status).toBe(201);
    const cookie = setCookies(res)[0];
    const expectedMaxAge = sessionTtlSecondsFromEnv("30d");
    expect(expectedMaxAge).toBe(30 * 24 * 60 * 60);
    expect(cookie).toContain(`Max-Age=${expectedMaxAge}`);
  });

  describe("滑动续期（每次有效 30 天，无绝对上限）", () => {
    const THIRTY_DAYS = 30 * 24 * 60 * 60;

    function decodePayload(token: string): {
      sub?: string;
      provider?: string;
      persistent?: boolean;
      iat?: number;
      exp?: number;
    } {
      return JSON.parse(
        Buffer.from(token.split(".")[1], "base64url").toString("utf8"),
      );
    }

    function tokenFromSetCookie(line: string): string {
      return line.split(";")[0].slice(SESSION_COOKIE_NAME.length + 1);
    }

    async function loginForRenewal(rememberMe?: boolean): Promise<string> {
      const res = await request(port, "POST", "/auth/login", {
        body: { username: "guada", password, rememberMe },
      });
      expect(res.status).toBe(201);
      return setCookies(res)[0].split(";")[0];
    }

    it("有效 Cookie 访问受保护接口 → 重签 30 天令牌并刷新持久 Cookie", async () => {
      const cookie = await loginForRenewal(true);

      const res = await request(port, "GET", "/probe/me", {
        headers: { cookie },
      });

      expect(res.status).toBe(200);
      const renewed = setCookies(res);
      expect(renewed).toHaveLength(1);
      expect(renewed[0]).toContain(`Max-Age=${THIRTY_DAYS}`);

      const payload = decodePayload(tokenFromSetCookie(renewed[0]));
      expect(payload.sub).toBe("local");
      expect(payload.provider).toBe("local");
      expect(payload.persistent).toBe(true);
      expect(payload.exp! - payload.iat!).toBe(THIRTY_DAYS);
    });

    it("未勾选记住我：续期后仍是会话 Cookie（不带 Max-Age）", async () => {
      const cookie = await loginForRenewal(false);

      const res = await request(port, "GET", "/probe/me", {
        headers: { cookie },
      });

      expect(res.status).toBe(200);
      const renewed = setCookies(res);
      expect(renewed).toHaveLength(1);
      expect(renewed[0]).not.toContain("Max-Age");
      const payload = decodePayload(tokenFromSetCookie(renewed[0]));
      expect(payload.persistent).toBe(false);
      expect(payload.exp! - payload.iat!).toBe(THIRTY_DAYS);
    });

    it("临近过期但有效的旧令牌 → 续期后重置为完整 30 天", async () => {
      const nowSeconds = Math.floor(Date.now() / 1000);
      const jwt = new JwtService({ secret: "http-flow-secret" });
      // 29 天前签发、还剩约 1 天有效期
      const oldToken = jwt.sign(
        {
          sub: "local",
          provider: "local",
          persistent: true,
          iat: nowSeconds - 29 * 24 * 60 * 60,
        },
        { expiresIn: "30d" },
      );
      const oldPayload = decodePayload(oldToken);
      expect(oldPayload.exp!).toBeGreaterThan(nowSeconds);

      const res = await request(port, "GET", "/probe/me", {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${oldToken}` },
      });

      expect(res.status).toBe(200);
      const renewed = setCookies(res);
      expect(renewed).toHaveLength(1);
      expect(renewed[0]).toContain(`Max-Age=${THIRTY_DAYS}`);
      const payload = decodePayload(tokenFromSetCookie(renewed[0]));
      expect(payload.iat!).toBeGreaterThanOrEqual(nowSeconds);
      expect(payload.exp! - payload.iat!).toBe(THIRTY_DAYS);
      expect(payload.exp!).toBeGreaterThan(oldPayload.exp!);
    });

    it("签发时间很早的有效令牌也会被续期（不设绝对上限）", async () => {
      const nowSeconds = Math.floor(Date.now() / 1000);
      const jwt = new JwtService({ secret: "http-flow-secret" });
      // 即使会话已持续 100 天，只要当前令牌仍有效就继续滑动续期
      const longLived = jwt.sign(
        {
          sub: "local",
          provider: "local",
          persistent: true,
          iat: nowSeconds - 100 * 24 * 60 * 60,
          exp: nowSeconds + 60 * 60,
        },
        { noTimestamp: true },
      );

      const res = await request(port, "GET", "/probe/me", {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${longLived}` },
      });

      expect(res.status).toBe(200);
      const payload = decodePayload(tokenFromSetCookie(setCookies(res)[0]));
      expect(payload.iat!).toBeGreaterThanOrEqual(nowSeconds);
      expect(payload.exp! - payload.iat!).toBe(THIRTY_DAYS);
    });

    it("升级前旧令牌（无 persistent 载荷）续期后保持持久 Cookie", async () => {
      const jwt = new JwtService({ secret: "http-flow-secret" });
      const legacy = jwt.sign({ username: "guada" }, { expiresIn: "30d" });

      const res = await request(port, "GET", "/probe/me", {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${legacy}` },
      });

      expect(res.status).toBe(200);
      const renewed = setCookies(res);
      expect(renewed).toHaveLength(1);
      expect(renewed[0]).toContain(`Max-Age=${THIRTY_DAYS}`);
      expect(decodePayload(tokenFromSetCookie(renewed[0])).persistent).toBe(true);
    });
  });

  it("Cookie 值不是 JWT 时 → 401 Invalid session", async () => {
    const res = await request(port, "GET", "/probe/me", {
      headers: { cookie: `${SESSION_COOKIE_NAME}=not-a-jwt` },
    });

    expect(res.status).toBe(401);
    expect(JSON.parse(res.body).message).toBe("Invalid session");
  });

  it("SessionCookieService 的 TTL 与 JWT_EXPIRES_IN 一致", () => {
    expect(app.get(SessionCookieService).ttlSeconds).toBe(sessionTtlSecondsFromEnv("30d"));
  });
});
