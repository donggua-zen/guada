import { AnthropicAdapter } from '../../src/modules/llm-core/adapters/anthropic.adapter';
import {
  computeAnthropicPrefixDigests,
} from '../../src/modules/llm-core/thinking/anthropic-prefix';
import { isInvalidThinkingSignatureError } from '../../src/modules/llm-core/utils/retry-on-error.util';
import type { Message } from '../../src/common/types/conversation.types';

function makeAdapter() {
  const capability = {
    resolveThinkingWireValue: () => undefined,
    resolveThinkingOff: () => ({ supported: false, wire: undefined }),
  } as any;
  return new AnthropicAdapter(capability) as any;
}

async function collect(iter: AsyncIterable<any>): Promise<any[]> {
  const out: any[] = [];
  for await (const chunk of iter) out.push(chunk);
  return out;
}

function userMsg(text = 'hi'): Message {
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
  opts: { signature?: string; redactedData?: string; digest?: string } = {},
): Message {
  return {
    id: 'a1',
    role: 'assistant',
    kind: 'model',
    source: { kind: 'model', provider: 'p1', model: 'claude-opus-5' },
    metadata: {
      ...(opts.signature ? { signature: opts.signature } : {}),
      ...(opts.redactedData ? { redactedData: opts.redactedData } : {}),
      ...(opts.digest ? { anthropicPrefixDigest: opts.digest } : {}),
    },
    content: [
      { type: 'reasoning', summary: 'think' },
      { type: 'text', text: 'answer' },
    ],
  } as Message;
}

function prefixFor(messages: Message[]) {
  return computeAnthropicPrefixDigests({
    providerId: 'p1',
    model: 'claude-opus-5',
    system: undefined,
    tools: undefined,
    messages,
  });
}

function signatureError(message = 'Invalid `signature` in `thinking` block. The block is bound to a different conversation.') {
  const error: any = new Error(message);
  error.status = 400;
  return error;
}

