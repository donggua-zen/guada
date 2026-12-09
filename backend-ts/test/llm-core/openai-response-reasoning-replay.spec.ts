import { OpenAIResponseAdapter } from '../../src/modules/llm-core/adapters/openai-response.adapter';
import {
  isFullReasoningRelayModel,
  isSameReasoningModel,
  resolveBackfillReasoningContent,
} from '../../src/modules/llm-core/thinking/reasoning-relay';
import type { Message } from '../../src/common/types/conversation.types';

/**
 * Responses 协议的思考历史回传。
 *
 * 规则：逐条 assistant 消息比较产出模型与当前模型——
 * - 同模型且存有 encrypted reasoning items → 原样回放 encrypted_content；
 * - 同模型但无密文 / 跨模型 / 来源未知 / replayEncrypted=false → 降级为
 *   output_text 可见文本（store:false 下 summary-only reasoning item 会被拒）。
 */

function makeAdapter(): OpenAIResponseAdapter {
  return new OpenAIResponseAdapter({} as any);
}

async function formatInput(
  messages: Message[],
  currentModel: string | undefined,
  replayEncrypted = true,
): Promise<any[]> {
  return (makeAdapter() as any).formatInput(
    messages,
    undefined,
    currentModel,
    replayEncrypted,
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

function assistantMsg(
  content: any[],
  opts: { model?: string; metadata?: Record<string, unknown> } = {},
): Message {
  const model = opts.model ?? 'deepseek-v4.1-flash';
  return {
    id: 'a1',
    role: 'assistant',
    kind: 'model',
    source: { kind: 'model', provider: 'p1', model },
    metadata: opts.metadata ?? {},
    content,
  } as Message;
}

function encryptedReasoning(
  summary: string,
  itemId = 'rs_1',
  encryptedContent = 'enc_1',
): Record<string, unknown> {
  return {
    reasoningItems: [{ itemId, encryptedContent, summary }],
  };
}

describe('OpenAIResponseAdapter 思考历史回传', () => {
  it('同模型 + 密文：reasoning item 带 encrypted_content，排在 assistant message 之前', async () => {
    const items = await formatInput(
      [
        userMsg('上一问'),
        assistantMsg(
          [
            { type: 'reasoning', summary: '先分析问题' },
            { type: 'text', text: '上一答' },
          ],
          { metadata: encryptedReasoning('先分析问题') },
        ),
      ],
      'deepseek-v4.1-flash',
    );

    expect(items.map((x) => x.type)).toEqual(['message', 'reasoning', 'message']);
    expect(items[1]).toEqual({
      type: 'reasoning',
      id: 'rs_1',
      encrypted_content: 'enc_1',
      summary: [{ type: 'summary_text', text: '先分析问题' }],
    });
    expect(items[2]).toMatchObject({ role: 'assistant', content: '上一答' });
  });

  it('工具调用型 assistant：加密 reasoning item 在 function_call 之前，且不产生空 message', async () => {
    const items = await formatInput(
      [
        userMsg('查天气'),
        assistantMsg(
          [
            { type: 'reasoning', summary: '需要调用工具' },
            {
              type: 'tool-call',
              toolCallId: 'call_1',
              name: 'get_weather',
              arguments: '{"city":"上海"}',
            },
          ],
          { metadata: encryptedReasoning('需要调用工具') },
        ),
      ],
      'deepseek-v4.1-flash',
    );

    expect(items.map((x) => x.type)).toEqual([
      'message',
      'reasoning',
      'function_call',
    ]);
    expect(items[1]).toEqual({
      type: 'reasoning',
      id: 'rs_1',
      encrypted_content: 'enc_1',
      summary: [{ type: 'summary_text', text: '需要调用工具' }],
    });
    expect(items[2]).toMatchObject({
      type: 'function_call',
      call_id: 'call_1',
      name: 'get_weather',
    });
  });

  it('多个加密条目逐条输出；缺失的摘要不重复填充', async () => {
    const items = await formatInput(
      [
        assistantMsg(
          [
            { type: 'reasoning', summary: '第一段' },
            { type: 'text', text: '答' },
          ],
          {
            metadata: {
              reasoningItems: [
                {
                  itemId: 'rs_1',
                  encryptedContent: 'enc_1',
                  summary: '第一段',
                },
                { itemId: 'rs_2', encryptedContent: 'enc_2' },
              ],
            },
          },
        ),
      ],
      'deepseek-v4.1-flash',
    );

    expect(items.filter((x) => x.type === 'reasoning')).toEqual([
      {
        type: 'reasoning',
        id: 'rs_1',
        encrypted_content: 'enc_1',
        summary: [{ type: 'summary_text', text: '第一段' }],
      },
      { type: 'reasoning', id: 'rs_2', encrypted_content: 'enc_2' },
    ]);
  });

  it('同模型但无密文：不发 summary-only reasoning item，降级为可见文本', async () => {
    const items = await formatInput(
      [assistantMsg([{ type: 'reasoning', summary: '旧数据思考' }])],
      'deepseek-v4.1-flash',
    );

    expect(items.some((x) => x.type === 'reasoning')).toBe(false);
    expect(items[0].content).toBe('旧数据思考');
  });

  it('跨模型：即使有密文也不回放，思考降级为 output_text 文本 part', async () => {
    const items = await formatInput(
      [
        assistantMsg(
          [
            { type: 'reasoning', summary: '旧模型的思考' },
            { type: 'text', text: '上一答' },
          ],
          {
            model: 'deepseek-v4-pro',
            metadata: encryptedReasoning('旧模型的思考'),
          },
        ),
      ],
      'glm-5.3-flash',
    );

    expect(items.some((x) => x.type === 'reasoning')).toBe(false);
    expect(JSON.stringify(items)).not.toContain('enc_1');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ role: 'assistant' });
    expect(items[0].content).toEqual([
      { type: 'output_text', text: '旧模型的思考' },
      { type: 'output_text', text: '上一答' },
    ]);
  });

  it('来源未知（source.model 空、metadata 无 modelName）：按跨模型降级', async () => {
    const msg = assistantMsg([{ type: 'reasoning', summary: '来历不明' }], {
      model: '',
      metadata: encryptedReasoning('来历不明'),
    });
    const items = await formatInput([msg], 'glm-5.3-flash');

    expect(items.some((x) => x.type === 'reasoning')).toBe(false);
    expect(items[0].content).toBe('来历不明');
  });

  it('metadata.modelName 可作为产出模型来源（冷回放）', async () => {
    const msg = assistantMsg([{ type: 'reasoning', summary: '冷回放思考' }], {
      model: '',
      metadata: {
        modelName: 'deepseek-v4.1-flash',
        ...encryptedReasoning('冷回放思考'),
      },
    });
    const items = await formatInput([msg], 'deepseek-v4.1-flash');

    expect(items[0]).toEqual({
      type: 'reasoning',
      id: 'rs_1',
      encrypted_content: 'enc_1',
      summary: [{ type: 'summary_text', text: '冷回放思考' }],
    });
  });

  it('replayEncrypted=false（修复重试）：同模型也降级为文本', async () => {
    const items = await formatInput(
      [
        assistantMsg(
          [{ type: 'reasoning', summary: '加密模式思考' }],
          { metadata: encryptedReasoning('加密模式思考') },
        ),
      ],
      'deepseek-v4.1-flash',
      false,
    );

    expect(items.some((x) => x.type === 'reasoning')).toBe(false);
    expect(items[0].content).toBe('加密模式思考');
  });

  it('reasoning 块在 user 消息上不输出（防御：只认 assistant）', async () => {
    const msg = userMsg('问');
    (msg as any).content.push({ type: 'reasoning', summary: '异常块' });
    const items = await formatInput([msg], 'deepseek-v4.1-flash');
    expect(items.some((x) => x.type === 'reasoning')).toBe(false);
  });
});

