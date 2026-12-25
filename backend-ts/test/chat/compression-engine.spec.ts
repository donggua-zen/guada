/**
 * CompressionEngine 单元测试
 *
 * 覆盖（压缩语义，消息级遮蔽）：
 * - 触发判断（triggerRatio）与 force 强制路径
 * - 一级裁剪（prune）只裁剪超长 tool-result、保护最近 N 条（就地改写消息）
 * - 二级摘要（compact）：messages 前缀 token 预算保留 + tool-pairing 平衡 + 收敛校验
 * - onBeforeCompaction 仅在确认需二级压缩后触发（不因一级裁剪空跑）
 * - DISABLED 模式：不生成摘要，仅遮蔽
 * - v1.4：遮蔽写为分界点 id（shadowedEndId + shadowedCount），不再离散 id 清单；
 *   写经 dataSource 窄接口（引擎不读 store）
 * - 4a：一级裁剪后二级摘要输入中被裁剪消息还原原文（前缀缓存命中）
 */
import {
  CompressionEngine,
  MIN_RETAINED_MESSAGES,
  SummaryMode,
} from '../../src/modules/chat/compaction/compression-engine';
import { CompactionCancelledError } from '../../src/modules/chat/compaction/compaction-cancelled.error';
import { toolPairingBalancedBefore } from '../../src/modules/chat/compaction/tool-pairing';
import { TokenMeterService } from '../../src/modules/chat/token-meter.service';
import type { Turn, Message, ContentBlock } from '../../src/common/types/conversation.types';

/// <reference types="jest" />

/** 构造一个回合（user + assistant + 可选 tool-result）——仅用于 TokenMeter.estimateTurns 测试 */
function makeTurn(
  id: string,
  opts: { toolResultLen?: number; unpairedToolCall?: boolean } = {},
): Turn {
  const messages: Message[] = [
    {
      id: `${id}_u`,
      role: 'user',
      kind: 'user',
      source: { kind: 'user' },
      metadata: {},
      content: [{ type: 'text', text: `user ${id}` }],
    },
    {
      id: `${id}_a`,
      role: 'assistant',
      kind: 'model',
      source: { kind: 'model', provider: 'test', model: 'm' },
      metadata: {},
      content: [{ type: 'text', text: `answer ${id}` }],
    },
  ];
  if (opts.toolResultLen) {
    messages.push({
      id: `${id}_t`,
      role: 'tool',
      kind: 'model',
      source: { kind: 'tool', toolCallId: `call_${id}` },
      metadata: {},
      content: [
        {
          type: 'tool-result',
          toolCallId: `call_${id}`,
          name: 'shell',
          content: 'x'.repeat(opts.toolResultLen),
        },
      ],
    });
  }
  if (opts.unpairedToolCall) {
    messages.push({
      id: `${id}_a2`,
      role: 'assistant',
      kind: 'model',
      source: { kind: 'model', provider: 'test', model: 'm' },
      metadata: {},
      content: [
        {
          type: 'tool-call',
          toolCallId: `call_${id}_x`,
          name: 'shell',
          arguments: '{}',
        },
      ],
    });
  }
  return { id, kind: 'turn', metadata: {}, messages, visible: true };
}

/** 构造扁平请求消息（user / assistant 交替，与 context.history 同构） */
function makeMessages(count: number): Message[] {
  const out: Message[] = [];
  for (let i = 0; i < count; i++) {
    const role = i % 2 === 0 ? 'user' : 'assistant';
    out.push({
      id: `m${i}`,
      role,
      kind: role === 'user' ? 'user' : 'model',
      source:
        role === 'user'
          ? { kind: 'user' }
          : { kind: 'model', provider: 'test', model: 'm' },
      metadata: {},
      content: [
        { type: 'text', text: `${role} ${i}` },
      ],
    });
  }
  return out;
}

/** 构造 N 条超长 tool-result 消息（默认 5000 字符） */
function makeToolMessages(count: number, length = 5000): Message[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `t${i}_t`,
    role: 'tool' as const,
    kind: 'model' as const,
    source: { kind: 'tool' as const, toolCallId: `call_${i}` },
    metadata: {},
    content: [
      {
        type: 'tool-result' as const,
        toolCallId: `call_${i}`,
        name: 'shell',
        content: 'x'.repeat(length),
      },
    ],
  }));
}

/** 确定性 token 估算：text/reasoning/tool-result/tool-call 按长度 / 4，image 固定 1500 */
function estimateTokensFor(messages: Message[]): number {
  let total = 0;
  for (const m of messages) {
    for (const b of m.content) {
      if (b.type === 'text') total += Math.ceil(b.text.length / 4);
      if (b.type === 'reasoning') total += Math.ceil(b.summary.length / 4);
      if (b.type === 'tool-result') total += Math.ceil(b.content.length / 4);
      if (b.type === 'tool-call') total += Math.ceil(b.arguments.length / 4);
      if (b.type === 'image') total += 1500;
    }
  }
  return total;
}


/** 构造统一 TokenMeasurement 夹具（仅消息 surface；无 envelope/锚点） */
function makeMeasurement(
  messages: Message[],
  opts: { totalTokens?: number; envelopeTokens?: number } = {},
) {
  const nodeTokens = messages.map((m) => estimateTokensFor([m]));
  const surfaceTokens = nodeTokens.reduce((a, b) => a + b, 0);
  const envelopeTokens = opts.envelopeTokens ?? 0;
  const totalTokens = opts.totalTokens ?? surfaceTokens + envelopeTokens;
  return {
    revision: 1,
    headerHash: 'test-header',
    reason: 'estimated-no-anchor' as const,
    baseline: { kind: 'estimated' as const, tokens: totalTokens },
    surfaceDeltaTokens: 0,
    totalTokens,
    surfaceTokens: surfaceTokens + envelopeTokens,
    envelopeTokens: { systemPrompt: 0, tools: envelopeTokens },
    nodes: messages.map((m, index) => ({
      index,
      messageId: m.id,
      tokens: nodeTokens[index]!,
    })),
  };
}

/** 构建引擎（注入 mock tokenMeter；引擎全数据输入，不读 store） */
function createEngine() {
  const tokenMeter = {
    estimateMessages: async (_sid: string, _model: string, messages: Message[]) =>
      estimateTokensFor(messages),
    estimateTextTokens: async (_model: string, text: string) =>
      Math.ceil(text.length / 4),
  } as any;
  return new CompressionEngine(tokenMeter);
}

/** 构建压缩写数据源 mock（appendPrune/appendCompact 捕获载荷；引擎写只经此） */
function createDataSource(overrides: { compacted?: any[]; pruned?: any[] } = {}) {
  const compacted = overrides.compacted ?? [];
  const pruned = overrides.pruned ?? [];
  const ds = {
    appendPrune: jest.fn(async (data: any) => {
      pruned.push(data);
    }),
    appendCompact: jest.fn(async (data: any) => {
      compacted.push(data);
      return { summaryMessageId: `m_sum_${compacted.length}`, endSeq: 0, summaryNode: null };
    }),
  };
  return { ds, compacted, pruned };
}

