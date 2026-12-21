import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { Response } from "express";
import { DEFAULT_SESSION_TTL_SECONDS } from "./session.constants";

/**
 * 浏览器会话 Cookie
 *
 * 值是现有 JWT（见 SessionTokenService），但只通过 HttpOnly Cookie 传递：
 * 页面脚本读不到它，URL 里也不会出现。SameSite=Strict 让跨站请求根本不携带，
 * 这是 CSRF 的主防线（中间件是纵深）。
 *
 * 「记住我」映射为持久 Cookie（带 Max-Age = 有效期，缺省 30 天，随每次续期重置）；
 * 不勾选则签发会话 Cookie（浏览器关闭即失效），与改造前 localStorage / sessionStorage
 * 的语义对齐。
 */

export const SESSION_COOKIE_NAME = "guada_session";

export interface SessionCookieOptions {
  /** true = 持久 Cookie（Max-Age = JWT 有效期）；false = 浏览器会话 Cookie */
  persistent: boolean;
  /** HTTPS 部署时置 Secure */
  secure: boolean;
}

/**
 * 解析 JWT_EXPIRES_IN（ms 风格）为秒数；无法解析时回落 30 天。
 * 不引入 ms 依赖的类型，只用本应用会出现的 s/m/h/d 后缀。
 */
export function sessionTtlSecondsFromEnv(raw: string | undefined): number {
  const value = (raw ?? "").trim();
  if (!value) return DEFAULT_SESSION_TTL_SECONDS;
  const match = /^(\d+)\s*([smhd])?$/i.exec(value);
  if (!match) return DEFAULT_SESSION_TTL_SECONDS;
  const amount = parseInt(match[1], 10);
  switch ((match[2] ?? "d").toLowerCase()) {
    case "s":
      return amount;
    case "m":
      return amount * 60;
    case "h":
      return amount * 60 * 60;
    default:
      return amount * 24 * 60 * 60;
  }
}

/** 是否为 HTTPS 请求（反向代理经 trust proxy 还原；显式 COOKIE_SECURE=1 兜底） */
export function resolveSessionCookieSecure(req: { secure?: boolean }): boolean {
  return req.secure === true || process.env.COOKIE_SECURE === "1";
}

@Injectable()
export class SessionCookieService {
  readonly ttlSeconds: number;

  constructor(configService: ConfigService) {
    this.ttlSeconds = sessionTtlSecondsFromEnv(
      configService.get<string>("JWT_EXPIRES_IN"),
    );
  }

  /**
   * 写入会话 Cookie（登录 / 自动进入 / 外部登录回调 / 滑动续期共用）。
   * 持久 Cookie 的 Max-Age 每次续期都会重置为当前有效期（缺省 30 天）。
   */
  set(res: Response, token: string, options: SessionCookieOptions): void {
    res.cookie(SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: "strict",
      path: "/",
      secure: options.secure,
      ...(options.persistent ? { maxAge: this.ttlSeconds * 1000 } : {}),
    });
  }

  /** 清除会话 Cookie（登出） */
  clear(res: Response, options: { secure: boolean }): void {
    res.clearCookie(SESSION_COOKIE_NAME, {
      httpOnly: true,
      sameSite: "strict",
      path: "/",
      secure: options.secure,
    });
  }
}
