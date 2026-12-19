/// <reference types="jest" />

/**
 * MicrocompactService 单元测试（一级编排）
 *
 * 覆盖：
 * - 档位 off 门控（自动两级全关）
 * - 统一触发阈值（floor(effectiveWindow × compressionTriggerRatio)）与中止信号
 * - 收益门槛：按 compressionRetainRatio 计算“计划压缩量的 1/3”，不达标零写入/锚点/流事件
 * - 生效路径：start → appendPrune（工具裁剪）→ appendThinkingPrune（单条分界）→ 锚点 → end(tier=micro)
 * - 失败 fail-open：发 compression_error、不抛出
 */
import { MicrocompactService } from '../../src/modules/chat/compaction/microcompact.service';
import type { MicrocompactMessage } from '../../src/modules/chat/compaction/microcompact';

function makeMessage(
  overrides: Partial<MicrocompactMessage> & { id: string },
): MicrocompactMessage {
  return {
    role: 'user',
    kind: 'user',
    source: { kind: 'user' },
    metadata: {},
    content: [],
    ...overrides,
  } as MicrocompactMessage;
}

/** 可产出微压缩计划的视图：老轮次（正常结束）超长工具结果 + 思考；最新真实用户轮次保护 */
function makePrunableHistory(): MicrocompactMessage[] {
  return [
    { ...makeMessage({ id: 'u1', role: 'user', content: [{ type: 'text', text: 'q1' }] }), turnId: 't1' },
    {
      ...makeMessage({
        id: 't1_t',
        role: 'tool',
        kind: 'model',
        source: { kind: 'tool', toolCallId: 'call_1' },
        content: [{ type: 'tool-result', toolCallId: 'call_1', name: 'shell', content: 'x'.repeat(120000) }],
      }),
      turnId: 't1',
    },
    {
      ...makeMessage({
        id: 'a1',
        role: 'assistant',
        kind: 'model',
        source: { kind: 'model', provider: 'test', model: 'deepseek-v4' },
        turnFinishReason: 'stop',
        content: [
          { type: 'reasoning', summary: 'r'.repeat(400) },
          { type: 'text', text: 'answer 1' },
        ],
      }),
      turnId: 't1',
    },
    { ...makeMessage({ id: 'u2', role: 'user', content: [{ type: 'text', text: 'q2' }] }), turnId: 't2' },
    {
      ...makeMessage({
        id: 'a2',
        role: 'assistant',
        kind: 'model',
        source: { kind: 'model', provider: 'test', model: 'deepseek-v4' },
        content: [
          { type: 'reasoning', summary: 'latest thinking' },
          { type: 'text', text: 'answer 2' },
        ],
      }),
      turnId: 't2',
    },
  ];
}

function createHarness(overrides: any = {}) {
  const published: any[] = [];
  const history = overrides.history ?? makePrunableHistory();
  const ds = {
    sessionId: 's1',
    getCompressionConfig: jest.fn(() => ({
      enabled: true,
      compressionTriggerRatio: 0.9,
      compressionRetainRatio: 0.4,
    })),
    getEffectiveContextWindow: jest.fn(() => 100000),
    // 统一阈值 = floor(100000 × 0.9) = 90000；90000 恰好达标
    getTokenCount: jest.fn(async () => 90000),
    getHistory: jest.fn(async () => history),
    getPerMessageTokens: jest.fn(async () => []),
    getModelConfig: jest.fn(() => ({ modelName: 'deepseek-v4' })),
    appendPrune: jest.fn(async () => {}),
    appendThinkingPrune: jest.fn(async () => 43),
    appendCompactionError: jest.fn(async () => 42),
    recordContextAnchor: jest.fn(async () => {}),
    getContextStats: jest.fn(async () => ({
      usedTokens: 50000,
      effectiveContextWindow: 100000,
      messageCount: history.length,
      breakdown: { systemPrompt: 10, history: 49980, tools: 10 },
    })),
    publishStream: jest.fn(async (event: any) => {
      published.push(event);
    }),
    ...overrides,
  };
  const tokenMeter = {
    estimateTextTokens: jest.fn(async (_model: string, text: string) => Math.ceil(text.length / 4)),
  };
  const service = new MicrocompactService(tokenMeter as any);
  return { service, ds, published, tokenMeter };
}

