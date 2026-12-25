import { describe, it, expect, beforeEach, vi } from "vitest";
import { setActivePinia, createPinia } from "pinia";

vi.mock("@/services/ApiService", () => ({ apiService: {} }));

import { clearTokenStats } from "@/composables/useSessionTokenStats";
import {
  applyEventsIncremental,
  applyLiveChunk,
  type ProjectorSessionState,
} from "./streamProjector";
import { StreamEventHub } from "./StreamEventHub";
import { catchUpIncrementally, type CatchUpStore, type EventsTailBatch } from "./streamIncremental";
import { useSessionStore } from "@/stores/session";
import type { Turn } from "@/types/message";
import type { PendingAsk } from "@/types/session";

/**
 * 增量补拉（断点续传）：
 * - 截断的在飞消息能被落盘的完整 assistant/message 修复（旧实现整条跳过 → 永远补不回）
 * - 重复应用幂等（reasoning 时长不翻倍）
 * - 已收尾回合不被重新标成工作中
 * - 批次从回合中间开始时用未闭合回合播种游标
 * - 水位停在更早回合 / 拉取期间回合切换 → 回退整页重拉（防上一轮内容挂进当前回合）
 * - 水位缺失 / 多未闭合回合 / 缺口超批 / 应用失败 → 回退整页重拉
 */

function createStore() {
  const state = {
    loaded: true,
    turns: [] as any[],
    eventLog: [] as any[],
    pendingAsks: undefined as ProjectorSessionState["pendingAsks"],
    appliedSeq: undefined as number | undefined,
  };
  const refreshPlans = vi.fn((_sessionId: string): void => {});
  const store = {
    state,
    refreshPlans,
    getSessionState: () => state,
    getTurns: () => state.turns,
    setTurns: (_sid: string, t: Turn[]) => {
      state.turns = t;
    },
    deleteTurnById: (_sid: string, id: string) => {
      state.turns = state.turns.filter((t) => t.id !== id);
    },
    setSessionIsCompressing: () => {},
    sessionIsCompressing: () => false,
    sessionIsStreaming: (): boolean => false,
    upsertSessionPendingAsk: (_sid: string, ask: PendingAsk) => {
      state.pendingAsks = { ...(state.pendingAsks ?? {}), [ask.requestId]: ask };
    },
    removeSessionPendingAsk: (_sid: string, requestId: string) => {
      if (!state.pendingAsks) return;
      const next = { ...state.pendingAsks };
      delete next[requestId];
      state.pendingAsks = Object.keys(next).length > 0 ? next : undefined;
    },
    clearSessionPendingAsks: () => {
      state.pendingAsks = undefined;
    },
    getAppliedSeq: (): number | undefined => state.appliedSeq,
    setAppliedSeq: (_sid: string, seq: number): void => {
      if (!Number.isFinite(seq) || seq < 0) return;
      state.appliedSeq = Math.max(state.appliedSeq ?? -1, seq);
    },
  };
  return store satisfies CatchUpStore & { state: typeof state; refreshPlans: typeof refreshPlans };
}

/** 领域事件：turn/start */
function turnStart(turnId: string, seq: number) {
  return { type: "turn/start", seq, data: { turnId } } as any;
}
/** 领域事件：assistant/message（整包块） */
function assistantMessage(
  turnId: string,
  messageId: string,
  seq: number,
  blocks: Array<{ type: string; [k: string]: unknown }>,
  metadata: Record<string, unknown> = {},
) {
  return {
    type: "assistant/message",
    seq,
    data: { turnId, messageId, content: blocks, metadata },
  } as any;
}
/** 领域事件：turn/finish */
function turnFinish(turnId: string, seq: number, finishReason = "stop") {
  return { type: "turn/finish", seq, data: { turnId, finishReason } } as any;
}

function batch(
  events: any[],
  overrides: Partial<EventsTailBatch> = {},
): EventsTailBatch {
  const endSeq = events.length > 0 ? events[events.length - 1].seq : -1;
  return {
    events,
    endSeq,
    tailSeq: endSeq,
    hasMoreAfter: false,
    ...overrides,
  };
}

beforeEach(() => {
  clearTokenStats();
  vi.clearAllMocks();
});

