import { OpenAIResponseAdapter } from '../../src/modules/llm-core/adapters/openai-response.adapter';
import {
  isFullReasoningRelayModel,
  resolveReasoningHistoryRelay,
} from '../../src/modules/llm-core/thinking/reasoning-relay';
import type { Message } from '../../src/common/types/conversation.types';

/**
 * Responses 协议的思考历史回传。
 *
 * 背景：session-682efe44（deepseek-v4.1-flash，openai-response 协议）里模型看不到
 * 自己之前的思考。存储与 L1 管线都保留了 reasoning 块（DeepSeek V4 族全量回传），
 * 但 `formatInput` 只序列化 message/function_call/function_call_output，思考块
 * 从未进入 `input`。本组用例锁定：relay 族模型在 assistant item 之前插入标准
 * reasoning item，其他模型保持原样。
 */

function makeAdapter(): OpenAIResponseAdapter {
  return new OpenAIResponseAdapter({} as any);
}

async function formatInput(
  messages: Message[],
  replayReasoning: boolean,
): Promise<any[]> {
  return (makeAdapter() as any).formatInput(
    messages,
    undefined,
    replayReasoning,
  );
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

describe('OpenAIResponseAdapter 思考历史回传', () => {
  it('replay=true：reasoning item 排在 assistant message item 之前', async () => {
    const items = await formatInput(
      [
        userMsg('上一问'),
        assistantMsg([
          { type: 'reasoning', summary: '先分析问题' },
          { type: 'text', text: '上一答' },
        ]),
      ],
      true,
    );

    expect(items.map((x) => x.type)).toEqual(['message', 'reasoning', 'message']);
    expect(items[1]).toEqual({
      type: 'reasoning',
      summary: [{ type: 'summary_text', text: '先分析问题' }],
    });
    expect(items[2]).toMatchObject({ role: 'assistant', content: '上一答' });
  });

  it('工具调用型 assistant：reasoning item 在 function_call 之前，且不产生空 message', async () => {
    const items = await formatInput(
      [
        userMsg('查天气'),
        assistantMsg([
          { type: 'reasoning', summary: '需要调用工具' },
          {
            type: 'tool-call',
            toolCallId: 'call_1',
            name: 'get_weather',
            arguments: '{"city":"上海"}',
          },
        ]),
      ],
      true,
    );

    expect(items.map((x) => x.type)).toEqual([
      'message',
      'reasoning',
      'function_call',
    ]);
    expect(items[1]).toEqual({
      type: 'reasoning',
      summary: [{ type: 'summary_text', text: '需要调用工具' }],
    });
    expect(items[2]).toMatchObject({
      type: 'function_call',
      call_id: 'call_1',
      name: 'get_weather',
    });
  });

  it('多段思考块逐条输出，空 summary 跳过', async () => {
    const items = await formatInput(
      [
        assistantMsg([
          { type: 'reasoning', summary: '第一段' },
          { type: 'reasoning', summary: '' },
          { type: 'reasoning', summary: '第二段' },
          { type: 'text', text: '答' },
        ]),
      ],
      true,
    );

    expect(items.filter((x) => x.type === 'reasoning')).toEqual([
      { type: 'reasoning', summary: [{ type: 'summary_text', text: '第一段' }] },
      { type: 'reasoning', summary: [{ type: 'summary_text', text: '第二段' }] },
    ]);
  });

  it('replay=false（非 relay 族）不输出 reasoning item，行为与修复前一致', async () => {
    const items = await formatInput(
      [
        userMsg('问'),
        assistantMsg([
          { type: 'reasoning', summary: '不应上 wire' },
          { type: 'text', text: '答' },
        ]),
      ],
      false,
    );

    expect(items.some((x) => x.type === 'reasoning')).toBe(false);
    expect(items.filter((x) => x.type === 'message')).toHaveLength(2);
  });

  it('reasoning 块在 user 消息上不输出（防御：只认 assistant）', async () => {
    const msg = userMsg('问');
    (msg as any).content.push({ type: 'reasoning', summary: '异常块' });
    const items = await formatInput([msg], true);
    expect(items.some((x) => x.type === 'reasoning')).toBe(false);
  });
});

describe('resolveReasoningHistoryRelay', () => {
  it('DeepSeek V4 族名字启发式命中（含改名后的 flash/pro）', () => {
    expect(isFullReasoningRelayModel('deepseek-v4.1-flash')).toBe(true);
    expect(isFullReasoningRelayModel('deepseek-flash')).toBe(true);
    expect(isFullReasoningRelayModel('deepseek-pro')).toBe(true);
    expect(isFullReasoningRelayModel('gpt-5')).toBe(false);
    expect(isFullReasoningRelayModel(undefined)).toBe(false);
  });

  it('显式 compat 覆盖名字启发式', () => {
    expect(
      resolveReasoningHistoryRelay('deepseek-v4.1-flash', {
        requiresReasoningContentOnAssistantMessages: false,
      }),
    ).toBe(false);
    expect(
      resolveReasoningHistoryRelay('gpt-5', {
        requiresReasoningContentOnAssistantMessages: true,
      }),
    ).toBe(true);
  });

  it('未声明 compat 时回退名字启发式', () => {
    expect(resolveReasoningHistoryRelay('deepseek-v4.1-flash', undefined)).toBe(
      true,
    );
    expect(resolveReasoningHistoryRelay('gpt-5', {})).toBe(false);
  });
});