describe('MicrocompactService', () => {
  it('档位 off：完全旁路（无写入、无流事件）', async () => {
    const { service, ds, published } = createHarness({
      getCompressionConfig: jest.fn(() => ({ enabled: false })),
    });
    const outcome = await service.maybeMicrocompact(ds as any);
    expect(outcome.applied).toBe(false);
    expect(outcome.reason).toBe('tier-disabled');
    expect(ds.appendPrune).not.toHaveBeenCalled();
    expect(ds.appendThinkingPrune).not.toHaveBeenCalled();
    expect(published).toHaveLength(0);
  });

  it('低于统一压缩阈值：静默跳过', async () => {
    const { service, ds, published } = createHarness({
      getTokenCount: jest.fn(async () => 89999), // < 90000
    });
    const outcome = await service.maybeMicrocompact(ds as any);
    expect(outcome.reason).toBe('below-threshold');
    expect(ds.appendPrune).not.toHaveBeenCalled();
    expect(ds.appendThinkingPrune).not.toHaveBeenCalled();
    expect(published).toHaveLength(0);
  });

  it('中止信号：不动作', async () => {
    const controller = new AbortController();
    controller.abort();
    const { service, ds, published } = createHarness();
    const outcome = await service.maybeMicrocompact(ds as any, { abortSignal: controller.signal });
    expect(outcome.reason).toBe('cancelled');
    expect(ds.appendPrune).not.toHaveBeenCalled();
    expect(ds.appendThinkingPrune).not.toHaveBeenCalled();
    expect(published).toHaveLength(0);
  });

  it('无可裁内容：静默跳过', async () => {
    const { service, ds, published } = createHarness({
      history: [
        { ...makeMessage({ id: 'u1', content: [{ type: 'text', text: 'q1' }] }), turnId: 't1' },
        { ...makeMessage({ id: 'u2', content: [{ type: 'text', text: 'q2' }] }), turnId: 't2' },
      ],
    });
    const outcome = await service.maybeMicrocompact(ds as any);
    expect(outcome.reason).toBe('nothing-to-do');
    expect(published).toHaveLength(0);
  });

  it('收益低于统一门槛：整批放弃（无写入/无锚点/无流事件）并返回计划/所需收益', async () => {
    const { service, ds, published } = createHarness({
      history: [
        { ...makeMessage({ id: 'u1', content: [{ type: 'text', text: 'q1' }] }), turnId: 't1' },
        {
          ...makeMessage({
            id: 'a1',
            role: 'assistant',
            kind: 'model',
            source: { kind: 'model', provider: 'test', model: 'deepseek-v4' },
            turnFinishReason: 'stop',
            content: [
              { type: 'reasoning', summary: 'r'.repeat(200) }, // 50 token
              { type: 'text', text: 'answer 1' },
            ],
          }),
          turnId: 't1',
        },
        { ...makeMessage({ id: 'u2', content: [{ type: 'text', text: 'q2' }] }), turnId: 't2' },
      ],
    });
    const outcome = await service.maybeMicrocompact(ds as any);
    // beforeTokens=90000, retainRatio=0.4 → ceil(90000 × 0.6 / 3) = 18000
    expect(outcome.applied).toBe(false);
    expect(outcome.reason).toBe('insufficient-savings');
    expect(outcome.plannedTokenSavings).toBe(50);
    expect(outcome.requiredTokenSavings).toBe(18000);
    expect(ds.appendPrune).not.toHaveBeenCalled();
    expect(ds.appendThinkingPrune).not.toHaveBeenCalled();
    expect(ds.recordContextAnchor).not.toHaveBeenCalled();
    expect(published).toHaveLength(0);
  });

  it('生效：start → appendPrune（工具裁剪）→ appendThinkingPrune（单条分界）→ 锚点 → end', async () => {
    const { service, ds, published } = createHarness();
    const outcome = await service.maybeMicrocompact(ds as any);

    expect(outcome.applied).toBe(true);
    expect(outcome.toolPruneCount).toBe(1);
    expect(outcome.thinkingStripCount).toBe(1);
    expect(outcome.totalTokenSavings).toBeGreaterThanOrEqual(256);

    // 工具裁剪仍逐条写；思考剥离只写一条分界事件
    const writes = ds.appendPrune.mock.calls.map((c: any[]) => c[0]);
    expect(writes).toHaveLength(1);
    expect(writes[0].messageId).toBe('t1_t');
    expect(writes[0].strategy).toBe('head_tail_prune');
    expect(writes[0].newContent).toContain('[omitted');

    expect(ds.appendThinkingPrune).toHaveBeenCalledTimes(1);
    expect(ds.appendThinkingPrune).toHaveBeenCalledWith({
      throughMessageId: 'a1',
      throughTurnId: 't1',
      strippedTurns: 1,
      strippedMessages: 1,
      prunedBytes: 400,
      prunedTokens: 100,
    });

    // 锚点：beforeTokens = 触发时占用；savings 按视图 index 归属（工具 index 1 + 思考 index 2）
    expect(ds.recordContextAnchor).toHaveBeenCalledWith({
      beforeTokens: 90000,
      savings: [
        { index: 1, tokens: expect.any(Number) },
        { index: 2, tokens: 100 },
      ],
    });

    // 事件：与 LLM 压缩一致（start + end），带 tier 与计数
    expect(published.map((e) => e.type)).toEqual(['compression_start', 'compression_end']);
    expect(published[0]).toMatchObject({ type: 'compression_start', reason: 'auto', tier: 'micro' });
    expect(published[1]).toMatchObject({
      type: 'compression_end',
      reason: 'auto',
      tier: 'micro',
      pruneEvents: 1,
      thinkingStrippedCount: 1,
      compacted: false,
    });
    expect(published[1].contextStats).toBeDefined();
  });

  it('按 compressionRetainRatio 计算收益门槛：高保留比例降低所需收益', async () => {
    const smallHistory = [
      { ...makeMessage({ id: 'u1', content: [{ type: 'text', text: 'q1' }] }), turnId: 't1' },
      {
        ...makeMessage({
          id: 't1_t',
          role: 'tool',
          kind: 'model',
          source: { kind: 'tool', toolCallId: 'call_1' },
          content: [{ type: 'tool-result', toolCallId: 'call_1', name: 'shell', content: 'x'.repeat(5000) }],
        }),
        turnId: 't1',
      },
      {
        ...makeMessage({
          id: 'a1',
          role: 'assistant',
          kind: 'model',
          source: { kind: 'model', provider: 'test', model: 'deepseek-v4' },
          turnFinishReason: 'stop',
          content: [
            { type: 'reasoning', summary: 'r'.repeat(400) }, // 100 token
            { type: 'text', text: 'answer 1' },
          ],
        }),
        turnId: 't1',
      },
      { ...makeMessage({ id: 'u2', content: [{ type: 'text', text: 'q2' }] }), turnId: 't2' },
    ];

    // retainRatio=0.4：ceil(90000×0.6/3)=18000 > 计划收益 → 不裁剪
    const strict = createHarness({ history: smallHistory });
    const strictOutcome = await strict.service.maybeMicrocompact(strict.ds as any);
    expect(strictOutcome.applied).toBe(false);
    expect(strictOutcome.reason).toBe('insufficient-savings');
    expect(strictOutcome.requiredTokenSavings).toBe(18000);
    expect(strict.ds.appendPrune).not.toHaveBeenCalled();

    // retainRatio=0.99：ceil(90000×0.01/3)=300 <= 计划收益 → 只做一级裁剪
    const loose = createHarness({
      history: smallHistory,
      getCompressionConfig: jest.fn(() => ({
        enabled: true,
        compressionTriggerRatio: 0.9,
        compressionRetainRatio: 0.99,
      })),
    });
    const looseOutcome = await loose.service.maybeMicrocompact(loose.ds as any);
    expect(looseOutcome.applied).toBe(true);
    expect(looseOutcome.requiredTokenSavings).toBe(300);
    expect(loose.ds.appendPrune).toHaveBeenCalledTimes(1);
    expect(loose.ds.appendThinkingPrune).toHaveBeenCalledTimes(1);
  });

  it('裁剪收益达门槛但裁后仍 >= 阈值：放弃裁剪并标记 still-above-threshold', async () => {
    const harness = createHarness({
      // beforeTokens=145000, retainRatio=0.4 → required=ceil((145000-58000)/3)=29000
      // 默认历史计划收益约 29843（>=29000），但裁后约 115157 仍 >= 阈值 90000
      getTokenCount: jest.fn(async () => 145000),
    });
    const outcome = await harness.service.maybeMicrocompact(harness.ds as any);

    expect(outcome.applied).toBe(false);
    expect(outcome.reason).toBe('still-above-threshold');
    expect(outcome.plannedTokenSavings).toBeGreaterThanOrEqual(29000);
    expect(outcome.requiredTokenSavings).toBe(29000);
    expect(outcome.projectedAfterTokens).toBeGreaterThanOrEqual(90000);
    expect(harness.ds.appendPrune).not.toHaveBeenCalled();
    expect(harness.ds.appendThinkingPrune).not.toHaveBeenCalled();
    expect(harness.ds.recordContextAnchor).not.toHaveBeenCalled();
    expect(harness.published).toHaveLength(0);
  });

  it('compactionEscalationAvailable=false：降级为旧的最小收益门槛', async () => {
    const smallHistory = [
      { ...makeMessage({ id: 'u1', content: [{ type: 'text', text: 'q1' }] }), turnId: 't1' },
      {
        ...makeMessage({
          id: 't1_t',
          role: 'tool',
          kind: 'model',
          source: { kind: 'tool', toolCallId: 'call_1' },
          content: [{ type: 'tool-result', toolCallId: 'call_1', name: 'shell', content: 'x'.repeat(5000) }],
        }),
        turnId: 't1',
      },
      { ...makeMessage({ id: 'u2', content: [{ type: 'text', text: 'q2' }] }), turnId: 't2' },
    ];
    const harness = createHarness({ history: smallHistory });
    // 常规门槛 18000 不达标，但二级熔断时按旧规则 256 门槛允许裁剪
    const outcome = await harness.service.maybeMicrocompact(harness.ds as any, {
      compactionEscalationAvailable: false,
    });
    expect(outcome.applied).toBe(true);
    expect(harness.ds.appendPrune).toHaveBeenCalledTimes(1);

    const tiny = createHarness({
      history: [
        { ...makeMessage({ id: 'u1', content: [{ type: 'text', text: 'q1' }] }), turnId: 't1' },
        {
          ...makeMessage({
            id: 'a1',
            role: 'assistant',
            kind: 'model',
            source: { kind: 'model', provider: 'test', model: 'deepseek-v4' },
            turnFinishReason: 'stop',
            content: [{ type: 'reasoning', summary: 'r'.repeat(200) }, { type: 'text', text: 'answer 1' }],
          }),
          turnId: 't1',
        },
        { ...makeMessage({ id: 'u2', content: [{ type: 'text', text: 'q2' }] }), turnId: 't2' },
      ],
    });
    const tinyOutcome = await tiny.service.maybeMicrocompact(tiny.ds as any, {
      compactionEscalationAvailable: false,
    });
    expect(tinyOutcome.applied).toBe(false);
    expect(tinyOutcome.reason).toBe('below-min-savings');
  });

  it('只有思考可剥（无工具裁剪）也能生效', async () => {
    const { service, ds } = createHarness({
      history: [
        { ...makeMessage({ id: 'u1', content: [{ type: 'text', text: 'q1' }] }), turnId: 't1' },
        {
          ...makeMessage({
            id: 'a1',
            role: 'assistant',
            kind: 'model',
            source: { kind: 'model', provider: 'test', model: 'deepseek-v4' },
            turnFinishReason: 'stop',
            content: [
              { type: 'reasoning', summary: 'r'.repeat(100000) }, // 25000 token >= required 18000
              { type: 'text', text: 'answer 1' },
            ],
          }),
          turnId: 't1',
        },
        { ...makeMessage({ id: 'u2', content: [{ type: 'text', text: 'q2' }] }), turnId: 't2' },
      ],
    });
    const outcome = await service.maybeMicrocompact(ds as any);

    expect(outcome.applied).toBe(true);
    expect(outcome.toolPruneCount).toBe(0);
    expect(outcome.thinkingStripCount).toBe(1);
    expect(ds.appendPrune).not.toHaveBeenCalled();
    expect(ds.appendThinkingPrune).toHaveBeenCalledTimes(1);
  });

  it('写入失败 fail-open：落库失败记录、发带 seq 的 compression_error、不抛出', async () => {
    const { service, ds, published } = createHarness({
      appendPrune: jest.fn(async () => {
        throw new Error('disk full');
      }),
    });
    const outcome = await service.maybeMicrocompact(ds as any);
    expect(outcome.applied).toBe(false);
    expect(outcome.reason).toBe('failed');
    expect(published.map((e) => e.type)).toEqual(['compression_start', 'compression_error']);
    expect(published[1]).toMatchObject({
      type: 'compression_error',
      error: 'disk full',
      seq: 42,
      errorKind: 'unknown',
      trigger: 'auto',
      tier: 'micro',
    });
    expect(ds.appendCompactionError).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'disk full', tier: 'micro' }),
    );
  });

  it('思考分界写入失败同样 fail-open', async () => {
    const { service, ds, published } = createHarness({
      history: [
        { ...makeMessage({ id: 'u1', content: [{ type: 'text', text: 'q1' }] }), turnId: 't1' },
        {
          ...makeMessage({
            id: 'a1',
            role: 'assistant',
            kind: 'model',
            source: { kind: 'model', provider: 'test', model: 'deepseek-v4' },
            turnFinishReason: 'stop',
            content: [
              { type: 'reasoning', summary: 'r'.repeat(100000) },
              { type: 'text', text: 'answer 1' },
            ],
          }),
          turnId: 't1',
        },
        { ...makeMessage({ id: 'u2', content: [{ type: 'text', text: 'q2' }] }), turnId: 't2' },
      ],
      appendThinkingPrune: jest.fn(async () => {
        throw new Error('thinking write failed');
      }),
    });
    const outcome = await service.maybeMicrocompact(ds as any);
    expect(outcome.applied).toBe(false);
    expect(outcome.reason).toBe('failed');
    expect(published.map((e) => e.type)).toEqual(['compression_start', 'compression_error']);
    expect(published[1]).toMatchObject({
      type: 'compression_error',
      error: 'thinking write failed',
      seq: 42,
      trigger: 'auto',
      tier: 'micro',
    });
  });
});
