/**
 * TokenMeterService：思考回放载荷的 token 估算口径
 *
 * OpenAI Responses 的回放载荷挂在 assistant 消息的 metadata.reasoningItems 上，不是 content 块。
 * 本地拿不到密文明文，**绝不能**把 encrypted_content 的 base64 字符当文本用 tiktoken 计数
 * （实测会话：密文被算成 211 万 token，而上游 prompt 只有 88.7 万）。
 *
 * 优先级：
 * 1. provider 返回的 usage.reasoningTokens（原始 reasoning token 数）；
 * 2. usage.completionTokens − 可见非推理输出（completion 包含隐藏 reasoning + 可见输出）；
 * 3. 无 usage 的旧数据：只计可见 reasoning 摘要文本（content 块或 reasoningItems.summary），
 *    不数 encrypted_content。
 */
import { TokenMeterService } from '../../src/modules/chat/token-meter.service';
import type { Message } from '../../src/common/types/conversation.types';

/// <reference types="jest" />

/** 确定性分词：按字符数计，隔离 tiktoken */
function createMeter() {
  const tokenizer = {
    countTextTokens: jest.fn(async (_model: string, text: string) => text.length),
  };
  return { meter: new TokenMeterService(tokenizer as any), tokenizer };
}

function makeMsg(
  role: 'user' | 'assistant',
  text: string,
  metadata: Record<string, unknown> = {},
  extraContent: any[] = [],
): Message {
  return {
    id: `m_${role}`,
    role,
    kind: role === 'assistant' ? 'model' : 'user',
    source:
      role === 'assistant'
        ? { kind: 'model', provider: 'p1', model: 'm1' }
        : { kind: 'user' },
    metadata,
    content: [
      ...(text ? [{ type: 'text', text }] : []),
      ...extraContent,
    ],
  } as Message;
}

const fullEncryptedItem = (encrypted: number, summary: number) => ({
  item: {
    type: 'reasoning',
    id: 'rs_1',
    encrypted_content: 'A'.repeat(encrypted),
    summary: [{ type: 'summary_text', text: 'S'.repeat(summary) }],
  },
});

describe('TokenMeterService：reasoning 回放估算', () => {
  it('usage.reasoningTokens 优先：不按 encrypted_content 密文字符计数', async () => {
    const { meter } = createMeter();
    const msg = makeMsg('assistant', 'hello', {
      usage: { reasoningTokens: 30, completionTokens: 35 },
      reasoningItems: [fullEncryptedItem(1000, 20)],
    });

    // 文本 5 + reasoningTokens 30；密文 1000 字符不参与计数
    expect(await meter.estimateMessages('s', 'm1', [msg])).toBe(5 + 30);
  });

  it('无 reasoningTokens 时用 completionTokens − 可见非推理输出', async () => {
    const { meter } = createMeter();
    const msg = makeMsg('assistant', 'hello', {
      usage: { completionTokens: 50 },
      reasoningItems: [fullEncryptedItem(1000, 20)],
    });

    // completion 50 包含 reasoning 45 + 可见文本 5
    expect(await meter.estimateMessages('s', 'm1', [msg])).toBe(50);
  });

  it('completionTokens 小于可见输出时 reasoning 记为 0（不出现负数）', async () => {
    const { meter } = createMeter();
    const msg = makeMsg('assistant', 'hello', {
      usage: { completionTokens: 3 },
      reasoningItems: [fullEncryptedItem(1000, 20)],
    });
    expect(await meter.estimateMessages('s', 'm1', [msg])).toBe(5);
  });

  it('无 usage 的旧数据只计可见摘要文本，不计 encrypted_content', async () => {
    const { meter } = createMeter();
    const msg = makeMsg('assistant', 'hello', {
      reasoningItems: [fullEncryptedItem(300, 20)],
    });
    // 文本 5 + reasoningItems.summary 20；密文 300 不计
    expect(await meter.estimateMessages('s', 'm1', [msg])).toBe(5 + 20);
  });

  it('旧形态（encryptedContent + summary）同样只计摘要', async () => {
    const { meter } = createMeter();
    const msg = makeMsg('assistant', 'hi', {
      reasoningItems: [{ encryptedContent: 'B'.repeat(120), summary: 'T'.repeat(10) }],
    });
    expect(await meter.estimateMessages('s', 'm1', [msg])).toBe(2 + 10);
  });

  it('有回放载荷时 reasoning content 摘要块不重复计数（与 reasoningItems 同一 item）', async () => {
    const { meter } = createMeter();
    const msg = makeMsg(
      'assistant',
      'hi',
      { reasoningItems: [fullEncryptedItem(300, 20)] },
      [{ type: 'reasoning', summary: 'R'.repeat(10) }],
    );
    // 文本 2 + 可见 reasoning 摘要 10；不重复加 reasoningItems.summary 20，也不加密文 300
    expect(await meter.estimateMessages('s', 'm1', [msg])).toBe(2 + 10);
  });

  it('summary-only 条目只计摘要；没有载荷的条目不计', async () => {
    const { meter } = createMeter();
    const summaryOnly = makeMsg('assistant', '', {
      reasoningItems: [
        { item: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'U'.repeat(7) }] } },
        { item: { type: 'reasoning' } },
      ],
    });

    expect(await meter.estimateMessages('s', 'm1', [summaryOnly])).toBe(7);
  });

  it('同一份载荷挂在非 assistant 消息上不计', async () => {
    const { meter } = createMeter();
    const metadata = {
      reasoningItems: [{ item: { type: 'reasoning', encrypted_content: 'C'.repeat(50) } }],
    };

    expect(await meter.estimateMessages('s', 'm1', [makeMsg('user', 'abcd', metadata)])).toBe(4);
    // assistant 无 usage、无可见摘要、无密文计数 → 仅文本 4
    expect(await meter.estimateMessages('s', 'm1', [makeMsg('assistant', 'abcd', metadata)])).toBe(4);
  });

  it('没有回放载荷时估算不变；空内容消息仍为 0', async () => {
    const { meter } = createMeter();

    expect(await meter.estimateMessages('s', 'm1', [makeMsg('assistant', 'abcd')])).toBe(4);
    expect(await meter.estimateMessages('s', 'm1', [makeMsg('assistant', '')])).toBe(0);
    expect(
      await meter.estimateMessages('s', 'm1', [makeMsg('assistant', 'a', { reasoningItems: '坏数据' })]),
    ).toBe(1);
  });
});
