/// <reference types="jest" />

/**
 * 微压缩纯计划模块单元测试
 *
 * 覆盖：
 * - 裁剪收益门槛公式 computeRequiredPruneSavings
 * - 工具结果裁剪：候选条件/头尾保留/幂等；保护 = 最后真实用户轮次起
 * - 思考轮次剥离：最新轮次保留、异常结束链向前回溯、正文回退判定、
 *   注入型回合不算轮次、整轮分界、幂等
 * - 最小收益门槛的输入（totalTokenSavings）与真实用户判据（source.kind）
 */
import {
  buildMicrocompactPlan,
  computeRequiredPruneSavings,
  MICROCOMPACT_MIN_TOKEN_SAVINGS,
  type MicrocompactMessage,
} from '../../src/modules/chat/compaction/microcompact';

/** 确定性 token 估算：4 字符/token */
const estimate = async (text: string) => Math.ceil(text.length / 4);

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

function realUser(id: string, turnId: string): MicrocompactMessage {
  return makeMessage({
    id,
    turnId,
    role: 'user',
    content: [{ type: 'text', text: `user ${id}` }],
  });
}

/** 队列投递/注入的用户消息：kind='user' 但 source 非 user —— 不算真实用户轮次 */
function queuedUser(id: string, turnId: string): MicrocompactMessage {
  return makeMessage({
    id,
    turnId,
    role: 'user',
    kind: 'user',
    source: { kind: 'sub_agent', subSessionId: 'sub_1' },
    content: [{ type: 'text', text: `queued ${id}` }],
  });
}

function assistantWithReasoning(
  id: string,
  turnId: string,
  reasoning: string,
  opts: { withText?: boolean; turnFinishReason?: string } = {},
): MicrocompactMessage {
  const withText = opts.withText ?? true;
  return makeMessage({
    id,
    turnId,
    role: 'assistant',
    kind: 'model',
    source: { kind: 'model', provider: 'test', model: 'deepseek-v4' },
    turnFinishReason: opts.turnFinishReason,
    content: [
      { type: 'reasoning', summary: reasoning },
      ...(withText ? [{ type: 'text' as const, text: `answer ${id}` }] : []),
    ],
  });
}

/** 只有工具调用、没有正文的 assistant 消息（异常结束的典型尾消息） */
function assistantToolCallOnly(id: string, turnId: string): MicrocompactMessage {
  return makeMessage({
    id,
    turnId,
    role: 'assistant',
    kind: 'model',
    source: { kind: 'model', provider: 'test', model: 'deepseek-v4' },
    content: [{ type: 'tool-call', toolCallId: `call_${id}`, name: 'shell', arguments: '{}' }],
  });
}

function toolResult(
  id: string,
  turnId: string,
  content: string,
  name = 'shell',
): MicrocompactMessage {
  return makeMessage({
    id,
    turnId,
    role: 'tool',
    kind: 'model',
    source: { kind: 'tool', toolCallId: `call_${id}` },
    content: [
      { type: 'tool-result', toolCallId: `call_${id}`, name, content },
    ],
  });
}

describe('computeRequiredPruneSavings', () => {
  it('按“保留比例→压缩量的 1/3”计算门槛：保留 25% 时需裁掉 25% 总占用', () => {
    expect(computeRequiredPruneSavings(100000, 0.25)).toBe(25000);
  });

  it('保留 20% 时压缩 80%，门槛约 26.67% 总占用（向上取整）', () => {
    expect(computeRequiredPruneSavings(100000, 0.2)).toBe(26667);
  });

  it('保留 40% 时压缩 60%，门槛为 20% 总占用', () => {
    expect(computeRequiredPruneSavings(100000, 0.4)).toBe(20000);
  });

  it('小窗口下仍受 MICROCOMPACT_MIN_TOKEN_SAVINGS 绝对下限约束', () => {
    expect(computeRequiredPruneSavings(100, 0.25)).toBe(
      MICROCOMPACT_MIN_TOKEN_SAVINGS,
    );
    // 1000 × 0.75 / 3 = 250 < 256
    expect(computeRequiredPruneSavings(1000, 0.25)).toBe(
      MICROCOMPACT_MIN_TOKEN_SAVINGS,
    );
  });

  it('异常 retainRatio 会夹紧到 [0,1]，非法 beforeTokens 按 0 处理', () => {
    // -1 夹紧到 0：计划压缩 100000 → ceil(100000/3) = 33334
    expect(computeRequiredPruneSavings(100000, -1)).toBe(33334);
    // 2 夹紧到 1：计划压缩 0 → 256 下限
    expect(computeRequiredPruneSavings(100000, 2)).toBe(
      MICROCOMPACT_MIN_TOKEN_SAVINGS,
    );
    // beforeTokens=NaN 按 0；retainRatio=NaN 回退 0.2
    expect(computeRequiredPruneSavings(Number.NaN, Number.NaN)).toBe(
      MICROCOMPACT_MIN_TOKEN_SAVINGS,
    );
  });
});

