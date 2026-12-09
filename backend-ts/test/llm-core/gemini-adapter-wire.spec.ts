import { GoogleGenerativeAI } from '@google/generative-ai';
import { GeminiAdapter } from '../../src/modules/llm-core/adapters/gemini.adapter';
import {
  composeGeminiThinkingConfig,
  resolveGeminiBudget,
  resolveGeminiThinkingParam,
} from '../../src/modules/llm-core/thinking/gemini-thinking';
import type { Message } from '../../src/common/types/conversation.types';

function makeAdapter(wireMap: Record<string, string> = {}) {
  const capability = {
    resolveThinkingWireValue: (_p: string, _m: string, level: string) =>
      wireMap[level],
    resolveThinkingOff: () => ({ supported: false, wire: undefined }),
  } as any;
  return new GeminiAdapter(capability);
}

async function collect(iter: AsyncIterable<any>): Promise<any[]> {
  const out: any[] = [];
  for await (const chunk of iter) out.push(chunk);
  return out;
}

async function* streamOf(items: any[]): AsyncGenerator<any> {
  for (const item of items) yield item;
}

function userMsg(text: string): Message {
  return {
    id: 'u',
    role: 'user',
    kind: 'user',
    source: { kind: 'user' },
    metadata: {},
    content: [{ type: 'text', text }],
  } as Message;
}

function assistantToolCall(signature?: string): Message {
  return {
    id: 'a',
    role: 'assistant',
    kind: 'model',
    source: { kind: 'model', provider: 'g', model: 'gemini-3.1-pro-preview' },
    metadata: {},
    content: [
      { type: 'reasoning', summary: '想' },
      {
        type: 'tool-call',
        toolCallId: 'read',
        name: 'read',
        arguments: '{"path":"a"}',
        ...(signature ? { thoughtSignature: signature } : {}),
      },
    ],
  } as Message;
}

function toolMsg(callId: string, name: string, output: string): Message {
  return {
    id: `t-${callId}`,
    role: 'tool',
    kind: 'user',
    source: { kind: 'tool', toolCallId: callId },
    metadata: {},
    content: [{ type: 'tool-result', toolCallId: callId, name, content: output }],
  } as Message;
}

describe('Gemini thinking 参数选择', () => {
  it('缺省按模型名判定：2.5/1.5=budget，3+/4=level', () => {
    expect(resolveGeminiThinkingParam('gemini-2.5-flash', undefined)).toBe('budget');
    expect(resolveGeminiThinkingParam('gemini-3.1-pro-preview', undefined)).toBe('level');
    expect(resolveGeminiThinkingParam('gemini-4-argon', undefined)).toBe('level');
    expect(resolveGeminiThinkingParam('gemini-2.5-flash', 'level')).toBe('level');
  });

  it('level 模式：映射值优先，否则档位名', () => {
    expect(
      composeGeminiThinkingConfig({
        effort: 'high',
        param: 'level',
      }).thinkingConfig,
    ).toEqual({ thinkingLevel: 'high' });
    expect(
      composeGeminiThinkingConfig({
        effort: 'high',
        mappedValue: 'HIGH',
        param: 'level',
      }).thinkingConfig,
    ).toEqual({ thinkingLevel: 'HIGH' });
  });

  it('budget 模式：默认预算 / 映射值 / 关闭=0', () => {
    expect(
      composeGeminiThinkingConfig({
        effort: 'high',
        param: 'budget',
        maxTokens: 32000,
      }).thinkingConfig,
    ).toEqual({ thinkingBudget: 16384 });
    expect(
      composeGeminiThinkingConfig({
        effort: 'high',
        mappedValue: '4096',
        param: 'budget',
      }).thinkingConfig,
    ).toEqual({ thinkingBudget: 4096 });
    expect(
      composeGeminiThinkingConfig({ effort: 'none', param: 'budget' }).thinkingConfig,
    ).toEqual({ thinkingBudget: 0 });
  });

  it('level 模式的 none：有映射发映射值，否则不发', () => {
    expect(
      composeGeminiThinkingConfig({ effort: 'none', param: 'level' }).thinkingConfig,
    ).toBeUndefined();
    expect(
      composeGeminiThinkingConfig({
        effort: 'none',
        mappedValue: 'MINIMAL',
        param: 'level',
      }).thinkingConfig,
    ).toEqual({ thinkingLevel: 'MINIMAL' });
  });

  it('预算钳制在 [128, maxTokens-1024]', () => {
    expect(resolveGeminiBudget('max', undefined, 4000)).toBe(2976);
    expect(resolveGeminiBudget('max', undefined, 100)).toBe(128);
  });
});

