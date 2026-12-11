import { OpenAIResponseAdapter } from '../../src/modules/llm-core/adapters/openai-response.adapter';
import {
  isFullReasoningRelayModel,
  isSameReasoningIdentity,
  isSameReasoningModel,
  resolveBackfillReasoningContent,
} from '../../src/modules/llm-core/thinking/reasoning-relay';
import type { Message } from '../../src/common/types/conversation.types';
import type { ReasoningModelIdentity } from '../../src/modules/llm-core/thinking/reasoning-relay';

const DEFAULT_MODEL = 'deepseek-v4.1-flash';
const DEFAULT_IDENTITY: ReasoningModelIdentity = {
  providerId: 'p1',
  protocol: 'openai-response',
  modelName: DEFAULT_MODEL,
};

function makeAdapter(): OpenAIResponseAdapter {
  return new OpenAIResponseAdapter({} as any);
}

async function formatInput(
  messages: Message[],
  current: string | ReasoningModelIdentity | undefined = DEFAULT_IDENTITY,
  replayEncrypted = true,
): Promise<any[]> {
  const identity =
    typeof current === 'string'
      ? { ...DEFAULT_IDENTITY, modelName: current }
      : current;
  return (makeAdapter() as any).formatInput(
    messages,
    undefined,
    identity,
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
  opts: {
    model?: string;
    providerId?: string;
    protocol?: string;
    metadata?: Record<string, unknown>;
  } = {},
): Message {
  const model = opts.model ?? DEFAULT_MODEL;
  const providerId = opts.providerId ?? DEFAULT_IDENTITY.providerId;
  const protocol = opts.protocol ?? DEFAULT_IDENTITY.protocol;
  return {
    id: 'a1',
    role: 'assistant',
    kind: 'model',
    source: { kind: 'model', provider: providerId ?? '', model },
    metadata: {
      ...(providerId ? { providerId } : {}),
      ...(protocol ? { providerProtocol: protocol } : {}),
      ...(model ? { modelName: model } : {}),
      ...(opts.metadata ?? {}),
    },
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

  it('同模型但无可回放 item：不回放思考，也不降级为可见文本', async () => {
    const items = await formatInput(
      [assistantMsg([{ type: 'reasoning', summary: '旧数据思考' }])],
      'deepseek-v4.1-flash',
    );

    expect(items).toHaveLength(0);
    expect(JSON.stringify(items)).not.toContain('旧数据思考');
  });

  it('跨模型：即使有密文也不回放，且思考不进入 output_text', async () => {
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
    expect(JSON.stringify(items)).not.toContain('旧模型的思考');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ role: 'assistant' });
    expect(items[0].content).toBe('上一答');
  });

  it('同名模型不同 provider：即使有密文也不回放', async () => {
    const items = await formatInput(
      [
        assistantMsg(
          [
            { type: 'reasoning', summary: '别的供应商的思考' },
            { type: 'text', text: '上一答' },
          ],
          {
            providerId: 'p2',
            metadata: encryptedReasoning('别的供应商的思考'),
          },
        ),
      ],
      { ...DEFAULT_IDENTITY },
    );

    expect(items.some((x) => x.type === 'reasoning')).toBe(false);
    expect(JSON.stringify(items)).not.toContain('enc_1');
    expect(JSON.stringify(items)).not.toContain('别的供应商的思考');
    expect(items[0].content).toBe('上一答');
  });

  it('同 provider 不同 protocol：不回放原生思考', async () => {
    const items = await formatInput(
      [
        assistantMsg(
          [
            { type: 'reasoning', summary: '别的协议的思考' },
            { type: 'text', text: '上一答' },
          ],
          {
            protocol: 'openai',
            metadata: encryptedReasoning('别的协议的思考'),
          },
        ),
      ],
      { ...DEFAULT_IDENTITY },
    );

    expect(items.some((x) => x.type === 'reasoning')).toBe(false);
    expect(items[0].content).toBe('上一答');
  });

  it('来源未知（身份字段缺失）：不回放思考，也不转正文', async () => {
    const msg = assistantMsg([{ type: 'reasoning', summary: '来历不明' }], {
      model: '',
      providerId: '',
      protocol: '',
      metadata: encryptedReasoning('来历不明'),
    });
    const items = await formatInput([msg], 'glm-5.3-flash');

    expect(items).toHaveLength(0);
    expect(JSON.stringify(items)).not.toContain('来历不明');
  });

  it('完整身份可作为产出模型来源（冷回放）', async () => {
    const msg = assistantMsg([{ type: 'reasoning', summary: '冷回放思考' }], {
      model: '',
      metadata: {
        providerId: 'p1',
        providerProtocol: 'openai-response',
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

  it('replayEncrypted=false（修复重试）：同身份也不回放、不转正文', async () => {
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

    expect(items).toHaveLength(0);
    expect(JSON.stringify(items)).not.toContain('加密模式思考');
  });

  it('完整 item（summary-only）原样回放；不影响正文', async () => {
    const fullItem = {
      type: 'reasoning',
      id: 'rs_full',
      summary: [{ type: 'summary_text', text: '完整思考' }],
    };
    const items = await formatInput(
      [
        assistantMsg(
          [
            { type: 'reasoning', summary: '完整思考' },
            { type: 'text', text: '答' },
          ],
          { metadata: { reasoningItems: [{ item: fullItem }] } },
        ),
      ],
      'deepseek-v4.1-flash',
    );

    expect(items.some((x) => x.type === 'reasoning')).toBe(true);
    expect(items.find((x) => x.type === 'reasoning')).toEqual(fullItem);
    const assistant = items.find((x) => x.role === 'assistant');
    expect(assistant.content).toBe('答');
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

describe('isSameReasoningIdentity', () => {
  const current: ReasoningModelIdentity = {
    providerId: 'p1',
    protocol: 'openai-response',
    modelName: 'm1',
  };

  it('provider + protocol + model 全部一致才算同身份', () => {
    expect(isSameReasoningIdentity(assistantMsg([], { model: 'm1' }), current)).toBe(true);
  });

  it('同名模型不同 provider → 不同身份', () => {
    expect(
      isSameReasoningIdentity(
        assistantMsg([], { model: 'm1', providerId: 'p2' }),
        current,
      ),
    ).toBe(false);
  });

  it('同名模型同 provider 不同 protocol → 不同身份', () => {
    expect(
      isSameReasoningIdentity(
        assistantMsg([], { model: 'm1', protocol: 'openai' }),
        current,
      ),
    ).toBe(false);
  });

  it('任一侧身份字段缺失 → 不同身份（来源未知）', () => {
    expect(
      isSameReasoningIdentity(
        assistantMsg([], { model: 'm1', protocol: '' }),
        current,
      ),
    ).toBe(false);
    expect(isSameReasoningIdentity(assistantMsg([], { model: 'm1' }), {
      providerId: 'p1',
      protocol: 'openai-response',
    })).toBe(false);
  });
});
