/**
 * 批处理投影（fold / incremental / snapshot）在**真实 Pinia store** 上的行为测试。
 *
 * 锁住的核心约定：
 * - 补拉/快照/load-more 在普通对象草稿上折叠完整批，最后单次 commit：
 *   turns/eventLog 各只触发一次响应式 watch（旧逐条写会触发多次）。
 * - fold 与 incremental 混合事件结果等价（turn 生命周期 / 多块修复 / tool/result /
 *   compaction / sub_agent/link / 重复 seq / 游标归属）。
 * - 增量路径未改动 Turn 复用原 raw 对象身份（改动的是新对象）。
 * - 中途事件 getter 抛错：真实 store 完全不变、全局游标与延迟副作用不被污染。
 * - 重放不触发 plans/pendingAsk 副作用；snapshot tail 的 live 副作用顺序保持。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { setActivePinia, createPinia } from "pinia";
import { watch, toRaw, isProxy, isReactive, ref } from "vue";

vi.mock("@/services/ApiService", () => ({ apiService: {} }));

import { useSessionStore } from "@/stores/session";
import {
  applyEventsIncremental,
  applyLiveChunk,
  foldEvents,
  type ProjectorChunk,
} from "./streamProjector";
import { applySessionSnapshot } from "./sessionSnapshot";
import {
  clearTokenStats,
  useSessionTokenStats,
} from "@/composables/useSessionTokenStats";
import type { PendingAsk } from "@/types/session";

const SID = "s1";
const T0 = 1_700_000_000_000;

// ─── 领域事件构造（与真实落库事件同形） ─────────────────────────────

function dTurnStart(turnId: string, seq: number, time = T0 + seq): ProjectorChunk {
  return { type: "turn/start", seq, time, data: { turnId, modelName: "m1" } } as any;
}
function dTurnResume(turnId: string, seq: number, time = T0 + seq): ProjectorChunk {
  return { type: "turn/resume", seq, time, data: { turnId } } as any;
}
function dTurnFinish(turnId: string, seq: number, time = T0 + seq): ProjectorChunk {
  return {
    type: "turn/finish",
    seq,
    time,
    data: { turnId, finishReason: "stop", totalDurationMs: 1234 },
  } as any;
}
function dTurnDelete(turnId: string, seq: number): ProjectorChunk {
  return { type: "turn/delete", seq, time: T0 + seq, data: { turnId } } as any;
}
function dUserMessage(messageId: string, seq: number, text: string): ProjectorChunk {
  return {
    type: "user/message",
    seq,
    time: T0 + seq,
    data: { messageId, kind: "user", blocks: [{ type: "text", text }], metadata: {} },
  } as any;
}
function dAssistantMessage(
  messageId: string,
  seq: number,
  content: Array<Record<string, unknown>>,
  metadata: Record<string, unknown> = {},
): ProjectorChunk {
  return {
    type: "assistant/message",
    seq,
    time: T0 + seq,
    data: { messageId, content, metadata },
  } as any;
}
function dToolResult(seq: number, toolCallId: string, content: string): ProjectorChunk {
  return {
    type: "tool/result",
    seq,
    time: T0 + seq,
    data: { toolCallId, name: "read", content },
  } as any;
}
function dSubAgentLink(
  seq: number,
  toolCallId: string,
  subSessionId: string,
  name?: string,
): ProjectorChunk {
  return {
    type: "sub_agent/link",
    seq,
    time: T0 + seq,
    data: { toolCallId, subSessionId, ...(name ? { name } : {}) },
  } as any;
}
function dCompactionSummary(
  seq: number,
  summaryMessageId: string,
  summary: string,
): ProjectorChunk {
  return {
    type: "compaction/summary",
    seq,
    time: T0 + seq,
    data: { shadowedCount: 0, summary, summaryMessageId },
  } as any;
}
function dCompactionResult(seq: number): ProjectorChunk {
  return {
    type: "compaction/result",
    seq,
    time: T0 + seq,
    data: {
      reason: "auto",
      tier: "llm",
      pruneEvents: 2,
      thinkingStrippedCount: 1,
      compacted: false,
    },
  } as any;
}

/** 归一化（剥掉 new Date() 生成的易变时间戳，便于跨路径结构比较） */
function normalizeTree(value: unknown): unknown {
  const raw: unknown = isProxy(value) ? toRaw(value) : value;
  if (Array.isArray(raw)) return raw.map(normalizeTree);
  if (raw !== null && typeof raw === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
      if (key === "createdAt" || key === "updatedAt" || key === "thinkingStartedAt") continue;
      out[key] = normalizeTree(val);
    }
    return out;
  }
  return raw;
}

function uniqueBySeq(events: ProjectorChunk[]): ProjectorChunk[] {
  const seen = new Set<number>();
  const out: ProjectorChunk[] = [];
  for (const ev of events) {
    const seq = (ev as { seq?: number }).seq;
    if (typeof seq === "number") {
      if (seen.has(seq)) continue;
      seen.add(seq);
    }
    out.push(ev);
  }
  return out;
}