describe('微压缩计划：工具结果裁剪', () => {
  it('只裁保护线之前的超长 tool-result，头尾保留 + 省略标记', async () => {
    const messages = [
      realUser('u1', 't1'),
      toolResult('t1_t', 't1', 'x'.repeat(5000)),
      realUser('u2', 't2'),
      toolResult('t2_t', 't2', 'y'.repeat(5000)),
    ];
    const plan = await buildMicrocompactPlan({ messages, estimateTextTokens: estimate });

    expect(plan.toolPruneCount).toBe(1);
    const entry = plan.entries[0]!;
    expect(entry.strategy).toBe('head_tail_prune');
    expect(entry.messageId).toBe('t1_t');
    expect(entry.index).toBe(1);
    expect(entry.newContent).toContain('[omitted 4000 chars]');
    expect(entry.newContent.length).toBeLessThan(5000);
    expect(entry.prunedTokens).toBeGreaterThan(0);
    // 保护线（最后真实用户消息 u2 起）之后的工具结果不裁
    expect(plan.entries.some((e) => e.messageId === 't2_t')).toBe(false);
  });

  it('队列投递的用户消息不算真实用户轮次，不构成保护线', async () => {
    const messages = [
      realUser('u1', 't1'),
      toolResult('t1_t', 't1', 'x'.repeat(5000)),
      queuedUser('q1', 't2'),
      toolResult('t2_t', 't2', 'y'.repeat(5000)),
    ];
    const plan = await buildMicrocompactPlan({ messages, estimateTextTokens: estimate });
    // 保护线仍是 u1（index 0）→ 其后全部保护 → 无可裁项
    expect(plan.toolPruneCount).toBe(0);
    expect(plan.entries).toHaveLength(0);
  });

  it('skill_learn 工具技能正文（含完整性标记）不裁剪', async () => {
    const messages = [
      realUser('u1', 't1'),
      toolResult(
        'sk_t',
        't1',
        '<!-- tool-skill:workflow -->\n' + 'd'.repeat(5000) + '\n<!-- /tool-skill:workflow -->',
        'skill_learn',
      ),
      realUser('u2', 't2'),
    ];
    const plan = await buildMicrocompactPlan({ messages, estimateTextTokens: estimate });
    expect(plan.entries.some((e) => e.messageId === 'sk_t')).toBe(false);
  });

  it('skill_learn 真实技能结果（无标记）仍可裁剪', async () => {
    const messages = [
      realUser('u1', 't1'),
      toolResult('sk_t', 't1', 'x'.repeat(5000), 'skill_learn'),
      realUser('u2', 't2'),
    ];
    const plan = await buildMicrocompactPlan({ messages, estimateTextTokens: estimate });
    expect(plan.entries.some((e) => e.messageId === 'sk_t')).toBe(true);
  });

  it('legacy tool_learn 结果恒不裁剪', async () => {
    const messages = [
      realUser('u1', 't1'),
      toolResult('tl_t', 't1', 'x'.repeat(5000), 'tool_learn'),
      realUser('u2', 't2'),
    ];
    const plan = await buildMicrocompactPlan({ messages, estimateTextTokens: estimate });
    expect(plan.entries.some((e) => e.messageId === 'tl_t')).toBe(false);
  });

  it('幂等：已裁剪内容（收益不足门槛）不再入候选', async () => {
    const first = await buildMicrocompactPlan({
      messages: [
        realUser('u1', 't1'),
        toolResult('t1_t', 't1', 'x'.repeat(5000)),
        realUser('u2', 't2'),
      ],
      estimateTextTokens: estimate,
    });
    const pruned = first.entries[0]!.newContent;
    const second = await buildMicrocompactPlan({
      messages: [
        realUser('u1', 't1'),
        toolResult('t1_t', 't1', pruned),
        realUser('u2', 't2'),
      ],
      estimateTextTokens: estimate,
    });
    expect(second.entries).toHaveLength(0);
  });

  it('无可裁内容时计划为空', async () => {
    const plan = await buildMicrocompactPlan({
      messages: [
        realUser('u1', 't1'),
        toolResult('t1_t', 't1', 'short'),
        realUser('u2', 't2'),
      ],
      estimateTextTokens: estimate,
    });
    expect(plan.entries).toHaveLength(0);
    expect(plan.totalTokenSavings).toBe(0);
  });
});

