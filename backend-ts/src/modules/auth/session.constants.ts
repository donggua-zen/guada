/**
 * 会话有效期默认值
 *
 * 会话采用滑动续期：每次携带有效会话 Cookie 的请求都会重新签发令牌并刷新 Cookie，
 * 每次签发有效期为 30 天。不设置绝对上限——只要持续使用就一直有效。
 */
export const DEFAULT_SESSION_TTL_DAYS = 30;
export const DEFAULT_SESSION_TTL_SECONDS = DEFAULT_SESSION_TTL_DAYS * 24 * 60 * 60;
export const DEFAULT_JWT_EXPIRES_IN = `${DEFAULT_SESSION_TTL_DAYS}d`;
