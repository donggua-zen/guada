import {
  hashCanonicalRequestHeader,
  stableStringify,
  type TokenRequestHeaderInput,
} from '../../src/modules/chat/token-request-header.util';

/// <reference types="jest" />

function baseInput(overrides: Partial<TokenRequestHeaderInput> = {}): TokenRequestHeaderInput {
  return {
    providerId: 'p1',
    providerProtocol: 'openai',
    modelName: 'model-a',
    thinkingEffort: 'medium',
    temperature: 0.7,
    topP: 1,
    frequencyPenalty: 0,
    maxTokens: 4096,
    systemText: 'system prompt',
    tools: [
      {
        name: 'shell',
        description: 'run shell',
        parameters: { type: 'object', properties: { cmd: { type: 'string' } } },
      },
    ],
    workspaceDir: '/ws',
    capabilities: {
      supportsImageInput: true,
      supportsVideoInput: false,
      supportsAudioInput: false,
      supportsPdfInput: true,
      reasoningCapable: true,
      replayReasoningHistory: true,
    },
    ...overrides,
  };
}

describe('canonical request header hash', () => {
  it('稳定序列化：对象 key 顺序不影响结果', () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: 3 } })).toBe(
      stableStringify({ a: { c: 3, d: 2 }, b: 1 }),
    );
    const a = hashCanonicalRequestHeader(baseInput());
    const b = hashCanonicalRequestHeader(
      baseInput({
        tools: [
          {
            name: 'shell',
            description: 'run shell',
            parameters: {
              properties: { cmd: { type: 'string' } },
              type: 'object',
            },
          },
        ],
      }),
    );
    expect(a).toBe(b);
  });

  it('模型/供应商/协议/思考档位/参数/system/tools/能力变化 → 指纹变化', () => {
    const base = hashCanonicalRequestHeader(baseInput());
    const variants: Partial<TokenRequestHeaderInput>[] = [
      { modelName: 'model-b' },
      { providerId: 'p2' },
      { providerProtocol: 'anthropic' },
      { thinkingEffort: 'high' },
      { temperature: 0.2 },
      { topP: 0.9 },
      { maxTokens: 8192 },
      { systemText: 'changed' },
      { tools: [] },
      { workspaceDir: '/other' },
      { capabilities: { ...baseInput().capabilities, supportsImageInput: false } },
      { capabilities: { ...baseInput().capabilities, reasoningCapable: false } },
      { capabilities: { ...baseInput().capabilities, replayReasoningHistory: false } },
    ];
    for (const variant of variants) {
      expect(hashCanonicalRequestHeader(baseInput(variant))).not.toBe(base);
    }
  });
});
