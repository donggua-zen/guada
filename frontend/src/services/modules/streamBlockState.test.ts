/**
 * 前端对「绝对态帧 block_state」的应用契约。
 *
 * 守住的不变量：
 * - 应用 = **覆盖**（不是追加）：同帧重复应用幂等，游标落在中间也不会重复前缀；
 * - tool 参数是绝对值；
 * - 不进 eventLog（否则 load-more re-fold 会用旧态覆盖已落库消息）。
 */
import { describe, it, expect } from "vitest";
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
