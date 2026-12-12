/**
 * TokenMeterService：思考回放载荷计入估算
 *
 * OpenAI Responses 的回放载荷挂在 assistant 消息的 metadata.reasoningItems 上，不是 content 块。
 * 请求组装器会把它原样发出，估算器不计的话本地估算与上游报告的占用差出整段密文
 * （实测会话：上游 92 万，本地 11 万），压缩因此认为「没有东西可压」。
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
    content: text ? [{ type: 'text', text }] : [],
  } as Message;
}

describe('TokenMeterService 回放载荷', () => {
  it('新形态（item.encrypted_content + summary）计入估算', async () => {
    const { meter } = createMeter();
    const msg = makeMsg('assistant', 'hello', {
      reasoningItems: [
        {
          item: {
            type: 'reasoning',
            id: 'rs_1',
            encrypted_content: 'A'.repeat(300),
            summary: [{ type: 'summary_text', text: 'S'.repeat(20) }],
          },
        },
      ],
    });

    expect(await meter.estimateMessages('s', 'm1', [msg])).toBe(5 + 300 + 20);
  });

  it('旧形态（encryptedContent + summary）计入估算', async () => {
    const { meter } = createMeter();
    const msg = makeMsg('assistant', 'hi', {
      reasoningItems: [{ encryptedContent: 'B'.repeat(120), summary: 'T'.repeat(10) }],
    });

    expect(await meter.estimateMessages('s', 'm1', [msg])).toBe(2 + 120 + 10);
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
    expect(await meter.estimateMessages('s', 'm1', [makeMsg('assistant', 'abcd', metadata)])).toBe(54);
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
