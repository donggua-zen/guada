/**
 * 前端对「绝对态帧 block_state」的应用契约。
 *
 * 守住的不变量：
 * - 应用 = **覆盖**（不是追加）：同帧重复应用幂等，游标落在中间也不会重复前缀；
 * - tool 参数是绝对值；
 * - 不进 eventLog（否则 load-more re-fold 会用旧态覆盖已落库消息）。
 */
import { describe, it, expect, vi } from "vitest";
import { applyLiveChunk, type ProjectorSessionStore } from "./streamProjector";

const SID = "s1";
const TID = "t1";
const MID = "m1";

function createStore() {
  const state: any = { loaded: true, turns: [] as any[], eventLog: [] as any[] };
  const store = {
    getSessionState: () => state,
    getTurns: () => state.turns,
    setTurns: (_sid: string, t: any[]) => {
      state.turns = t;
    },
    deleteTurnById: () => {},
    setSessionIsCompressing: () => {},
    sessionIsCompressing: () => false,
    sessionIsStreaming: () => true,
    upsertSessionPendingAsk: () => {},
    removeSessionPendingAsk: () => {},
    clearSessionPendingAsks: () => {},
    peekSessionPendingAskQueue: () => [],
    applyRemotePlanEnabled: () => {},
    refreshPlans: () => {},
  } as ProjectorSessionStore;
  return { store, state };
}

const token = (i: number) => `T${String(i).padStart(4, "0")}|`;
const blockText = (text: string, turnId = TID, messageId = MID, index = 0) =>
  ({ type: "block_state", turnId, messageId, index, blockType: "text", text }) as any;

/** 思考块绝对态；省略 completed 即模拟未声明完成度的旧帧 */
const reasoningState = (text: string, completed?: boolean, index = 0) =>
  ({
    type: "block_state",
    turnId: TID,
    messageId: MID,
    index,
    blockType: "reasoning",
    text,
    ...(completed !== undefined ? { completed } : {}),
  }) as any;

function textOf(state: any, messageId = MID): string {
  for (const turn of state.turns) {
    for (const msg of turn.messages ?? []) {
      if (msg.messageId !== messageId) continue;
      return (msg.blocks ?? []).map((b: any) => b.content ?? "").join("");
    }
  }
  return "";
}

function blockOf(state: any, index = 0, messageId = MID): any {
  for (const turn of state.turns) {
    for (const msg of turn.messages ?? []) {
      if (msg.messageId !== messageId) continue;
      return (msg.blocks ?? []).find((b: any) => b.blockIndex === index);
    }
  }
  return undefined;
}

