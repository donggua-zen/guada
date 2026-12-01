import { OpenAIAdapter } from '../../src/modules/llm-core/adapters/openai.adapter';
import type { Message } from '../../src/common/types/conversation.types';

/**
 * Chat Completions 的思考历史序列化（DSH 对齐版）。
 *
 * - 同模型思考块 → reasoning_content（多块按顺序拼接，不再只取第一块）；
 * - backfill 旗标（requiresReasoningContentOnAssistantMessages 或 DeepSeek 族
 *   名字启发式）且模型有思考能力时，assistant 消息缺字段补空串；
 * - 只有 assistant 承载 reasoning_content（user 上残留的异常块不上 wire）。
 */

function makeAdapter(): OpenAIAdapter {
  return new OpenAIAdapter({} as any);
}

async function formatMessages(
  messages: Message[],
  backfill = false,
): Promise<any[]> {
  return (makeAdapter() as any).formatMessages(messages, undefined, backfill);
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

function assistantMsg(content: any[]): Message {
  return {
    id: 'a1',
    role: 'assistant',
    kind: 'model',
    source: { kind: 'model', provider: 'p1', model: 'deepseek-v4.1-flash' },
    metadata: {},
    content,
  } as Message;
}

describe('OpenAIAdapter 思考历史回传', () => {
  it('多段思考块按顺序拼接为 reasoning_content', async () => {
    const out = await formatMessages([
      assistantMsg([
        { type: 'reasoning', summary: '第一段' },
        { type: 'reasoning', summary: '第二段' },
        { type: 'text', text: '答' },
      ]),
    ]);

    expect(out[0]).toMatchObject({
      role: 'assistant',
      reasoning_content: '第一段\n第二段',
      content: [{ type: 'text', text: '答' }],
    });
  });

  it('backfill=true：无思考的 assistant 消息补 reasoning_content: ""', async () => {
    const out = await formatMessages([assistantMsg([{ type: 'text', text: '答' }])], true);

    expect(out[0].reasoning_content).toBe('');
  });

  it('backfill=true 且已有思考：保留思考文本，不覆盖为空', async () => {
    const out = await formatMessages(
      [assistantMsg([{ type: 'reasoning', summary: '真思考' }, { type: 'text', text: '答' }])],
      true,
    );

    expect(out[0].reasoning_content).toBe('真思考');
  });

  it('backfill=false：无思考的 assistant 不带 reasoning_content 字段', async () => {
    const out = await formatMessages([assistantMsg([{ type: 'text', text: '答' }])], false);

    expect('reasoning_content' in out[0]).toBe(false);
  });

  it('只有 assistant 承载 reasoning_content（user 上的异常块不上 wire）', async () => {
    const msg = userMsg('问');
    (msg as any).content.push({ type: 'reasoning', summary: '异常块' });
    const out = await formatMessages([msg], true);

    expect('reasoning_content' in out[0]).toBe(false);
  });

  it('空 summary 的多块被过滤；全部为空时按 backfill 决定是否补空串', async () => {
    const withoutBackfill = await formatMessages([
      assistantMsg([
        { type: 'reasoning', summary: '' },
        { type: 'text', text: '答' },
      ]),
    ]);
    expect('reasoning_content' in withoutBackfill[0]).toBe(false);

    const withBackfill = await formatMessages(
      [assistantMsg([{ type: 'reasoning', summary: '' }, { type: 'text', text: '答' }])],
      true,
    );
    expect(withBackfill[0].reasoning_content).toBe('');
  });
});