function fakeMessage(text = 'ok') {
  return {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5',
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
}

describe('isInvalidThinkingSignatureError', () => {
  it('接受 Anthropic 签名失效的典型文案（400）', () => {
    expect(
      isInvalidThinkingSignatureError(
        signatureError(
          'Invalid `signature` in `thinking` block. The block is bound to a different conversation.',
        ),
      ),
    ).toBe(true);
    expect(
      isInvalidThinkingSignatureError(
        signatureError('This thinking block was not created in this conversation.'),
      ),
    ).toBe(true);
    expect(
      isInvalidThinkingSignatureError(signatureError('thinking block cannot be modified')),
    ).toBe(true);
    expect(
      isInvalidThinkingSignatureError(
        signatureError('redacted_thinking has an invalid signature'),
      ),
    ).toBe(true);
  });

  it('拒绝非 400 / 无关 400 / budget 错误', () => {
    const error500: any = new Error('signature in thinking block');
    error500.status = 500;
    expect(isInvalidThinkingSignatureError(error500)).toBe(false);
    expect(
      isInvalidThinkingSignatureError(
        signatureError('thinking budget is invalid'),
      ),
    ).toBe(false);
    expect(
      isInvalidThinkingSignatureError(signatureError('unrelated invalid request')),
    ).toBe(false);
  });

  it('沿 cause 链读取状态码', () => {
    const inner: any = new Error('signature in thinking block');
    inner.status = 400;
    const outer: any = new Error('wrapped');
    outer.cause = inner;
    expect(isInvalidThinkingSignatureError(outer)).toBe(true);
  });
});

describe('Anthropic 适配器：前缀摘要与签名降级', () => {
  it('digest 匹配 → 回传 thinking；不匹配/缺失/强制关闭 → 省略思考', async () => {
    const adapter = makeAdapter();
    const messages = [userMsg(), assistantMsg({ signature: 'sig_1' })];
    const prefix = prefixFor(messages);
    messages[1].metadata.anthropicPrefixDigest = prefix.digests[1];

    const matched: any[] = await adapter.formatMessages(messages, {
      prefixDigests: prefix.digests,
      replaySignatures: true,
    });
    expect(matched[1].content[0]).toEqual({
      type: 'thinking',
      thinking: 'think',
      signature: 'sig_1',
    });

    const mismatched: any[] = await adapter.formatMessages(messages, {
      prefixDigests: [prefix.digests[0], 'stale'],
      replaySignatures: true,
    });
    expect(mismatched[1].content[0]).toEqual({
      type: 'text',
      text: 'answer',
    });

    const missing = [userMsg(), assistantMsg({ signature: 'sig_1' })];
    const missingOut: any[] = await adapter.formatMessages(missing, {
      prefixDigests: prefixFor(missing).digests,
      replaySignatures: true,
    });
    expect(missingOut[1].content[0]).toEqual({ type: 'text', text: 'answer' });

    const forcedOut: any[] = await adapter.formatMessages(messages, {
      prefixDigests: prefix.digests,
      replaySignatures: false,
    });
    expect(forcedOut[1].content[0]).toEqual({ type: 'text', text: 'answer' });
  });

  it('allowEmptySignature=true 且无签名 → 空 signature thinking；修复重试仍省略', async () => {
    const adapter = makeAdapter();
    const messages = [userMsg(), assistantMsg({})];

    const out: any[] = await adapter.formatMessages(messages, {
      allowEmptySignature: true,
      replaySignatures: true,
    });
    expect(out[1].content[0]).toEqual({
      type: 'thinking',
      thinking: 'think',
      signature: '',
    });

    // 签名被拒后的修复重试：即使 allowEmptySignature=true 也不再发 thinking
    const retry: any[] = await adapter.formatMessages(messages, {
      allowEmptySignature: true,
      replaySignatures: false,
    });
    expect(retry[1].content[0]).toEqual({ type: 'text', text: 'answer' });
  });

  it('只有 redacted thinking 且失配 → [Thinking removed] 占位', async () => {
    const adapter = makeAdapter();
    const messages: Message[] = [
      {
        id: 'a1',
        role: 'assistant',
        kind: 'model',
        source: { kind: 'model', provider: 'p1', model: 'claude-opus-5' },
        metadata: { redactedData: 'enc_1' },
        content: [{ type: 'reasoning', summary: '' }],
      } as Message,
    ];
    const out: any[] = await adapter.formatMessages(messages, {
      prefixDigests: ['different'],
      replaySignatures: true,
    });
    expect(out[0].content).toEqual([{ type: 'text', text: '[Thinking removed]' }]);
  });
});

describe('Anthropic 适配器：签名拒绝后的一次性修复', () => {
  it('400 签名拒绝 → 去掉签名重试一次，finish 带 reset 与 digest', async () => {
    const adapter = makeAdapter();
    const prefix = prefixFor([userMsg()]);
    const messages = [
      userMsg(),
      assistantMsg({ signature: 'sig_1', digest: prefix.finalDigest }),
    ];
    const calls: any[] = [];
    adapter.createClient = () => ({
      messages: {
        create: async (body: any) => {
          calls.push(body);
          if (calls.length === 1) throw signatureError();
          return fakeMessage();
        },
      },
    });

    const chunks = await collect(
      adapter.chatCompletion({
        model: 'claude-opus-5',
        messages,
        stream: false,
        thinkingEffort: 'high',
        providerConfig: { id: 'p1', apiKey: 'k' },
      }),
    );

    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls[0].messages)).toContain('"type":"thinking"');
    expect(JSON.stringify(calls[1].messages)).not.toContain('"type":"thinking"');
    expect(JSON.stringify(calls[1].messages)).not.toContain('think');

    const finish = chunks.find((c) => c.type === 'finish');
    expect(finish.reasoningReplayReset).toEqual({
      protocol: 'anthropic',
      reason: 'invalid_signature',
      providerId: 'p1',
      modelName: 'claude-opus-5',
    });
    expect(finish.anthropicPrefixDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('非签名 400 不触发修复', async () => {
    const adapter = makeAdapter();
    let calls = 0;
    adapter.createClient = () => ({
      messages: {
        create: async () => {
          calls++;
          throw signatureError('unrelated invalid request');
        },
      },
    });

    await expect(
      collect(
        adapter.chatCompletion({
          model: 'claude-opus-5',
          messages: [userMsg(), assistantMsg({ signature: 'sig_1' })],
          stream: false,
          thinkingEffort: 'high',
          providerConfig: { id: 'p1', apiKey: 'k' },
        }),
      ),
    ).rejects.toBeTruthy();
    expect(calls).toBe(1);
  });

  it('历史没有签名 thinking 时不重试', async () => {
    const adapter = makeAdapter();
    let calls = 0;
    adapter.createClient = () => ({
      messages: {
        create: async () => {
          calls++;
          throw signatureError();
        },
      },
    });

    await expect(
      collect(
        adapter.chatCompletion({
          model: 'claude-opus-5',
          messages: [userMsg(), assistantMsg()],
          stream: false,
          thinkingEffort: 'high',
          providerConfig: { id: 'p1', apiKey: 'k' },
        }),
      ),
    ).rejects.toBeTruthy();
    expect(calls).toBe(1);
  });

  it('已产出 chunk 后签名 400 不重试', async () => {
    const adapter = makeAdapter();
    let calls = 0;
    adapter.createClient = () => ({
      messages: {
        create: async () => {
          calls++;
          return (async function* () {
            yield {
              type: 'message_start',
              message: { usage: { input_tokens: 1 } },
            };
            yield {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'text', text: '' },
            };
            yield {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: 'hi' },
            };
            throw signatureError();
          })();
        },
      },
    });

    await expect(
      collect(
        adapter.chatCompletion({
          model: 'claude-opus-5',
          messages: [userMsg(), assistantMsg({ signature: 'sig_1' })],
          stream: true,
          thinkingEffort: 'high',
          providerConfig: { id: 'p1', apiKey: 'k' },
        }),
      ),
    ).rejects.toBeTruthy();
    expect(calls).toBe(1);
  });
});
