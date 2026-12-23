/**
 * provider usage 的总量归一。
 *
 * 各 adapter 已把 prompt 侧归一为「输入总量」（包含缓存读/写与未缓存输入），
 * completion 侧 OpenAI / Anthropic 包含 reasoning；Gemini 的 totalTokenCount
 * 若包含 thoughts 也由 provider total 体现。统一口径：
 * - provider totalTokens 有效（> 0）时优先，并至少不低于 prompt + completion；
 * - totalTokens 缺失/为 0 时退回 prompt + completion。
 *
 * 该总量用于 token 锚点比较（provider 真值 vs 同锚点完整启发式定价），
 * 与压缩记账/占用展示共用同一数字。
 */
export interface UsageTotalLike {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  reasoningTokens?: number;
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

export function providerUsageTotal(usage: UsageTotalLike | null | undefined): number {
  if (!usage || typeof usage !== 'object') return 0;
  const prompt = finiteNonNegative(usage.promptTokens) ?? 0;
  const completion = finiteNonNegative(usage.completionTokens) ?? 0;
  const total = finiteNonNegative(usage.totalTokens);
  const base = prompt + completion;
  if (total !== undefined && total > 0) return Math.max(total, base);
  return base;
}
