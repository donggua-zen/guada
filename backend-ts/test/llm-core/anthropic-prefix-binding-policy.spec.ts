/**
 * Anthropic 前缀绑定的启用策略
 *
 * 只有官方形态（模型名含 claude，或官方 *.anthropic.com 端点）才主动按前缀摘要
 * 校验签名；第三方兼容端点实测不校验，主动校验会把仍然可用的思考提前丢掉。
 * compat.prefixBoundThinkingSignatures 可显式覆盖；非校验端点由 400 修复兜底。
 */
import { AnthropicAdapter } from '../../src/modules/llm-core/adapters/anthropic.adapter';
import { computeAnthropicPrefixDigests } from '../../src/modules/llm-core/thinking/anthropic-prefix';
import type { Message } from '../../src/common/types/conversation.types';

/// <reference types="jest" />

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

function userMsg(): Message {
  return {
    id: 'u1',
    role: 'user',
    kind: 'user',
    source: { kind: 'user' },
    metadata: {},
    content: [{ type: 'text', text: 'hi' }],
  } as Message;
}

/** assistant 带签名 + 一个必然失配的前缀摘要（digest 固定为 stale） */
function assistantMsg(model: string): Message {
  return {
    id: 'a1',
    role: 'assistant',
    kind: 'model',
    source: { kind: 'model', provider: 'p1', model },
    metadata: { signature: 'sig_1', anthropicPrefixDigest: 'stale' },
    content: [
      { type: 'reasoning', summary: 'think' },
      { type: 'text', text: 'answer' },
    ],
  } as Message;
}

function fakeMessage() {
  return {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
}

function signatureError() {
  const error: any = new Error(
    'Invalid `signature` in `thinking` block. The block is bound to a different conversation.',
  );
  error.status = 400;
  return error;
}

async function chat(opts: {
  model: string;
  apiUrl?: string;
  compat?: Record<string, unknown>;
  failFirst?: boolean;
}) {
  const adapter = makeAdapter();
  const calls: any[] = [];
  adapter.createClient = () => ({
    messages: {
      create: async (body: any) => {
        calls.push(body);
        if (opts.failFirst && calls.length === 1) throw signatureError();
        return fakeMessage();
      },
    },
  });
  const chunks = await collect(
    adapter.chatCompletion({
      model: opts.model,
      messages: [userMsg(), assistantMsg(opts.model)],
      stream: false,
      thinkingEffort: 'high',
      providerConfig: {
        id: 'p1',
        apiKey: 'k',
        ...(opts.apiUrl ? { apiUrl: opts.apiUrl } : {}),
        ...(opts.compat ? { compat: opts.compat } : {}),
      },
    }),
  );
  return { calls, finish: chunks.find((c) => c.type === 'finish') };
}

const sendsThinking = (body: any): boolean =>
  JSON.stringify(body.messages).includes('"type":"thinking"');

describe('Anthropic 前缀绑定启用策略', () => {
  it('Claude 模型：主动校验，摘要失配不发 thinking，finish 带摘要', async () => {
    const { calls, finish } = await chat({ model: 'claude-opus-5' });
    expect(calls).toHaveLength(1);
    expect(sendsThinking(calls[0])).toBe(false);
    expect(finish.anthropicPrefixDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('非 Claude 模型 + 第三方端点：不校验，签名照发，finish 不带摘要', async () => {
    const { calls, finish } = await chat({
      model: 'glm-5.3-flash',
      apiUrl: 'http://192.168.3.245:8090/v1',
    });
    expect(sendsThinking(calls[0])).toBe(true);
    expect(JSON.stringify(calls[0].messages)).toContain('sig_1');
    expect(finish.anthropicPrefixDigest).toBeUndefined();
  });

  it('非 Claude 模型 + 官方域名：仍按官方校验', async () => {
    const { calls } = await chat({
      model: 'glm-5.3-flash',
      apiUrl: 'https://api.anthropic.com/v1',
    });
    expect(sendsThinking(calls[0])).toBe(false);
  });

  it('compat 显式 true：非 Claude 也强制校验', async () => {
    const { calls } = await chat({
      model: 'glm-5.3-flash',
      apiUrl: 'http://192.168.3.245:8090/v1',
      compat: { prefixBoundThinkingSignatures: true },
    });
    expect(sendsThinking(calls[0])).toBe(false);
  });

  it('compat 显式 false：Claude 也放宽，签名照发', async () => {
    const { calls, finish } = await chat({
      model: 'claude-opus-5',
      compat: { prefixBoundThinkingSignatures: false },
    });
    expect(sendsThinking(calls[0])).toBe(true);
    expect(finish.anthropicPrefixDigest).toBeUndefined();
  });

  it('不校验的端点：签名被拒仍走 400 修复（去签名重试 + reset 标记）', async () => {
    const { calls, finish } = await chat({
      model: 'glm-5.3-flash',
      apiUrl: 'http://192.168.3.245:8090/v1',
      failFirst: true,
    });
    expect(calls).toHaveLength(2);
    expect(sendsThinking(calls[0])).toBe(true);
    expect(sendsThinking(calls[1])).toBe(false);
    expect(finish.reasoningReplayReset).toEqual({
      protocol: 'anthropic',
      reason: 'invalid_signature',
      providerId: 'p1',
      modelName: 'glm-5.3-flash',
    });
  });

  it('官方端点：前缀摘要仍可手动计算（策略函数不改变摘要算法）', () => {
    const prefix = computeAnthropicPrefixDigests({
      providerId: 'p1',
      model: 'claude-opus-5',
      messages: [userMsg(), assistantMsg('claude-opus-5')],
    });
    expect(prefix.digests).toHaveLength(2);
    expect(prefix.finalDigest).toMatch(/^[0-9a-f]{64}$/);
  });
});
