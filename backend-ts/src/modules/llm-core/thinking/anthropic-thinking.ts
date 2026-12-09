/**
 * Anthropic 思考字段拼装
 *
 * 从 anthropic.adapter 抽出的纯函数。不同 Anthropic / Anthropic-compatible
 * 模型对 thinking 字段的形态要求不同：
 *
 * - adaptive：Claude 5+/MiniMax M3 等，`thinking.type=adaptive` +
 *   `output_config.effort`；
 * - enabled-effort：GLM-5.3 / Qwen3.8 等，`thinking.type=enabled` +
 *   `output_config.effort`；
 * - enabled-budget：老 Claude / Haiku 4.5 等，`thinking.type=enabled` +
 *   `budget_tokens`（不发 output_config）；
 * - effort-only：Kimi K3 / StepFun 等，只发 `output_config.effort`，不写
 *   thinking 字段。
 *
 * 关闭档统一发 `thinking.type=disabled`（effort-only 除外——该形态没有
 * thinking 字段可写）。
 */

import type {
  AnthropicThinkingMode,
  ThinkingCompatConfig,
} from './thinking-vocabulary';

/** 单档默认预算（仅 enabled-budget 使用；数据层可用 thinkingEffortsMap 覆盖） */
const DEFAULT_BUDGET: Record<string, number> = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 24576,
  max: 32768,
};

/**
 * 中立档位 → Anthropic effort 合法值。
 * `on` 是开关档、`minimal` 不在 Anthropic effort union 内，就近归一。
 */
const EFFORT_FALLBACK: Record<string, string> = {
  on: 'high',
  minimal: 'low',
};

export interface AnthropicThinkingFields {
  thinking?:
    | { type: 'adaptive' }
    | { type: 'enabled'; budget_tokens?: number }
    | { type: 'disabled' };
  output_config?: { effort: string };
}

export interface ComposeAnthropicThinkingInput {
  /** 当前生效档位（LLMService 已按菜单校验/钳制） */
  effort: string | undefined;
  /** 档位→wire 值映射（thinkingEffortsMap） */
  mappedValue?: string;
  mode: AnthropicThinkingMode;
  /** Anthropic max_tokens，用于把 budget 钳制在合法范围 */
  maxTokens?: number | null;
}

/** 把中立档位归一到 Anthropic effort 可接受的值 */
export function normalizeAnthropicEffort(effort: string): string {
  return EFFORT_FALLBACK[effort] ?? effort;
}

/**
 * 计算 budget_tokens。
 *
 * Anthropic 要求 1024 <= budget_tokens < max_tokens；数据层映射值为数字
 * 字符串时优先采用，否则用默认表，并钳制到合法区间。
 */
export function resolveAnthropicBudget(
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
      ? Math.max(1024, maxTokens - 1024)
      : DEFAULT_BUDGET.max;
  return Math.min(Math.max(1024, Math.floor(raw)), cap);
}

/** 按模型形态拼装 thinking / output_config 字段 */
export function composeAnthropicThinkingFields(
  input: ComposeAnthropicThinkingInput,
): AnthropicThinkingFields {
  const { effort, mappedValue, mode, maxTokens } = input;
  if (!effort) return {};

  if (effort === 'none') {
    // effort-only 形态没有 thinking 字段可写；其余形态显式关闭。
    return mode === 'effort-only' ? {} : { thinking: { type: 'disabled' } };
  }

  const level = normalizeAnthropicEffort(effort);

  if (mode === 'effort-only') {
    return { output_config: { effort: mappedValue || level } };
  }

  if (mode === 'enabled-budget') {
    return {
      thinking: {
        type: 'enabled',
        budget_tokens: resolveAnthropicBudget(level, mappedValue, maxTokens),
      },
    };
  }

  return {
    thinking: mode === 'enabled-effort' ? { type: 'enabled' } : { type: 'adaptive' },
    output_config: { effort: mappedValue || level },
  };
}

/**
 * 是否发送 temperature。
 *
 * - compat.supportsTemperature=false：任何情况都不发；
 * - 思考开启：Anthropic 要求 temperature 不修改，直接不发；
 * - 其余保持原行为。
 */
export function shouldSendAnthropicTemperature(input: {
  effort: string | undefined;
  compatible?: Pick<ThinkingCompatConfig, 'supportsTemperature'>;
}): boolean {
  if (input.compatible?.supportsTemperature === false) return false;
  return !(input.effort && input.effort !== 'none');
}