describe("applyEventsIncremental：就地修复现有树", () => {
  it("询问通知越过缺失内容后，补发与领域增量恢复工具、正文和思考终态", async () => {
    const store = createStore();
    const hub = new StreamEventHub();
    hub.subscribeAll((chunk) => applyLiveChunk(store, "s1", chunk));
    const route = (type: string, baseSeq: number, chunkSeq: number, extra = {}) =>
      hub.route({ type, sessionId: "s1", streamBootId: "boot", baseSeq, chunkSeq, turnId: "t1", ...extra } as any);
    route("turn_start", 1, 1);
    store.setAppliedSeq("s1", 1);
    for (const [messageId, baseSeq] of [["m1", 1], ["m2", 2]] as const) {
      route("block_start", baseSeq, 2, { messageId, index: 0, blockType: "reasoning" });
      route("reasoning_delta", baseSeq, 3, { messageId, index: 0, text: messageId });
    }
    // 未 watch 期间内容丢失，但全局通知仍可打开卡片。
    route("ask_requested", 5, 1, { requestId: "q1", kind: "ask", questions: [] });
    expect(store.state.pendingAsks?.q1).toBeDefined();
    // 旧内容可以补发；通知不能把它当成重复事件吞掉。
    route("block_end", 2, 4, { messageId: "m2", index: 2, block: { type: "tool-call", toolCallId: "ask", name: "ask_user", arguments: "{}" } });
    route("finish", 2, 5, { messageId: "m2" });
    expect(store.state.turns[0].messages[1].blocks[1].metadata.toolCalls[0].name).toBe("ask_user");
    route("ask_resolved", 6, 1, { requestId: "q1" });
    route("ask_requested", 5, 1, { requestId: "q1", kind: "ask", questions: [] });
    expect(store.state.pendingAsks).toBeUndefined();
    expect(store.getAppliedSeq()).toBe(1);

    const events = [
      assistantMessage("t1", "m1", 2, [
        { type: "reasoning", summary: "first", timing: { startedAt: 1000, finishedAt: 2000 } },
        { type: "tool-call", toolCallId: "c1", name: "run_command", arguments: "{}" },
        { type: "tool-call", toolCallId: "c2", name: "run_command", arguments: "{}" },
      ]),
      ...["c1", "c2"].map((id, index) => ({ type: "tool/result", seq: 3 + index, data: { toolCallId: id, name: "run_command", content: "ok" } })),
      assistantMessage("t1", "m2", 5, [
        { type: "reasoning", summary: "second", timing: { startedAt: 2000, finishedAt: 3000 } },
        { type: "text", text: "探查完成" },
        { type: "tool-call", toolCallId: "ask", name: "ask_user", arguments: "{}" },
      ]),
      { type: "tool/result", seq: 6, data: { toolCallId: "ask", name: "ask_user", content: "answered" } },
    ];
    const fetchTail = vi.fn(async () => batch(events));
    expect((await catchUpIncrementally({ store, sessionId: "s1", fetchTail })).status).toBe("applied");
    expect(fetchTail).toHaveBeenCalledWith(expect.objectContaining({ afterSeq: 1 }));
    const bundles = store.state.turns[0].messages;
    expect(bundles.map((m: any) => m.blocks.length)).toEqual([3, 3]);
    expect(bundles[1].blocks[1].content).toBe("探查完成");
    const tools = bundles.flatMap((m: any) => m.blocks.filter((b: any) => b.metadata?.toolCalls?.length));
    expect(tools.map((b: any) => b.metadata.toolCalls[0].name)).toEqual(["run_command", "run_command", "ask_user"]);
    expect(tools.map((b: any) => b.metadata.toolCallsResponse[0].content)).toEqual(["ok", "ok", "answered"]);
    expect(bundles.every((m: any) => m.blocks.every((b: any) => !b.state.isThinking))).toBe(true);
    expect(store.state.turns[0].state.isWorking).toBe(true); // 无需等整轮结束
    expect(store.getAppliedSeq()).toBe(6);
    // 再次读到相同领域事件不会重复工具行或思考时长。
    applyEventsIncremental(store, "s1", events, { startTurnId: "t1" });
    expect(bundles.map((m: any) => m.blocks.length)).toEqual([3, 3]);
    expect(bundles[0].blocks[0].thinkingDurationMs).toBe(1000);
  });

  it("live 截断的 assistant 消息被落盘完整事件修复（文本补全 + 元数据合并）", () => {
    const store = createStore();

    // live：turn_start + 块开 + 部分文本（模拟后台前已流出的截断内容）
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    applyLiveChunk(store, "s1", {
      type: "block_start",
      messageId: "m1",
      turnId: "t1",
      index: 0,
      blockType: "text",
    } as any);
    applyLiveChunk(store, "s1", {
      type: "text_delta",
      messageId: "m1",
      turnId: "t1",
      index: 0,
      text: "前半",
    } as any);

    const turn = store.state.turns[0];
    const bundle = turn.messages.find((m: any) => m.messageId === "m1");
    expect(bundle.blocks[0].content).toBe("前半");
    expect(bundle.blocks[0].state.isStreaming).toBe(true);

    // 增量：落盘的完整 assistant/message（含全部文本 + usage）
    applyEventsIncremental(store, "s1", [
      assistantMessage("t1", "m1", 2, [{ type: "text", text: "前半后半" }], {
        usage: { totalTokens: 9 },
      }),
    ]);

    const after = store.state.turns[0].messages.find((m: any) => m.messageId === "m1");
    expect(after.blocks[0].content).toBe("前半后半"); // 修复而非跳过
    expect(after.blocks[0].state.isStreaming).toBe(false);
    expect(after.metadata.usage).toEqual({ totalTokens: 9 });
    // 不产生重复 bundle
    expect(
      store.state.turns[0].messages.filter((m: any) => m.messageId === "m1"),
    ).toHaveLength(1);
  });

  it("重复应用同一批幂等：reasoning 时长不翻倍", () => {
    const store = createStore();
    const events = [
      turnStart("t1", 1),
      assistantMessage("t1", "m1", 2, [
        {
          type: "reasoning",
          summary: "想一想",
          timing: { startedAt: 1000, finishedAt: 2500 },
        },
      ]),
    ];

    applyEventsIncremental(store, "s1", events);
    const first = store.state.turns[0].messages[0].blocks[0].thinkingDurationMs;
    expect(first).toBe(1500);

    applyEventsIncremental(store, "s1", events);
    const second = store.state.turns[0].messages[0].blocks[0].thinkingDurationMs;
    expect(second).toBe(1500); // 不是 3000
    expect(store.state.turns[0].messages).toHaveLength(1);
  });

  it("已收尾回合被历史 turn/start 重放时不重新标成工作中", () => {
    const store = createStore();
    applyEventsIncremental(store, "s1", [
      turnStart("t1", 1),
      assistantMessage("t1", "m1", 2, [{ type: "text", text: "ok" }]),
      turnFinish("t1", 3),
    ]);
    expect(store.state.turns[0].state.isWorking).toBe(false);

    // 再应用一次 turn/start（增量批次从回合起点开始）
    applyEventsIncremental(store, "s1", [turnStart("t1", 1)]);
    expect(store.state.turns[0].state.isWorking).toBe(false);
  });

  it("批次从回合中间开始：用 startTurnId 播种游标，assistant 消息不丢", () => {
    const store = createStore();
    // 本地已有未闭合回合（live turn_start 到达过）
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);

    // 批次首事件不是 turn/start（缺口从回合中间开始）
    applyEventsIncremental(
      store,
      "s1",
      [assistantMessage("t1", "m1", 5, [{ type: "text", text: "补回" }])],
      { startTurnId: "t1" },
    );

    const turn = store.state.turns[0];
    expect(turn.messages.map((m: any) => m.messageId)).toEqual(["m1"]);
    expect(turn.messages[0].blocks[0].content).toBe("补回");
  });

  /**
   * 回归：增量补拉停在回合中段（批内没有 turn/finish）后，游标不得被清空。
   *
   * 清空后后续 live 帧（compression_end → 压缩结果卡）找不到宿主回合，会走
   * `turns.push({kind:'event'})` 变成排在会话末尾的独立事件回合（用户看到的效果：
   * 胶囊掉到整个回合最下方、"收敛一下… · 132m 3s" 状态行之上）。进行中的回合
   * 不会再收到 turn_start，游标一丢就只能靠切走再切回（foldEvents）才能纠正。
   */
  it("增量补拉停在回合中段：随后的 live 压缩结果卡仍落回宿主回合（不甩成末尾独立回合）", () => {
    const store = createStore();
    // 流式中的回合（live turn_start 到达过）
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    // 增量补拉一批回合中段事件（批内无 turn/finish，用 startTurnId 播种）
    applyEventsIncremental(
      store,
      "s1",
      [assistantMessage("t1", "m1", 5, [{ type: "text", text: "补回" }])],
      { startTurnId: "t1" },
    );
    // 之后 live 来一条压缩结果帧
    applyLiveChunk(store, "s1", {
      type: "compression_end",
      tier: "micro",
      seq: 9,
      pruneEvents: 2,
      thinkingStrippedCount: 3,
      compacted: false,
    } as any);

    // 没有新建独立事件回合：树里仍只有那个回合
    expect(store.state.turns).toHaveLength(1);
    expect(store.state.turns[0].kind).toBe("turn");
    // 卡片落在宿主回合内，且排在已有消息之后（原位）
    const msgs = store.state.turns[0].messages as any[];
    const cardIndex = msgs.findIndex((m) => m.metadata?.compressResult);
    expect(cardIndex).toBeGreaterThan(msgs.findIndex((m) => m.messageId === "m1"));
    expect(msgs[cardIndex].metadata.compressResult).toMatchObject({
      tier: "micro",
      pruneEvents: 2,
      thinkingStrippedCount: 3,
    });
  });

  it("增量批次以 turn/finish 收尾：游标清空，随后的 live 帧不再挂进已收尾回合", () => {
    const store = createStore();
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    applyEventsIncremental(
      store,
      "s1",
      [
        assistantMessage("t1", "m1", 5, [{ type: "text", text: "补回" }]),
        turnFinish("t1", 6),
      ],
      { startTurnId: "t1" },
    );
    expect(store.state.turns[0].state.isWorking).toBe(false);

    applyLiveChunk(store, "s1", {
      type: "compression_end",
      tier: "micro",
      seq: 10,
      pruneEvents: 1,
      thinkingStrippedCount: 0,
      compacted: false,
    } as any);

    // 已收尾回合不再接卡片（与改前一致）：卡片成为回合外的独立事件回合
    expect(
      (store.state.turns[0].messages as any[]).some((m) => m.metadata?.compressResult),
    ).toBe(false);
    expect(store.state.turns.some((t: any) => t.kind === "event")).toBe(true);
  });

  it("走 replay 模式：不刷计划缓存、不清待答卡", () => {
    const store = createStore();
    store.state.pendingAsks = {
      r1: { requestId: "r1", kind: "approval", questions: [] } as PendingAsk,
    };

    applyEventsIncremental(store, "s1", [
      turnStart("t1", 1),
      turnFinish("t1", 2),
    ]);

    expect(store.refreshPlans).not.toHaveBeenCalled();
    expect(store.state.pendingAsks).toBeDefined();
  });

  it("增量批记入 eventLog（load-more re-fold 不丢），且按 seq 去重", () => {
    const store = createStore();
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    const events = [
      turnStart("t1", 1),
      assistantMessage("t1", "m1", 2, [{ type: "text", text: "x" }]),
    ];

    applyEventsIncremental(store, "s1", events);
    const seqsAfterFirst = store.state.eventLog
      .map((e: any) => e.seq)
      .filter((s: any) => typeof s === "number");
    expect(seqsAfterFirst).toEqual([1, 2]);

    // 重复应用同一批：不重复记账
    applyEventsIncremental(store, "s1", events);
    const seqsAfterSecond = store.state.eventLog
      .map((e: any) => e.seq)
      .filter((s: any) => typeof s === "number");
    expect(seqsAfterSecond).toEqual([1, 2]);
  });
});

