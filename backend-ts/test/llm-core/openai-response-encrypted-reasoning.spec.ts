import { OpenAIResponseAdapter } from '../../src/modules/llm-core/adapters/openai-response.adapter';
import type { Message } from '../../src/common/types/conversation.types';

function makeCapability(menu: string[] = ['none', 'low', 'high']) {
  return {
    resolveThinkingOff: () => ({
      supported: menu.includes('none'),
      wire: undefined,
    }),
    resolveThinkingWireValue: () => undefined,
  } as any;
}

function makeAdapter() {
  return new OpenAIResponseAdapter(makeCapability());
}

function assistantWithEncrypted(): Message {
  return {
    id: 'a1',
    role: 'assistant',
    kind: 'model',
    source: { kind: 'model', provider: 'p', model: 'gpt-5.6' },
    metadata: {
      providerId: 'p',
      providerProtocol: 'openai-response',
      modelName: 'gpt-5.6',
      reasoningItems: [
        {
          itemId: 'rs_1',
          encryptedContent: 'enc_1',
          summary: '想一下',
        },
      ],
    },
    content: [
      { type: 'reasoning', summary: '想一下' },
      { type: 'text', text: '答' },
    ],
  } as Message;
}

async function collect(iter: AsyncIterable<any>): Promise<any[]> {
  const out: any[] = [];
  for await (const chunk of iter) out.push(chunk);
  return out;
}

async function* eventStream(events: any[]): AsyncGenerator<any> {
  for (const event of events) yield event;
}

describe('Responses 加密推理捕获', () => {
  it('流式：added/delta/done → finish.reasoningItems', async () => {
    const adapter: any = makeAdapter();
    const chunks = await collect(
      adapter.handleStreamResponse(
        eventStream([
          {
            type: 'response.output_item.added',
            output_index: 0,
            item: { type: 'reasoning', id: 'rs_1' },
          },
          {
            type: 'response.reasoning_summary_text.delta',
            item_id: 'rs_1',
            delta: '想',
          },
          {
            type: 'response.output_item.done',
            output_index: 0,
            item: {
              type: 'reasoning',
              id: 'rs_1',
              encrypted_content: 'enc_1',
              summary: [{ type: 'summary_text', text: '想一下' }],
            },
          },
          {
            type: 'response.output_item.added',
            output_index: 1,
            item: { type: 'message', id: 'm1' },
          },
          { type: 'response.output_text.delta', item_id: 'm1', delta: '答' },
          {
            type: 'response.completed',
            response: {
              output: [
                {
                  type: 'reasoning',
                  id: 'rs_1',
                  encrypted_content: 'enc_1',
                  summary: [{ type: 'summary_text', text: '想一下' }],
                },
                {
                  type: 'message',
                  id: 'm1',
                  role: 'assistant',
                  content: [{ type: 'output_text', text: '答' }],
                },
              ],
            },
          },
        ]),
      ),
    );

    const finish = chunks.find((c) => c.type === 'finish');
    expect(finish.reasoningItems).toEqual([
      {
        item: {
          type: 'reasoning',
          id: 'rs_1',
          encrypted_content: 'enc_1',
          summary: [{ type: 'summary_text', text: '想一下' }],
        },
      },
    ]);
    expect(chunks.some((c) => c.type === 'block_end' && c.block.type === 'reasoning')).toBe(true);
    expect(chunks.some((c) => c.type === 'block_end' && c.block.type === 'text')).toBe(true);
  });

  it('completed 才给密文时也能捕获', async () => {
    const adapter: any = makeAdapter();
    const chunks = await collect(
      adapter.handleStreamResponse(
        eventStream([
          {
            type: 'response.output_item.added',
            output_index: 0,
            item: { type: 'reasoning', id: 'rs_9' },
          },
          {
            type: 'response.output_text.delta',
            item_id: 'msg',
            delta: '答',
          },
          {
            type: 'response.completed',
            response: {
              output: [
                {
                  type: 'reasoning',
                  id: 'rs_9',
                  encrypted_content: 'enc_9',
                },
                {
                  type: 'message',
                  role: 'assistant',
                  content: [{ type: 'output_text', text: '答' }],
                },
              ],
            },
          },
        ]),
      ),
    );
    expect(chunks.find((c) => c.type === 'finish').reasoningItems).toEqual([
      {
        item: { type: 'reasoning', id: 'rs_9', encrypted_content: 'enc_9' },
      },
    ]);
  });

  it('非流式：output 里的 reasoning item 进入 finish.reasoningItems', async () => {
    const adapter: any = makeAdapter();
    const chunks = await collect(
      adapter.handleNonStreamResponse({
        output: [
          {
            type: 'reasoning',
            id: 'rs_2',
            encrypted_content: 'enc_2',
            summary: [{ type: 'summary_text', text: '摘要' }],
          },
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: '答' }],
          },
        ],
      }),
    );
    expect(chunks.find((c) => c.type === 'finish').reasoningItems).toEqual([
      {
        item: {
          type: 'reasoning',
          id: 'rs_2',
          encrypted_content: 'enc_2',
          summary: [{ type: 'summary_text', text: '摘要' }],
        },
      },
    ]);
  });

  it('非流式：无 summary/密文的空 reasoning item 不落库', async () => {
    const adapter: any = makeAdapter();
    const chunks = await collect(
      adapter.handleNonStreamResponse({
        output: [
          { type: 'reasoning', id: 'rs_empty', summary: [] },
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: '答' }],
          },
        ],
      }),
    );
    const finish = chunks.find((c) => c.type === 'finish');
    expect(finish.reasoningItems).toBeUndefined();
  });
});