describe('微压缩计划：思考轮次剥离', () => {
  it('只保留最新轮次：前一轮正常结束（stop）→ 整轮剥离', async () => {
    const messages = [
      realUser('u1', 't1'),
      assistantWithReasoning('a1', 't1', 'r'.repeat(400), { turnFinishReason: 'stop' }),
      realUser('u2', 't2'),
      assistantWithReasoning('a2', 't2', 'current turn thinking'),
    ];
    const plan = await buildMicrocompactPlan({
      messages,
      estimateTextTokens: estimate,
    });

    expect(plan.thinkingStripCount).toBe(1);
    expect(plan.thinkingStrip).not.toBeNull();
    expect(plan.thinkingStrip!.throughMessageId).toBe('a1');
    expect(plan.thinkingStrip!.strippedMessages).toBe(1);
    expect(plan.thinkingStrip!.strippedTurns).toBe(1);
    expect(plan.thinkingStrip!.prunedTokens).toBe(100); // 400 字符 / 4
    expect(plan.thinkingStrip!.savings).toEqual([{ index: 1, tokens: 100 }]);
    // 工具裁剪条目不再混入思考条目
    expect(plan.entries).toHaveLength(0);
  });

  it('前一轮异常结束 → 保留该轮并继续向前；遇到正常轮次停止', async () => {
    const messages = [
      realUser('u1', 't1'),
      assistantWithReasoning('a1', 't1', 'old thinking', { turnFinishReason: 'stop' }),
      realUser('u2', 't2'),
      assistantWithReasoning('a2', 't2', 'continuation thinking', { turnFinishReason: 'user_cancel' }),
      realUser('u3', 't3'),
      assistantWithReasoning('a3', 't3', 'latest thinking'),
    ];
    const plan = await buildMicrocompactPlan({
      messages,
      estimateTextTokens: estimate,
    });

    // t2 异常 → 保留；t1 正常 → 剥离。分界线 = t1 最后一条消息 a1。
    expect(plan.thinkingStrip).not.toBeNull();
    expect(plan.thinkingStrip!.throughMessageId).toBe('a1');
    expect(plan.thinkingStrip!.strippedMessages).toBe(1);
  });

  it('连续异常链：只剥离第一个正常轮次及其之前', async () => {
    const messages = [
      realUser('u1', 't1'),
      assistantWithReasoning('a1', 't1', 'normal thinking', { turnFinishReason: 'stop' }),
      realUser('u2', 't2'),
      assistantWithReasoning('a2', 't2', 'error thinking', { turnFinishReason: 'error' }),
      realUser('u3', 't3'),
      assistantWithReasoning('a3', 't3', 'cancel thinking', { turnFinishReason: 'user_cancel' }),
      realUser('u4', 't4'),
      assistantWithReasoning('a4', 't4', 'latest thinking'),
    ];
    const plan = await buildMicrocompactPlan({
      messages,
      estimateTextTokens: estimate,
    });

    expect(plan.thinkingStrip).not.toBeNull();
    expect(plan.thinkingStrip!.throughMessageId).toBe('a1');
    expect(plan.thinkingStrip!.strippedTurns).toBe(1);
    expect(plan.thinkingStrip!.strippedMessages).toBe(1);
  });

  it('无结束原因 + 最后消息无正文 → 视为异常，保留该轮', async () => {
    const messages = [
      realUser('u0', 't0'),
      assistantWithReasoning('a0', 't0', 'normal thinking', { turnFinishReason: 'stop' }),
      realUser('u1', 't1'),
      assistantWithReasoning('a1', 't1', 'interrupted thinking', { withText: false }),
      assistantToolCallOnly('a1_call', 't1'),
      realUser('u2', 't2'),
      assistantWithReasoning('a2', 't2', 'latest thinking'),
    ];
    const plan = await buildMicrocompactPlan({
      messages,
      // t1 无记录，最后一条只有 tool-call → 正文回退判异常
      estimateTextTokens: estimate,
    });

    expect(plan.thinkingStrip).not.toBeNull();
    expect(plan.thinkingStrip!.throughMessageId).toBe('a0');
    expect(plan.thinkingStrip!.strippedMessages).toBe(1);
  });

  it('无结束原因 + 最后消息为 assistant 正文 → 视为正常，可剥离', async () => {
    const messages = [
      realUser('u1', 't1'),
      assistantWithReasoning('a1', 't1', 'normal thinking'),
      realUser('u2', 't2'),
      assistantWithReasoning('a2', 't2', 'latest thinking'),
    ];
    const plan = await buildMicrocompactPlan({
      messages,
      estimateTextTokens: estimate, // 节点无 turnFinishReason → 正文回退
    });

    expect(plan.thinkingStrip).not.toBeNull();
    expect(plan.thinkingStrip!.throughMessageId).toBe('a1');
  });

  it('注入型回合不算轮次、不打断异常链；位于剥离区时随分界事件一并剥离', async () => {
    const messages = [
      realUser('u0', 't0'),
      assistantWithReasoning('a0', 't0', 'normal thinking', { turnFinishReason: 'stop' }),
      // 注入型回合（无真实用户消息）：不算 round
      queuedUser('q1', 't1'),
      assistantWithReasoning('a1', 't1', 'injected turn thinking', { turnFinishReason: 'stop' }),
      realUser('u2', 't2'),
      assistantWithReasoning('a2', 't2', 'continuation thinking', { turnFinishReason: 'user_cancel' }),
      realUser('u3', 't3'),
      assistantWithReasoning('a3', 't3', 'latest thinking'),
    ];
    const plan = await buildMicrocompactPlan({
      messages,
      estimateTextTokens: estimate,
    });

    // rounds = t0(正常) / t2(异常) / t3(最新)：t2 保留、t0 剥离；
    // t1 位于分界区内，与 t0 一起被分界事件覆盖。
    expect(plan.thinkingStrip).not.toBeNull();
    expect(plan.thinkingStrip!.throughMessageId).toBe('a1');
    expect(plan.thinkingStrip!.strippedTurns).toBe(2);
    expect(plan.thinkingStrip!.strippedMessages).toBe(2);
  });

  it('整轮分界：分界线取保留轮次之前最后一条消息（可落在 tool 结果上）', async () => {
    const messages = [
      realUser('u1', 't1'),
      assistantWithReasoning('a1', 't1', 'thinking to strip'),
      { ...toolResult('t1_tool', 't1', 'tool output'), turnFinishReason: 'stop' },
      realUser('u2', 't2'),
      assistantWithReasoning('a2', 't2', 'latest thinking'),
    ];
    const plan = await buildMicrocompactPlan({
      messages,
      estimateTextTokens: estimate,
    });

    expect(plan.thinkingStrip).not.toBeNull();
    expect(plan.thinkingStrip!.throughMessageId).toBe('t1_tool');
    expect(plan.thinkingStrip!.strippedTurns).toBe(1);
    expect(plan.thinkingStrip!.strippedMessages).toBe(1);
  });

  it('缺 turnId 的消息不参与轮次判定；位于分界区时随分界事件剥离', async () => {
    const messages = [
      realUser('u1', 't1'),
      assistantWithReasoning('a1', 't1', 'thinking with turn', { turnFinishReason: 'stop' }),
      makeMessage({
        id: 'a_orphan',
        role: 'assistant',
        kind: 'model',
        source: { kind: 'model', provider: 'test', model: 'deepseek-v4' },
        content: [{ type: 'reasoning', summary: 'thinking without turnId' }],
      }),
      realUser('u2', 't2'),
      assistantWithReasoning('a2', 't2', 'latest thinking'),
    ];
    const plan = await buildMicrocompactPlan({
      messages,
      estimateTextTokens: estimate,
    });

    expect(plan.thinkingStrip).not.toBeNull();
    expect(plan.thinkingStrip!.throughMessageId).toBe('a_orphan');
    expect(plan.thinkingStrip!.strippedMessages).toBe(2);
  });

  it('最新轮次绝对保留（即使没有结束原因）', async () => {
    const messages = [
      realUser('u1', 't1'),
      assistantWithReasoning('a1', 't1', 'old thinking', { turnFinishReason: 'stop' }),
      realUser('u2', 't2'),
      assistantWithReasoning('a2', 't2', 'latest thinking'),
    ];
    const plan = await buildMicrocompactPlan({
      messages,
      estimateTextTokens: estimate,
    });

    expect(plan.thinkingStrip!.throughMessageId).toBe('a1');
    expect(plan.thinkingStrip!.strippedMessages).toBe(1);
  });

  it('幂等：分界区内 reasoning 已为空 → 不再产出 thinkingStrip', async () => {
    const messages = [
      realUser('u1', 't1'),
      assistantWithReasoning('a1', 't1', '', { turnFinishReason: 'stop' }),
      realUser('u2', 't2'),
      assistantWithReasoning('a2', 't2', 'latest thinking'),
    ];
    const plan = await buildMicrocompactPlan({
      messages,
      estimateTextTokens: estimate,
    });
    expect(plan.thinkingStrip).toBeNull();
    expect(plan.thinkingStripCount).toBe(0);
  });

  it('无真实用户消息时全部保护（不动作）', async () => {
    const messages = [
      queuedUser('q1', 't1'),
      assistantWithReasoning('a1', 't1', 'r'.repeat(400)),
      toolResult('t1_t', 't1', 'x'.repeat(5000)),
    ];
    const plan = await buildMicrocompactPlan({ messages, estimateTextTokens: estimate });
    expect(plan.entries).toHaveLength(0);
    expect(plan.thinkingStrip).toBeNull();
  });
});

