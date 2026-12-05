import {
  Body,
  Controller,
  Get,
  Post,
  BadRequestException,
  UnauthorizedException,
} from "@nestjs/common";
import { AuthService } from "./auth.service";
import { Public } from "./public.decorator";

@Controller("auth")
export class AuthController {
  constructor(private authService: AuthService) {}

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
  async login(@Body() body: { username?: string; password?: string }) {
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
    );
    if (!result) {
      // 统一 401，不区分用户名不存在或密码错误
      throw new UnauthorizedException("用户名或密码错误");
    }

    return result;
  }

  /**
   * 自动进入：仅在**不需要登录**时可用（取代原先的免登录开关）。
   * 需要登录时返回 400 —— 此时必须走显式登录。
   */
  @Public()
  @Post("auto-login")
  async autoLogin() {
    const result = await this.authService.autoLogin();
    if (!result) {
      throw new BadRequestException("需要登录后才能访问，请先登录");
    }
    return result;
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
   * 跳转式登录回调：IdP 把用户带回前端后，前端把 code + state 交给这里，
   * 换取与 /auth/login 同形的凭据。
   */
  @Public()
  @Post("callback")
  async callback(@Body() body: { methodId?: string; code?: string; state?: string }) {
    return this.authService.completeRedirect(body?.methodId, {
      code: body?.code,
      state: body?.state,
    });
  }
}