describe('Responses 请求体：加密推理语义', () => {
  function build(level: string | undefined, extra?: Record<string, unknown>) {
    const adapter: any = makeAdapter();
    return adapter.buildRequestParam(
      {
        model: 'gpt-5.6',
        messages: [],
        stream: false,
        thinkingEffort: level,
        thinkingPatchReplacesFormat: extra?.replacesFormat,
        providerConfig: {
          id: 'p',
          compat: { includeEncryptedReasoning: true },
        },
      },
      [],
    );
  }

  it('thinkingPatchReplacesFormat 时仍请求 encrypted_content', () => {
    expect(build('high', { replacesFormat: true }).include).toEqual([
      'reasoning.encrypted_content',
    ]);
  });

  it('所有请求强制 store:false', () => {
    expect(build('high').store).toBe(false);
    expect(build(undefined).store).toBe(false);
  });
});

describe('Responses 加密内容被拒后的一次性降级重试', () => {
  it('首次 400 invalid_encrypted_content → 去掉密文重试一次并成功', async () => {
    const adapter: any = makeAdapter();
    const calls: any[] = [];
    adapter.createClient = () => ({
      responses: {
        create: async (body: any) => {
          calls.push(body);
          if (calls.length === 1) {
            const error: any = new Error(
              'invalid_encrypted_content: could not be verified',
            );
            error.code = 'invalid_encrypted_content';
            error.status = 400;
            throw error;
          }
          return {
            output: [
              {
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: 'ok' }],
              },
            ],
          };
        },
      },
    });

    const chunks = await collect(
      adapter.chatCompletion({
        model: 'gpt-5.6',
        messages: [assistantWithEncrypted()],
        stream: false,
        thinkingEffort: 'high',
        providerConfig: {
          id: 'p',
          apiKey: 'k',
          compat: { includeEncryptedReasoning: true },
        },
      }),
    );

    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls[0].input)).toContain('enc_1');
    expect(JSON.stringify(calls[1].input)).not.toContain('enc_1');
    expect(calls.every((c) => c.store === false)).toBe(true);
    const finish = chunks.find((c) => c.type === 'finish');
    expect(finish?.finishReason).toBe('stop');
    expect(finish?.reasoningReplayReset).toEqual({
      protocol: 'openai-response',
      reason: 'invalid_encrypted_content',
      providerId: 'p',
      modelName: 'gpt-5.6',
    });
  });

  it('正常成功不带复位标记', async () => {
    const adapter: any = makeAdapter();
    adapter.createClient = () => ({
      responses: {
        create: async () => ({
          output: [
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'ok' }],
            },
          ],
        }),
      },
    });

    const chunks = await collect(
      adapter.chatCompletion({
        model: 'gpt-5.6',
        messages: [assistantWithEncrypted()],
        stream: false,
        thinkingEffort: 'high',
        providerConfig: { id: 'p', apiKey: 'k' },
      }),
    );
    expect(chunks.find((c) => c.type === 'finish')?.reasoningReplayReset).toBeUndefined();
  });

  it('include 参数不支持 → 去掉 include/回放重试一次，且不写复位标记', async () => {
    const adapter: any = makeAdapter();
    const calls: any[] = [];
    adapter.createClient = () => ({
      responses: {
        create: async (body: any) => {
          calls.push(body);
          if (calls.length === 1) {
            const error: any = new Error('Unsupported parameter: include');
            error.status = 400;
            throw error;
          }
          return {
            output: [
              {
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: 'ok' }],
              },
            ],
          };
        },
      },
    });

    const chunks = await collect(
      adapter.chatCompletion({
        model: 'gpt-5.6',
        messages: [assistantWithEncrypted()],
        stream: false,
        thinkingEffort: 'high',
        providerConfig: { id: 'p', apiKey: 'k' },
      }),
    );

    expect(calls).toHaveLength(2);
    expect(calls[0].include).toEqual(['reasoning.encrypted_content']);
    expect(calls[1].include).toBeUndefined();
    expect(JSON.stringify(calls[1].input)).not.toContain('enc_1');
    expect(
      chunks.find((c) => c.type === 'finish')?.reasoningReplayReset,
    ).toBeUndefined();
  });

  it('include 不支持会被记忆：同一 provider:model 后续请求不再试探', async () => {
    const adapter: any = makeAdapter();
    const calls: any[] = [];
    adapter.createClient = () => ({
      responses: {
        create: async (body: any) => {
          calls.push(body);
          if (calls.length === 1) {
            const error: any = new Error("Unknown parameter: 'include'");
            error.status = 400;
            throw error;
          }
          return {
            output: [
              {
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: 'ok' }],
              },
            ],
          };
        },
      },
    });

    const params = {
      model: 'gpt-5.6',
      messages: [assistantWithEncrypted()],
      stream: false,
      thinkingEffort: 'high',
      providerConfig: { id: 'p', apiKey: 'k' },
    };
    await collect(adapter.chatCompletion(params));
    expect(calls).toHaveLength(2);

    await collect(adapter.chatCompletion(params));
    expect(calls).toHaveLength(3);
    expect(calls[2].include).toBeUndefined();
    expect(JSON.stringify(calls[2].input)).not.toContain('enc_1');
  });

  it('5xx 即使文案像 include 不支持也不触发修复重试', async () => {
    const adapter: any = makeAdapter();
    let calls = 0;
    adapter.createClient = () => ({
      responses: {
        create: async () => {
          calls++;
          const error: any = new Error('Unsupported parameter: include');
          error.status = 500;
          throw error;
        },
      },
    });

    await expect(
      collect(
        adapter.chatCompletion({
          model: 'gpt-5.6',
          messages: [assistantWithEncrypted()],
          stream: false,
          thinkingEffort: 'high',
          providerConfig: { id: 'p', apiKey: 'k' },
        }),
      ),
    ).rejects.toBeTruthy();
    expect(calls).toBe(1);
  });

  it('非加密类 400 不触发修复重试', async () => {
    const adapter: any = makeAdapter();
    let calls = 0;
    adapter.createClient = () => ({
      responses: {
        create: async () => {
          calls++;
          const error: any = new Error('bad request');
          error.status = 400;
          throw error;
        },
      },
    });

    await expect(
      collect(
        adapter.chatCompletion({
          model: 'gpt-5.6',
          messages: [assistantWithEncrypted()],
          stream: false,
          thinkingEffort: 'high',
          providerConfig: { id: 'p', apiKey: 'k' },
        }),
      ),
    ).rejects.toBeTruthy();
    expect(calls).toBe(1);
  });
});