describe('CompressionEngine', () => {
  const messages = makeMessages(4);

  describe('触发判断', () => {
    it('未达 triggerRatio 时不压缩', async () => {
      const { ds, pruned } = createDataSource();
      const engine = createEngine();
      const result = await engine.execute('s1', {
        messages,
        contextWindow: 100000,
        dataSource: ds as any,
      });
      expect(result.compacted).toBe(false);
      expect(pruned.length).toBe(0);
      expect(result.shadowedCount).toBe(0);
    });

    it('measurement.totalTokens 全量口径：历史低于阈值但完整请求超阈值时仍触发压缩', async () => {
      const { ds, compacted } = createDataSource();
      const engine = createEngine();
      const provider = { generate: jest.fn(async () => ({ summary: 's' })) };
      // 40 条消息 ≈ 100 tokens；window=200，纯历史 100/200=0.5 < 0.8（无 requestTokens 会跳过）
      // measurement.totalTokens=170（含非消息 surface 包络）→ 170/200=0.85 >= 0.8 → 触发压缩
      const history = makeMessages(40);
      const historyTokens = estimateTokensFor(history);
      expect(historyTokens / 200).toBeLessThan(0.8);
      const result = await engine.execute('s1', {
        messages: history,
        measurement: makeMeasurement(history, { totalTokens: 170 }),
        contextWindow: 200,
        summaryProvider: provider as any,
        dataSource: ds as any,
      });
      expect(result.compacted).toBe(true);
      expect(provider.generate).toHaveBeenCalled();
      expect(ds.appendCompact).toHaveBeenCalled();
      expect(compacted.length).toBe(1);
    });

    it('force=true 时跳过 triggerRatio 阈值判断', async () => {
      const { ds, compacted } = createDataSource();
      const engine = createEngine();
      const provider = { generate: jest.fn(async () => ({ summary: 'summary' })) };
      // 20 条消息 ≈ 50 tokens，window=80 → ratio≈0.63 < 0.8（正常路径跳过）；
      // force 绕过阈值 → 保留预算 = 0.2×80=16 → 遮蔽头部消息并生成摘要
      const big = makeMessages(20);
      const bigTokens = estimateTokensFor(big);
      expect(bigTokens / 80).toBeLessThan(0.8);
      const result = await engine.execute('s1', {
        messages: big,
        contextWindow: 80,
        force: true,
        summaryProvider: provider,
        dataSource: ds as any,
      });
      expect(result.compacted).toBe(true);
      expect(provider.generate).toHaveBeenCalled();
      expect(compacted.length).toBe(1);
      // v1.4：遮蔽写为区间 + 条数（不再离散 id 清单）
      expect(compacted[0].shadowedCount).toBeGreaterThan(0);
      expect(compacted[0].shadowedEndId).toBeDefined();
    });

    it('force=true 时 retain 仍按配置比例保留尾（不归零压到保护区地板）', async () => {
      const { ds, compacted } = createDataSource();
      const engine = createEngine();
      const provider = { generate: jest.fn(async () => ({ summary: 'summary' })) };
      // 20 条消息 ≈ 50 tokens，window=80 → 保留预算 = min(80,50)×0.2 = 10 tokens → 保留尾 ~4 条、
      // 遮蔽 ~16 条，远大于 MIN_RETAINED_MESSAGES=3 地板（旧 force 行为会把整个会话压到只剩 3~4 条）
      // 显式指定 retainRatio：本用例验证 force 语义，不绑定档位默认值
      const big = makeMessages(20);
      const result = await engine.execute('s1', {
        messages: big,
        contextWindow: 80,
        retainRatio: 0.2,
        force: true,
        summaryProvider: provider,
        dataSource: ds as any,
      });
      expect(result.compacted).toBe(true);
      const retained = big.length - (result.shadowedCount ?? 0);
      expect(retained).toBeGreaterThan(3);
      expect(compacted[0].shadowedCount).toBe(result.shadowedCount);
    });

    it('保留预算按实际占用折算：内容远小于窗口时手动压缩仍产生可遮蔽区间', async () => {
      // 回归：实测会话 1M 窗口 / 内容约 227K 启发式 / 保守档 retainRatio=0.4 →
      // 旧口径 retain=400K > 整段历史 → computeBoundary 边界 0 → compacted=false，
      // 手动压缩退化为纯裁剪且看起来"什么都没做"。
      const history = makeMessages(40); // ≈100 tokens
      const { ds, compacted } = createDataSource();
      const engine = createEngine();
      const provider = { generate: jest.fn(async () => ({ summary: 's' })) };
      const result = await engine.execute('s1', {
        messages: history,
        contextWindow: 1_000_000,
        retainRatio: 0.4,
        force: true,
        summaryProvider: provider,
        dataSource: ds as any,
      });
      expect(result.compacted).toBe(true);
      expect(result.shadowedCount).toBeGreaterThan(0);
      expect(compacted.length).toBe(1);
    });

    it('未达触发线时给出 skipReason=below-threshold', async () => {
      const { ds } = createDataSource();
      const engine = createEngine();
      const result = await engine.execute('s1', {
        messages,
        contextWindow: 100000,
        dataSource: ds as any,
      });
      expect(result.compacted).toBe(false);
      expect(result.skipReason).toBe('below-threshold');
    });

    it('无可遮蔽（消息数 ≤ MIN_RETAINED_MESSAGES）时给出 skipReason=retain-budget-exceeds-history', async () => {
      const { ds } = createDataSource();
      const engine = createEngine();
      const result = await engine.execute('s1', {
        messages: makeMessages(2),
        contextWindow: 8,
        force: true,
        summaryProvider: { generate: async () => ({ summary: 's' }) },
        dataSource: ds as any,
      });
      expect(result.compacted).toBe(false);
      expect(result.skipReason).toBe('retain-budget-exceeds-history');
    });

    it('无 summaryProvider 且非 DISABLED 时给出 skipReason=no-summary-provider', async () => {
      const { ds } = createDataSource();
      const engine = createEngine();
      // 触发（measurement.totalTokens 抬高全量口径），但无 provider → 只能裁剪
      const result = await engine.execute('s1', {
        messages,
        measurement: makeMeasurement(messages, { totalTokens: 100000 }),
        contextWindow: 100000,
        summaryMode: SummaryMode.FAST,
        dataSource: ds as any,
      });
      expect(result.compacted).toBe(false);
      expect(result.skipReason).toBe('no-summary-provider');
    });
  });

  describe('强制路径不依赖估算（溢出恢复）', () => {
    // 事故回归（等比缩小）：上游报告 900K，本地估算只有约 100 —— 差额是估算器看不到的内容。
    // 保留预算被 maxRetain 压到 47.5K，仍大于整段历史 → 旧口径边界 0 → 空跑。
    const incident = {
      totalTokens: 900_000,
      contextWindow: 979_000,
      triggerRatio: 0.9,
      retainRatio: 0.4,
      summaryInputBudgetTokens: 948_000,
      force: true,
      summaryProvider: { generate: async () => ({ summary: 's' }) },
    };

    it('trigger=overflow：上游已确认溢出，保留预算不再拦路，遮蔽到尾部', async () => {
      const history = makeMessages(40);
      const { ds, compacted } = createDataSource();
      const result = await createEngine().execute('s1', {
        ...incident,
        trigger: 'overflow',
        messages: history,
        measurement: makeMeasurement(history, { totalTokens: incident.totalTokens }),
        dataSource: ds as any,
      });
      expect(result.compacted).toBe(true);
      expect(history.length - (result.shadowedCount ?? 0)).toBeLessThanOrEqual(
        MIN_RETAINED_MESSAGES,
      );
      expect(compacted.length).toBe(1);
    });

    it('手动强制：占用已过触发线而估算给不出可遮蔽区间 → 同样遮蔽到尾部', async () => {
      const history = makeMessages(40);
      const { ds, compacted } = createDataSource();
      const result = await createEngine().execute('s1', {
        ...incident,
        trigger: 'manual',
        messages: history,
        measurement: makeMeasurement(history, { totalTokens: incident.totalTokens }),
        dataSource: ds as any,
      });
      expect(result.compacted).toBe(true);
      expect(history.length - (result.shadowedCount ?? 0)).toBeLessThanOrEqual(
        MIN_RETAINED_MESSAGES,
      );
      expect(compacted.length).toBe(1);
    });

    it('手动强制：占用未过触发线时保持配置比例（不压到尾部）', async () => {
      const history = makeMessages(40);
      const { ds } = createDataSource();
      const result = await createEngine().execute('s1', {
        messages: history,
        measurement: makeMeasurement(history, { totalTokens: 150 }),
        contextWindow: 1_000_000,
        retainRatio: 0.4,
        force: true,
        trigger: 'manual',
        summaryProvider: { generate: async () => ({ summary: 's' }) },
        dataSource: ds as any,
      });
      expect(result.compacted).toBe(true);
      expect(history.length - (result.shadowedCount ?? 0)).toBeGreaterThan(
        MIN_RETAINED_MESSAGES,
      );
    });

    it('自动路径：占用已过触发线但估算给不出可遮蔽区间 → 维持空跑（不越权压到尾部）', async () => {
      const history = makeMessages(40);
      const { ds } = createDataSource();
      const result = await createEngine().execute('s1', {
        messages: history,
        measurement: makeMeasurement(history, { totalTokens: incident.totalTokens }),
        contextWindow: incident.contextWindow,
        triggerRatio: incident.triggerRatio,
        retainRatio: incident.retainRatio,
        summaryInputBudgetTokens: incident.summaryInputBudgetTokens,
        summaryProvider: incident.summaryProvider,
        dataSource: ds as any,
      });
      expect(result.compacted).toBe(false);
      expect(result.skipReason).toBe('retain-budget-exceeds-history');
    });

    it('reasoning 回放按 provider reasoningTokens 估算后，同一份视图在自动路径上能找到可压区间', async () => {
      // 文本极小、每条 assistant 用 usage.reasoningTokens 记录原始思考成本（不数密文）
      const tokenMeter = new TokenMeterService({
        countTextTokens: async (_model: string, text: string) => text.length,
      } as any);
      const engine = new CompressionEngine(tokenMeter);
      const history: Message[] = [];
      for (let i = 0; i < 20; i++) {
        history.push({ ...makeMessages(1)[0], id: `u${i}` });
        history.push({
          id: `a${i}`,
          role: 'assistant',
          kind: 'model',
          source: { kind: 'model', provider: 'test', model: 'm' },
          metadata: {
            usage: {
              promptTokens: 0,
              completionTokens: 40_002,
              totalTokens: 40_002,
              reasoningTokens: 40_000,
            },
            reasoningItems: [
              { item: { type: 'reasoning', encrypted_content: 'X'.repeat(45_000) } },
            ],
          },
          content: [{ type: 'text', text: 'ok' }],
        });
      }
      const nodeTokens = await Promise.all(
        history.map((m) => tokenMeter.estimateMessages('s1', 'gpt-4o', [m])),
      );
      const surfaceTokens = nodeTokens.reduce((a, b) => a + b, 0);
      const measurement = {
        revision: 1,
        headerHash: 'test-header',
        reason: 'estimated-no-anchor' as const,
        baseline: { kind: 'estimated' as const, tokens: 920_982 },
        surfaceDeltaTokens: 0,
        totalTokens: 920_982,
        surfaceTokens,
        envelopeTokens: { systemPrompt: 0, tools: 0 },
        nodes: history.map((m, index) => ({
          index,
          messageId: m.id,
          tokens: nodeTokens[index]!,
        })),
      };
      const base = {
        messages: history,
        measurement,
        contextWindow: 979_000,
        triggerRatio: 0.9,
        retainRatio: 0.4,
        summaryInputBudgetTokens: 948_000,
        summaryProvider: { generate: async () => ({ summary: 's' }) },
      };

      const autoDs = createDataSource();
      const auto = await engine.execute('s1', { ...base, dataSource: autoDs.ds as any });
      expect(auto.compacted).toBe(true);
      expect(auto.shadowedCount).toBeGreaterThan(0);

      const overflowDs = createDataSource();
      const overflow = await engine.execute('s1', {
        ...base,
        force: true,
        trigger: 'overflow',
        dataSource: overflowDs.ds as any,
      });
      expect(overflow.compacted).toBe(true);
      expect(history.length - (overflow.shadowedCount ?? 0)).toBeLessThanOrEqual(
        MIN_RETAINED_MESSAGES,
      );
    });
  });

  describe('一级裁剪已拆分（引擎不再做 prune）', () => {
    it('超长工具结果不再触发任何 message/prune 写入（含 force 路径）', async () => {
      const { ds, pruned } = createDataSource();
      const engine = createEngine();
      const longMessages = makeToolMessages(4, 5000);
      // 自动路径：无 provider → no-summary-provider 跳过（旧行为会降级为纯裁剪）
      await engine.execute('s1', {
        messages: longMessages,
        contextWindow: 10,
        summaryMode: SummaryMode.FAST,
        dataSource: ds as any,
      });
      // force + provider：二级摘要路径
      await engine.execute('s1', {
        messages: longMessages,
        contextWindow: 10,
        force: true,
        summaryProvider: { generate: async () => ({ summary: 's' }) },
        dataSource: ds as any,
      });
      expect(pruned).toHaveLength(0);
      // 引擎不改写输入消息（微压缩由 MicrocompactService 独立执行）
      const firstTr = longMessages[0].content[0] as Extract<ContentBlock, { type: 'tool-result' }>;
      expect(firstTr.content.length).toBe(5000);
    });
  });

  describe('二级摘要（compact）', () => {
    it('调用 summaryProvider 并写入 appendCompact（含实际 summaryMode + 区间）', async () => {
      const { ds, compacted } = createDataSource();
      const engine = createEngine();
      const provider = { generate: jest.fn(async () => ({ summary: '检查点摘要内容' })) };
      // window=8 → targetTokens=4 → 保留预算仅覆盖 1 条尾部消息，其余遮蔽
      const result = await engine.execute('s1', {
        messages,
        contextWindow: 8,
        summaryProvider: provider,
        summaryMode: SummaryMode.MEMORY_SYNC,
        dataSource: ds as any,
      });
      expect(result.compacted).toBe(true);
      expect(result.shadowedCount).toBeGreaterThan(0);
      expect(result.shadowedEndId).toBeDefined();
      expect(provider.generate).toHaveBeenCalled();
      expect(compacted.length).toBe(1);
      expect(compacted[0].mode).toBe('memory_sync');
      expect(compacted[0].summary).toBe('检查点摘要内容');
      // v1.4：遮蔽写为区间 + 条数（不再离散 id 清单）
      expect(compacted[0].shadowedCount).toBeGreaterThan(0);

      // SummaryInput：遮蔽区（shadowed）传给 provider；区间由引擎持有（写 appendCompact 用）
      const genInput = (provider.generate as jest.Mock).mock.calls[0][0];
      expect(genInput.shadowed[0].id).toBe('m0');
    });

    it('onBeforeCompaction 仅在确认需二级压缩后触发', async () => {
      const { ds } = createDataSource();
      const engine = createEngine();
      const onBefore = jest.fn(async () => {});
      await engine.execute('s1', {
        messages,
        contextWindow: 8,
        summaryProvider: { generate: async () => ({ summary: 'sum' }) },
        summaryMode: SummaryMode.MEMORY_SYNC,
        onBeforeCompaction: onBefore,
        dataSource: ds as any,
      });
      expect(onBefore).toHaveBeenCalledTimes(1);
    });

    it('用户中止：入口即取消，不写任何 prune/compaction', async () => {
      const { ds, compacted, pruned } = createDataSource();
      const engine = createEngine();
      const controller = new AbortController();
      controller.abort();
      await expect(
        engine.execute('s1', {
          messages,
          contextWindow: 8,
          summaryProvider: { generate: async () => ({ summary: 'sum' }) },
          summaryMode: SummaryMode.MEMORY_SYNC,
          abortSignal: controller.signal,
          dataSource: ds as any,
        }),
      ).rejects.toThrow(CompactionCancelledError);
      expect(compacted.length).toBe(0);
      expect(pruned.length).toBe(0);
    });

    it('用户中止：onBeforeCompaction 期间取消 → 摘要前退出，不提交 appendCompact', async () => {
      const { ds, compacted, pruned } = createDataSource();
      const engine = createEngine();
      const controller = new AbortController();
      const provider = { generate: jest.fn(async () => ({ summary: 'sum' })) };
      await expect(
        engine.execute('s1', {
          messages,
          contextWindow: 8,
          summaryProvider: provider,
          summaryMode: SummaryMode.MEMORY_SYNC,
          abortSignal: controller.signal,
          onBeforeCompaction: async () => {
            // 模拟影子轮期间用户点击停止（fail-open 钩子吞掉中止）
            controller.abort();
          },
          dataSource: ds as any,
        }),
      ).rejects.toThrow(CompactionCancelledError);
      expect(provider.generate).not.toHaveBeenCalled();
      expect(compacted.length).toBe(0);
      expect(pruned.length).toBe(0);
    });

    it('无 summaryProvider 且非 DISABLED 时不触发 onBeforeCompaction（无摘要能力 → 不压缩）', async () => {
      const { ds } = createDataSource();
      const engine = createEngine();
      const onBefore = jest.fn(async () => {});
      const result = await engine.execute('s1', {
        messages,
        contextWindow: 10,
        summaryMode: SummaryMode.FAST, // 无 provider → 不生成摘要
        onBeforeCompaction: onBefore,
        dataSource: ds as any,
      });
      expect(result.compacted).toBe(false);
      expect(result.skipReason).toBe('no-summary-provider');
      expect(onBefore).not.toHaveBeenCalled();
    });

    it('DISABLED 模式：不生成摘要，直接遮蔽并写空摘要 compaction', async () => {
      const { ds, compacted } = createDataSource();
      const engine = createEngine();
      const result = await engine.execute('s1', {
        messages,
        contextWindow: 8,
        summaryMode: SummaryMode.DISABLED,
        dataSource: ds as any,
      });
      expect(result.compacted).toBe(true);
      expect(result.shadowedCount).toBeGreaterThan(0);
      expect(compacted.length).toBe(1);
      expect(compacted[0].summary).toBe('');
      expect(compacted[0].mode).toBe('disabled');
    });

    it('收敛校验：摘要不小于被遮蔽内容时重试', async () => {
      const { ds } = createDataSource();
      const engine = createEngine();
      // 第一次返回超长摘要（> 被遮蔽内容），第二次返回短摘要
      const provider = {
        generate: jest
          .fn()
          .mockResolvedValueOnce({ summary: 'y'.repeat(5000) })
          .mockResolvedValueOnce({ summary: '短摘要' }),
      };
      await engine.execute('s1', {
        messages,
        contextWindow: 8,
        summaryProvider: provider,
        compactionRetries: 2,
        dataSource: ds as any,
      });
      expect(provider.generate).toHaveBeenCalledTimes(2);
    });

    it('摘要输入为原消息（前缀命中）：引擎不产生任何 prune 写入', async () => {
      // 4 条头部超长 tool（5000 字符 > 1000）+ 4 条普通消息；window=4000 → 压缩触发。
      // 一级微压缩已拆分独立执行：二级路径不裁剪任何消息（遮蔽区整段由摘要替换）。
      const toolMsgs: Message[] = Array.from({ length: 4 }, (_, i) => ({
        id: `t${i}_t`,
        role: 'tool' as const,
        kind: 'model' as const,
        source: { kind: 'tool' as const, toolCallId: `call_${i}` },
        metadata: {},
        content: [{
          type: 'tool-result' as const,
          toolCallId: `call_${i}`,
          name: 'shell',
          content: 'x'.repeat(5000),
        }],
      }));
      const msgs = [...toolMsgs, ...makeMessages(4)];
      const { ds, pruned, compacted } = createDataSource();
      const engine = createEngine();
      const provider = { generate: jest.fn(async () => ({ summary: 's' })) };
      await engine.execute('s1', {
        messages: msgs,
        contextWindow: 4000,
        summaryProvider: provider,
        dataSource: ds as any,
      });
      expect(provider.generate).toHaveBeenCalled(); // 二级触发
      expect(compacted.length).toBe(1);
      // 引擎不做一级裁剪（微压缩独立）
      expect(pruned.length).toBe(0);
      // 摘要输入 = 原消息（t0 为 5000 字符原文）→ 与上次主请求一致 → 前缀命中
      const genInput = (provider.generate as jest.Mock).mock.calls[0][0];
      const toolInSummary = genInput.shadowed.find((m: any) => m.id === 't0_t');
      expect(toolInSummary).toBeDefined();
      const tr = toolInSummary.content.find((b: any) => b.type === 'tool-result');
      expect(tr.content.length).toBe(5000);
      expect(tr.content).not.toContain('[omitted');
    });

    it('/compact 附加指令透传给摘要 provider（只进提示词，不改消息）', async () => {
      const msgs = makeMessages(4);
      const { ds } = createDataSource();
      const engine = createEngine();
      const provider = { generate: jest.fn(async () => ({ summary: 's' })) };

      await engine.execute('s1', {
        messages: msgs,
        contextWindow: 100,
        force: true,
        instructions: '保留关键决策',
        summaryProvider: provider,
        dataSource: ds as any,
      });

      expect(provider.generate).toHaveBeenCalledWith(
        expect.objectContaining({ instructions: '保留关键决策' }),
      );
      const genInput = (provider.generate as jest.Mock).mock.calls[0][0];
      // 附加指令不写入任何用户消息（只在摘要请求的临时提示词里）
      expect(JSON.stringify(genInput.allMessages)).not.toContain('保留关键决策');
    });
  });
});