let store: ReturnType<typeof useSessionStore>;

beforeEach(() => {
  setActivePinia(createPinia());
  store = useSessionStore();
  clearTokenStats();
  vi.restoreAllMocks();
});

describe("真实 Pinia store：单批提交只触发一次响应式更新", () => {
  it("foldEvents 的 turns / eventLog 提交各只触发一次 watch（旧逐条写会多次）", () => {
    const events = [
      dTurnStart("T1", 1),
      dUserMessage("m_u1", 2, "你好"),
      dAssistantMessage("m_a1", 3, [{ type: "text", text: "回答" }]),
      dTurnFinish("T1", 4),
    ];
    let turnsTriggers = 0;
    let logTriggers = 0;
    const stopTurns = watch(
      () => store.getSessionState(SID).turns,
      () => { turnsTriggers += 1; },
      { flush: "sync", deep: true },
    );
    const stopLog = watch(
      () => store.getSessionState(SID).eventLog,
      () => { logTriggers += 1; },
      { flush: "sync", deep: true },
    );
    const commitSpy = vi.spyOn(store, "commitSessionProjection");

    const stats = foldEvents(store, SID, events, "test", {
      eventLog: events,
      patch: { pageCursor: 0, turnsHasMore: true },
    });
    stopTurns();
    stopLog();

    expect(commitSpy).toHaveBeenCalledTimes(1);
    expect(turnsTriggers).toBe(1);
    expect(logTriggers).toBe(1);
    expect(stats).toEqual({
      events: 4,
      applied: 4,
      iterations: 4,
      turnsBefore: 0,
      turnsAfter: 1,
    });
    const state = store.getSessionState(SID);
    expect(state.turns.map((t) => t.id)).toEqual(["T1"]);
    expect(state.eventLog?.map((e: any) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(state.pageCursor).toBe(0);
    expect(state.turnsHasMore).toBe(true);
    // opts.patch 未给 loaded → 不写该键
    const patch = commitSpy.mock.calls[0][1];
    expect("loaded" in patch).toBe(false);
  });

  it("applyEventsIncremental 的 turns / eventLog 提交各只触发一次 watch，单次 commit 带 appliedSeq/loaded", () => {
    const initial = [
      dTurnStart("T1", 1),
      dAssistantMessage("m_a1", 2, [{ type: "text", text: "旧" }]),
      dTurnFinish("T1", 3),
    ];
    foldEvents(store, SID, initial, "seed", { eventLog: initial });
    store.setAppliedSeq(SID, 3);

    let turnsTriggers = 0;
    let logTriggers = 0;
    const stopTurns = watch(
      () => store.getSessionState(SID).turns,
      () => { turnsTriggers += 1; },
      { flush: "sync", deep: true },
    );
    const stopLog = watch(
      () => store.getSessionState(SID).eventLog,
      () => { logTriggers += 1; },
      { flush: "sync", deep: true },
    );
    const commitSpy = vi.spyOn(store, "commitSessionProjection");

    const batch = [
      dTurnStart("T2", 4),
      dUserMessage("m_u2", 5, "下一轮"),
      dAssistantMessage("m_a2", 6, [{ type: "text", text: "新" }]),
      dTurnFinish("T2", 7),
    ];
    const stats = applyEventsIncremental(store, SID, batch, {
      appliedSeq: { mode: "max", value: 7 },
      patch: { loaded: true },
    });
    stopTurns();
    stopLog();

    expect(commitSpy).toHaveBeenCalledTimes(1);
    expect(turnsTriggers).toBe(1);
    expect(logTriggers).toBe(1);
    const patch = commitSpy.mock.calls[0][1];
    expect(patch.appliedSeq).toEqual({ mode: "max", value: 7 });
    expect(patch.loaded).toBe(true);
    expect(patch.turns).toHaveLength(2);
    expect(patch.eventLog?.map((e: any) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(store.getAppliedSeq(SID)).toBe(7);
    expect(store.getSessionState(SID).loaded).toBe(true);
    expect(stats).toEqual({
      events: 4,
      applied: 4,
      iterations: 4,
      turnsBefore: 1,
      turnsAfter: 2,
    });
  });

  it("appliedSeq max 语义：更小的值不回退既有水位", () => {
    foldEvents(store, SID, [dTurnStart("T1", 1)], "seed");
    store.setAppliedSeq(SID, 10);
    applyEventsIncremental(store, SID, [dTurnFinish("T1", 2)], {
      appliedSeq: { mode: "max", value: 8 },
    });
    expect(store.getAppliedSeq(SID)).toBe(10);
  });

  it("snapshot 的 turns / eventLog 提交各只触发一次 watch，分页/水位/loaded/stats 正确", () => {
    const state = store.getSessionState(SID);
    state.turns = [{ id: "old", kind: "turn", metadata: {}, visible: true, messages: [] } as any];
    state.eventLog = [{ type: "turn/start", seq: 99 } as any];
    store.setAppliedSeq(SID, 99);
    store.upsertSessionPendingAsk(SID, { requestId: "keep", kind: "approval", questions: [] });

    let turnsTriggers = 0;
    let logTriggers = 0;
    const stopTurns = watch(
      () => store.getSessionState(SID).turns,
      () => { turnsTriggers += 1; },
      { flush: "sync", deep: true },
    );
    const stopLog = watch(
      () => store.getSessionState(SID).eventLog,
      () => { logTriggers += 1; },
      { flush: "sync", deep: true },
    );
    const commitSpy = vi.spyOn(store, "commitSessionProjection");

    const events = [
      dTurnStart("T1", 1),
      dUserMessage("m_u1", 2, "嗨"),
      dAssistantMessage("m_a1", 3, [{ type: "text", text: "回答" }]),
    ];
    const { appliedTail, stats } = applySessionSnapshot(store, SID, {
      requestId: "req-1",
      sessionId: SID,
      events,
      endSeq: 3,
      nextBeforeSeq: 1,
      hasMore: true,
      tail: [
        {
          type: "text_delta",
          messageId: "m_a1",
          turnId: "T1",
          index: 0,
          logSeq: 3,
          text: "在飞",
        } as any,
      ],
      bootId: "boot-1",
    });
    stopTurns();
    stopLog();

    expect(commitSpy).toHaveBeenCalledTimes(1);
    expect(turnsTriggers).toBe(1);
    expect(logTriggers).toBe(1);
    expect(appliedTail).toBe(1);
    expect(stats).toEqual({
      events: 3,
      applied: 4,
      iterations: 4,
      turnsBefore: 1,
      turnsAfter: 1,
    });
    const after = store.getSessionState(SID);
    expect(after.turns.map((t) => t.id)).toEqual(["T1"]);
    expect(after.turns[0].messages.map((m) => m.messageId)).toEqual(["m_u1", "m_a1"]);
    expect(after.turns[0].messages[1].blocks[0].content).toBe("回答在飞");
    expect(after.turns[0].state?.isWorking).toBe(false); // 非流式：replay 后复位
    // 终态 delta 不记 eventLog → 仅 snapshot.events
    expect(after.eventLog?.map((e: any) => e.seq)).toEqual([1, 2, 3]);
    expect(after.pageCursor).toBe(1);
    expect(after.turnsHasMore).toBe(true);
    expect(after.loaded).toBe(true);
    // 整页重建可下调水位：99 → 3
    expect(after.appliedSeq).toBe(3);
    // 快照 fold/tail 不碰待答卡（无 live turn_end / ask 帧）
    expect(after.pendingAsks?.keep?.requestId).toBe("keep");
  });

  it("空快照：turns/eventLog 清空，水位复位为 undefined，分页字段写入", () => {
    const state = store.getSessionState(SID);
    state.turns = [{ id: "old", kind: "turn", metadata: {}, visible: true, messages: [] } as any];
    state.eventLog = [{ type: "turn/start", seq: 9 } as any];
    store.setAppliedSeq(SID, 9);

    const { appliedTail, stats } = applySessionSnapshot(store, SID, {
      requestId: "req-empty",
      sessionId: SID,
      events: [],
      endSeq: -1,
      nextBeforeSeq: null,
      hasMore: false,
      tail: [],
      bootId: "boot-1",
    });

    expect(appliedTail).toBe(0);
    expect(stats).toEqual({
      events: 0,
      applied: 0,
      iterations: 0,
      turnsBefore: 1,
      turnsAfter: 0,
    });
    const after = store.getSessionState(SID);
    expect(after.turns).toEqual([]);
    expect(after.eventLog).toEqual([]);
    expect(after.pageCursor).toBeNull();
    expect(after.turnsHasMore).toBe(false);
    expect(after.loaded).toBe(true);
    expect(after.appliedSeq).toBeUndefined();
  });

  it("实时 live 路径仍逐帧响应式（默认行为不变）", () => {
    let frames = 0;
    const stop = watch(
      () => store.getSessionState(SID).turns,
      () => { frames += 1; },
      { flush: "sync", deep: true },
    );
    applyLiveChunk(store, SID, { type: "turn_start", turnId: "T1" } as any);
    applyLiveChunk(store, SID, {
      type: "block_start",
      messageId: "m1",
      turnId: "T1",
      index: 0,
      blockType: "text",
    } as any);
    applyLiveChunk(store, SID, {
      type: "text_delta",
      messageId: "m1",
      turnId: "T1",
      index: 0,
      text: "A",
    } as any);
    applyLiveChunk(store, SID, {
      type: "text_delta",
      messageId: "m1",
      turnId: "T1",
      index: 0,
      text: "B",
    } as any);
    stop();
    expect(frames).toBeGreaterThan(1);
    expect(store.getTurns(SID)[0].messages[0].blocks[0].content).toBe("AB");
  });
});

describe("fold 与 incremental 混合事件结果等价", () => {
  const events: ProjectorChunk[] = [
    dTurnStart("T1", 1),
    dUserMessage("m_u1", 2, "你好"),
    dAssistantMessage(
      "m_a1",
      3,
      [
        { type: "reasoning", summary: "想一想", timing: { startedAt: 1000, finishedAt: 2500 } },
        { type: "text", text: "查一下" },
        { type: "tool-call", toolCallId: "call_1", name: "read", arguments: '{"path":"a"}' },
      ],
      { usage: { totalTokens: 7 } },
    ),
    // 重复 seq：eventLog 去重，但树仍按幂等语义重放一遍
    dAssistantMessage(
      "m_a1",
      3,
      [
        { type: "reasoning", summary: "想一想", timing: { startedAt: 1000, finishedAt: 2500 } },
        { type: "text", text: "查一下" },
        { type: "tool-call", toolCallId: "call_1", name: "read", arguments: '{"path":"a"}' },
      ],
      { usage: { totalTokens: 7 } },
    ),
    dToolResult(4, "call_1", "结果A"),
    dSubAgentLink(5, "call_1", "sub-1", "调研"),
    dCompactionSummary(6, "c_01ARZ3NDEKTSV4RRFFQ69G5FAX", "已压缩历史"),
    dTurnFinish("T1", 7),
    dTurnStart("T2", 8),
    dTurnResume("T2", 9),
    dUserMessage("m_u2", 10, "第二轮"),
    dAssistantMessage("m_a2", 11, [
      { type: "text", text: "第二轮回答" },
      { type: "tool-call", toolCallId: "call_2", name: "grep", arguments: '{"q":"x"}' },
    ]),
    dToolResult(12, "call_2", "结果B"),
    dTurnFinish("T2", 13),
    dCompactionResult(14),
    dTurnStart("T3", 15),
    dUserMessage("m_u3", 16, "要删除的"),
    dAssistantMessage("m_a3", 17, [{ type: "text", text: "删除前" }]),
    dTurnDelete("T3", 18),
    dTurnStart("T4", 19),
    dUserMessage("m_u4", 20, "最后一轮"),
    dAssistantMessage("m_a4", 21, [{ type: "text", text: "完成" }]),
    dTurnFinish("T4", 22),
  ];
  const expectedLog = uniqueBySeq(events);

  it("fold 全量 vs incremental 分批 + 重复 seq：树/日志/关联索引等价", () => {
    // 路径 A：单次 foldEvents 全量重放（事件页带重复 seq 的树重放，日志按 seq 去重）
    foldEvents(store, SID, events, "test", { eventLog: expectedLog });

    // 路径 B：空树起步，按回合边界分批增量应用（第一批含重复 seq 事件）
    setActivePinia(createPinia());
    const incrementalStore = useSessionStore();
    const batch1 = events.slice(0, 8); // T1（含重复 seq 3）
    const batch2 = events.slice(8); // T2..T4
    applyEventsIncremental(incrementalStore, SID, batch1);
    applyEventsIncremental(incrementalStore, SID, batch2);

    expect(normalizeTree(incrementalStore.getTurns(SID))).toEqual(
      normalizeTree(store.getTurns(SID)),
    );
    expect(
      incrementalStore.getSessionState(SID).eventLog?.map((e: any) => e.seq),
    ).toEqual(expectedLog.map((e: any) => e.seq));
    expect(
      normalizeTree(incrementalStore.getSessionState(SID).subAgentLinks),
    ).toEqual(normalizeTree(store.getSessionState(SID).subAgentLinks));

    // 关键断言（防止"等价"因两边都空而假通过）
    const turns = store.getTurns(SID);
    expect(turns.map((t) => t.id)).toEqual([
      "T1",
      "T2",
      "__compress_result_14",
      "T4",
    ]);
    const t1 = turns[0];
    expect(t1.messages[1].blocks.map((b) => b.content ?? b.reasoningContent)).toEqual([
      "想一想",
      "查一下",
      null,
    ]);
    expect(t1.messages[1].blocks[0].thinkingDurationMs).toBe(1500);
    expect(t1.messages[1].metadata.usage).toEqual({ totalTokens: 7 });
    const t1ToolBlock = t1.messages[1].blocks[2];
    expect(t1ToolBlock.metadata?.toolCallsResponse[0]).toMatchObject({
      toolCallId: "call_1",
      content: "结果A",
      outcome: "success",
    });
    expect(t1.messages.some((m) => m.messageId === "c_01ARZ3NDEKTSV4RRFFQ69G5FAX")).toBe(true);
    expect(store.getSessionState(SID).subAgentLinks?.["call_1"]).toEqual({
      subSessionId: "sub-1",
      name: "调研",
    });
    expect(turns[2].kind).toBe("event");
    expect(turns[2].messages[0].metadata?.compressResult).toMatchObject({
      pruneEvents: 2,
      compacted: false,
    });
  });

  it("增量停在回合中段：随后的 live 压缩结果卡仍落回宿主回合（游标不丢）", () => {
    store.setSessionIsStreaming(SID, true);
    const initial = [
      dTurnStart("T1", 1),
      dAssistantMessage("m_a1", 2, [{ type: "text", text: "第一轮" }]),
      dTurnFinish("T1", 3),
      dTurnStart("T2", 4),
      dUserMessage("m_u2", 5, "进行中"),
    ];
    foldEvents(store, SID, initial, "seed", { eventLog: initial });
    expect(store.getTurns(SID)[1].state?.isWorking).toBe(true);

    applyEventsIncremental(
      store,
      SID,
      [dAssistantMessage("m_a2", 6, [{ type: "text", text: "补回中段" }])],
      { startTurnId: "T2" },
    );
    applyLiveChunk(store, SID, {
      type: "compression_end",
      tier: "micro",
      seq: 20,
      pruneEvents: 1,
      thinkingStrippedCount: 0,
      compacted: false,
    } as any);

    const turns = store.getTurns(SID);
    expect(turns).toHaveLength(2);
    expect(turns.some((t) => t.kind === "event")).toBe(false);
    expect(turns[1].messages.some((m) => m.metadata?.compressResult)).toBe(true);
    // 增量后游标落在未闭合的 T2
    expect(turns[1].messages.map((m) => m.messageId)).toContain("m_a2");
  });

  it("增量批以 turn/finish 收尾：游标清空，随后的 live 帧成为独立事件回合", () => {
    store.setSessionIsStreaming(SID, true);
    const initial = [dTurnStart("T1", 1), dUserMessage("m_u1", 2, "进行中")];
    foldEvents(store, SID, initial, "seed", { eventLog: initial });

    applyEventsIncremental(
      store,
      SID,
      [dAssistantMessage("m_a1", 3, [{ type: "text", text: "完成" }]), dTurnFinish("T1", 4)],
      { startTurnId: "T1" },
    );
    applyLiveChunk(store, SID, {
      type: "compression_end",
      tier: "micro",
      seq: 21,
      pruneEvents: 1,
      thinkingStrippedCount: 0,
      compacted: false,
    } as any);

    const turns = store.getTurns(SID);
    expect(turns[0].messages.some((m) => m.metadata?.compressResult)).toBe(false);
    expect(turns.some((t) => t.kind === "event")).toBe(true);
  });
});

describe("增量未改动 Turn 保持对象身份", () => {
  it("只触及 T2 时：T1 复用原 raw 对象，T2 为新对象", () => {
    const initial = [
      dTurnStart("T1", 1),
      dUserMessage("m_u1", 2, "第一轮"),
      dAssistantMessage("m_a1", 3, [{ type: "text", text: "t1" }]),
      dTurnFinish("T1", 4),
      dTurnStart("T2", 5),
      dUserMessage("m_u2", 6, "第二轮"),
      dAssistantMessage("m_a2", 7, [{ type: "text", text: "t2" }]),
    ];
    foldEvents(store, SID, initial, "seed", { eventLog: initial });
    const before = store.getTurns(SID);
    const rawT1 = toRaw(before[0]);
    const rawT2 = toRaw(before[1]);

    const stats = applyEventsIncremental(
      store,
      SID,
      [
        dAssistantMessage("m_a2b", 8, [{ type: "text", text: "补充" }]),
        dTurnFinish("T2", 9),
      ],
      { startTurnId: "T2" },
    );

    const after = store.getTurns(SID);
    expect(after).toHaveLength(2);
    // 未改动的 T1：raw 身份不变（reactive 缓存下读出仍是同一代理）
    expect(toRaw(after[0])).toBe(rawT1);
    expect(after[0]).toBe(before[0]);
    // 改动的 T2：新对象
    expect(toRaw(after[1])).not.toBe(rawT2);
    expect(after[1].messages.map((m) => m.messageId)).toEqual(["m_u2", "m_a2", "m_a2b"]);
    expect(after[1].metadata.finishReason).toBe("stop");
    expect(stats.turnsBefore).toBe(2);
    expect(stats.turnsAfter).toBe(2);
  });

  it("整批无实际变化时复用原数组（不触发无谓的 turns 响应式更新）", () => {
    const initial = [
      dTurnStart("T1", 1),
      dAssistantMessage("m_a1", 2, [{ type: "text", text: "same" }]),
      dTurnFinish("T1", 3),
    ];
    foldEvents(store, SID, initial, "seed", { eventLog: initial });
    const before = store.getTurns(SID);
    const rawT1 = toRaw(before[0]);

    let triggers = 0;
    const stop = watch(
      () => store.getSessionState(SID).turns,
      () => { triggers += 1; },
      { flush: "sync", deep: true },
    );
    // 重复应用同一批（seq 已存在）：树内容幂等不变
    applyEventsIncremental(store, SID, initial, { startTurnId: "T1" });
    stop();

    expect(triggers).toBe(0);
    expect(toRaw(store.getTurns(SID)[0])).toBe(rawT1);
  });

  it("草稿深拷贝保留非 plain 引用（File），不泄漏响应式 proxy", () => {
    const attachment = new File(["hello"], "a.txt", { type: "text/plain" });
    const state = store.getSessionState(SID);
    state.turns = [
      {
        id: "T1",
        kind: "turn",
        metadata: { attachment },
        visible: true,
        messages: [],
        state: { isWorking: false },
      } as any,
      {
        id: "T2",
        kind: "turn",
        metadata: {},
        visible: true,
        messages: [],
        state: { isWorking: true },
      } as any,
    ];
    const rawT1 = toRaw(state.turns[0]);

    applyEventsIncremental(
      store,
      SID,
      [dAssistantMessage("m_a1", 1, [{ type: "text", text: "补" }])],
      { startTurnId: "T2" },
    );

    const after = store.getTurns(SID);
    expect(toRaw(after[0])).toBe(rawT1);
    expect(toRaw(after[0]).metadata.attachment).toBe(attachment);
    expect(isReactive(after[1])).toBe(true);
    // 提交后的树底层为普通对象（无残留草稿/代理）
    const rawNewTurn = toRaw(after[1]);
    expect(isProxy(rawNewTurn)).toBe(false);
    expect(isProxy(rawNewTurn.messages)).toBe(false);
    expect(isProxy(rawNewTurn.messages[0])).toBe(false);
  });
});

describe("折叠中途抛错：真实 store / 游标 / 副作用零污染", () => {
  function seedLiveState() {
    applyLiveChunk(store, SID, { type: "turn_start", turnId: "T0" } as any);
    applyLiveChunk(store, SID, {
      type: "context_stats",
      turnId: "T0",
      contextStats: { usedTokens: 100, effectiveContextWindow: 1000 },
    } as any);
    store.upsertSessionPendingAsk(SID, {
      requestId: "r1",
      kind: "approval",
      questions: [],
    } as PendingAsk);
    store.setAppliedSeq(SID, 4);
  }

  const throwingEvent = {
    seq: 98,
    get type(): string {
      throw new Error("boom");
    },
    data: {},
  } as unknown as ProjectorChunk;

  function expectLiveStateIntact(rawT0: unknown, logLen: number) {
    const state = store.getSessionState(SID);
    expect(state.turns).toHaveLength(1);
    expect(toRaw(state.turns[0])).toBe(rawT0);
    expect(state.eventLog).toHaveLength(logLen);
    expect(state.appliedSeq).toBe(4);
    expect(Object.keys(state.pendingAsks ?? {})).toEqual(["r1"]);
    expect(state.subAgentLinks).toBeUndefined();
    expect(state.isCompressing).toBe(false);
    expect(state.planEnabled).toBeUndefined();
  }

  it("foldEvents 中途 getter 抛错：不 commit、token 统计/游标不被污染", () => {
    seedLiveState();
    const rawT0 = toRaw(store.getTurns(SID)[0]);
    const logLen = store.getSessionState(SID).eventLog?.length ?? 0;
    const tokenStats = useSessionTokenStats(ref(SID)).tokenStats;

    const events = [
      {
        type: "context_window_changed",
        reason: "token-limit",
        modelName: "m1",
        previousModelName: "m1",
        previousEffectiveContextWindow: 1000,
        effectiveContextWindow: 2000,
        totalContextWindow: 2100,
        outputReserveTokens: 100,
        usedTokens: 999,
        triggerRatio: 0.9,
        willAutoCompact: true,
        overWindow: false,
      } as any,
      dTurnStart("T1", 97),
      throwingEvent,
    ];
    expect(() => foldEvents(store, SID, events, "test")).toThrow("boom");

    expectLiveStateIntact(rawT0, logLen);
    // 延迟的 token 统计副作用未落地
    expect(tokenStats.value?.usedTokens).toBe(100);
    // 全局游标未被草稿里的 turn/start T1 污染：随后 live 帧仍落回 T0
    applyLiveChunk(store, SID, {
      type: "compression_end",
      tier: "micro",
      seq: 30,
      pruneEvents: 1,
      thinkingStrippedCount: 0,
      compacted: false,
    } as any);
    const turns = store.getTurns(SID);
    expect(turns).toHaveLength(1);
    expect(turns[0].messages.some((m) => m.metadata?.compressResult)).toBe(true);
  });

  it("applySessionSnapshot 中途 getter 抛错：不 commit、副作用/游标不被污染", () => {
    seedLiveState();
    const rawT0 = toRaw(store.getTurns(SID)[0]);
    const logLen = store.getSessionState(SID).eventLog?.length ?? 0;
    const tokenStats = useSessionTokenStats(ref(SID)).tokenStats;
    const refreshSpy = vi.spyOn(store, "refreshPlans").mockImplementation(() => {});

    expect(() =>
      applySessionSnapshot(store, SID, {
        requestId: "req-bad",
        sessionId: SID,
        events: [
          dTurnStart("T1", 1),
          dAssistantMessage("m_a1", 2, [{ type: "text", text: "ok" }]),
          throwingEvent,
        ],
        endSeq: 2,
        nextBeforeSeq: 0,
        hasMore: true,
        tail: [
          { type: "context_stats", turnId: "T1", contextStats: { usedTokens: 555, effectiveContextWindow: 1000 } } as any,
          { type: "turn_end", turnId: "T1", finishReason: "stop" } as any,
        ],
        bootId: "boot-1",
      }),
    ).toThrow("boom");

    expectLiveStateIntact(rawT0, logLen);
    expect(store.getSessionState(SID).appliedSeq).toBe(4);
    expect(tokenStats.value?.usedTokens).toBe(100);
    expect(refreshSpy).not.toHaveBeenCalled();
    applyLiveChunk(store, SID, {
      type: "compression_end",
      tier: "micro",
      seq: 31,
      pruneEvents: 1,
      thinkingStrippedCount: 0,
      compacted: false,
    } as any);
    expect(store.getTurns(SID)).toHaveLength(1);
    expect(store.getTurns(SID)[0].messages.some((m) => m.metadata?.compressResult)).toBe(true);
  });

  it("applyEventsIncremental 中途 getter 抛错：不 commit、水位/游标不被污染", () => {
    seedLiveState();
    const rawT0 = toRaw(store.getTurns(SID)[0]);
    const logLen = store.getSessionState(SID).eventLog?.length ?? 0;
    const tokenStats = useSessionTokenStats(ref(SID)).tokenStats;

    expect(() =>
      applyEventsIncremental(
        store,
        SID,
        [
          dAssistantMessage("m_a1", 5, [{ type: "text", text: "会写进草稿" }]),
          throwingEvent,
        ],
        { startTurnId: "T0", appliedSeq: { mode: "max", value: 99 } },
      ),
    ).toThrow("boom");

    expectLiveStateIntact(rawT0, logLen);
    expect((store.getTurns(SID)[0] as any).messages).toHaveLength(0);
    expect(store.getAppliedSeq(SID)).toBe(4);
    expect(tokenStats.value?.usedTokens).toBe(100);
    // 游标未被草稿游标覆盖：live 帧仍归属 T0
    applyLiveChunk(store, SID, {
      type: "compression_end",
      tier: "micro",
      seq: 32,
      pruneEvents: 1,
      thinkingStrippedCount: 0,
      compacted: false,
    } as any);
    expect(store.getTurns(SID)).toHaveLength(1);
    expect(store.getTurns(SID)[0].messages.some((m) => m.metadata?.compressResult)).toBe(true);
  });
});

describe("重放不触发 plans/pendingAsk 副作用；snapshot tail 保留 live 副作用顺序", () => {
  it("foldEvents / snapshot 的 replay turn/finish 不刷 plans、不清待答卡", () => {
    store.upsertSessionPendingAsk(SID, {
      requestId: "r1",
      kind: "approval",
      questions: [],
    } as PendingAsk);
    const refreshSpy = vi.spyOn(store, "refreshPlans").mockImplementation(() => {});

    const events = [
      dTurnStart("T1", 1),
      dAssistantMessage("m_a1", 2, [{ type: "text", text: "回答" }]),
      dTurnFinish("T1", 3),
    ];
    foldEvents(store, SID, events, "test");
    expect(refreshSpy).not.toHaveBeenCalled();
    expect(store.getSessionState(SID).pendingAsks?.r1?.requestId).toBe("r1");

    applySessionSnapshot(store, SID, {
      requestId: "req-1",
      sessionId: SID,
      events,
      endSeq: 3,
      nextBeforeSeq: null,
      hasMore: false,
      tail: [],
      bootId: "boot-1",
    });
    expect(refreshSpy).not.toHaveBeenCalled();
    expect(store.getSessionState(SID).pendingAsks?.r1?.requestId).toBe("r1");
  });

  it("snapshot tail：live 副作用（交互卡顺序 / planEnabled / token 统计 / 刷新计划）在 commit 后按序落地", () => {
    store.setSession({
      id: SID,
      title: "S",
      settings: {},
      createdAt: "",
      updatedAt: "",
    } as any);
    store.getSessionState(SID).planEnabled = false;
    store.upsertSessionPendingAsk(SID, {
      requestId: "old",
      kind: "approval",
      questions: [],
    } as PendingAsk);

    // 先种一份既有 token 统计（100）
    applyLiveChunk(store, SID, { type: "turn_start", turnId: "T1" } as any);
    applyLiveChunk(store, SID, {
      type: "context_stats",
      turnId: "T1",
      contextStats: { usedTokens: 100, effectiveContextWindow: 1000 },
    } as any);
    store.setAppliedSeq(SID, 99);

    const refreshSpy = vi.spyOn(store, "refreshPlans").mockImplementation(() => {});
    const tokenStats = useSessionTokenStats(ref(SID)).tokenStats;
    const tokenAtCommit: Array<number | undefined> = [];
    const originalCommit = store.commitSessionProjection;
    const commitSpy = vi
      .spyOn(store, "commitSessionProjection")
      .mockImplementation((sid, patch) => {
        // commit 发生时延迟副作用尚未落地：token 统计应仍是旧值
        tokenAtCommit.push(tokenStats.value?.usedTokens);
        originalCommit(sid, patch);
      });

    const tail: ProjectorChunk[] = [
      { type: "ask_requested", requestId: "A", kind: "ask", questions: [] } as any,
      { type: "ask_resolved", requestId: "A" } as any,
      {
        type: "context_stats",
        turnId: "T1",
        contextStats: { usedTokens: 200, effectiveContextWindow: 1000 },
      } as any,
      { type: "plan_mode_changed", planEnabled: true } as any,
      {
        type: "context_stats",
        turnId: "T1",
        contextStats: { usedTokens: 300, effectiveContextWindow: 1000 },
      } as any,
      { type: "turn_end", turnId: "T1", finishReason: "stop" } as any,
      { type: "ask_requested", requestId: "B", kind: "ask", questions: [] } as any,
    ];
    const { appliedTail, stats } = applySessionSnapshot(store, SID, {
      requestId: "req-tail",
      sessionId: SID,
      events: [
        dTurnStart("T1", 1),
        dAssistantMessage("m_a1", 2, [{ type: "text", text: "落盘" }]),
      ],
      endSeq: 2,
      nextBeforeSeq: 0,
      hasMore: true,
      tail,
      bootId: "boot-1",
    });

    expect(commitSpy).toHaveBeenCalledTimes(1);
    expect(tokenAtCommit).toEqual([100]); // 副作用在 commit 之后才执行
    expect(appliedTail).toBe(tail.length);
    expect(stats.events).toBe(2);
    expect(stats.applied).toBe(2 + tail.length);
    expect(stats.iterations).toBe(2 + tail.length);

    const patch = commitSpy.mock.calls[0][1];
    expect(Object.keys(patch.pendingAsks ?? {})).toEqual(["B"]);
    expect(patch.planEnabled).toBe(true);
    expect(patch.appliedSeq).toEqual({ mode: "reset", value: 2 });

    const after = store.getSessionState(SID);
    // 顺序敏感：旧卡被 turn_end 清掉 → 之后到达的 B 保留（仅 A 被摘）
    expect(Object.keys(after.pendingAsks ?? {})).toEqual(["B"]);
    // planEnabled 同步到会话设置（事实源）
    expect(after.planEnabled).toBe(true);
    expect(store.getSession(SID)?.settings.planEnabled).toBe(true);
    // token 统计按 tail 出现顺序落地，最终为最后一条（300）
    expect(tokenStats.value?.usedTokens).toBe(300);
    // plan_mode_changed(live) + turn_end(live) 各触发一次计划缓存刷新
    expect(refreshSpy).toHaveBeenCalledTimes(2);
    expect(refreshSpy).toHaveBeenNthCalledWith(1, SID);
    expect(refreshSpy).toHaveBeenNthCalledWith(2, SID);
    // eventLog = snapshot.events + 终态 tail 事件追加
    expect(after.eventLog?.map((e: any) => e.type)).toEqual([
      "turn/start",
      "assistant/message",
      ...tail.map((c) => c.type),
    ]);
    // turn_end 收尾 + 游标清空
    expect(after.turns[0].metadata.finishReason).toBe("stop");
  });

  it("snapshot 流式中保留工作态；tail 的压缩结果卡落回宿主回合（草稿游标衔接）", () => {
    store.setSessionIsStreaming(SID, true);
    const { appliedTail } = applySessionSnapshot(store, SID, {
      requestId: "req-stream",
      sessionId: SID,
      events: [
        dTurnStart("T1", 1),
        dAssistantMessage("m_a1", 2, [{ type: "text", text: "流式中" }]),
      ],
      endSeq: 2,
      nextBeforeSeq: null,
      hasMore: false,
      tail: [
        {
          type: "compression_end",
          seq: 20,
          tier: "micro",
          pruneEvents: 1,
          thinkingStrippedCount: 0,
          compacted: false,
        } as any,
      ],
      bootId: "boot-1",
    });
    expect(appliedTail).toBe(1);
    const turns = store.getTurns(SID);
    expect(turns).toHaveLength(1);
    expect(turns[0].state?.isWorking).toBe(true); // 流式中不复活/不复位
    const card = turns[0].messages.find((m) => m.metadata?.compressResult);
    expect(card?.metadata.compressResult).toMatchObject({ tier: "micro", pruneEvents: 1 });
  });
});
