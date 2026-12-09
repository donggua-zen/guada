import {
  composeAnthropicThinkingFields,
  normalizeAnthropicEffort,
  resolveAnthropicBudget,
  shouldSendAnthropicTemperature,
} from '../../src/modules/llm-core/thinking/anthropic-thinking';

describe('Anthropic 思考字段拼装', () => {
  it('adaptive（默认）：thinking.adaptive + output_config.effort', () => {
    expect(
      composeAnthropicThinkingFields({ effort: 'high', mode: 'adaptive' }),
    ).toEqual({
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
    });
  });

  it('enabled-effort：thinking.enabled + output_config.effort', () => {
    expect(
      composeAnthropicThinkingFields({
        effort: 'medium',
        mode: 'enabled-effort',
      }),
    ).toEqual({
      thinking: { type: 'enabled' },
      output_config: { effort: 'medium' },
    });
  });

  it('enabled-budget：thinking.enabled + budget_tokens，不发 output_config', () => {
    expect(
      composeAnthropicThinkingFields({
        effort: 'high',
        mode: 'enabled-budget',
        maxTokens: 32000,
      }),
    ).toEqual({
      thinking: { type: 'enabled', budget_tokens: 16384 },
    });
  });

  it('effort-only：只发 output_config，不写 thinking', () => {
    expect(
      composeAnthropicThinkingFields({ effort: 'max', mode: 'effort-only' }),
    ).toEqual({ output_config: { effort: 'max' } });
  });

  it.each(['adaptive', 'enabled-effort', 'enabled-budget'] as const)(
    '%s 的 none 档 → thinking.disabled',
    (mode) => {
      expect(
        composeAnthropicThinkingFields({ effort: 'none', mode }),
      ).toEqual({ thinking: { type: 'disabled' } });
    },
  );

  it('effort-only 的 none 档 → 什么都不发', () => {
    expect(
      composeAnthropicThinkingFields({ effort: 'none', mode: 'effort-only' }),
    ).toEqual({});
  });

  it('effort 缺省 → 什么都不发', () => {
    expect(composeAnthropicThinkingFields({ effort: undefined, mode: 'adaptive' })).toEqual({});
  });

  it('on/minimal 归一到 Anthropic effort 合法值', () => {
    expect(normalizeAnthropicEffort('on')).toBe('high');
    expect(normalizeAnthropicEffort('minimal')).toBe('low');
    expect(
      composeAnthropicThinkingFields({ effort: 'minimal', mode: 'adaptive' }),
    ).toEqual({
      thinking: { type: 'adaptive' },
      output_config: { effort: 'low' },
    });
  });

  it('thinkingEffortsMap 可覆盖 effort 与 budget 的 wire 值', () => {
    expect(
      composeAnthropicThinkingFields({
        effort: 'xhigh',
        mappedValue: 'max',
        mode: 'adaptive',
      }).output_config,
    ).toEqual({ effort: 'max' });
    expect(
      composeAnthropicThinkingFields({
        effort: 'high',
        mappedValue: '12000',
        mode: 'enabled-budget',
        maxTokens: 32000,
      }).thinking,
    ).toEqual({ type: 'enabled', budget_tokens: 12000 });
  });

  it('budget 钳制在 [1024, maxTokens-1024]', () => {
    expect(resolveAnthropicBudget('max', undefined, 8000)).toBe(6976);
    expect(resolveAnthropicBudget('max', undefined, 1000)).toBe(1024);
    expect(resolveAnthropicBudget('low', undefined, 32000)).toBe(2048);
  });
});

describe('Anthropic temperature 抑制', () => {
  it('思考开启时不发 temperature', () => {
    expect(shouldSendAnthropicTemperature({ effort: 'high' })).toBe(false);
    expect(shouldSendAnthropicTemperature({ effort: 'on' })).toBe(false);
  });

  it('关闭/未启用思考时保持原行为', () => {
    expect(shouldSendAnthropicTemperature({ effort: 'none' })).toBe(true);
    expect(shouldSendAnthropicTemperature({ effort: undefined })).toBe(true);
  });

  it('supportsTemperature=false 时任何情况都不发', () => {
    expect(
      shouldSendAnthropicTemperature({
        effort: 'none',
        compatible: { supportsTemperature: false },
      }),
    ).toBe(false);
  });
});
