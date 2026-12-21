/**
 * 出站请求的统一标识头。
 *
 * 全项目只维护一个产品 UA 拼法，避免出现 `ai_chat-market/1.0`、
 * `AiChat-Bot/1.0` 这类互不相认的历史写法。
 */

/**
 * 版本来源：
 * 1. `GUADA_APP_VERSION`（Electron 主进程/容器注入，打包态首选）；
 * 2. 仓库根 package.json（开发态、独立后端）；
 * 3. `dev`（两者都不可用时的兜底，至少保持格式合法）。
 *
 * 这里用 require 而不是 import JSON：tsconfig 的 rootDir 是 ./src，
 * import 仓库根 JSON 会触发 TS6059（文件不在 rootDir 下）。
 */
function resolveAppVersion(): string {
  const injected = process.env.GUADA_APP_VERSION?.trim();
  if (injected) return injected;
  try {
    const pkg = require("../../../../package.json") as { version?: string };
    return pkg.version?.trim() || "dev";
  } catch {
    return "dev";
  }
}

/** 出站 UA：`GuaDa/<版本> (backend; <平台>; <架构>)` */
export const GUADA_USER_AGENT = `GuaDa/${resolveAppVersion()} (backend; ${process.platform}; ${process.arch})`;

/**
 * 合并请求头，`custom` 优先。
 *
 * - header 名大小写不敏感：自定义 `user-agent` 同样覆盖默认 `User-Agent`；
 * - 同名头合并后只保留一个键（保留 custom 的原始大小写）；
 * - 空字符串也算显式值：`{ "User-Agent": "" }` 表示关闭默认 UA，不会被兜底回来。
 */
export function mergeOutboundHeaders(
  defaults: Record<string, string>,
  custom?: Record<string, string>,
): Record<string, string> {
  const merged: Record<string, string> = { ...defaults };
  if (!custom) return merged;

  for (const [name, value] of Object.entries(custom)) {
    const lowerName = name.toLowerCase();
    for (const existing of Object.keys(merged)) {
      if (existing.toLowerCase() === lowerName) {
        delete merged[existing];
      }
    }
    merged[name] = value;
  }
  return merged;
}

/**
 * 构造带 GuaDa 默认 UA 的出站头。
 *
 * 优先级：custom（供应商配置的自定义头） > base（调用方必备头） > GuaDa 默认 UA。
 * 自定义头含 UA 时，GuaDa UA 不再出现，保证上游只收到一个 User-Agent。
 *
 * @param custom 供应商配置的自定义头
 * @param base 调用方必备头（鉴权、协议版本等），也可被 custom 覆盖
 */
export function buildOutboundHeaders(
  custom?: Record<string, string>,
  base?: Record<string, string>,
): Record<string, string> {
  return mergeOutboundHeaders(
    { "User-Agent": GUADA_USER_AGENT, ...(base ?? {}) },
    custom,
  );
}

/** 会话标识头：统一用 `session-id`（Codex / CPA / sub2api / 中转站通吃的标准写法）。 */
export const SESSION_ID_HEADER = "session-id";

/**
 * 构造会话标识头（只发 `session-id` 一种）：
 * - 中转站：会话亲和 + 上游会话头（${session_id}）；
 * - 直连 CLIProxyAPI/Codex：CPA 原样转发给 ChatGPT 后端，作为 prompt cache 键
 *   （不能用 X-Session-Id：CPA 会把它当显式通用会话、放弃 payload 派生的
 *   prompt_cache_key，反而全 miss）；
 * - sub2api：会话头白名单里 `session-id` 优先级最高。
 *
 * 值只允许中转站 sanitizeSessionID 接受的字符集（≤128）；非法/空值宁可不发，
 * 避免被丢弃后回退成首条消息指纹。
 */
export function buildSessionHeaders(
  sessionId?: string | null,
): Record<string, string> {
  const value = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!value || value.length > 128 || !/^[A-Za-z0-9._:@+-]+$/.test(value)) {
    return {};
  }
  return { [SESSION_ID_HEADER]: value };
}
