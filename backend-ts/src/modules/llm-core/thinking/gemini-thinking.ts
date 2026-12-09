/**
 * Gemini thinking 字段拼装
 *
 * Gemini 2.5/1.5 使用 token 预算（thinkingBudget），3+/4 使用离散档位
 * （thinkingLevel）。字段形态按模型声明（compat.geminiThinkingParam），
 * 缺省按模型名判定；wire 值优先取 thinkingEffortsMap（大小写完全由数据决定，
 * 例如 Gemma-4 的 "MINIMAL"/"HIGH"）。
 *
 * 关闭档：budget 模式发 thinkingBudget:0；level 模式有 none 映射值时发映射值，
 * 否则不写 thinkingConfig（Gemini 3+ 的 off 本身不受支持，菜单不应暴露 none）。
 */

import type {
  GeminiThinkingParam,
} from './thinking-vocabulary';

/** 单档默认预算（仅 budget 模式使用；数据层可用 thinkingEffortsMap 覆盖） */
const DEFAULT_BUDGET: Record<string, number> = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 24576,
  max: 32768,
};

const MIN_BUDGET = 128;
const MAX_BUDGET = 32768;

/** 缺省按模型名判定 thinking 参数形态 */
export function resolveGeminiThinkingParam(
  modelName: string | undefined,
  declared: GeminiThinkingParam | undefined,
): GeminiThinkingParam {
  if (declared) return declared;
  return /gemini-(?:2\.5|1\.5)/i.test(modelName ?? '') ? 'budget' : 'level';
}

/** 计算 thinkingBudget，钳制在 Gemini 合法区间 */
export function resolveGeminiBudget(
  level: string,
  mappedValue: string | undefined,
  maxTokens: number | null | undefined,
): number {
  const mapped = Number(mappedValue);
  const raw =
    Number.isFinite(mapped) && mapped > 0
      ? mapped
      : (DEFAULT_BUDGET[level] ?? DEFAULT_BUDGET.medium);
  const cap =
    typeof maxTokens === 'number' && maxTokens > 0
      ? Math.max(MIN_BUDGET, maxTokens - 1024)
      : MAX_BUDGET;
  return Math.min(Math.max(MIN_BUDGET, Math.floor(raw)), cap);
}

export interface GeminiThinkingFields {
  thinkingConfig?: {
    thinkingLevel?: string;
    thinkingBudget?: number;
  };
}

export function composeGeminiThinkingConfig(input: {
  effort: string | undefined;
  mappedValue?: string;
  param: GeminiThinkingParam;
  maxTokens?: number | null;
}): GeminiThinkingFields {
  const { effort, mappedValue, param, maxTokens } = input;
  if (!effort) return {};

  if (effort === 'none') {
    if (param === 'budget') {
      return { thinkingConfig: { thinkingBudget: 0 } };
    }
    return mappedValue
      ? { thinkingConfig: { thinkingLevel: mappedValue } }
      : {};
  }

  if (param === 'budget') {
    return {
      thinkingConfig: {
        thinkingBudget: resolveGeminiBudget(effort, mappedValue, maxTokens),
      },
    };
  }

  return { thinkingConfig: { thinkingLevel: mappedValue || effort } };
}