describe('toolPairingBalancedBefore（消息级）', () => {
  function assistantWithToolCall(id: string): Message {
    return {
      id,
      role: 'assistant',
      kind: 'model',
      source: { kind: 'model', provider: 'test', model: 'm' },
      metadata: {},
      content: [
        {
          type: 'tool-call',
          toolCallId: `call_${id}`,
          name: 'shell',
          arguments: '{}',
        },
      ],
    };
  }
  function toolResult(id: string, callId: string): Message {
    return {
      id,
      role: 'tool',
      kind: 'model',
      source: { kind: 'tool', toolCallId: callId },
      metadata: {},
      content: [
        {
          type: 'tool-result',
          toolCallId: callId,
          name: 'shell',
          content: 'result',
        },
      ],
    };
  }

  it('未配对的 tool-call 消息不被单独遮蔽（切点前移，配对整体保留）', () => {
    // [tool-call(未配对), user, user]：边界 1 只遮蔽 tool-call → 前移到 0
    const msgs = [
      assistantWithToolCall('call'),
      makeMessages(1)[0],
      makeMessages(1)[0],
    ];
    expect(toolPairingBalancedBefore(msgs, 1)).toBe(0);
  });

  it('tool-call + tool-result 配对完整（都在遮蔽区）时不前移', () => {
    // [call, result, user]：边界 3 遮蔽 call+result（配对完整）→ 保持 3
    const msgs = [
      assistantWithToolCall('call'),
      toolResult('result', 'call_call'),
      makeMessages(1)[0],
    ];
    expect(toolPairingBalancedBefore(msgs, 3)).toBe(3);
  });

  it('切点前是普通消息不影响边界', () => {
    const msgs = makeMessages(3);
    expect(toolPairingBalancedBefore(msgs, 1)).toBe(1);
  });
});

