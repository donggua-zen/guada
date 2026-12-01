/**
 * OpenAI Chat 流式 usage 尾块回归测试。
 *
 * 背景：OpenAI 的 stream_options.include_usage 尾块是 choices:[]，usage 在 chunk 顶层；
 * 旧实现先 `if (!choice) continue`，导致该尾块被跳过、客户端永远统计不到 token。
 */
import { OpenAIAdapter } from '../../src/modules/llm-core/adapters/openai.adapter';

function makeCapabilityStub() {
  return {
    resolveThinkingWireValue: () => undefined,
    resolveThinkingOff: () => ({ supported: true }),
  } as any;
}

async function* stream(chunks: any[]): AsyncGenerator<any> {
  for (const chunk of chunks) yield chunk;
}

describe('OpenAIAdapter 流式 usage', () => {
  it('读取空 choices 的 usage 尾块并产出 usage chunk', async () => {
    const adapter = new OpenAIAdapter(makeCapabilityStub());
    const generator = (adapter as any).handleStreamResponse(
      stream([
        { choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] },
        {
          choices: [],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 2,
            total_tokens: 12,
            prompt_tokens_details: { cached_tokens: 7 },
          },
        },
      ]),
    );
    const chunks: any[] = [];
    for await (const chunk of generator) chunks.push(chunk);

    const usage = chunks.find((c) => c.type === 'usage')?.usage;
    expect(usage).toEqual({
      promptTokens: 10,
      completionTokens: 2,
      totalTokens: 12,
      cachedTokens: { read: 7 },
    });
    const finish = chunks.find((c) => c.type === 'finish');
    expect(finish).toBeDefined();
  });
});

describe('extractCachedTokens', () => {
  const { extractCachedTokens } = require('../../src/modules/llm-core/utils/usage.util');

  it('读取 Responses 标准的 input_tokens_details.cached_tokens', () => {
    expect(
      extractCachedTokens({
        input_tokens: 100,
        output_tokens: 10,
        input_tokens_details: { cached_tokens: 40 },
      }),
    ).toEqual({ read: 40 });
  });

  it('Chat 的 prompt_tokens_details 行为不变，DeepSeek 平铺字段优先', () => {
    expect(
      extractCachedTokens({ prompt_tokens_details: { cached_tokens: 7 } }),
    ).toEqual({ read: 7 });
    expect(
      extractCachedTokens({
        prompt_cache_hit_tokens: 5,
        prompt_cache_miss_tokens: 2,
        prompt_tokens_details: { cached_tokens: 7 },
      }),
    ).toEqual({ read: 5, missed: 2 });
  });

  it('没有缓存字段（含空对象/undefined）→ undefined', () => {
    expect(extractCachedTokens({ input_tokens: 1 })).toBeUndefined();
    expect(extractCachedTokens(undefined)).toBeUndefined();
  });
});

describe('OpenAIResponseAdapter 流式 usage 缓存字段', () => {
  const { OpenAIResponseAdapter } = require('../../src/modules/llm-core/adapters/openai-response.adapter');

  it('response.completed 的 input_tokens_details.cached_tokens 进入 usage chunk', async () => {
    const adapter = new OpenAIResponseAdapter({} as any);
    async function* events(): AsyncGenerator<any> {
      yield { type: 'response.output_text.delta', delta: 'OK' };
      yield {
        type: 'response.completed',
        response: {
          output: [],
          usage: {
            input_tokens: 20,
            output_tokens: 2,
            total_tokens: 22,
            input_tokens_details: { cached_tokens: 12 },
          },
        },
      };
    }
    const chunks: any[] = [];
    for await (const chunk of (adapter as any).handleStreamResponse(events())) {
      chunks.push(chunk);
    }
    expect(chunks.find((c) => c.type === 'usage')?.usage).toEqual({
      promptTokens: 20,
      completionTokens: 2,
      totalTokens: 22,
      cachedTokens: { read: 12 },
    });
  });
});