describe('微压缩计划：最小收益门槛输入', () => {
  it('totalTokenSavings 汇总工具裁剪 + 思考剥离的正收益', async () => {
    const messages = [
      realUser('u1', 't1'),
      toolResult('t1_t', 't1', 'x'.repeat(5000)),
      assistantWithReasoning('a1', 't1', 'r'.repeat(400), { turnFinishReason: 'stop' }),
      realUser('u2', 't2'),
      assistantWithReasoning('a2', 't2', 'latest thinking'),
    ];
    const plan = await buildMicrocompactPlan({
      messages,
      estimateTextTokens: estimate,
    });
    const toolSavings = plan.entries.reduce((acc, e) => acc + Math.max(0, e.prunedTokens), 0);
    expect(plan.totalTokenSavings).toBe(toolSavings + plan.thinkingStrip!.prunedTokens);
    expect(plan.totalTokenSavings).toBeGreaterThanOrEqual(MICROCOMPACT_MIN_TOKEN_SAVINGS);
  });

  it('零收益（无可裁项）时 totalTokenSavings 为 0（低于门槛 → 服务层放弃整批）', async () => {
    const plan = await buildMicrocompactPlan({
      messages: [realUser('u1', 't1')],
      estimateTextTokens: estimate,
    });
    expect(plan.totalTokenSavings).toBe(0);
    expect(plan.totalTokenSavings).toBeLessThan(MICROCOMPACT_MIN_TOKEN_SAVINGS);
  });
});
