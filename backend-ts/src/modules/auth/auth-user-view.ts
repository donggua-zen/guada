import * as os from "os";
import { UrlService } from "../../common/services/url.service";
import type { AuthPrincipal } from "./providers/auth-provider.port";

/**
 * 对外的用户视图（登录响应的 user、GET /user/profile）
 *
 * 不含密码哈希，也不含外部体系的原始令牌与声明。
 */
export interface AuthUserView {
  username: string;
  nickname: string | null;
  avatarUrl: string | null;
  wallpaperUrl: string | null;
  /** 是否设了本地密码（只有托管密码的 provider 才可能为 true） */
  passwordSet: boolean;
  provider: string;
  /** 运行后端的机器名（仅供已登录/登录成功的客户端展示，不放进匿名 health） */
  hostname: string;
  /** 后端运行平台（process.platform：win32 / darwin / linux …） */
  platform: string;
}

export interface UserViewOptions {
  passwordSet: boolean;
  /**
   * 壁纸覆盖值。壁纸是本机的外观偏好，不属于身份资料：不管用什么方式登录，
   * 都取 account.json 里那一份（见 UserService）。
   */
  wallpaperUrl?: string | null;
}

/**
 * 主体 → 用户视图。头像 / 壁纸转成绝对 URL：本地账户存的是相对路径，
 * 外部体系的头像是 http(s) 地址，`toResourceAbsoluteUrl` 对绝对地址原样直通。
 */
export function toUserView(
  principal: AuthPrincipal,
  options: UserViewOptions,
  urlService: UrlService,
): AuthUserView {
  const avatarUrl = principal.avatarUrl;
  const rawWallpaper =
    options.wallpaperUrl !== undefined ? options.wallpaperUrl : principal.wallpaperUrl;
  return {
    username: principal.username,
    nickname: principal.nickname,
    avatarUrl: avatarUrl ? urlService.toResourceAbsoluteUrl(avatarUrl) : null,
    wallpaperUrl: rawWallpaper ? urlService.toResourceAbsoluteUrl(rawWallpaper) : null,
    passwordSet: options.passwordSet,
    provider: principal.provider,
    hostname: os.hostname(),
    platform: process.platform,
  };
}
