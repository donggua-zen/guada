/**
 * 端到端等价：**逐帧 delta** 与 **绝对态 block_state** 必须得到同一棵树。
 *
 * 这是整套改动的黄金不变量：
 *   reduce(deltas) ≡ reduce(block_state)
 * 它同时锁住"补发只给整值"、"应用是覆盖而非追加"、"重复应用幂等"三件事。
 */
import { describe, it, expect } from "vitest";
import { applyLiveChunk, type ProjectorSessionStore } from "./streamProjector";

const SID = "s1";
const TID = "t1";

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

/** 只比较"内容面"：block 的正文/思考/tool 参数，不比较瞬时状态 */
function snapshotTree(state: any) {
  const blocks: Array<Record<string, unknown>> = [];
  for (const turn of state.turns) {
    for (const msg of turn.messages ?? []) {
      for (const b of msg.blocks ?? []) {
        blocks.push({
          messageId: msg.messageId,
          index: b.blockIndex,
          content: b.content ?? null,
          reasoning: b.reasoningContent ?? null,
          toolCalls: (b.metadata?.toolCalls ?? []).map((tc: any) => ({
            id: tc.id,
            name: tc.name,
            arguments: tc.arguments,
          })),
        });
      }
    }
  }
  blocks.sort(
    (a, b) =>
      String(a.messageId).localeCompare(String(b.messageId)) ||
      Number(a.index) - Number(b.index),
  );
  return blocks;
}

/** 固定种子的伪随机（失败时 seed 可复现） */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type BlockSpec = {
  index: number;
  kind: "text" | "reasoning" | "tool";
  toolCallId?: string;
  name?: string;
  pieces: string[];
};

/** 基线：逐帧 delta 应用（作为对照物） */
function applyDeltas(store: ProjectorSessionStore, mid: string, blocks: BlockSpec[]) {
  applyLiveChunk(store, SID, { type: "turn_start", turnId: TID } as any);
  for (const block of blocks) {
    applyLiveChunk(store, SID, {
      type: "block_start",
      messageId: mid,
      turnId: TID,
      index: block.index,
      blockType: block.kind === "tool" ? "tool" : block.kind,
    } as any);
    for (const piece of block.pieces) {
      if (block.kind === "tool") {
        applyLiveChunk(store, SID, {
          type: "tool_call_delta",
          messageId: mid,
          turnId: TID,
          index: block.index,
          toolCallId: block.toolCallId,
          name: block.name,
          argumentsDelta: piece,
        } as any);
      } else {
        applyLiveChunk(store, SID, {
          type: block.kind === "reasoning" ? "reasoning_delta" : "text_delta",
          messageId: mid,
          turnId: TID,
          index: block.index,
          text: piece,
        } as any);
      }
    }
  }
}

/** 补发路径：block_start（后端的非增量帧）+ 每块一条绝对态，且重复下发以验证幂等 */
function applyAbsolute(store: ProjectorSessionStore, mid: string, blocks: BlockSpec[]) {
  applyLiveChunk(store, SID, { type: "turn_start", turnId: TID } as any);
  // 真实尾部同时包含 block_start（建块、空块也存在）
  for (const block of blocks) {
    applyLiveChunk(store, SID, {
      type: "block_start",
      messageId: mid,
      turnId: TID,
      index: block.index,
      blockType: block.kind,
    } as any);
  }
  for (const block of blocks) {
    const text = block.pieces.join("");
    // 与后端一致：没有产出内容的块不会产生记录，也就不会补绝对态
    if (text === "") continue;
    const frame =
      block.kind === "tool"
        ? {
            type: "block_state",
            turnId: TID,
            messageId: mid,
            index: block.index,
            blockType: "tool",
            toolCallId: block.toolCallId,
            name: block.name,
            arguments: text,
          }
        : {
            type: "block_state",
            turnId: TID,
            messageId: mid,
            index: block.index,
            blockType: block.kind,
            text,
          };
    applyLiveChunk(store, SID, frame as any);
    applyLiveChunk(store, SID, frame as any); // 幂等：重复下发结果不变
  }
}

describe("E. delta 与绝对态等价", () => {
  it("E1 三块（思考/正文/工具）逐帧 vs 绝对态：树完全一致", () => {
    const blocks: BlockSpec[] = [
      { index: 0, kind: "reasoning", pieces: ["想", "一", "想"] },
      { index: 1, kind: "text", pieces: ["正", "文", "内", "容"] },
      {
        index: 2,
        kind: "tool",
        toolCallId: "call_1",
        name: "subagent_spawn",
        pieces: ['{"name":', '"调研"}'],
      },
    ];

    const ref = createStore();
    applyDeltas(ref.store, "m1", blocks);
    const cand = createStore();
    applyAbsolute(cand.store, "m1", blocks);

    expect(snapshotTree(cand.state)).toEqual(snapshotTree(ref.state));
  });

  it("E2 绝对态之后到达的新 delta：等价于逐帧全量", () => {
    const first: BlockSpec[] = [
      { index: 0, kind: "text", pieces: ["A", "B", "C"] },
    ];
    const ref = createStore();
    applyDeltas(ref.store, "m1", first);
    applyLiveChunk(ref.store, SID, {
      type: "text_delta",
      messageId: "m1",
      turnId: TID,
      index: 0,
      text: "D",
    } as any);

    const cand = createStore();
    applyAbsolute(cand.store, "m1", first);
    applyLiveChunk(cand.store, SID, {
      type: "text_delta",
      messageId: "m1",
      turnId: TID,
      index: 0,
      text: "D",
    } as any);

    expect(snapshotTree(cand.state)).toEqual(snapshotTree(ref.state));
  });

  it("E3 随机化 50 轮：多块交错 + 随机长度，delta 树 ≡ 绝对态树", () => {
    for (let seed = 1; seed <= 50; seed += 1) {
      const rand = mulberry32(seed);
      const blockCount = 1 + Math.floor(rand() * 4);
      const blocks: BlockSpec[] = [];
      for (let i = 0; i < blockCount; i += 1) {
        const roll = rand();
        const kind = roll < 0.4 ? "text" : roll < 0.7 ? "reasoning" : "tool";
        const pieceCount = Math.floor(rand() * 80);
        const pieces: string[] = [];
        for (let p = 0; p < pieceCount; p += 1) {
          pieces.push(kind === "tool" ? `"k${p}":${p},` : `B${i}-T${p}|`);
        }
        blocks.push({
          index: i,
          kind: kind as BlockSpec["kind"],
          toolCallId: kind === "tool" ? `call_${i}` : undefined,
          name: kind === "tool" ? "read" : undefined,
          pieces,
        });
      }

      const ref = createStore();
      applyDeltas(ref.store, "m1", blocks);
      const cand = createStore();
      applyAbsolute(cand.store, "m1", blocks);

      const refTree = snapshotTree(ref.state);
      expect(refTree, `seed=${seed}`).toEqual(snapshotTree(cand.state));
    }
  });
});
