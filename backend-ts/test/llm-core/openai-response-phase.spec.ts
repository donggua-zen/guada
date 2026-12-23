/**
 * OpenAI Responses assistant message item `phase` 保留与回传测试。
 *
 * 覆盖：
 * - 流式 output_item.added / output_item.done / response.completed 携带 phase → 文本块保留 phase
 * - commentary 文本被后续 tool call 提前闭合时仍保留 phase
 * - 非流式 message item 的 phase 落到文本块；未知/缺失 phase 不写字段
 * - formatInput 按 phase 分组回传 assistant message item，旧数据（无 phase）形态不变
 */
import { OpenAIResponseAdapter } from '../../src/modules/llm-core/adapters/openai-response.adapter';
import type { Message } from '../../src/common/types/conversation.types';

function makeAdapter(): OpenAIResponseAdapter {
  return new OpenAIResponseAdapter({} as any);
}

async function* stream(events: any[]): AsyncGenerator<any> {
  for (const event of events) yield event;
}

async function run(events: any[]): Promise<any[]> {
  const adapter = makeAdapter();
  const chunks: any[] = [];
  for await (const chunk of (adapter as any).handleStreamResponse(stream(events))) {
    chunks.push(chunk);
  }
  return chunks;
}

function completed(output: any[] = []) {
  return {
    type: 'response.completed',
    response: { output },
  };
}

function textEnds(chunks: any[]): any[] {
  return chunks
    .filter((c) => c.type === 'block_end' && c.block?.type === 'text')
    .sort((a, b) => a.index - b.index)
    .map((c) => c.block);
}

function assistantMsg(content: any[]): Message {
  return {
    id: 'a1',
    role: 'assistant',
    kind: 'model',
    source: { kind: 'model', provider: 'p1', model: 'm' },
    metadata: {
      providerId: 'p1',
      providerProtocol: 'openai-response',
      modelName: 'm',
    },
    content,
  } as Message;
}

function userMsg(text: string): Message {
  return {
    id: 'u1',
    role: 'user',
    kind: 'user',
    source: { kind: 'user' },
    metadata: {},
    content: [{ type: 'text', text }],
  } as Message;
}

const DEFAULT_IDENTITY = {
  providerId: 'p1',
  protocol: 'openai-response',
  modelName: 'm',
};

async function formatInput(messages: Message[]): Promise<any[]> {
  return (makeAdapter() as any).formatInput(
    messages,
    undefined,
    DEFAULT_IDENTITY,
    true,
  );
}

describe('OpenAIResponseAdapter Responses message phase 解析', () => {
  it('流式 added 携带 phase：commentary 与 final_answer 保持为不同文本块', async () => {
    const chunks = await run([
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'message', id: 'msg_c', phase: 'commentary' },
      },
      {
        type: 'response.output_text.delta',
        item_id: 'msg_c',
        output_index: 0,
        delta: '先说明一下',
      },
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: { type: 'message', id: 'msg_c', phase: 'commentary' },
      },
      {
        type: 'response.output_item.added',
        output_index: 1,
        item: { type: 'message', id: 'msg_f', phase: 'final_answer' },
      },
      {
        type: 'response.output_text.delta',
        item_id: 'msg_f',
        output_index: 1,
        delta: '最终回答',
      },
      {
        type: 'response.output_item.done',
        output_index: 1,
        item: { type: 'message', id: 'msg_f', phase: 'final_answer' },
      },
      completed(),
    ]);

    expect(textEnds(chunks)).toEqual([
      { type: 'text', text: '先说明一下', phase: 'commentary' },
      { type: 'text', text: '最终回答', phase: 'final_answer' },
    ]);
  });

  it('commentary 文本后紧跟 tool call：文本通道被提前闭合时仍保留 phase', async () => {
    const chunks = await run([
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'message', id: 'msg_c', phase: 'commentary' },
      },
      {
        type: 'response.output_text.delta',
        item_id: 'msg_c',
        output_index: 0,
        delta: '先查一下文件',
      },
      {
        type: 'response.output_item.added',
        output_index: 1,
        item: {
          type: 'function_call',
          id: 'fc_1',
          call_id: 'call_1',
          name: 'read',
        },
      },
      {
        type: 'response.function_call_arguments.done',
        item_id: 'fc_1',
        output_index: 1,
        arguments: '{}',
      },
      completed([
        {
          type: 'function_call',
          id: 'fc_1',
          call_id: 'call_1',
          name: 'read',
          arguments: '{}',
        },
      ]),
    ]);

    expect(textEnds(chunks)).toEqual([
      { type: 'text', text: '先查一下文件', phase: 'commentary' },
    ]);
    expect(
      chunks.some((c) => c.type === 'block_end' && c.block?.type === 'tool-call'),
    ).toBe(true);
  });

  it('phase 只在 output_item.done 出现：回填到尚未闭合的文本通道', async () => {
    const chunks = await run([
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'message', id: 'msg_late' },
      },
      {
        type: 'response.output_text.delta',
        item_id: 'msg_late',
        output_index: 0,
        delta: '正文',
      },
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: { type: 'message', id: 'msg_late', phase: 'final_answer' },
      },
      completed(),
    ]);

    expect(textEnds(chunks)).toEqual([
      { type: 'text', text: '正文', phase: 'final_answer' },
    ]);
  });

  it('phase 只在 response.completed.output[] 出现：同样回填到尚未闭合的文本通道', async () => {
    const chunks = await run([
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'message', id: 'msg_completed' },
      },
      {
        type: 'response.output_text.delta',
        item_id: 'msg_completed',
        output_index: 0,
        delta: '正文',
      },
      completed([
        {
          type: 'message',
          id: 'msg_completed',
          phase: 'final_answer',
          content: [{ type: 'output_text', text: '正文' }],
        },
      ]),
    ]);

    expect(textEnds(chunks)).toEqual([
      { type: 'text', text: '正文', phase: 'final_answer' },
    ]);
  });

  it('未知或缺失 phase 不写入字段', async () => {
    const chunks = await run([
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'message', id: 'msg_unknown', phase: 'analysis' },
      },
      {
        type: 'response.output_text.delta',
        item_id: 'msg_unknown',
        output_index: 0,
        delta: '正文',
      },
      completed(),
    ]);

    const blocks = textEnds(chunks);
    expect(blocks).toEqual([{ type: 'text', text: '正文' }]);
    expect('phase' in blocks[0]).toBe(false);
  });

  it('非流式 message item：有效 phase 落到文本块，未知 phase 忽略', () => {
    const adapter = makeAdapter();
    const chunks = [
      ...(adapter as any).handleNonStreamResponse({
        output: [
          {
            type: 'message',
            role: 'assistant',
            phase: 'commentary',
            content: [{ type: 'output_text', text: '过程更新' }],
          },
          {
            type: 'message',
            role: 'assistant',
            phase: 'final_answer',
            content: [{ type: 'output_text', text: '最终回答' }],
          },
          {
            type: 'message',
            role: 'assistant',
            phase: 'unknown_phase',
            content: [{ type: 'output_text', text: '无有效 phase' }],
          },
        ],
      }),
    ];

    const blocks = chunks
      .filter((c: any) => c.type === 'block_end' && c.block?.type === 'text')
      .map((c: any) => c.block);
    expect(blocks).toEqual([
      { type: 'text', text: '过程更新', phase: 'commentary' },
      { type: 'text', text: '最终回答', phase: 'final_answer' },
      { type: 'text', text: '无有效 phase' },
    ]);
  });
});