describe('resolveBackfillReasoningContent（只补空字段）', () => {
  it('DeepSeek V4 族名字启发式命中（含改名后的 flash/pro）', () => {
    expect(isFullReasoningRelayModel('deepseek-v4.1-flash')).toBe(true);
    expect(isFullReasoningRelayModel('deepseek-flash')).toBe(true);
    expect(isFullReasoningRelayModel('deepseek-pro')).toBe(true);
    expect(isFullReasoningRelayModel('gpt-5')).toBe(false);
    expect(isFullReasoningRelayModel(undefined)).toBe(false);
  });

  it('显式 compat 覆盖名字启发式', () => {
    expect(
      resolveBackfillReasoningContent('deepseek-v4.1-flash', {
        requiresReasoningContentOnAssistantMessages: false,
      }),
    ).toBe(false);
    expect(
      resolveBackfillReasoningContent('gpt-5', {
        requiresReasoningContentOnAssistantMessages: true,
      }),
    ).toBe(true);
  });

  it('未声明 compat 时回退名字启发式', () => {
    expect(
      resolveBackfillReasoningContent('deepseek-v4.1-flash', undefined),
    ).toBe(true);
    expect(resolveBackfillReasoningContent('gpt-5', {})).toBe(false);
  });
});

describe('isSameReasoningModel', () => {
  it('source.model 优先；metadata.modelName 兜底；空来源不算同模型', () => {
    const fromSource = assistantMsg([], { model: 'm1' });
    expect(isSameReasoningModel(fromSource, 'm1')).toBe(true);
    expect(isSameReasoningModel(fromSource, 'm2')).toBe(false);

    const fromMeta = assistantMsg([], {
      model: '',
      metadata: { modelName: 'm1' },
    });
    expect(isSameReasoningModel(fromMeta, 'm1')).toBe(true);

    const unknown = assistantMsg([], { model: '' });
    expect(isSameReasoningModel(unknown, 'm1')).toBe(false);
    expect(isSameReasoningModel(unknown, undefined)).toBe(false);
  });
});