describe('enforceSummaryInputBudget（预算校正后必须重做配对平衡）', () => {
  /** [user, assistant(tool-call), tool-result, user, assistant]：切点落在 call 与 result 之间即非法 */
  function makePairingSensitiveMessages(): Message[] {
    return [
      ...makeMessages(1), // m0 user
      {
        id: 'a1',
        role: 'assistant',
        kind: 'model',
        source: { kind: 'model', provider: 'test', model: 'm' },
        metadata: {},
        content: [
          { type: 'tool-call', toolCallId: 'call_1', name: 'shell', arguments: '{}' },
        ],
      },
      {
        id: 't1',
        role: 'tool',
        kind: 'model',
        source: { kind: 'tool', toolCallId: 'call_1' },
        metadata: {},
        content: [
          { type: 'tool-result', toolCallId: 'call_1', name: 'shell', content: 'result' },
        ],
      },
      ...makeMessages(1), // m3 user
      {
        id: 'a2',
        role: 'assistant',
        kind: 'model',
        source: { kind: 'model', provider: 'test', model: 'm' },
        metadata: {},
        content: [{ type: 'text', text: 'answer' }],
      },
    ];
  }

  /** 预算把边界从 3 左移到 2（正好停在 call 与 result 之间）→ 必须再左移到 1 */
  function budgetInput(messages: Message[], maxRetain: number) {
    return {
      sessionId: 's1',
      modelName: 'm',
      messages,
      perMessageTokens: messages.map(() => 10),
      boundary: 3,
      budget: 25,
      staticTokens: 0,
      maxRetain,
    };
  }

  it('左移后的边界若切断配对 → 继续前移到配对之外（摘要输入不以未配对 tool_calls 结尾）', async () => {
    const engine = createEngine();
    const messages = makePairingSensitiveMessages();
    const boundary = await (engine as any).enforceSummaryInputBudget(
      budgetInput(messages, 10_000),
    );

    // 预算校正会把边界移到 2（遮蔽 20 tokens ≤ 25）；但 messages[1] 是未配对 tool-call
    // 消息 → 平衡再前移到 1，摘要输入 = [m0]，不再以 tool_calls 结尾
    expect(boundary).toBe(1);
    expect(toolPairingBalancedBefore(messages, 2)).toBe(1);
    expect(messages[boundary - 1].content.some((b) => b.type === 'tool-call')).toBe(false);
  });

  it('平衡后保留区越过 maxRetain → 返回 null（走既有不可行分支，不发注定失败的请求）', async () => {
    const engine = createEngine();
    const messages = makePairingSensitiveMessages();
    // 边界 1 → 保留 messages[1..4] = 40 tokens > 上限 35
    const boundary = await (engine as any).enforceSummaryInputBudget(
      budgetInput(messages, 35),
    );
    expect(boundary).toBeNull();
  });
});

describe('LLMSummaryProvider', () => {
  /** 构造流式 mock：text_delta + finish（对齐 BlockAssembler 输入） */
  function streamMock(text: string): AsyncGenerator<any> {
    return (async function* () {
      yield { type: 'block_start', blockType: 'text', contentId: 'b1' };
      yield { type: 'text_delta', text };
      yield { type: 'block_end', blockType: 'text', block: { type: 'text', text } };
      yield { type: 'usage', usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } };
      yield { type: 'finish', finishReason: 'stop' };
    })();
  }

  /** 复现实测：有 usage/finish=length，但没有 text 块 → 输出预算打满 */
  function emptyStreamMock(): AsyncGenerator<any> {
    return (async function* () {
      yield { type: 'usage', usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } };
      yield { type: 'finish', finishReason: 'length' };
    })();
  }

  /** 有 usage、无正文、finish=stop：上游给了 token 但没有正文（持久类） */
  function noTextStreamMock(completionTokens: number): AsyncGenerator<any> {
    return (async function* () {
      yield {
        type: 'usage',
        usage: { promptTokens: 10, completionTokens, totalTokens: 10 + completionTokens },
      };
      yield { type: 'finish', finishReason: 'stop' };
    })();
  }

  /** 无 usage、无正文、finish=stop：上游什么都没给（瞬时类） */
  function silentEmptyStreamMock(): AsyncGenerator<any> {
    return (async function* () {
      yield { type: 'finish', finishReason: 'stop' };
    })();
  }

  /** 有正文但 finish=length：半截检查点，必须判死 */
  function truncatedTextStreamMock(text: string): AsyncGenerator<any> {
    return (async function* () {
      yield { type: 'block_start', blockType: 'text', contentId: 'b1' };
      yield { type: 'text_delta', text };
      yield { type: 'block_end', blockType: 'text', block: { type: 'text', text } };
      yield { type: 'usage', usage: { promptTokens: 10, completionTokens: 2000, totalTokens: 2010 } };
      yield { type: 'finish', finishReason: 'length' };
    })();
  }

  it('回退模式（无 prefix）：提取旧检查点 + 单条指令消息', async () => {
    const { LLMSummaryProvider } = await import('../../src/modules/chat/compaction/llm-summary.provider');
    const llmService = {
      completions: jest.fn(async () => streamMock('new checkpoint')),
    } as any;
    const provider = new LLMSummaryProvider(llmService, {
      modelName: 'gpt-4o',
      provider: { id: 'test', type: 'openai', protocol: 'openai' },
    });
    const oldCheckpoint: Message = {
      id: 'evt_1',
      role: 'user',
      kind: 'model',
      source: { kind: 'plugin', plugin: 'compact' },
      metadata: { compactInfo: { summary: '旧检查点' } },
      content: [],
    };
    const msg = makeMessages(1)[0];
    const result = await provider.generate({
      allMessages: [oldCheckpoint],
      shadowed: [msg],
    });
    expect(result.summary).toBe('new checkpoint');
    expect(result.usage?.totalTokens).toBe(15);
    const call = llmService.completions.mock.calls[0][0];
    expect(call.stream).toBe(true);
    // 手工组装分支同样不指定思考档位（不携带 reasoning 字段）
    expect(call.thinkingEffort).toBeUndefined();
    const prompt = call.messages[0].content[0].text as string;
    expect(prompt).toContain('旧检查点');
    expect(prompt).toContain('<compacted-summary>');
    expect(prompt).toContain('Conversation to compress');
  });

  it('/compact 附加指令：拼进提示词 Additional Instructions（不改变消息历史）', async () => {
    const { LLMSummaryProvider } = await import('../../src/modules/chat/compaction/llm-summary.provider');
    const llmService = {
      completions: jest.fn(async () => streamMock('summary')),
    } as any;
    const provider = new LLMSummaryProvider(llmService, {
      modelName: 'gpt-4o',
      provider: { id: 'test', type: 'openai', protocol: 'openai' },
    });
    await provider.generate({
      allMessages: [],
      shadowed: [makeMessages(1)[0]],
      instructions: '保留关键决策与文件路径',
    });
    const call = llmService.completions.mock.calls[0][0];
    const prompt = call.messages[0].content[0].text as string;
    expect(prompt).toContain('Additional Instructions:');
    expect(prompt).toContain('保留关键决策与文件路径');
  });

  it('KV 前缀模式：system 走 envelope 独立字段 + 遮蔽区（引擎传入的请求消息）+ 指令，携带 tools', async () => {
    const { LLMSummaryProvider } = await import('../../src/modules/chat/compaction/llm-summary.provider');
    const llmService = {
      completions: jest.fn(async () => streamMock('summary')),
    } as any;
    const shadowedMsg: Message = {
      id: 'm0',
      role: 'user',
      kind: 'user',
      source: { kind: 'user' },
      metadata: {},
      content: [{ type: 'text', text: 'history user msg' }],
    };
    const provider = new LLMSummaryProvider(llmService, {
      modelName: 'gpt-4o',
      provider: { id: 'test', type: 'openai', protocol: 'openai' },
    }, {
      prefix: { system: 'system prompt', tools: [{ name: 'shell', description: 'run', parameters: {} }] as any },
    });
    await provider.generate({
      allMessages: [],
      shadowed: [shadowedMsg],
    });
    const call = llmService.completions.mock.calls[0][0];
    // system 走 envelope 独立字段（摘要输入形状），消息序列 = 遮蔽区 + 指令
    expect(call.system).toBe('system prompt');
    expect(call.messages.length).toBe(2);
    expect(call.messages[0].id).toBe('m0');
    expect(call.messages[1].role).toBe('user');
    expect(call.messages[1].content[0].text).toContain('Compression checkpoint:');
    expect(call.messages[1].content[0].text).toContain('<system_reminder>');
    expect(call.messages[1].content[0].text).toContain('Do NOT call any tool');
    // tools 与主请求一致
    expect(call.tools).toHaveLength(1);
    expect(call.tools[0].name).toBe('shell');
  });

  it('空区域占位：遮蔽区为空时使用占位消息', async () => {
    const { LLMSummaryProvider } = await import('../../src/modules/chat/compaction/llm-summary.provider');
    const llmService = { completions: jest.fn(async () => streamMock('x')) } as any;
    const provider = new LLMSummaryProvider(llmService, {
      modelName: 'gpt-4o',
    provider: { id: 'test', type: 'openai', protocol: 'openai' },
  }, {
    prefix: { system: 'sys' },
  });
  await provider.generate({ allMessages: [], shadowed: [] });
  const call = llmService.completions.mock.calls[0][0];
  expect(call.messages.length).toBe(2); // 占位 + 指令
  expect(call.system).toBe('sys'); // envelope：system 独立字段
  expect(call.messages[0].content[0].text).toContain('empty');
});

