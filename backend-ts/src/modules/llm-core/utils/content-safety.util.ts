/**
 * 内容安全终止判定（单一真相）。
 *
 * 上游用不同原值表达同一件事：回复被安全/合规策略拦下。
 * 适配器归一（max_tokens→length 等）之后，这些值仍以各家原样进入 finish chunk；
 * 本模块把「哪些原值算内容安全终止」与「归一后的业务结束原因」收敛到一处，
 * AgentEngine 据此把回合收口为 `content_filtered`（而不是当作正常 `stop`）。
 *
 * 归一后的 token 全链路按 `finishReason` 字符串透传（turn_end / turn/finish /
 * 消息 metadata / usage 账本），前端按字面量判断，无需扩展联合类型。
 */
export const CONTENT_FILTERED_FINISH_REASON = "content_filtered";

/**
 * 视为「内容安全终止」的上游原因（小写比对）：
 * - OpenAI 系：content_filter
 * - Anthropic：refusal
 * - Gemini：safety / recitation / blocklist / prohibited_content / spii / image_safety
 *
 * 不含 Gemini 的 `language`（不支持的语言）与 `other`（未知）：那不是被安全策略拦截，
 * 套「内容被安全策略拦截」的提示文案会说谎。
 */
const CONTENT_SAFETY_FINISH_REASONS: ReadonlySet<string> = new Set([
  "content_filter",
  "refusal",
  "safety",
  "recitation",
  "blocklist",
  "prohibited_content",
  "spii",
  "image_safety",
]);

/** 该上游 finish_reason 是否为内容安全终止（大小写不敏感；空值/未知一律 false） */
export function isContentSafetyFinishReason(
  reason: string | null | undefined,
): boolean {
  if (!reason) return false;
  return CONTENT_SAFETY_FINISH_REASONS.has(reason.trim().toLowerCase());
}