describe('OpenAIResponseAdapter formatInput 回传 phase', () => {
  it('assistant 文本按 phase 分组为独立 message item 并带顶层 phase', async () => {
    const items = await formatInput([
      userMsg('问题'),
      assistantMsg([
        { type: 'text', text: '过程更新', phase: 'commentary' },
        { type: 'text', text: '最终回答', phase: 'final_answer' },
      ]),
    ]);

    expect(items).toEqual([
      { type: 'message', role: 'user', content: '问题' },
      { type: 'message', role: 'assistant', content: '过程更新', phase: 'commentary' },
      { type: 'message', role: 'assistant', content: '最终回答', phase: 'final_answer' },
    ]);
  });

  it('带 phase 的 assistant 文本 + tool call：message 带 phase，后跟 function_call', async () => {
    const items = await formatInput([
      assistantMsg([
        { type: 'text', text: '先调用工具', phase: 'commentary' },
        {
          type: 'tool-call',
          toolCallId: 'call_1',
          name: 'read',
          arguments: '{"path":"a.ts"}',
        },
      ]),
    ]);

    expect(items).toEqual([
      {
        type: 'message',
        role: 'assistant',
        content: '先调用工具',
        phase: 'commentary',
      },
      {
        type: 'function_call',
        call_id: 'call_1',
        name: 'read',
        arguments: '{"path":"a.ts"}',
      },
    ]);
  });

  it('无 phase 的文本与带 phase 的文本混排：无 phase 文本独立为不带 phase 的 message item', async () => {
    const items = await formatInput([
      assistantMsg([
        { type: 'text', text: ' ' },
        { type: 'text', text: '最终回答', phase: 'final_answer' },
      ]),
    ]);

    expect(items).toEqual([
      { type: 'message', role: 'assistant', content: ' ' },
      { type: 'message', role: 'assistant', content: '最终回答', phase: 'final_answer' },
    ]);
  });

  it('旧数据无 phase：保持单 message item 多 output_text part 的原形态', async () => {
    const items = await formatInput([
      assistantMsg([
        { type: 'text', text: ' ' },
        { type: 'text', text: '真正文' },
      ]),
    ]);

    expect(items).toEqual([
      {
        type: 'message',
        role: 'assistant',
        content: [
          { type: 'output_text', text: ' ' },
          { type: 'output_text', text: '真正文' },
        ],
      },
    ]);
    expect(items[0]).not.toHaveProperty('phase');
  });

  it('user 消息永不输出 phase', async () => {
    const items = await formatInput([
      {
        ...userMsg('问题'),
        content: [{ type: 'text', text: '问题', phase: 'commentary' }],
      } as Message,
    ]);

    expect(items).toEqual([{ type: 'message', role: 'user', content: '问题' }]);
    expect(items[0]).not.toHaveProperty('phase');
  });
});