describe("catchUpIncrementally：增量优先 / 回退判定", () => {
  it("调用前已过期：不请求、不检查回退条件，也不推进水位", async () => {
    const store = createStore();
    const fetchTail = vi.fn();
    const hasStreamGap = vi.fn(() => true);
    const getAppliedSeq = vi.spyOn(store, "getAppliedSeq");
    const setAppliedSeq = vi.spyOn(store, "setAppliedSeq");

    const res = await catchUpIncrementally({
      store,
      sessionId: "s1",
      fetchTail,
      hasStreamGap,
      isCurrent: () => false,
    });

    expect(res).toEqual({ status: "cancelled" });
    expect(fetchTail).not.toHaveBeenCalled();
    expect(hasStreamGap).not.toHaveBeenCalled();
    expect(getAppliedSeq).not.toHaveBeenCalled();
    expect(setAppliedSeq).not.toHaveBeenCalled();
    expect(store.state.turns).toEqual([]);
    expect(store.state.eventLog).toEqual([]);
  });

  it.each([false, true])("在途请求过期：不应用、不推进水位，也不回退（hasMoreAfter=%s）", async (hasMoreAfter) => {
    const store = createStore();
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    store.state.appliedSeq = 4;
    const before = structuredClone(store.state);
    const setAppliedSeq = vi.spyOn(store, "setAppliedSeq");
    let resolveTail!: (value: EventsTailBatch) => void;
    const fetchTail = vi.fn(() => new Promise<EventsTailBatch>((resolve) => {
      resolveTail = resolve;
    }));
    let current = true;

    const pending = catchUpIncrementally({
      store,
      sessionId: "s1",
      fetchTail,
      isCurrent: () => current,
    });
    expect(fetchTail).toHaveBeenCalledWith({ afterSeq: 4, limit: 500 });
    current = false;
    resolveTail(batch([
      assistantMessage("t1", "m1", 5, [{ type: "text", text: "迟到内容" }]),
      turnFinish("t1", 6),
    ], { hasMoreAfter }));

    expect(await pending).toEqual({ status: "cancelled" });
    expect(store.state).toEqual(before);
    expect(setAppliedSeq).not.toHaveBeenCalled();
  });

  it("取消导致在途 fetch 拒绝：返回 cancelled，不误判为 fetch-failed", async () => {
    const store = createStore();
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    store.state.appliedSeq = 4;
    const before = structuredClone(store.state);
    const setAppliedSeq = vi.spyOn(store, "setAppliedSeq");
    const controller = new AbortController();
    const fetchTail = vi.fn(() => new Promise<EventsTailBatch>((_resolve, reject) => {
      controller.signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
    }));

    const pending = catchUpIncrementally({
      store,
      sessionId: "s1",
      fetchTail,
      isCurrent: () => !controller.signal.aborted,
    });
    controller.abort();

    expect(await pending).toEqual({ status: "cancelled" });
    expect(fetchTail).toHaveBeenCalledTimes(1);
    expect(store.state).toEqual(before);
    expect(setAppliedSeq).not.toHaveBeenCalled();
  });

  it("首个空批返回后、重试前过期：不发第二次请求", async () => {
    const store = createStore();
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    store.state.appliedSeq = 10;
    const fetchTail = vi.fn(async () => batch([], { endSeq: 10, tailSeq: 12 }));
    const isCurrent = vi.fn()
      .mockReturnValueOnce(true) // 开始
      .mockReturnValueOnce(true) // 首次请求前
      .mockReturnValueOnce(true) // 首次请求返回后
      .mockReturnValue(false); // 重试前

    const res = await catchUpIncrementally({ store, sessionId: "s1", fetchTail, isCurrent });

    expect(res).toEqual({ status: "cancelled" });
    expect(fetchTail).toHaveBeenCalledTimes(1);
    expect(store.state.appliedSeq).toBe(10);
    expect(store.state.turns[0].messages).toHaveLength(0);
  });

  it("实际应用前再次检查作用域：过期批次不写入树或水位", async () => {
    const store = createStore();
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    store.state.appliedSeq = 4;
    const before = structuredClone(store.state);
    const setAppliedSeq = vi.spyOn(store, "setAppliedSeq");
    const fetchTail = vi.fn(async () =>
      batch([assistantMessage("t1", "m1", 5, [{ type: "text", text: "迟到内容" }])]),
    );
    const isCurrent = vi.fn()
      .mockReturnValueOnce(true) // 开始
      .mockReturnValueOnce(true) // 首次请求前
      .mockReturnValueOnce(true) // 请求返回后
      .mockReturnValue(false); // 实际应用前

    const res = await catchUpIncrementally({ store, sessionId: "s1", fetchTail, isCurrent });

    expect(res).toEqual({ status: "cancelled" });
    expect(fetchTail).toHaveBeenCalledTimes(1);
    expect(store.state).toEqual(before);
    expect(setAppliedSeq).not.toHaveBeenCalled();
  });

  it("成功应用：事件并入树、水位推进到 tailSeq", async () => {
    const store = createStore();
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    store.state.appliedSeq = 4;

    const fetchTail = vi.fn(async () =>
      batch(
        [
          assistantMessage("t1", "m1", 5, [{ type: "text", text: "补齐" }]),
          turnFinish("t1", 6),
        ],
        { tailSeq: 6 },
      ),
    );

    const res = await catchUpIncrementally({ store, sessionId: "s1", fetchTail });

    expect(res.status).toBe("applied");
    expect(res.events).toHaveLength(2);
    expect(fetchTail).toHaveBeenCalledWith({ afterSeq: 4, limit: 500 });
    expect(store.state.turns[0].messages[0].blocks[0].content).toBe("补齐");
    expect(store.state.turns[0].state.isWorking).toBe(false);
    expect(store.state.appliedSeq).toBe(6);
  });

  it("已追平（空批且 tailSeq === 水位）：applied，不重复请求", async () => {
    const store = createStore();
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    store.state.appliedSeq = 10;
    const fetchTail = vi.fn(async () => batch([], { endSeq: 10, tailSeq: 10 }));

    const res = await catchUpIncrementally({ store, sessionId: "s1", fetchTail });

    expect(res.status).toBe("applied");
    expect(res.events).toEqual([]);
    expect(fetchTail).toHaveBeenCalledTimes(1);
    expect(store.state.appliedSeq).toBe(10);
  });

  it("空批但日志尾超前（读后并发追加）→ 重试一次拿到事件", async () => {
    const store = createStore();
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    store.state.appliedSeq = 10;

    const fetchTail = vi
      .fn()
      .mockResolvedValueOnce(batch([], { endSeq: 10, tailSeq: 12 }))
      .mockResolvedValueOnce(
        batch([assistantMessage("t1", "m1", 11, [{ type: "text", text: "追平" }])], {
          endSeq: 12,
          tailSeq: 12,
        }),
      );

    const res = await catchUpIncrementally({ store, sessionId: "s1", fetchTail });

    expect(res.status).toBe("applied");
    expect(res.events).toHaveLength(1);
    expect(fetchTail).toHaveBeenCalledTimes(2);
    expect(store.state.appliedSeq).toBe(12);
  });

  it("连续空批但日志尾超前 → read-gap（不把未返回的事件记成已应用）", async () => {
    const store = createStore();
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    store.state.appliedSeq = 10;
    const fetchTail = vi.fn(async () => batch([], { endSeq: 10, tailSeq: 12 }));

    const res = await catchUpIncrementally({ store, sessionId: "s1", fetchTail });

    expect(res.status).toBe("needs-full-reload");
    expect(res.reason).toBe("read-gap");
    expect(fetchTail).toHaveBeenCalledTimes(2);
    expect(store.state.appliedSeq).toBe(10);
  });

  it("日志回绕（空批 tailSeq 小于水位）→ log-rewound，水位不动", async () => {
    const store = createStore();
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    store.state.appliedSeq = 57;
    const fetchTail = vi.fn(async () => batch([], { endSeq: 57, tailSeq: 3 }));

    const res = await catchUpIncrementally({ store, sessionId: "s1", fetchTail });

    expect(res.status).toBe("needs-full-reload");
    expect(res.reason).toBe("log-rewound");
    expect(store.state.appliedSeq).toBe(57);
  });

  it("批尾越过日志尾（旧代次索引/并发截断）→ log-rewound", async () => {
    const store = createStore();
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    store.state.appliedSeq = 20;

    const res = await catchUpIncrementally({
      store,
      sessionId: "s1",
      fetchTail: async () =>
        batch([assistantMessage("t1", "m1", 21, [{ type: "text", text: "x" }])], {
          endSeq: 21,
          tailSeq: 20,
        }),
    });

    expect(res.status).toBe("needs-full-reload");
    expect(res.reason).toBe("log-rewound");
    expect(store.state.turns[0].messages).toHaveLength(0);
  });

  it("接缝不连续（批首跳过水位后的 seq）→ seq-gap，不应用", async () => {
    const store = createStore();
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    store.state.appliedSeq = 4;

    const res = await catchUpIncrementally({
      store,
      sessionId: "s1",
      fetchTail: async () =>
        batch([assistantMessage("t1", "m1", 6, [{ type: "text", text: "x" }])], {
          tailSeq: 6,
        }),
    });

    expect(res.status).toBe("needs-full-reload");
    expect(res.reason).toBe("seq-gap");
    expect(store.state.turns[0].messages).toHaveLength(0);
  });

  it("批内 seq 跳号 → seq-gap-in-batch，不应用", async () => {
    const store = createStore();
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    store.state.appliedSeq = 4;

    const res = await catchUpIncrementally({
      store,
      sessionId: "s1",
      fetchTail: async () =>
        batch(
          [
            assistantMessage("t1", "m1", 5, [{ type: "text", text: "a" }]),
            assistantMessage("t1", "m2", 7, [{ type: "text", text: "b" }]),
          ],
          { tailSeq: 7 },
        ),
    });

    expect(res.status).toBe("needs-full-reload");
    expect(res.reason).toBe("seq-gap-in-batch");
    expect(store.state.turns[0].messages).toHaveLength(0);
  });

  it("事件缺 seq → bad-response", async () => {
    const store = createStore();
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    store.state.appliedSeq = 4;

    const res = await catchUpIncrementally({
      store,
      sessionId: "s1",
      fetchTail: async () =>
        batch([{ type: "turn/finish", data: { turnId: "t1" } } as any], {
          endSeq: 5,
          tailSeq: 5,
        }),
    });

    expect(res.status).toBe("needs-full-reload");
    expect(res.reason).toBe("bad-response");
  });

  it("水位缺失 → 回退整页重拉", async () => {
    const store = createStore();
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    const fetchTail = vi.fn();

    const res = await catchUpIncrementally({ store, sessionId: "s1", fetchTail });

    expect(res.status).toBe("needs-full-reload");
    expect(res.reason).toBe("no-watermark");
    expect(fetchTail).not.toHaveBeenCalled();
  });

  it("补发缺口（拉取前已知）→ 回退整页重拉，不发请求", async () => {
    const store = createStore();
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    store.state.appliedSeq = 3;
    const fetchTail = vi.fn();

    const res = await catchUpIncrementally({
      store,
      sessionId: "s1",
      fetchTail,
      hasStreamGap: () => true,
    });

    expect(res.status).toBe("needs-full-reload");
    expect(res.reason).toBe("stream-gap");
    expect(fetchTail).not.toHaveBeenCalled();
  });

  it("补发缺口在拉取期间才立起（onopen 先于 connected）→ 仍回退，不应用", async () => {
    const store = createStore();
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    store.state.appliedSeq = 3;

    let gap = false;
    const res = await catchUpIncrementally({
      store,
      sessionId: "s1",
      fetchTail: async () => {
        gap = true; // 模拟补发首帧在 fetch 在飞时到达
        return batch([assistantMessage("t1", "m1", 4, [{ type: "text", text: "x" }])]);
      },
      hasStreamGap: () => gap,
    });

    expect(res.status).toBe("needs-full-reload");
    expect(res.reason).toBe("stream-gap");
    expect(store.state.turns[0].messages).toHaveLength(0);
  });

  it("多个未闭合回合 → 回退整页重拉（状态可疑）", async () => {
    const store = createStore();
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t2" } as any);
    store.state.appliedSeq = 3;
    const fetchTail = vi.fn();

    const res = await catchUpIncrementally({ store, sessionId: "s1", fetchTail });

    expect(res.status).toBe("needs-full-reload");
    expect(res.reason).toBe("multiple-open-turns");
    expect(fetchTail).not.toHaveBeenCalled();
  });

  it("批次不从 turn/start 开始且无未闭合回合 → 回退（否则会静默丢消息）", async () => {
    const store = createStore();
    // 本地只有一个已收尾回合（没有未闭合回合可播种）
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    applyLiveChunk(store, "s1", { type: "turn_end", turnId: "t1" } as any);
    store.state.appliedSeq = 3;
    expect(store.state.turns[0].state?.isWorking).toBe(false);

    const res = await catchUpIncrementally({
      store,
      sessionId: "s1",
      fetchTail: async () =>
        batch([assistantMessage("t1", "m1", 4, [{ type: "text", text: "x" }])]),
    });

    expect(res.status).toBe("needs-full-reload");
    expect(res.reason).toBe("cant-seed-turn-cursor");
    // 未静默应用
    expect(store.state.turns[0].messages).toHaveLength(0);
  });

  it("批次从回合中间开始且有唯一未闭合回合 → 正常应用", async () => {
    const store = createStore();
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    store.state.appliedSeq = 3;

    const res = await catchUpIncrementally({
      store,
      sessionId: "s1",
      fetchTail: async () =>
        batch([assistantMessage("t1", "m1", 4, [{ type: "text", text: "续" }])]),
    });

    expect(res.status).toBe("applied");
    expect(store.state.turns[0].messages[0].blocks[0].content).toBe("续");
  });

  it("缺口超过单批（hasMoreAfter）→ 回退整页重拉", async () => {
    const store = createStore();
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    store.state.appliedSeq = 1;

    const res = await catchUpIncrementally({
      store,
      sessionId: "s1",
      fetchTail: async () =>
        batch([assistantMessage("t1", "m1", 2, [{ type: "text", text: "x" }])], {
          hasMoreAfter: true,
        }),
    });

    expect(res.status).toBe("needs-full-reload");
    expect(res.reason).toBe("gap-too-large");
    // 未应用：树里没有该消息
    expect(store.state.turns[0].messages).toHaveLength(0);
  });

  it("拉取失败 / 坏响应 → 回退整页重拉", async () => {
    const store = createStore();
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    store.state.appliedSeq = 1;

    const failed = await catchUpIncrementally({
      store,
      sessionId: "s1",
      fetchTail: async () => {
        throw new Error("network");
      },
    });
    expect(failed.status).toBe("needs-full-reload");
    expect(failed.reason).toBe("fetch-failed");

    const bad = await catchUpIncrementally({
      store,
      sessionId: "s1",
      fetchTail: async () => ({ endSeq: 1, tailSeq: 1, hasMoreAfter: false } as any),
    });
    expect(bad.status).toBe("needs-full-reload");
    expect(bad.reason).toBe("bad-response");
  });

  it("批后并发写入（tailSeq 超前）→ 水位只推进到 endSeq，剩余留给下次", async () => {
    const store = createStore();
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    store.state.appliedSeq = 20;

    // hasMoreAfter=false（本批没有因 limit 截断），但批后又有新事件落盘 → tailSeq 超前
    await catchUpIncrementally({
      store,
      sessionId: "s1",
      fetchTail: async () =>
        batch([assistantMessage("t1", "m1", 21, [{ type: "text", text: "x" }])], {
          endSeq: 21,
          tailSeq: 25,
        }),
    });

    expect(store.state.appliedSeq).toBe(21);

    // 水位单调：更小的值不会回退
    store.setAppliedSeq("s1", 10);
    expect(store.state.appliedSeq).toBe(21);
  });

  it("已追平（endSeq === tailSeq）→ 水位推进到 tailSeq", async () => {
    const store = createStore();
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    store.state.appliedSeq = 20;

    await catchUpIncrementally({
      store,
      sessionId: "s1",
      fetchTail: async () =>
        batch([assistantMessage("t1", "m1", 21, [{ type: "text", text: "x" }])], {
          endSeq: 21,
          tailSeq: 21,
        }),
    });

    expect(store.state.appliedSeq).toBe(21);
  });
});

