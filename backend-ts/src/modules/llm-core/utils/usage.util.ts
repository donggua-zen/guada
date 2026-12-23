/**
 * 上游 usage 字段的通用解析。
 *
 * 各家协议对「缓存命中」的承载位置不同，且 Responses 与 Chat 的键名不一样：
 * - DeepSeek: usage.prompt_cache_hit_tokens / prompt_cache_miss_tokens（平铺）
 * - Chat Completions: usage.prompt_tokens_details.cached_tokens
 * - Responses: usage.input_tokens_details.cached_tokens
 * 少读 Responses 那一路会让 Responses 路径的缓存记录永远是空的。
 */

export interface CachedTokens {
  read?: number;
  missed?: number;
}

/**
 * 提取 provider 返回的 reasoning token 数（有限且 >= 0 才算有效）。
 * 各协议字段：
 * - Chat Completions: usage.completion_tokens_details.reasoning_tokens
 * - Responses: usage.output_tokens_details.reasoning_tokens
 * - Anthropic: usage.output_tokens_details.thinking_tokens
 */
export function extractReasoningTokens(rawUsage: any): number | undefined {
  if (!rawUsage || typeof rawUsage !== 'object') return undefined;
  const value =
    rawUsage.output_tokens_details?.reasoning_tokens ??
    rawUsage.output_tokens_details?.thinking_tokens ??
    rawUsage.completion_tokens_details?.reasoning_tokens ??
    rawUsage.thoughtsTokenCount;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/** 从任意 OpenAI 风格 usage 对象提取缓存命中/未命中 token。 */
export function extractCachedTokens(rawUsage: any): CachedTokens | undefined {
  if (!rawUsage || typeof rawUsage !== 'object') return undefined;
  const cachedTokens: CachedTokens = {};

  // DeepSeek 风格：usage.prompt_cache_hit_tokens（平铺，优先）
  if (rawUsage.prompt_cache_hit_tokens != null) {
    cachedTokens.read = Number(rawUsage.prompt_cache_hit_tokens);
    if (rawUsage.prompt_cache_miss_tokens != null) {
      cachedTokens.missed = Number(rawUsage.prompt_cache_miss_tokens);
    }
  } else {
    // Chat Completions: prompt_tokens_details.cached_tokens
    const chatDetails = rawUsage.prompt_tokens_details;
    if (chatDetails?.cached_tokens != null) {
      cachedTokens.read = Number(chatDetails.cached_tokens);
    } else {
      // Responses 标准: input_tokens_details.cached_tokens
      const responsesDetails = rawUsage.input_tokens_details;
      if (responsesDetails?.cached_tokens != null) {
        cachedTokens.read = Number(responsesDetails.cached_tokens);
      }
    }
  }

  return cachedTokens.read !== undefined || cachedTokens.missed !== undefined
    ? cachedTokens
    : undefined;
}

export { providerUsageTotal } from '../../../common/utils/usage-total.util';