it('buildParams 复用：摘要请求参数与主请求同源，system/tools/maxTokens 被 override', async () => {
  const { LLMSummaryProvider } = await import('../../src/modules/chat/compaction/llm-summary.provider');
  const llmService = { completions: jest.fn(async () => streamMock('x')) } as any;
  const buildParams = jest.fn((messages: any[]) => ({
    model: 'main-model',
    system: 'ORIGINAL-SYSTEM', // 将被 prefix.system 覆盖
    messages,
    tools: [{ name: 'orig' }] as any,
    thinkingEffort: 'high', // 与主请求一致的思考模式（前缀缓存关键）
    temperature: 0.7,
    stream: true,
    purpose: 'compaction',
  }));
  const shadowedMsg: Message = {
    id: 'm0',
    role: 'user',
    kind: 'user',
    source: { kind: 'user' },
    metadata: {},
    content: [{ type: 'text', text: 'history' }],
  };
  const provider = new LLMSummaryProvider(llmService, {
    modelName: 'gpt-4o',
    provider: { id: 'test', type: 'openai', protocol: 'openai' },
  }, {
    prefix: { system: 'sys', tools: [{ name: 'shell', description: 'run', parameters: {} }] as any },
    buildParams,
  });
  await provider.generate({ allMessages: [], shadowed: [shadowedMsg] });
  const call = llmService.completions.mock.calls[0][0];
  expect(buildParams).toHaveBeenCalledTimes(1);
  // 主请求同源参数保留（thinkingEffort 等——前缀缓存一致性的关键）
  expect(call.thinkingEffort).toBe('high');
  expect(call.temperature).toBe(0.7);
  expect(call.model).toBe('main-model');
  // 前缀一致 override：system/tools 用主请求值；maxTokens 摘要上限
  expect(call.system).toBe('sys');
  expect(call.tools).toHaveLength(1);
  expect(call.tools[0].name).toBe('shell');
  expect(call.maxTokens).toBe(32_768);
});

  it('序列化分支：即使注入 buildParams 也不携带主请求 system/tools，也不继承思考档位', async () => {
    const { LLMSummaryProvider } = await import('../../src/modules/chat/compaction/llm-summary.provider');
    const llmService = { completions: jest.fn(async () => streamMock('x')) } as any;
    const buildParams = jest.fn((messages: any[]) => ({
      model: 'main-model',
      system: 'MAIN-SYSTEM',
      messages,
      tools: [{ name: 'main-tool' }] as any,
      thinkingEffort: 'high',
      temperature: 0.7,
      stream: true,
      purpose: 'compaction',
    }));
    const shadowedMsg: Message = {
      id: 'm0',
      role: 'user',
      kind: 'user',
      source: { kind: 'user' },
      metadata: {},
      content: [{ type: 'text', text: 'history' }],
    };
    // 无 prefix → 序列化分支（模型刚切换/首步：没有可命中的主请求前缀）
    const provider = new LLMSummaryProvider(llmService, {
      modelName: 'gpt-4o',
      provider: { id: 'test', type: 'openai', protocol: 'openai' },
      thinkingEfforts: ['low', 'high'],
    }, {
      buildParams,
    });
    await provider.generate({ allMessages: [], shadowed: [shadowedMsg] });
    const call = llmService.completions.mock.calls[0][0];
    // 无 overrideModel：仍使用会话模型（摘要模型回退会话模型），但清掉主请求前缀
    expect(call.model).toBe('main-model');
    expect(call.system).toBeUndefined();
    expect(call.tools).toBeUndefined();
    // 不继承主请求档位、也不强制关闭：请求不带 reasoning 字段，由模型自身默认决定
    expect(call.thinkingEffort).toBeUndefined();
    expect(call.messages).toHaveLength(1);
  });

  it('专用压缩模型：overrideModel 用摘要模型覆盖 model/provider/能力/温度', async () => {
    const { LLMSummaryProvider } = await import('../../src/modules/chat/compaction/llm-summary.provider');
    const llmService = { completions: jest.fn(async () => streamMock('x')) } as any;
    const buildParams = jest.fn((messages: any[]) => ({
      model: 'main-model',
      system: 'MAIN-SYSTEM',
      messages,
      tools: [{ name: 'main-tool' }] as any,
      thinkingEffort: 'high',
      temperature: 0.7,
      modelCapabilities: { supportsImageInput: true },
      stream: true,
      purpose: 'compaction',
    }));
    const shadowedMsg: Message = {
      id: 'm0',
      role: 'user',
      kind: 'user',
      source: { kind: 'user' },
      metadata: {},
      content: [{ type: 'text', text: 'history' }],
    };
    const provider = new LLMSummaryProvider(llmService, {
      modelName: 'summary-model',
      provider: { id: 'summary-provider', type: 'openai', protocol: 'openai' },
      config: { inputCapabilities: ['text'], temperature: 0.2 },
      thinkingEfforts: [],
    }, {
      buildParams,
      overrideModel: true,
    });
    await provider.generate({ allMessages: [], shadowed: [shadowedMsg] });
    const call = llmService.completions.mock.calls[0][0];
    expect(call.model).toBe('summary-model');
    expect(call.providerConfig.id).toBe('summary-provider');
    expect(call.modelCapabilities).toEqual({
      supportsImageInput: false,
      supportsVideoInput: false,
      supportsAudioInput: false,
      supportsPdfInput: false,
    });
    expect(call.thinkingEffort).toBeUndefined();
    expect(call.temperature).toBe(0.2);
  });

  it('截断（finish=length）→ SUMMARY_MAX_TOKENS，且不重试', async () => {
    const { LLMSummaryProvider } = await import('../../src/modules/chat/compaction/llm-summary.provider');
    const llmService = {
      completions: jest.fn(async () => emptyStreamMock()),
    } as any;
    const provider = new LLMSummaryProvider(llmService, {
      modelName: 'gpt-4o',
      provider: { id: 'test', type: 'openai', protocol: 'openai' },
    });
    await expect(
      provider.generate({ allMessages: [], shadowed: [makeMessages(1)[0]] }),
    ).rejects.toMatchObject({ code: 'SUMMARY_MAX_TOKENS' });
    expect(llmService.completions).toHaveBeenCalledTimes(1);
  });

  it('截断（completionTokens 打满上限且 finish=stop）→ SUMMARY_MAX_TOKENS，不重试', async () => {
    const { LLMSummaryProvider } = await import('../../src/modules/chat/compaction/llm-summary.provider');
    const llmService = { completions: jest.fn(async () => noTextStreamMock(8_192)) } as any;
    const provider = new LLMSummaryProvider(
      llmService,
      { modelName: 'gpt-4o', provider: { id: 'test', type: 'openai', protocol: 'openai' } },
      { maxSummaryTokens: 8_192 },
    );
    await expect(
      provider.generate({ allMessages: [], shadowed: [makeMessages(1)[0]] }),
    ).rejects.toMatchObject({ code: 'SUMMARY_MAX_TOKENS' });
    expect(llmService.completions).toHaveBeenCalledTimes(1);
  });

  it('有正文但 finish=length（半截检查点）→ 仍判 SUMMARY_MAX_TOKENS，不落库', async () => {
    const { LLMSummaryProvider } = await import('../../src/modules/chat/compaction/llm-summary.provider');
    const llmService = {
      completions: jest.fn(async () => truncatedTextStreamMock('## Primary Request and Intent\n- 半截')),
    } as any;
    const provider = new LLMSummaryProvider(llmService, {
      modelName: 'gpt-4o',
      provider: { id: 'test', type: 'openai', protocol: 'openai' },
    });
    await expect(
      provider.generate({ allMessages: [], shadowed: [makeMessages(1)[0]] }),
    ).rejects.toMatchObject({ code: 'SUMMARY_MAX_TOKENS' });
    expect(llmService.completions).toHaveBeenCalledTimes(1);
  });

  it('上游空响应（无 usage）→ 退避重试一次后成功', async () => {
    const { LLMSummaryProvider } = await import('../../src/modules/chat/compaction/llm-summary.provider');
    // 退避用真实 timer 会拖慢用例；只验证「会重试」，等待本身由 retrySleep 单测覆盖
    const retryUtil = await import('../../src/modules/llm-core/utils/retry-on-error.util');
    const sleepSpy = jest.spyOn(retryUtil, 'retrySleep').mockResolvedValue();
    const llmService = {
      completions: jest
        .fn()
        .mockResolvedValueOnce(silentEmptyStreamMock())
        .mockResolvedValueOnce(streamMock('retry ok')),
    } as any;
    const provider = new LLMSummaryProvider(llmService, {
      modelName: 'gpt-4o',
      provider: { id: 'test', type: 'openai', protocol: 'openai' },
    });
    const result = await provider.generate({
      allMessages: [],
      shadowed: [makeMessages(1)[0]],
    });
    expect(result.summary).toBe('retry ok');
    expect(llmService.completions).toHaveBeenCalledTimes(2);
    expect(sleepSpy).toHaveBeenCalledTimes(1);
    sleepSpy.mockRestore();
  });

  it('连续两次上游空响应 → SUMMARY_UPSTREAM_EMPTY（共 2 次调用）', async () => {
    const { LLMSummaryProvider } = await import('../../src/modules/chat/compaction/llm-summary.provider');
    const llmService = {
      completions: jest
        .fn()
        .mockResolvedValueOnce(silentEmptyStreamMock())
        .mockResolvedValueOnce(silentEmptyStreamMock()),
    } as any;
    const provider = new LLMSummaryProvider(llmService, {
      modelName: 'gpt-4o',
      provider: { id: 'test', type: 'openai', protocol: 'openai' },
    });
    await expect(
      provider.generate({ allMessages: [], shadowed: [makeMessages(1)[0]] }),
    ).rejects.toMatchObject({ code: 'SUMMARY_UPSTREAM_EMPTY' });
    expect(llmService.completions).toHaveBeenCalledTimes(2);
  });

  it('只有思考没有正文（有 usage 未打满）→ SUMMARY_EMPTY，不重试', async () => {
    const { LLMSummaryProvider } = await import('../../src/modules/chat/compaction/llm-summary.provider');
    const llmService = { completions: jest.fn(async () => noTextStreamMock(300)) } as any;
    const provider = new LLMSummaryProvider(llmService, {
      modelName: 'gpt-4o',
      provider: { id: 'test', type: 'openai', protocol: 'openai' },
    });
    await expect(
      provider.generate({ allMessages: [], shadowed: [makeMessages(1)[0]] }),
    ).rejects.toMatchObject({ code: 'SUMMARY_EMPTY' });
    expect(llmService.completions).toHaveBeenCalledTimes(1);
  });

  it('可重试传输错误（429）→ 退避重试后成功', async () => {
    const { LLMSummaryProvider } = await import('../../src/modules/chat/compaction/llm-summary.provider');
    const { UpstreamRateLimitError } = await import('../../src/modules/llm-core/utils/upstream-errors');
    const retryUtil = await import('../../src/modules/llm-core/utils/retry-on-error.util');
    const sleepSpy = jest.spyOn(retryUtil, 'retrySleep').mockResolvedValue();
    const llmService = {
      completions: jest
        .fn()
        .mockRejectedValueOnce(new UpstreamRateLimitError('429 rate limited'))
        .mockResolvedValueOnce(streamMock('after retry')),
    } as any;
    const provider = new LLMSummaryProvider(llmService, {
      modelName: 'gpt-4o',
      provider: { id: 'test', type: 'openai', protocol: 'openai' },
    });
    const result = await provider.generate({
      allMessages: [],
      shadowed: [makeMessages(1)[0]],
    });
    expect(result.summary).toBe('after retry');
    expect(llmService.completions).toHaveBeenCalledTimes(2);
    expect(sleepSpy).toHaveBeenCalledTimes(1);
    sleepSpy.mockRestore();
  });

  it('上下文超窗错误不重试（交给引擎收紧预算重发）', async () => {
    const { LLMSummaryProvider } = await import('../../src/modules/chat/compaction/llm-summary.provider');
    const { UpstreamRequestError } = await import('../../src/modules/llm-core/utils/upstream-errors');
    const error = new UpstreamRequestError(
      '400 Input exceeds the context limit (1048568 tokens). Please shorten the input.',
      undefined,
      400,
    );
    const llmService = { completions: jest.fn(async () => Promise.reject(error)) } as any;
    const provider = new LLMSummaryProvider(llmService, {
      modelName: 'gpt-4o',
      provider: { id: 'test', type: 'openai', protocol: 'openai' },
    });
    await expect(
      provider.generate({ allMessages: [], shadowed: [makeMessages(1)[0]] }),
    ).rejects.toBe(error);
    expect(llmService.completions).toHaveBeenCalledTimes(1);
  });
});