describe("F. block_state 应用语义", () => {
  it("F1 绝对覆盖：不叠加之前的内容", () => {
    const { store, state } = createStore();
    applyLiveChunk(store, SID, { type: "turn_start", turnId: TID } as any);
    applyLiveChunk(store, SID, blockText("旧内容"));
    applyLiveChunk(store, SID, blockText("新内容"));
    expect(textOf(state)).toBe("新内容");
  });

  it("F2 幂等：同一帧应用两次，文本不变", () => {
    const { store, state } = createStore();
    applyLiveChunk(store, SID, { type: "turn_start", turnId: TID } as any);
    applyLiveChunk(store, SID, blockText("同一份"));
    applyLiveChunk(store, SID, blockText("同一份"));
    expect(textOf(state)).toBe("同一份");
  });

  it("F3 游标落在中间：先收到 #1..#100 的 delta，再来 #200 的绝对态 → 无重复前缀", () => {
    const { store, state } = createStore();
    applyLiveChunk(store, SID, { type: "turn_start", turnId: TID } as any);
    applyLiveChunk(store, SID, {
      type: "block_start",
      messageId: MID,
      turnId: TID,
      index: 0,
      blockType: "text",
    } as any);
    for (let i = 1; i <= 100; i += 1) {
      applyLiveChunk(store, SID, {
        type: "text_delta",
        messageId: MID,
        turnId: TID,
        index: 0,
        text: token(i),
      } as any);
    }
    applyLiveChunk(store, SID, blockText(Array.from({ length: 200 }, (_, i) => token(i + 1)).join("")));

    const text = textOf(state);
    const expected = Array.from({ length: 200 }, (_, i) => token(i + 1)).join("");
    expect(text).toBe(expected);
    // 逐段只出现一次（防止前缀重复）
    expect(text.split(token(1)).length - 1).toBe(1);
    expect(text.split(token(200)).length - 1).toBe(1);
  });

  it("F4 绝对态之后的新 delta 继续追加", () => {
    const { store, state } = createStore();
    applyLiveChunk(store, SID, { type: "turn_start", turnId: TID } as any);
    applyLiveChunk(store, SID, blockText("A"));
    applyLiveChunk(store, SID, {
      type: "text_delta",
      messageId: MID,
      turnId: TID,
      index: 0,
      text: "B",
    } as any);
    expect(textOf(state)).toBe("AB");
  });

  it("F5 tool 参数是绝对值：与已有 delta 混用不翻倍", () => {
    const { store, state } = createStore();
    applyLiveChunk(store, SID, { type: "turn_start", turnId: TID } as any);
    applyLiveChunk(store, SID, {
      type: "tool_call_delta",
      messageId: MID,
      turnId: TID,
      index: 1,
      toolCallId: "call_1",
      name: "subagent_spawn",
      argumentsDelta: '{"name":',
    } as any);
    applyLiveChunk(store, SID, {
      type: "block_state",
      turnId: TID,
      messageId: MID,
      index: 1,
      blockType: "tool",
      toolCallId: "call_1",
      name: "subagent_spawn",
      arguments: '{"name":"调研"}',
    } as any);

    const block = blockOf(state, 1);
    expect(block.metadata.toolCalls[0]).toMatchObject({
      id: "call_1",
      name: "subagent_spawn",
      arguments: '{"name":"调研"}',
    });
  });

  it("F6 不进 eventLog（否则 re-fold 会用旧态覆盖落库消息）", () => {
    const { store, state } = createStore();
    applyLiveChunk(store, SID, { type: "turn_start", turnId: TID } as any);
    applyLiveChunk(store, SID, blockText("在飞"));
    // 终态事件（turn_start 等）照常记账，但绝对态不得进入事件数组
    expect(state.eventLog.length).toBeGreaterThan(0);
    expect(state.eventLog.every((e: any) => e.type !== "block_state")).toBe(true);
  });

  it("F7 绝对态描述仍在输出的块：保持流式视觉", () => {
    const { store, state } = createStore();
    applyLiveChunk(store, SID, { type: "turn_start", turnId: TID } as any);
    applyLiveChunk(store, SID, blockText("在飞"));
    expect(blockOf(state, 0)?.state?.isStreaming).toBe(true);
  });

  it("F8 回合不存在时安全忽略（补发早于 turn_start 的异常顺序）", () => {
    const { store, state } = createStore();
    expect(() => applyLiveChunk(store, SID, blockText("孤儿"))).not.toThrow();
    expect(state.turns).toHaveLength(0);
  });
});

