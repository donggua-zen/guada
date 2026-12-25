/// <reference types="jest" />

/**
 * content-safety.util —— 内容安全终止判定（唯一真相）。
 *
 * 判定错一侧的代价都大：
 * - 漏判：被上游拦下的回复被当成正常 stop，用户看到"什么都没发生"；
 * - 误判：正常回复被贴上"被安全策略拦截"的提示卡。
 * 因此白名单外的值（含 Gemini language/other、传输截断 length 等）必须为 false。
 */
import {
  CONTENT_FILTERED_FINISH_REASON,
  isContentSafetyFinishReason,
} from "../../src/modules/llm-core/utils/content-safety.util";

describe("isContentSafetyFinishReason", () => {
  it.each([
    "content_filter", // OpenAI Chat Completions / Responses
    "refusal", // Anthropic
    "safety", // Gemini SAFETY
    "recitation",
    "blocklist",
    "prohibited_content",
    "spii",
    "image_safety",
  ])("内容安全原因 %s → true", (reason) => {
    expect(isContentSafetyFinishReason(reason)).toBe(true);
  });

  it.each(["CONTENT_FILTER", "Safety", "  content_filter  "])(
    "大小写/首尾空白归一后仍命中：%s",
    (reason) => {
      expect(isContentSafetyFinishReason(reason)).toBe(true);
    },
  );

  it.each([
    "stop",
    "length",
    "tool_calls",
    "tool-calls",
    "max_tokens",
    "language", // Gemini：不支持的语言，不是安全拦截
    "other", // Gemini：未知原因
    "error",
    "",
    "   ",
  ])("非内容安全原因 %j → false", (reason) => {
    expect(isContentSafetyFinishReason(reason)).toBe(false);
  });

  it.each([undefined, null])("缺失值 %j → false", (reason) => {
    expect(isContentSafetyFinishReason(reason)).toBe(false);
  });

  it("归一 token 与上游原值不同名，避免被再判一次", () => {
    expect(CONTENT_FILTERED_FINISH_REASON).toBe("content_filtered");
    expect(isContentSafetyFinishReason(CONTENT_FILTERED_FINISH_REASON)).toBe(false);
  });
});