describe('TokenMeterService', () => {
  it('无缓存：同一内容重复估算每次都重新计数', async () => {
    const { TokenMeterService } = await import('../../src/modules/chat/token-meter.service');
    let countCalls = 0;
    const tokenizer = {
      countTextTokens: jest.fn(async () => {
        countCalls++;
        return 5;
      }),
    } as any;
    const meter = new TokenMeterService(tokenizer);
    const msg: Message = {
      id: 'm1',
      role: 'user',
      kind: 'user',
      source: { kind: 'user' },
      metadata: {},
      content: [{ type: 'text', text: 'hello world' }],
    };
    const first = await meter.estimateMessages('s1', 'gpt-4o', [msg]);
    const second = await meter.estimateMessages('s1', 'gpt-4o', [msg]);
    expect(first).toBe(5);
    expect(second).toBe(5);
    // 无缓存契约：估算结果一致，但底层各计数一次（不缓存即不必失效）
    expect(countCalls).toBe(2);
  });

  it('就地改写块内容后重算立即反映新值（contentId 不变也不返回旧值）', async () => {
    const { TokenMeterService } = await import('../../src/modules/chat/token-meter.service');
    // 回归：按 contentId 缓存时期，改写内容而 contentId 不变会返回过期估算，
    // 曾导致一级裁剪后的重测读到裁剪前的 token 数，进而级联触发本不必要的二级摘要。
    const tokenizer = {
      countTextTokens: jest.fn(async (_model: string, text: string) =>
        Math.ceil(text.length / 4)),
    } as any;
    const meter = new TokenMeterService(tokenizer);
    const msg: Message = {
      id: 'm1',
      role: 'tool',
      kind: 'model',
      source: { kind: 'tool', toolCallId: 'tc1' },
      metadata: {},
      content: [{ type: 'tool-result', toolCallId: 'tc1', name: 'shell', content: 'x'.repeat(400) }],
    };
    const before = await meter.estimateMessages('s1', 'gpt-4o', [msg]);
    // 模拟一级裁剪：就地改写内容，contentId 保持 m1 不变
    (msg.content[0] as any).content = 'x'.repeat(100);
    const after = await meter.estimateMessages('s1', 'gpt-4o', [msg]);
    expect(before).toBe(100);
    expect(after).toBe(25);
  });

  it('estimateTurns 过滤不可见/隐藏回合', async () => {
    const { TokenMeterService } = await import('../../src/modules/chat/token-meter.service');
    const tokenizer = {
      countTextTokens: jest.fn(async () => 4),
    } as any;
    const meter = new TokenMeterService(tokenizer);
    const visible = makeTurn('t1');
    const hidden = { ...makeTurn('t2'), visible: false };
    const metaHidden = { ...makeTurn('t3'), metadata: { hidden: true } };
    const total = await meter.estimateTurns('s1', 'gpt-4o', [visible, hidden, metaHidden]);
    // 每个回合有 2 条消息（user+assistant），各 4 tokens → 可见回合 8
    expect(total).toBe(8);
  });
});

