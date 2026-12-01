import { OpenAIResponseAdapter } from '../../src/modules/llm-core/adapters/openai-response.adapter';
import {
  isFullReasoningRelayModel,
  isSameReasoningModel,
  resolveBackfillReasoningContent,
} from '../../src/modules/llm-core/thinking/reasoning-relay';
import type { Message } from '../../src/common/types/conversation.types';

/**
 * Responses 协议的思考历史回传（DSH 对齐版）。
 *
 * 规则：逐条 assistant 消息比较产出模型与当前模型——
 * - 同模型且非官方加密模式 → 独立 reasoning item（保真回放）；
 * - 跨模型 / 来源未知 / 官方加密模式 → 降级为 output_text 可见文本，
 *   避免 summary-only reasoning item 被官方 OpenAI 拒绝。
 */

function makeAdapter(): OpenAIResponseAdapter {
  return new OpenAIResponseAdapter({} as any);
}

async function formatInput(
  messages: Message[],
  currentModel: string | undefined,
  degradeReasoningToText = false,
): Promise<any[]> {
  return (makeAdapter() as any).formatInput(
    messages,
    undefined,
    currentModel,
    degradeReasoningToText,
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

describe('OpenAIResponseAdapter 思考历史回传', () => {
  it('同模型：reasoning item 排在 assistant message item 之前', async () => {
    const items = await formatInput(
      [
        userMsg('上一问'),
        assistantMsg([
          { type: 'reasoning', summary: '先分析问题' },
          { type: 'text', text: '上一答' },
        ]),
      ],
      'deepseek-v4.1-flash',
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
      'deepseek-v4.1-flash',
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
      'deepseek-v4.1-flash',
    );

    expect(items.filter((x) => x.type === 'reasoning')).toEqual([
      { type: 'reasoning', summary: [{ type: 'summary_text', text: '第一段' }] },
      { type: 'reasoning', summary: [{ type: 'summary_text', text: '第二段' }] },
    ]);
  });

  it('跨模型：不发 reasoning item，思考降级为 output_text 文本 part', async () => {
    const items = await formatInput(
      [
        assistantMsg(
          [
            { type: 'reasoning', summary: '旧模型的思考' },
            { type: 'text', text: '上一答' },
          ],
          { model: 'deepseek-v4-pro' },
        ),
      ],
      'glm-5.3-flash',
    );

    expect(items.some((x) => x.type === 'reasoning')).toBe(false);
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
    });
    const items = await formatInput([msg], 'glm-5.3-flash');

    expect(items.some((x) => x.type === 'reasoning')).toBe(false);
    expect(items[0].content).toBe('来历不明');
  });

  it('metadata.modelName 可作为产出模型来源（冷回放）', async () => {
    const msg = assistantMsg([{ type: 'reasoning', summary: '冷回放思考' }], {
      model: '',
      metadata: { modelName: 'deepseek-v4.1-flash' },
    });
    const items = await formatInput([msg], 'deepseek-v4.1-flash');

    expect(items[0]).toEqual({
      type: 'reasoning',
      summary: [{ type: 'summary_text', text: '冷回放思考' }],
    });
  });

  it('官方加密模式（degradeReasoningToText）：同模型也降级为文本', async () => {
    const items = await formatInput(
      [assistantMsg([{ type: 'reasoning', summary: '加密模式思考' }])],
      'deepseek-v4.1-flash',
      true,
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

describe('resolveBackfillReasoningContent（DSH 语义：只补空字段）', () => {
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