describe("F+. 思考块的绝对态：瞬态复原", () => {
  it("F9 思考中补发绝对态：保持思考态，后续 delta 继续追加（切走再切回的复现）", () => {
    const { store, state } = createStore();
    applyLiveChunk(store, SID, { type: "turn_start", turnId: TID } as any);
    applyLiveChunk(store, SID, {
      type: "block_start",
      messageId: MID,
      turnId: TID,
      index: 0,
      blockType: "reasoning",
    } as any);
    applyLiveChunk(store, SID, {
      type: "reasoning_delta",
      messageId: MID,
      turnId: TID,
      index: 0,
      text: "先想",
    } as any);
    const startedAt = blockOf(state, 0)?.thinkingStartedAt;
    expect(startedAt).toEqual(expect.any(Number));

    // 补发的绝对态覆盖全文，但思考不能被判成已结束
    applyLiveChunk(store, SID, reasoningState("先想一想", false));
    expect(blockOf(state, 0)?.reasoningContent).toBe("先想一想");
    expect(blockOf(state, 0)?.state?.isThinking).toBe(true);
    // 秒表锚点沿用首次 block_start 的本地时钟，不从 0 重新起跳
    expect(blockOf(state, 0)?.thinkingStartedAt).toBe(startedAt);

    applyLiveChunk(store, SID, {
      type: "reasoning_delta",
      messageId: MID,
      turnId: TID,
      index: 0,
      text: "继续",
    } as any);
    expect(blockOf(state, 0)?.reasoningContent).toBe("先想一想继续");
    expect(blockOf(state, 0)?.state?.isThinking).toBe(true);
  });

  it("F10 已收 block_end 的思考块补发绝对态：保持已思考", () => {
    const { store, state } = createStore();
    applyLiveChunk(store, SID, { type: "turn_start", turnId: TID } as any);
    applyLiveChunk(store, SID, reasoningState("想完了", true));
    expect(blockOf(state, 0)?.reasoningContent).toBe("想完了");
    expect(blockOf(state, 0)?.state?.isThinking).toBe(false);
  });

  it("F11 正文 / 工具块已有产出的绝对态：复位组内思考态（与实时路径同规则）", () => {
    // 正文：思考已让位但 block_end[reasoning] 尚未到达
    const textCase = createStore();
    applyLiveChunk(textCase.store, SID, { type: "turn_start", turnId: TID } as any);
    applyLiveChunk(textCase.store, SID, reasoningState("想一想", false));
    applyLiveChunk(textCase.store, SID, blockText("正文", TID, MID, 1));
    expect(blockOf(textCase.state, 0)?.state?.isThinking).toBe(false);
    expect(blockOf(textCase.state, 1)?.content).toBe("正文");

    // 工具：同一条规则
    const toolCase = createStore();
    applyLiveChunk(toolCase.store, SID, { type: "turn_start", turnId: TID } as any);
    applyLiveChunk(toolCase.store, SID, reasoningState("想一想", false));
    applyLiveChunk(toolCase.store, SID, {
      type: "block_state",
      turnId: TID,
      messageId: MID,
      index: 1,
      blockType: "tool",
      toolCallId: "call_1",
      name: "read_file",
      arguments: "{}",
    } as any);
    expect(blockOf(toolCase.state, 0)?.state?.isThinking).toBe(false);
  });

  it("F12 幂等：重复应用不改写思考态与锚点，block_end 收口后时长只计一次", () => {
    const { store, state } = createStore();
    applyLiveChunk(store, SID, { type: "turn_start", turnId: TID } as any);
    applyLiveChunk(store, SID, reasoningState("想一想", false));
    const anchor = blockOf(state, 0)?.thinkingStartedAt;
    expect(anchor).toEqual(expect.any(Number));

    applyLiveChunk(store, SID, reasoningState("想一想", false));
    applyLiveChunk(store, SID, reasoningState("想一想", false));
    expect(blockOf(state, 0)?.state?.isThinking).toBe(true);
    expect(blockOf(state, 0)?.thinkingStartedAt).toBe(anchor);
    expect(blockOf(state, 0)?.thinkingDurationMs).toBeNull();

    applyLiveChunk(store, SID, {
      type: "block_end",
      messageId: MID,
      turnId: TID,
      index: 0,
      block: {
        type: "reasoning",
        summary: "想一想",
        timing: { startedAt: 1000, finishedAt: 4500 },
      },
    } as any);
    expect(blockOf(state, 0)?.state?.isThinking).toBe(false);
    expect(blockOf(state, 0)?.thinkingDurationMs).toBe(3500);

    // 收口后再补发一次（快照 commit 会重发）：时长不被改写，思考态不被重新点亮
    applyLiveChunk(store, SID, reasoningState("想一想", true));
    expect(blockOf(state, 0)?.state?.isThinking).toBe(false);
    expect(blockOf(state, 0)?.thinkingDurationMs).toBe(3500);
  });

  it("F13 帧未声明 completed：按仍在输出处理，由后续正文帧复位", () => {
    const { store, state } = createStore();
    applyLiveChunk(store, SID, { type: "turn_start", turnId: TID } as any);
    applyLiveChunk(store, SID, reasoningState("想一想"));
    expect(blockOf(state, 0)?.state?.isThinking).toBe(true);
    applyLiveChunk(store, SID, blockText("正文", TID, MID, 1));
    expect(blockOf(state, 0)?.state?.isThinking).toBe(false);
  });

  it("F14 帧带已输出时长：回推秒表起点（整页重建后本地起点已丢）", () => {
    const { store, state } = createStore();
    const now = vi.spyOn(Date, "now").mockReturnValue(50_000);
    try {
      applyLiveChunk(store, SID, { type: "turn_start", turnId: TID } as any);
      // 整页重建：尾部先重放 block_start，它记下的只是重放时刻
      applyLiveChunk(store, SID, {
        type: "block_start",
        messageId: MID,
        turnId: TID,
        index: 0,
        blockType: "reasoning",
      } as any);
      expect(blockOf(state, 0)?.thinkingStartedAt).toBe(50_000);

      // 已思考 40s：起点回推到 10s，而不是从重放时刻的 0 起跳
      applyLiveChunk(store, SID, { ...reasoningState("想一想", false), elapsedMs: 40_000 });
      expect(blockOf(state, 0)?.thinkingStartedAt).toBe(10_000);
      expect(blockOf(state, 0)?.state?.isThinking).toBe(true);

      // 稍后重发（快照 commit 会再发一次）：起点仍指向同一时刻，不随重发漂移
      now.mockReturnValue(50_200);
      applyLiveChunk(store, SID, { ...reasoningState("想一想", false), elapsedMs: 40_200 });
      expect(blockOf(state, 0)?.thinkingStartedAt).toBe(10_000);
    } finally {
      now.mockRestore();
    }
  });
});