describe('CompressionEngine — 摘要输入硬预算与超窗恢复阶梯', () => {
  /** 构造 N 轮（user + assistant + 超长 tool-result），每轮 ≈ toolChars/4 token */
  function makeRounds(rounds: number, toolChars = 8000): Message[] {
    const out: Message[] = [];
    for (let i = 0; i < rounds; i++) {
      out.push({
        id: `r${i}_u`,
        role: 'user',
        kind: 'user',
        source: { kind: 'user' },
        metadata: {},
        content: [{ type: 'text', text: `ask ${i}` }],
      });
      out.push({
        id: `r${i}_a`,
        role: 'assistant',
        kind: 'model',
        source: { kind: 'model', provider: 't', model: 'm' },
        metadata: {},
        content: [{ type: 'text', text: `answer ${i}` }],
      });
      out.push({
        id: `r${i}_t`,
        role: 'tool',
        kind: 'model',
        source: { kind: 'tool', toolCallId: `c${i}` },
        metadata: {},
        content: [
          {
            type: 'tool-result',
            toolCallId: `c${i}`,
            name: 'shell',
            content: 'x'.repeat(toolChars),
          },
        ],
      });
    }
    return out;
  }

  /** 构造 N 轮纯文本（user 超长 + assistant 短）：不可剥离，只能力竭后按轮丢弃 */
  function makeTextRounds(rounds: number, userChars: number): Message[] {
    const out: Message[] = [];
    for (let i = 0; i < rounds; i++) {
      out.push({
        id: `tr${i}_u`,
        role: 'user',
        kind: 'user',
        source: { kind: 'user' },
        metadata: {},
        content: [{ type: 'text', text: `ask ${i} ` + 'x'.repeat(userChars) }],
      });
      out.push({
        id: `tr${i}_a`,
        role: 'assistant',
        kind: 'model',
        source: { kind: 'model', provider: 't', model: 'm' },
        metadata: {},
        content: [{ type: 'text', text: `answer ${i}` }],
      });
    }
    return out;
  }

  /** 构造 N 轮富内容（思考 + 图片 + 工具调用/结果）：用于验证极致剥离 */
  function makeRichRounds(rounds: number, toolChars = 8000): Message[] {
    const out: Message[] = [];
    for (let i = 0; i < rounds; i++) {
      out.push({
        id: `rr${i}_u`,
        role: 'user',
        kind: 'user',
        source: { kind: 'user' },
        metadata: {},
        content: [
          { type: 'text', text: `ask ${i}` },
          ...(i === 0
            ? [
                {
                  type: 'image' as const,
                  attachment: {
                    mediaType: 'image/png',
                    bytes: 1,
                    name: `image-${i}.png`,
                    url: `file:///image-${i}.png`,
                  },
                },
              ]
            : []),
        ],
      });
      out.push({
        id: `rr${i}_a`,
        role: 'assistant',
        kind: 'model',
        source: { kind: 'model', provider: 't', model: 'm' },
        metadata: {},
        content: [
          { type: 'text', text: `answer ${i}` },
          { type: 'reasoning', summary: 'r'.repeat(4000) },
          {
            type: 'tool-call',
            toolCallId: `rc${i}`,
            name: 'shell',
            arguments: '{"cmd":"echo hi"}',
          },
        ],
      });
      out.push({
        id: `rr${i}_t`,
        role: 'tool',
        kind: 'model',
        source: { kind: 'tool', toolCallId: `rc${i}` },
        metadata: {},
        content: [
          {
            type: 'tool-result',
            toolCallId: `rc${i}`,
            name: 'shell',
            content: 'x'.repeat(toolChars),
          },
        ],
      });
    }
    return out;
  }

  /** 模拟 provider：输入（遮蔽区 + 600 指令）超过 limit 时按网关文案报错 */
  function makeLimitedProvider(limit: number) {
    return {
      generate: jest.fn(async (input: { shadowed: Message[] }) => {
        const tokens = estimateTokensFor(input.shadowed);
        if (tokens + 600 > limit) {
          throw new Error(
            `400 Input exceeds the context limit (${limit} tokens). Please shorten the input.`,
          );
        }
        return { summary: 'S' };
      }),
    };
  }

  it('resolveSummaryInputBudgetTokens：窗口 − 摘要输出上限 − max(8K, 5%)；缺省窗口 128000', async () => {
    const { resolveSummaryInputBudgetTokens } = await import(
      '../../src/modules/chat/compaction/compression-engine'
    );
    // 默认摘要输出上限 32768：1M − 32768 − 50000；128K − 32768 − 8000
    expect(resolveSummaryInputBudgetTokens(1_000_000)).toBe(917_232);
    expect(resolveSummaryInputBudgetTokens(128_000)).toBe(87_232);
    expect(resolveSummaryInputBudgetTokens(undefined)).toBe(87_232);
    // 显式输出上限（模型 maxOutputTokens 较小时）：1M − 8192 − 50000
    expect(resolveSummaryInputBudgetTokens(1_000_000, 8_192)).toBe(941_808);
  });

  it('resolveSummaryMaxOutputTokens：默认 32K，按模型上限与 64K 天花板收敛', async () => {
    const { resolveSummaryMaxOutputTokens } = await import(
      '../../src/modules/chat/compaction/compression-engine'
    );
    expect(resolveSummaryMaxOutputTokens()).toBe(32_768);
    expect(resolveSummaryMaxOutputTokens(undefined, 8_192)).toBe(8_192);
    // 模型上限很大也不超过 64K 天花板；显式请求超天花板同样收敛
    expect(resolveSummaryMaxOutputTokens(undefined, 1_000_000)).toBe(32_768);
    expect(resolveSummaryMaxOutputTokens(100_000, 1_000_000)).toBe(65_536);
    expect(resolveSummaryMaxOutputTokens(12_000)).toBe(12_000);
    // 低于下限的显式请求抬到 4096
    expect(resolveSummaryMaxOutputTokens(2_000)).toBe(4_096);
    // 模型上限低于下限：以模型上限为准，不越界
    expect(resolveSummaryMaxOutputTokens(undefined, 2_048)).toBe(2_048);
  });

  it('预算下界：比率预算不足时抬高保留量，保证 遮蔽区+前缀+指令 ≤ 预算', async () => {
    const messages = makeRounds(20, 8000);
    const total = estimateTokensFor(messages);
    const budget = Math.floor(total * 0.75);
    const provider = { generate: jest.fn(async () => ({ summary: 'S' })) };
    const { ds, compacted } = createDataSource();
    const engine = createEngine();

    const result = await engine.execute('s1', {
      messages,
      contextWindow: 1_000_000,
      force: true, // 用例聚焦预算/边界数学，跳过触发阈值（fixture 总量远小于窗口）
      retainRatio: 0.1, // 比率预算远低于下限（旧口径会把遮蔽区撑到 90%）
      summaryInputBudgetTokens: budget,
      summaryProvider: provider,
      dataSource: ds as any,
    });

    // 诊断：临时用对象断言暴露实际返回值
    expect(result).toMatchObject({ compacted: true });
    const genInput = (provider.generate as jest.Mock).mock.calls[0][0];
    const shadowedTokens = estimateTokensFor(genInput.shadowed);
    expect(shadowedTokens + 600).toBeLessThanOrEqual(budget);
    expect(genInput.shadowed.length).toBeLessThan(messages.length);
    expect(compacted.length).toBe(1);
  });

  it('预算缺省：退化为纯比率口径（回归）', async () => {
    const messages = makeRounds(20, 8000);
    const total = estimateTokensFor(messages);
    const provider = { generate: jest.fn(async () => ({ summary: 'S' })) };
    const { ds } = createDataSource();
    const engine = createEngine();

    await engine.execute('s1', {
      messages,
      contextWindow: 1_000_000,
      force: true, // 用例聚焦预算/边界数学，跳过触发阈值（fixture 总量远小于窗口）
      retainRatio: 0.1, // 保留 10% → 遮蔽约 90%
      summaryProvider: provider,
      dataSource: ds as any,
    });

    const genInput = (provider.generate as jest.Mock).mock.calls[0][0];
    const shadowedTokens = estimateTokensFor(genInput.shadowed);
    expect(shadowedTokens / total).toBeGreaterThan(0.85);
  });

  it('serialized 摘要按拼接文本估算：原消息超预算但序列化后装得下 → 不降级', async () => {
    const messages = makeRichRounds(10, 8000);
    const provider = { generate: jest.fn(async () => ({ summary: 'S' })) };
    const { ds, compacted } = createDataSource();
    const engine = createEngine();

    const result = await engine.execute('s1', {
      messages,
      contextWindow: 1_000_000,
      force: true,
      retainRatio: 0.4,
      summaryInputBudgetTokens: 10_000,
      summaryInputFormat: 'serialized',
      summaryProvider: provider,
      dataSource: ds as any,
    });

    expect(result.compacted).toBe(true);
    expect(result.degraded).toBeUndefined();
    expect(provider.generate).toHaveBeenCalledTimes(1);
    const genInput = (provider.generate as jest.Mock).mock.calls[0][0];
    // 引擎没有剥离：思考/原始工具结果仍在（序列化与截断由 provider 负责）
    expect(
      genInput.shadowed.some((m: Message) =>
        m.content.some((b) => b.type === 'reasoning'),
      ),
    ).toBe(true);
    // 未发生按轮丢弃：记账条数 = 摘要输入条数
    expect(compacted[0].shadowedCount).toBe(genInput.shadowed.length);
  });

  it('serialized 摘要预算：原始视图超预算时仍保留 20% ratioBudget，不推到 maxRetain', async () => {
    const messages = makeRounds(20, 8000);
    const total = estimateTokensFor(messages);
    const budget = Math.floor(total / 2);
    const provider = { generate: jest.fn(async () => ({ summary: 'S' })) };
    const { ds, compacted } = createDataSource();
    const engine = createEngine();

    const result = await engine.execute('s1', {
      messages,
      contextWindow: 1_000_000,
      force: true,
      retainRatio: 0.2,
      summaryInputBudgetTokens: budget,
      summaryInputFormat: 'serialized',
      summaryProvider: provider,
      dataSource: ds as any,
    });

    expect(result.compacted).toBe(true);
    expect(result.degraded).toBeUndefined();
    const shadowedCount = compacted[0].shadowedCount;
    const retainedTokens = estimateTokensFor(messages.slice(shadowedCount));
    const ratioBudget = Math.floor(Math.min(1_000_000, total) * 0.2);
    // 旧口径 minRetain≈total-budget 会把保留量推到 maxRetain（约 50% 总量）；
    // serialized 下应按 ratioBudget 保留（允许消息粒度误差）。
    expect(retainedTokens).toBeGreaterThan(ratioBudget - 3000);
    expect(retainedTokens).toBeLessThanOrEqual(ratioBudget + 3000);
    expect(retainedTokens).toBeLessThan(Math.floor(total * 0.35));
  });

  it('serialized 遮蔽区仍超预算 → 收窄边界/降级后摘要输入不超过预算', async () => {
    const messages = makeRichRounds(10, 8000);
    const provider = { generate: jest.fn(async () => ({ summary: 'S' })) };
    const { ds } = createDataSource();
    const engine = createEngine();
    const budget = 4_000;

    const result = await engine.execute('s1', {
      messages,
      contextWindow: 1_000_000,
      force: true,
      retainRatio: 0.2,
      summaryInputBudgetTokens: budget,
      summaryInputFormat: 'serialized',
      summaryProvider: provider,
      dataSource: ds as any,
    });

    expect(result.compacted).toBe(true);
    const genInput = (provider.generate as jest.Mock).mock.calls[0][0];
    const { serializeSummaryMessages } = require(
      '../../src/modules/chat/compaction/summary-serializer',
    );
    const serializedTokens = Math.ceil(
      serializeSummaryMessages(genInput.shadowed).length / 4,
    );
    expect(serializedTokens + 600).toBeLessThanOrEqual(budget);
  });

  it('预算不可行 → 极致剥离工具结果/思考/图片后成功（不再直接抛错）', async () => {
    const messages = makeRichRounds(10, 8000);
    const provider = { generate: jest.fn(async () => ({ summary: 'S' })) };
    const { ds, compacted } = createDataSource();
    const engine = createEngine();

    const result = await engine.execute('s1', {
      messages,
      contextWindow: 1_000_000,
      force: true, // 用例聚焦预算/边界数学，跳过触发阈值（fixture 总量远小于窗口）
      retainRatio: 0.4,
      summaryInputBudgetTokens: 10_000,
      summaryProvider: provider,
      dataSource: ds as any,
    });

    expect(result.compacted).toBe(true);
    expect(result.degraded?.reason).toBe('budget-infeasible');
    expect(result.degraded?.strippedToolResults).toBeGreaterThan(0);
    expect(result.degraded?.strippedReasoning).toBeGreaterThan(0);
    expect(result.degraded?.strippedImages).toBeGreaterThan(0);
    expect(result.degraded?.truncatedRounds).toBe(0);

    const genInput = (provider.generate as jest.Mock).mock.calls[0][0];
    const stripped = genInput.shadowed as Message[];
    expect(estimateTokensFor(stripped) + 600).toBeLessThanOrEqual(10_000);
    // 工具结果：块保留、内容变占位（toolCallId 不变 → 配对不破坏）
    const toolResults = stripped.flatMap((m) =>
      m.content.filter((b) => b.type === 'tool-result'),
    );
    expect(toolResults.length).toBeGreaterThan(0);
    for (const block of toolResults) {
      expect(block.type === 'tool-result' && block.content.startsWith('[tool result omitted:')).toBe(true);
    }
    // 思考块删光；图片变占位文本；tool-call 保留
    expect(stripped.some((m) => m.content.some((b) => b.type === 'reasoning'))).toBe(false);
    expect(stripped.some((m) => m.content.some((b) => b.type === 'image'))).toBe(false);
    expect(JSON.stringify(stripped)).toContain('[image omitted]');
    expect(stripped.some((m) => m.content.some((b) => b.type === 'tool-call'))).toBe(true);
    // 未发生按轮丢弃 → 摘要输入覆盖全部遮蔽消息；记账条数 = 摘要输入条数
    expect(compacted[0].shadowedCount).toBe(stripped.length);
    expect(compacted[0].degraded).toMatchObject({ reason: 'budget-infeasible' });
  });

  it('预算不可行 + 内容不可剥离（单轮文本超预算）→ 抛带数字错误', async () => {
    const messages = makeTextRounds(2, 60_000);
    const provider = { generate: jest.fn(async () => ({ summary: 'S' })) };
    const { ds } = createDataSource();
    const engine = createEngine();

    await expect(
      engine.execute('s1', {
        messages,
        contextWindow: 1_000_000,
        force: true, // 用例聚焦预算/边界数学，跳过触发阈值（fixture 总量远小于窗口）
        retainRatio: 0.4,
        summaryInputBudgetTokens: 5_000,
        summaryProvider: provider,
        dataSource: ds as any,
      }),
    ).rejects.toThrow(/still exceeds the model context window/);
    expect(provider.generate).not.toHaveBeenCalled();
  });

  it('预算不可行 + 不可剥离 → 按轮丢弃最旧内容后成功（降级标记）', async () => {
    const messages = makeTextRounds(8, 12_000);
    const provider = { generate: jest.fn(async () => ({ summary: 'S' })) };
    const { ds, compacted } = createDataSource();
    const engine = createEngine();

    const result = await engine.execute('s1', {
      messages,
      contextWindow: 1_000_000,
      force: true,
      retainRatio: 0.4,
      summaryInputBudgetTokens: 10_000,
      summaryProvider: provider,
      dataSource: ds as any,
    });

    expect(result.compacted).toBe(true);
    expect(result.degraded?.reason).toBe('budget-infeasible');
    expect(result.degraded?.truncatedRounds).toBeGreaterThan(0);
    expect(result.degraded?.droppedTokens).toBeGreaterThan(0);
    const genInput = (provider.generate as jest.Mock).mock.calls[0][0];
    expect(estimateTokensFor(genInput.shadowed) + 600).toBeLessThanOrEqual(10_000);
    // 首条为 assistant → 截断标记
    expect(genInput.shadowed[0].role).toBe('user');
    expect(JSON.stringify(genInput.shadowed[0].content)).toContain(
      'earlier conversation truncated for compaction retry',
    );
    // 遮蔽记账按原 boundary
    expect(compacted[0].shadowedCount).toBeGreaterThan(genInput.shadowed.length);
  });

  it('provider 仍拒绝 → 解析上限、收紧预算抬高保留后重试成功', async () => {
    const messages = makeRounds(60, 16000); // ≈ 240K token
    const provider = makeLimitedProvider(140_000);
    const { ds, compacted } = createDataSource();
    const engine = createEngine();

    const result = await engine.execute('s1', {
      messages,
      contextWindow: 1_000_000,
      force: true, // 用例聚焦预算/边界数学，跳过触发阈值（fixture 总量远小于窗口）
      retainRatio: 0.4,
      // 初始预算宽松（300K）→ 首试输入 ≈145K > provider 上限 140K 被拒
      summaryInputBudgetTokens: 300_000,
      summaryProvider: provider,
      dataSource: ds as any,
    });

    expect(result.compacted).toBe(true);
    expect(provider.generate).toHaveBeenCalledTimes(2);
    const first = (provider.generate as jest.Mock).mock.calls[0][0];
    const second = (provider.generate as jest.Mock).mock.calls[1][0];
    const firstTokens = estimateTokensFor(first.shadowed);
    const secondTokens = estimateTokensFor(second.shadowed);
    expect(secondTokens).toBeLessThan(firstTokens);
    expect(secondTokens + 600).toBeLessThanOrEqual(140_000);
    expect(compacted.length).toBe(1);
    // 遮蔽记账按最终 boundary（大于摘要输入本身）
    expect(compacted[0].shadowedCount).toBeGreaterThanOrEqual(second.shadowed.length);
  });

  it('provider 收紧后仍不可行 → 极致剥离工具结果后成功', async () => {
    const messages = makeRounds(60, 16000);
    const provider = makeLimitedProvider(60_000);
    const { ds, compacted } = createDataSource();
    const engine = createEngine();

    const result = await engine.execute('s1', {
      messages,
      contextWindow: 1_000_000,
      force: true,
      retainRatio: 0.4,
      summaryInputBudgetTokens: 300_000,
      summaryProvider: provider,
      dataSource: ds as any,
    });

    expect(result.compacted).toBe(true);
    expect(result.degraded?.reason).toBe('provider-window-exceeded');
    expect(result.degraded?.strippedToolResults).toBeGreaterThan(0);
    const calls = (provider.generate as jest.Mock).mock.calls;
    const lastInput = calls[calls.length - 1][0];
    expect(estimateTokensFor(lastInput.shadowed) + 600).toBeLessThanOrEqual(60_000);
    expect(compacted[0].shadowedCount).toBe(lastInput.shadowed.length);
  });

  it('手动路径：不可剥离时按轮截断最旧遮蔽区（插标记；boundary 记账不变）', async () => {
    const messages = makeTextRounds(60, 12_000);
    const provider = makeLimitedProvider(60_000); // 任何 boundary 都装不下 → 必须截断
    const { ds, compacted } = createDataSource();
    const engine = createEngine();

    const result = await engine.execute('s1', {
      messages,
      contextWindow: 1_000_000,
      force: true, // 用例聚焦预算/边界数学，跳过触发阈值（fixture 总量远小于窗口）
      retainRatio: 0.4,
      summaryInputBudgetTokens: 300_000,
      trigger: 'manual',
      summaryProvider: provider,
      dataSource: ds as any,
    });

    expect(result.compacted).toBe(true);
    expect(result.degraded?.truncatedRounds).toBeGreaterThan(0);
    const calls = (provider.generate as jest.Mock).mock.calls;
    expect(calls.length).toBeGreaterThanOrEqual(2);
    const lastInput = calls[calls.length - 1][0];
    expect(estimateTokensFor(lastInput.shadowed) + 600).toBeLessThanOrEqual(60_000);
    // 首条为 assistant → 截断标记（固定文案）
    expect(lastInput.shadowed[0].role).toBe('user');
    expect(JSON.stringify(lastInput.shadowed[0].content)).toContain(
      'earlier conversation truncated for compaction retry',
    );
    // 遮蔽记账按原 boundary（截断只改摘要输入）
    expect(compacted[0].shadowedCount).toBeGreaterThan(lastInput.shadowed.length);
  });

  it('auto 路径：同一超紧上限下也允许按轮丢弃（降级标记）', async () => {
    const messages = makeTextRounds(60, 12_000);
    const provider = makeLimitedProvider(60_000);
    const { ds } = createDataSource();
    const engine = createEngine();

    const result = await engine.execute('s1', {
      messages,
      contextWindow: 1_000_000,
      force: true, // 用例聚焦预算/边界数学，跳过触发阈值（fixture 总量远小于窗口）
      retainRatio: 0.4,
      summaryInputBudgetTokens: 300_000,
      trigger: 'auto',
      summaryProvider: provider,
      dataSource: ds as any,
    });

    expect(result.compacted).toBe(true);
    expect(result.degraded?.reason).toBe('provider-window-exceeded');
    expect(result.degraded?.truncatedRounds).toBeGreaterThan(0);
    const calls = (provider.generate as jest.Mock).mock.calls;
    const lastInput = calls[calls.length - 1][0];
    expect(estimateTokensFor(lastInput.shadowed) + 600).toBeLessThanOrEqual(60_000);
  });

  it('isContextWindowExceeded 覆盖第三方网关文案（"context limit"）', async () => {
    const { isContextWindowExceeded } = await import(
      '../../src/modules/llm-core/utils/retry-on-error.util'
    );
    expect(
      isContextWindowExceeded({
        message: '400 Input exceeds the context limit (1048568 tokens). Please shorten the input.',
        code: 'InvalidParameter',
      }),
    ).toBe(true);
  });
});