describe('Gemini 适配器 wire', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });
  it('buildGenerationConfig 按模型/映射写 thinkingConfig', () => {
    const adapter: any = makeAdapter({ high: 'HIGH' });
    expect(
      adapter.buildGenerationConfig({
        model: 'gemini-3.1-pro-preview',
        thinkingEffort: 'high',
        providerConfig: { id: 'g' },
      }),
    ).toMatchObject({ thinkingConfig: { thinkingLevel: 'HIGH' } });

    expect(
      adapter.buildGenerationConfig({
        model: 'gemini-2.5-flash',
        thinkingEffort: 'high',
        providerConfig: { id: 'g' },
      }),
    ).toMatchObject({ thinkingConfig: { thinkingBudget: 16384 } });
  });

  it('compat.geminiThinkingParam 覆盖模型名判定', () => {
    const adapter: any = makeAdapter();
    expect(
      adapter.buildGenerationConfig({
        model: 'gemini-3.1-pro-preview',
        thinkingEffort: 'low',
        providerConfig: { id: 'g', compat: { geminiThinkingParam: 'budget' } },
      }),
    ).toMatchObject({ thinkingConfig: { thinkingBudget: 2048 } });
  });

  it('流式：thought 文本进 reasoning，普通文本进 text，functionCall 带签名', async () => {
    const adapter: any = makeAdapter();
    const chunks = await collect(
      adapter.handleGeminiStream({
        stream: streamOf([
          {
            candidates: [
              { content: { parts: [{ text: '思考中', thought: true }] } },
            ],
          },
          { candidates: [{ content: { parts: [{ text: '正文' }] } }] },
          {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      functionCall: { name: 'read', args: { path: 'a' } },
                      thoughtSignature: 'sig_1',
                    },
                  ],
                },
                finishReason: 'STOP',
              },
            ],
          },
        ]),
        response: Promise.resolve({}),
      }),
    );

    expect(chunks.find((c) => c.type === 'block_end' && c.block.type === 'reasoning')?.block.summary).toBe('思考中');
    expect(chunks.find((c) => c.type === 'block_end' && c.block.type === 'text')?.block.text).toBe('正文');
    const tool = chunks.find((c) => c.type === 'block_end' && c.block.type === 'tool-call');
    expect(tool?.block.thoughtSignature).toBe('sig_1');
    expect(tool?.block.argumentsComplete).toBe(true);
  });

  it('formatMessages 合并连续 tool 结果，并回放 functionCall 签名', async () => {
    const adapter: any = makeAdapter();
    const contents = await adapter.formatMessages([
      userMsg('查两个'),
      assistantToolCall('sig_1'),
      toolMsg('read', 'read', 'a'),
      toolMsg('read2', 'read', 'b'),
    ]);

    expect(contents).toHaveLength(3);
    expect(contents[1].parts[0]).toMatchObject({
      functionCall: { name: 'read' },
      thoughtSignature: 'sig_1',
    });
    expect(contents[2]).toEqual({
      role: 'user',
      parts: [
        { functionResponse: { name: 'read', response: { output: 'a' } } },
        { functionResponse: { name: 'read', response: { output: 'b' } } },
      ],
    });
  });

  it('最后一条是 tool 结果时，sendMessageStream 收到 functionResponse 而非原始块', async () => {
    const adapter: any = makeAdapter();
    const calls: any = { history: undefined, sent: undefined };
    const fakeModel = {
      startChat: (opts: any) => {
        calls.history = opts?.history;
        return {
          sendMessageStream: async (content: any) => {
            calls.sent = content;
            return {
              stream: streamOf([
                {
                  candidates: [
                    {
                      content: { parts: [{ text: 'ok' }] },
                      finishReason: 'STOP',
                    },
                  ],
                },
              ]),
              response: Promise.resolve({}),
            };
          },
        };
      },
    };
    jest
      .spyOn(GoogleGenerativeAI.prototype, 'getGenerativeModel')
      .mockReturnValue(fakeModel as any);

    await collect(
      adapter.chatCompletion({
        model: 'gemini-3.1-pro-preview',
        messages: [
          userMsg('查'),
          assistantToolCall('sig_1'),
          toolMsg('read', 'read', 'a'),
        ],
        stream: true,
        providerConfig: { id: 'g', apiKey: 'k' },
      }),
    );

    expect(calls.history).toHaveLength(2);
    expect(calls.history[1].parts[0].thoughtSignature).toBe('sig_1');
    expect(calls.sent).toEqual([
      { functionResponse: { name: 'read', response: { output: 'a' } } },
    ]);
  });
});
