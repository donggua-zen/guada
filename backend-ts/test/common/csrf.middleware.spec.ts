import { createCsrfMiddleware } from "../../src/common/middleware/csrf.middleware";
import { SESSION_COOKIE_NAME } from "../../src/modules/auth/session-cookie.service";

/**
 * CSRF 中间件：只对「带会话 Cookie 的写请求」做来源校验。
 * SameSite=Strict 是主防线，这里是纵深；负例比正例更重要。
 */

const ALLOWED = ["http://localhost:5173", "https://chat.example.com"];

function makeReq(overrides: Record<string, any> = {}) {
  const { headers, ...rest } = overrides;
  return {
    method: "POST",
    ...rest,
    headers: {
      host: "chat.example.com",
      cookie: `${SESSION_COOKIE_NAME}=jwt`,
      origin: "https://chat.example.com",
      ...headers,
    },
  } as any;
}

function makeRes() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.body = payload;
      return res;
    },
  };
  return res as any;
}

function run(req: any) {
  const next = jest.fn();
  const res = makeRes();
  createCsrfMiddleware({ allowedOrigins: ALLOWED, sessionCookieName: SESSION_COOKIE_NAME })(
    req,
    res,
    next,
  );
  return { next, res };
}

describe("CSRF 中间件", () => {
  it("同源写请求 → 放行", () => {
    const { next, res } = run(makeReq());

    expect(next).toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
  });

  it("透传 X-Forwarded-Proto 的 HTTPS 反代 → 同源判定仍正确", () => {
    const { next } = run(
      makeReq({
        headers: {
          host: "chat.example.com",
          "x-forwarded-proto": "https",
          origin: "https://chat.example.com",
          cookie: `${SESSION_COOKIE_NAME}=jwt`,
        },
      }),
    );

    expect(next).toHaveBeenCalled();
  });

  it("读请求不检查（GET/HEAD/OPTIONS）", () => {
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      const { next } = run(makeReq({ method, headers: { origin: "https://evil.example" } }));
      expect(next).toHaveBeenCalled();
    }
  });

  it("不带会话 Cookie → 放行（没有可被冒用的凭据）", () => {
    const { next } = run(makeReq({ headers: { origin: "https://evil.example", cookie: "a=1" } }));

    expect(next).toHaveBeenCalled();
  });

  it("带 Authorization（未来客户端凭据）→ 放行，天然免疫 CSRF", () => {
    const { next } = run(
      makeReq({ headers: { origin: "https://evil.example", authorization: "Bearer t" } }),
    );

    expect(next).toHaveBeenCalled();
  });

  it("Sec-Fetch-Site: cross-site → 403", () => {
    const { next, res } = run(
      makeReq({ headers: { "sec-fetch-site": "cross-site", origin: "https://chat.example.com" } }),
    );

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ message: expect.stringContaining("cross-site") });
  });

  it("Origin: null（沙箱 iframe / file: 页面）→ 403", () => {
    const { next, res } = run(makeReq({ headers: { origin: "null" } }));

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ message: expect.stringContaining("opaque") });
  });

  it("跨站 Origin 且不在白名单 → 403", () => {
    const { next, res } = run(makeReq({ headers: { origin: "https://evil.example" } }));

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ message: expect.stringContaining("cross-origin") });
  });

  it("白名单内的开发源 → 放行", () => {
    const { next } = run(makeReq({ headers: { origin: "http://localhost:5173" } }));

    expect(next).toHaveBeenCalled();
  });

  it("Host 带端口时，端口必须与 Origin 一致（白名单不含该端口）→ 403", () => {
    const { next, res } = run(
      makeReq({
        headers: {
          host: "chat.example.com:8443",
          origin: "https://chat.example.com:8443",
        },
      }),
    );

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
  });

  it("完全没有 Origin（非浏览器客户端）→ 放行", () => {
    const { next } = run(makeReq({ headers: { origin: undefined } }));

    expect(next).toHaveBeenCalled();
  });

  it("非法 Origin（非 http(s)）→ 403", () => {
    const { next, res } = run(makeReq({ headers: { origin: "guada-app://app" } }));

    expect(next).not.toHaveBeenCalled();
    // 桌面协议代理会把 Origin 改写成后端源；未经改写的自定义协议不应被接受
    expect(res.statusCode).toBe(403);
  });
});