describe("catchUpIncrementally：跨回合批次的归因守卫", () => {
  // 与真实落库事件同形：assistant/message 不带 turnId，归属只由 turn 括号界定。
  const domainTurnStart = (turnId: string, seq: number) =>
    ({ type: "turn/start", seq, data: { turnId } }) as any;
  const domainTurnFinish = (turnId: string, seq: number) =>
    ({ type: "turn/finish", seq, data: { turnId, finishReason: "stop" } }) as any;
  const domainAssistant = (messageId: string, seq: number, text: string) =>
    ({
      type: "assistant/message",
      seq,
      data: { messageId, content: [{ type: "text", text }], metadata: {} },
    }) as any;

  const liveTurnStart = (store: ReturnType<typeof createStore>, turnId: string) =>
    applyLiveChunk(store, "s1", { type: "turn_start", turnId } as any);
  const liveTurnEnd = (store: ReturnType<typeof createStore>, turnId: string) =>
    applyLiveChunk(store, "s1", { type: "turn_end", turnId } as any);
  const messagesOf = (store: ReturnType<typeof createStore>, turnId: string) =>
    ((store.state.turns as any[]).find((t) => t.id === turnId)?.messages ?? []) as any[];

  it("水位停在上一回合中间：不得把上一回合尾部消息挂进当前回合", async () => {
    const store = createStore();
    // 本地树由 live 帧推进：T1 已收尾，T2 流式中（唯一未闭合回合）
    liveTurnStart(store, "t1");
    liveTurnEnd(store, "t1");
    liveTurnStart(store, "t2");
    // 初始快照页尾落在 T1 中间（例如打开会话时 T1 正在流式）
    store.state.appliedSeq = 2;

    const res = await catchUpIncrementally({
      store,
      sessionId: "s1",
      fetchTail: async () =>
        batch([
          domainAssistant("m1-tail", 3, "上一轮尾部"),
          domainTurnFinish("t1", 4),
          domainTurnStart("t2", 5),
          domainAssistant("m2", 6, "当前轮"),
        ]),
    });

    // 批首事件属于更早回合 T1，用 T2 播种会把 T1 的尾部消息挂进当前轮 → 必须整页重拉
    expect(res.status).toBe("needs-full-reload");
    expect(res.reason).toBe("batch-starts-before-open-turn");
    expect(messagesOf(store, "t2").map((m) => m.messageId)).not.toContain("m1-tail");
    // 未应用任何事件，水位原地不动（由整页快照重建后再复位）
    expect(store.state.appliedSeq).toBe(2);
  });

  it("水位在当前回合中间，首个边界是本回合的 turn/finish → 仍走增量", async () => {
    const store = createStore();
    liveTurnStart(store, "t1");
    store.state.appliedSeq = 3;

    const res = await catchUpIncrementally({
      store,
      sessionId: "s1",
      fetchTail: async () =>
        batch([domainAssistant("m1", 4, "补"), domainTurnFinish("t1", 5)]),
    });

    expect(res.status).toBe("applied");
    expect(messagesOf(store, "t1").map((m) => m.messageId)).toEqual(["m1"]);
    expect(store.state.turns[0].state.isWorking).toBe(false);
  });

  it("水位在当前回合中间、批内无回合边界 → 仍走增量", async () => {
    const store = createStore();
    liveTurnStart(store, "t1");
    store.state.appliedSeq = 3;

    const res = await catchUpIncrementally({
      store,
      sessionId: "s1",
      fetchTail: async () =>
        batch([domainAssistant("m1", 4, "a"), domainAssistant("m2", 5, "b")]),
    });

    expect(res.status).toBe("applied");
    expect(messagesOf(store, "t1").map((m) => m.messageId)).toEqual(["m1", "m2"]);
  });

  it("批内完成当前回合并开启下一回合：消息各归各回合", async () => {
    const store = createStore();
    liveTurnStart(store, "t1");
    store.state.appliedSeq = 3;

    const res = await catchUpIncrementally({
      store,
      sessionId: "s1",
      fetchTail: async () =>
        batch([
          domainAssistant("m1", 4, "当前轮尾部"),
          domainTurnFinish("t1", 5),
          domainTurnStart("t2", 6),
          domainAssistant("m2", 7, "下一轮"),
        ]),
    });

    expect(res.status).toBe("applied");
    expect(messagesOf(store, "t1").map((m) => m.messageId)).toEqual(["m1"]);
    expect(messagesOf(store, "t2").map((m) => m.messageId)).toEqual(["m2"]);
  });

  it("拉取期间回合集合变化（当前回合结束并开新回合）→ 回退整页重拉", async () => {
    const store = createStore();
    liveTurnStart(store, "t1");
    store.state.appliedSeq = 3;

    const res = await catchUpIncrementally({
      store,
      sessionId: "s1",
      fetchTail: async () => {
        // 拉取等待期间 live 帧先到：T1 收尾、T2 开始 → 拉取前的归因假设失效
        liveTurnEnd(store, "t1");
        liveTurnStart(store, "t2");
        return batch([domainAssistant("m1", 4, "补")]);
      },
    });

    expect(res.status).toBe("needs-full-reload");
    expect(res.reason).toBe("turn-changed-during-fetch");
    expect(messagesOf(store, "t1")).toHaveLength(0);
    // 批次没有进入 eventLog（否则之后 load-more re-fold 会按错误顺序折叠）
    expect(
      store.state.eventLog.filter((e: any) => typeof e.seq === "number"),
    ).toHaveLength(0);
  });
});

