import {
  Body,
  Controller,
  Get,
  Post,
  BadRequestException,
  UnauthorizedException,
  Req,
  Res,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { AuthService } from "./auth.service";
import { Public } from "./public.decorator";
import {
  SessionCookieService,
  resolveSessionCookieSecure,
} from "./session-cookie.service";

/**
 * 认证入口
 *
 * 凭据只通过 HttpOnly 会话 Cookie 下发（`guada_session`），响应体不再包含任何令牌。
 * 登录类端点（login / auto-login / callback）是公开的，其余端点受全局守卫保护。
 */
@Controller("auth")
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly sessionCookie: SessionCookieService,
  ) {}

  private isSecure(req: Request): boolean {
    // req.secure 已经过 trust proxy；显式 COOKIE_SECURE=1 用于反代未传协议的部署
    return resolveSessionCookieSecure(req);
  }

  /**
   * 认证状态：前端据此决定是直接进入、走登录页，还是跳转外部登录。
   * 只含 provider 的描述信息（有哪些登录方式、是否需要登录），不暴露任何账户细节。
   */
  @Public()
  @Get("status")
  async getStatus() {
    return this.authService.getStatus();
  }

  @Public()
  @Post("login")
  async login(
    @Body()
    body: { username?: string; password?: string; rememberMe?: boolean },
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { username, password } = body;

    if (!username) {
      throw new BadRequestException("用户名不能为空");
    }

    const status = await this.authService.getStatus();
    if (!status.provider.methods.some((m) => m.kind === "password")) {
      throw new BadRequestException("当前登录方式不支持账号密码登录");
    }

    // 仅要求登录时才要求密码；免密模式下允许空密码，
    // 避免免密实例被卡在登录页（任何密码都失败的死路）。
    if (status.authRequired && !password) {
      throw new BadRequestException("密码不能为空");
    }

    const result = await this.authService.loginWithPassword(
      username,
      password ?? "",
      { persistent: body?.rememberMe === true },
    );
    if (!result) {
      // 统一 401，不区分用户名不存在或密码错误
      throw new UnauthorizedException("用户名或密码错误");
    }

    this.sessionCookie.set(res, result.accessToken, {
      persistent: body?.rememberMe === true,
      secure: this.isSecure(req),
    });
    return { user: result.user };
  }

  /**
   * 自动进入：仅在**不需要登录**时可用（取代原先的免登录开关）。
   * 需要登录时返回 400 —— 此时必须走显式登录。
   */
  @Public()
  @Post("auto-login")
  async autoLogin(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const result = await this.authService.autoLogin();
    if (!result) {
      throw new BadRequestException("需要登录后才能访问，请先登录");
    }
    this.sessionCookie.set(res, result.accessToken, {
      persistent: false,
      secure: this.isSecure(req),
    });
    return { user: result.user };
  }

  /**
   * 跳转式登录（如 OIDC）：返回授权地址与 state，前端带上 state 跳转过去。
   * 登录后要回到哪个页面由前端自己记（它清楚当前路由），后端不参与。
   */
  @Public()
  @Post("authorize")
  async authorize(@Body() body: { methodId?: string }) {
    return this.authService.beginRedirect(body?.methodId);
  }

  /**
   * 跳转式登录回调：IdP 把用户带回前端后，前端把 code + state 交给这里。
   * 与 /auth/login 一样，成功后只通过 Set-Cookie 下发会话。
   */
  @Public()
  @Post("callback")
  async callback(
    @Body() body: { methodId?: string; code?: string; state?: string },
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.authService.completeRedirect(body?.methodId, {
      code: body?.code,
      state: body?.state,
    });
    this.sessionCookie.set(res, result.accessToken, {
      persistent: false,
      secure: this.isSecure(req),
    });
    return { user: result.user };
  }

  /**
   * 退出登录：清除会话 Cookie。
   * 会话是无状态 JWT（见 single-account.md 的定位），服务端不做吊销；
   * 该端点只负责让浏览器立即丢弃凭据。
   */
  @Post("logout")
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    this.sessionCookie.clear(res, { secure: this.isSecure(req) });
    return { success: true };
  }
}
