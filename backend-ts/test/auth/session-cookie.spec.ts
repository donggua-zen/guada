import { ConfigService } from "@nestjs/config";
import {
  SESSION_COOKIE_NAME,
  SessionCookieService,
  sessionTtlSecondsFromEnv,
} from "../../src/modules/auth/session-cookie.service";
import { parseCookieHeader, readCookie } from "../../src/common/utils/cookie.util";

/**
 * 会话 Cookie：值即 JWT，但只走 HttpOnly Cookie。
 *
 * 这里锁住三件容易被改坏的事：
 * - 属性组合（HttpOnly / SameSite=Strict / Path=/ / Secure）
 * - 「记住我」= 持久 Cookie，不勾选 = 会话 Cookie
 * - Cookie 头的解析（WebSocket 升级请求也复用同一份纯函数）
 */

function makeResponse() {
  return {
    cookie: jest.fn(),
    clearCookie: jest.fn(),
  } as any;
}

function makeService(rawExpiresIn?: string) {
  const config = {
    get: jest.fn((key: string) => (key === "JWT_EXPIRES_IN" ? rawExpiresIn : undefined)),
  } as unknown as ConfigService;
  return new SessionCookieService(config);
}

describe("sessionTtlSecondsFromEnv", () => {
  it("ms 风格的 s/m/h/d 后缀", () => {
    expect(sessionTtlSecondsFromEnv("30s")).toBe(30);
    expect(sessionTtlSecondsFromEnv("15m")).toBe(15 * 60);
    expect(sessionTtlSecondsFromEnv("12h")).toBe(12 * 60 * 60);
    expect(sessionTtlSecondsFromEnv("7d")).toBe(7 * 24 * 60 * 60);
  });

  it("纯数字按天处理（与 JWT 库的 ms 语义对齐）", () => {
    expect(sessionTtlSecondsFromEnv("2")).toBe(2 * 24 * 60 * 60);
  });

  it("缺省 / 无法解析 → 30 天", () => {
    expect(sessionTtlSecondsFromEnv(undefined)).toBe(30 * 24 * 60 * 60);
    expect(sessionTtlSecondsFromEnv("")).toBe(30 * 24 * 60 * 60);
    expect(sessionTtlSecondsFromEnv("forever")).toBe(30 * 24 * 60 * 60);
  });
});

describe("SessionCookieService", () => {
  const cookieAttributes = {
    httpOnly: true,
    sameSite: "strict",
    path: "/",
  };

  it("set：会话 Cookie（不勾选记住我）", () => {
    const res = makeResponse();
    const service = makeService("1h");
    const token = "jwt-value";

    service.set(res, token, { persistent: false, secure: false });

    expect(res.cookie).toHaveBeenCalledWith(SESSION_COOKIE_NAME, token, {
      ...cookieAttributes,
      secure: false,
    });
  });

  it("set：持久 Cookie 带 Max-Age（秒数来自 JWT_EXPIRES_IN）", () => {
    const res = makeResponse();
    const service = makeService("90m");

    service.set(res, "t", { persistent: true, secure: true });

    expect(res.cookie).toHaveBeenCalledWith(SESSION_COOKIE_NAME, "t", {
      ...cookieAttributes,
      secure: true,
      maxAge: 90 * 60 * 1000,
    });
  });

  it("clear：属性与 set 一致（否则浏览器不会删掉原 Cookie）", () => {
    const res = makeResponse();
    const service = makeService();

    service.clear(res, { secure: true });

    expect(res.clearCookie).toHaveBeenCalledWith(SESSION_COOKIE_NAME, {
      ...cookieAttributes,
      secure: true,
    });
  });
});

describe("parseCookieHeader / readCookie", () => {
  it("解析多键、去空白、URL 解码", () => {
    expect(parseCookieHeader("theme=dark; guada_session=a%20b; empty=")).toEqual({
      theme: "dark",
      guada_session: "a b",
      empty: "",
    });
  });

  it("非法编码不抛错，保留原值", () => {
    expect(parseCookieHeader("guada_session=%E0%A4%A").guada_session).toBe("%E0%A4%A");
  });

  it("容忍前后空白、缺等号、空键", () => {
    expect(parseCookieHeader(" a=1 ; broken ; =x ; b=2 ")).toEqual({ a: "1", b: "2" });
  });

  it("readCookie：不存在 / 空值 → undefined", () => {
    expect(readCookie("a=1", SESSION_COOKIE_NAME)).toBeUndefined();
    expect(readCookie(`${SESSION_COOKIE_NAME}=`, SESSION_COOKIE_NAME)).toBeUndefined();
    expect(readCookie(undefined, SESSION_COOKIE_NAME)).toBeUndefined();
    expect(readCookie(`${SESSION_COOKIE_NAME}=v`, SESSION_COOKIE_NAME)).toBe("v");
  });
});