describe("catchUpIncrementally：beforeApply / markLoaded / 单次 commit 统计", () => {
  it("beforeApply 仅在真正应用非空批前同步调用一次（此时真实树尚未写入）", async () => {
    const store = createStore();
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    store.state.appliedSeq = 4;
    let messagesDuringBeforeApply = -1;
    const beforeApply = vi.fn(() => {
      messagesDuringBeforeApply = store.state.turns[0].messages.length;
    });

    const res = await catchUpIncrementally({
      store,
      sessionId: "s1",
      beforeApply,
      fetchTail: async () =>
        batch([
          assistantMessage("t1", "m1", 5, [{ type: "text", text: "补" }]),
          turnFinish("t1", 6),
        ]),
    });

    expect(res.status).toBe("applied");
    expect(beforeApply).toHaveBeenCalledTimes(1);
    expect(messagesDuringBeforeApply).toBe(0);
    expect(store.state.turns[0].messages).toHaveLength(1);
  });

  it("取消 / 空批已追平 / 回退分支都不调用 beforeApply", async () => {
    const store = createStore();
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    store.state.appliedSeq = 4;
    const beforeApply = vi.fn();

    // 取消
    const cancelled = await catchUpIncrementally({
      store,
      sessionId: "s1",
      beforeApply,
      isCurrent: () => false,
      fetchTail: vi.fn(),
    });
    expect(cancelled).toEqual({ status: "cancelled" });

    // 空批且已追平
    const caughtUp = await catchUpIncrementally({
      store,
      sessionId: "s1",
      beforeApply,
      fetchTail: async () => batch([], { endSeq: 4, tailSeq: 4 }),
    });
    expect(caughtUp.status).toBe("applied");
    expect(caughtUp.fetchedEvents).toBe(0);
    expect(caughtUp.stats).toEqual({
      events: 0,
      applied: 0,
      iterations: 0,
      turnsBefore: 1,
      turnsAfter: 1,
    });

    // 回退（日志回绕）
    const rewound = await catchUpIncrementally({
      store,
      sessionId: "s1",
      beforeApply,
      fetchTail: async () => batch([], { endSeq: 4, tailSeq: 3 }),
    });
    expect(rewound.status).toBe("needs-full-reload");
    expect(beforeApply).not.toHaveBeenCalled();
  });

  it("回退分支带上 fetchedEvents 与 stats.turnsBefore（不应用、不调用 beforeApply）", async () => {
    const store = createStore();
    applyLiveChunk(store, "s1", { type: "turn_start", turnId: "t1" } as any);
    store.state.appliedSeq = 20;
    const beforeApply = vi.fn();

    const res = await catchUpIncrementally({
      store,
      sessionId: "s1",
      beforeApply,
      fetchTail: async () =>
        batch([assistantMessage("t1", "m1", 21, [{ type: "text", text: "x" }])], {
          endSeq: 21,
          tailSeq: 20,
        }),
    });

    expect(res.status).toBe("needs-full-reload");
    expect(res.reason).toBe("log-rewound");
    expect(res.fetchedEvents).toBe(1);
    expect(res.stats).toEqual({
      events: 1,
      applied: 0,
      iterations: 0,
      turnsBefore: 1,
      turnsAfter: 1,
    });
    expect(beforeApply).not.toHaveBeenCalled();
    expect(store.state.turns[0].messages).toHaveLength(0);
  });

  it("真实 Pinia store：markLoaded 与投影/水位同一次 commit，返回 fetchedEvents/stats", async () => {
    setActivePinia(createPinia());
    const real = useSessionStore();
    const state = real.getSessionState("s1");
    state.turns = [
      {
        id: "t1",
        kind: "turn",
        metadata: {},
        visible: true,
        messages: [],
        state: { isWorking: true },
      } as any,
    ];
    state.eventLog = [];
    real.setAppliedSeq("s1", 4);
    const originalCommit = real.commitSessionProjection;
    const commitSpy = vi.spyOn(real, "commitSessionProjection");
    let loadedBeforeApply: boolean | undefined;
    let loadedAtCommit: boolean | undefined;
    commitSpy.mockImplementation((sid, patch) => {
      loadedAtCommit = real.getSessionState("s1").loaded;
      originalCommit(sid, patch);
    });

    const res = await catchUpIncrementally({
      store: real,
      sessionId: "s1",
      markLoaded: true,
      beforeApply: () => {
        loadedBeforeApply = real.getSessionState("s1").loaded;
      },
      fetchTail: async () =>
        batch(
          [
            assistantMessage("t1", "m1", 5, [{ type: "text", text: "补齐" }]),
            turnFinish("t1", 6),
          ],
          { tailSeq: 6 },
        ),
    });

    expect(res.status).toBe("applied");
    expect(res.fetchedEvents).toBe(2);
    expect(res.stats).toEqual({
      events: 2,
      applied: 2,
      iterations: 2,
      turnsBefore: 1,
      turnsAfter: 1,
    });
    expect(commitSpy).toHaveBeenCalledTimes(1);
    const patch = commitSpy.mock.calls[0][1] as any;
    expect(patch.loaded).toBe(true);
    expect(patch.appliedSeq).toEqual({ mode: "max", value: 6 });
    expect(patch.turns).toHaveLength(1);
    expect(patch.eventLog.map((e: any) => e.seq)).toEqual([5, 6]);
    expect(loadedBeforeApply).toBeUndefined();
    expect(loadedAtCommit).toBeUndefined(); // loaded 与投影同一次 commit，不是提前写

    const after = real.getSessionState("s1");
    expect(after.loaded).toBe(true);
    expect(after.appliedSeq).toBe(6);
    expect(after.turns[0].messages[0].blocks[0].content).toBe("补齐");
    expect(after.turns[0].state?.isWorking).toBe(false);
  });

  it("真实 Pinia store：空批已追平 + markLoaded 时只提交 loaded（不投影事件）", async () => {
    setActivePinia(createPinia());
    const real = useSessionStore();
    real.getSessionState("s1");
    real.setAppliedSeq("s1", 10);
    const commitSpy = vi.spyOn(real, "commitSessionProjection");

    const res = await catchUpIncrementally({
      store: real,
      sessionId: "s1",
      markLoaded: true,
      fetchTail: async () => batch([], { endSeq: 10, tailSeq: 10 }),
    });

    expect(res).toEqual({
      status: "applied",
      events: [],
      fetchedEvents: 0,
      stats: { events: 0, applied: 0, iterations: 0, turnsBefore: 0, turnsAfter: 0 },
    });
    expect(commitSpy).toHaveBeenCalledTimes(1);
    expect(commitSpy.mock.calls[0][1]).toEqual({ loaded: true });
    expect(real.getSessionState("s1").loaded).toBe(true);
  });
});
