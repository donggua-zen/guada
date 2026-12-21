import {
  computeAnthropicPrefixDigests,
  hasSignedAnthropicThinking,
  stableStringify,
} from '../../src/modules/llm-core/thinking/anthropic-prefix';
import type { Message } from '../../src/common/types/conversation.types';
import type { ToolDefinition } from '../../src/modules/tools/interfaces/tool-provider.interface';

function msg(
  id: string,
  role: 'user' | 'assistant' | 'tool',
  content: any[],
  metadata: Record<string, unknown> = {},
): Message {
  return {
    id,
    role,
    kind: role === 'user' ? 'user' : 'model',
    source:
      role === 'tool'
        ? { kind: 'tool', toolCallId: `call_${id}` }
        : role === 'assistant'
          ? { kind: 'model', provider: 'p', model: 'm' }
          : { kind: 'user' },
    metadata,
    content,
  } as Message;
}

const tools: ToolDefinition[] = [
  {
    name: 'read',
    description: 'read a file',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'path' },
      },
      required: ['path'],
    },
  },
];

function digestOf(
  messages: Message[],
  overrides: Partial<Parameters<typeof computeAnthropicPrefixDigests>[0]> = {},
) {
  return computeAnthropicPrefixDigests({
    providerId: 'p1',
    model: 'claude-opus-5',
    system: 'sys',
    tools,
    messages,
    ...overrides,
  });
}

const baseMessages = (): Message[] => [
  msg('u1', 'user', [{ type: 'text', text: 'hello' }]),
  msg(
    'a1',
    'assistant',
    [
      { type: 'reasoning', summary: 'think' },
      { type: 'text', text: 'answer' },
      {
        type: 'tool-call',
        toolCallId: 'call_1',
        name: 'read',
        arguments: '{"path":"a"}',
      },
    ],
    { signature: 'sig_1', anthropicPrefixDigest: 'stored' },
  ),
  msg('t1', 'tool', [
    { type: 'tool-result', toolCallId: 'call_1', name: 'read', content: 'x' },
  ]),
];

describe('Anthropic 前缀摘要', () => {
  it('digests 与消息一一对应，形如 64 位 hex，final 与最后一条不同', () => {
    const { digests, finalDigest } = digestOf(baseMessages());
    expect(digests).toHaveLength(3);
    for (const digest of digests) expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(finalDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(finalDigest).not.toBe(digests[2]);
  });

  it('签名/redacted/其他 metadata 变化不影响摘要', () => {
    const a = digestOf(baseMessages());
    const changed = baseMessages();
    changed[1].metadata = {
      signature: 'another',
      redactedData: 'enc',
      anthropicPrefixDigest: 'other',
      usage: { promptTokens: 1, completionTokens: 0, totalTokens: 1 },
    };
    const b = digestOf(changed);
    expect(b.digests).toEqual(a.digests);
    expect(b.finalDigest).toBe(a.finalDigest);
  });

  it('system / tools / providerId / model 变化会改变摘要', () => {
    const base = digestOf(baseMessages());
    expect(digestOf(baseMessages(), { system: 'sys2' }).finalDigest).not.toBe(
      base.finalDigest,
    );
    expect(
      digestOf(baseMessages(), {
        tools: [{ ...tools[0], description: 'changed' }],
      }).finalDigest,
    ).not.toBe(base.finalDigest);
    expect(
      digestOf(baseMessages(), { providerId: 'p2' }).finalDigest,
    ).not.toBe(base.finalDigest);
    expect(digestOf(baseMessages(), { model: 'm2' }).finalDigest).not.toBe(
      base.finalDigest,
    );
  });

  it('消息文本 / reasoning 摘要 / tool 参数 / tool 结果变化会改变摘要', () => {
    const base = digestOf(baseMessages()).finalDigest;

    const textChanged = baseMessages();
    textChanged[0].content = [{ type: 'text', text: 'hello2' }];
    expect(digestOf(textChanged).finalDigest).not.toBe(base);

    const reasoningChanged = baseMessages();
    reasoningChanged[1].content[0] = { type: 'reasoning', summary: 'think2' };
    expect(digestOf(reasoningChanged).finalDigest).not.toBe(base);

    const argsChanged = baseMessages();
    argsChanged[1].content[2] = {
      type: 'tool-call',
      toolCallId: 'call_1',
      name: 'read',
      arguments: '{"path":"b"}',
    };
    expect(digestOf(argsChanged).finalDigest).not.toBe(base);

    const resultChanged = baseMessages();
    resultChanged[2].content[0] = {
      type: 'tool-result',
      toolCallId: 'call_1',
      name: 'read',
      content: 'y',
    };
    expect(digestOf(resultChanged).finalDigest).not.toBe(base);

    const toolMediaChanged = baseMessages();
    (toolMediaChanged[2].content[0] as any).images = [
      {
        mediaType: 'image/png',
        bytes: 10,
        name: 'shot.png',
        url: 'sessions/s1/images/shot.png',
        refType: 'session',
      },
    ];
    expect(digestOf(toolMediaChanged).finalDigest).not.toBe(base);

    const toolFileAdded = baseMessages();
    (toolFileAdded[2].content[0] as any).files = [
      {
        mediaType: 'application/pdf',
        bytes: 20,
        name: 'doc.pdf',
        url: 'uploads/doc.pdf',
        refType: 'workspace',
      },
    ];
    expect(digestOf(toolFileAdded).finalDigest).not.toBe(digestOf(toolMediaChanged).finalDigest);
  });

  it('同一 tools schema 不同对象键序 → 摘要相同', () => {
    const reordered: ToolDefinition[] = [
      {
        name: 'read',
        description: 'read a file',
        parameters: {
          type: 'object',
          required: ['path'],
          properties: {
            path: { description: 'path', type: 'string' },
          },
        },
      },
    ];
    expect(digestOf(baseMessages(), { tools: reordered }).finalDigest).toBe(
      digestOf(baseMessages()).finalDigest,
    );
  });

  it('stableStringify 排序对象键、保留数组顺序', () => {
    expect(stableStringify({ b: 1, a: [2, { d: 3, c: 4 }] })).toBe(
      '{"a":[2,{"c":4,"d":3}],"b":1}',
    );
  });

  it('hasSignedAnthropicThinking 只认带签名/redacted 的 assistant', () => {
    expect(hasSignedAnthropicThinking(baseMessages())).toBe(true);
    const unsigned = baseMessages();
    unsigned[1].metadata = {};
    expect(hasSignedAnthropicThinking(unsigned)).toBe(false);
    const redacted = baseMessages();
    redacted[1].metadata = { redactedData: 'enc' };
    expect(hasSignedAnthropicThinking(redacted)).toBe(true);
  });
});
