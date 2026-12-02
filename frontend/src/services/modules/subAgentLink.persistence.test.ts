/**
 * 子代理关联键的持久性回归用例。
 *
 *  A. 流式 delta + block_end + 整页快照（页 + 被覆盖的 tail）：正文内容完整、不翻倍
 *     —— 说明"chunk 丢帧"不会丢内容（终态由 block_end / assistant/message 覆盖）。
 *  B. subagent_link 写入后，切会话往返的增量补拉会重放 assistant/message：
 *     该事件会把块对象整体重建，`subAgentLink`（来源不落库）必须随之保留。
 *
 * 数据按真实后端形态构造：领域事件顺序取 session-3d512e0e 的真实落库顺序
 * （turn/start → user/message → step/start → assistant/message → context/stats → tool/result → step/end）。
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("@/services/ApiService", () => ({ apiService: {} }));

import {
  applyEventsIncremental,
  applyLiveChunk,
  foldEvents,
} from "./streamProjector";
import { applySessionSnapshot } from "./sessionSnapshot";
import { resolveSubAgentLink } from "@/utils/subAgentLink";

const SID = "s-input";
const TID = "turn-1";
const MID = "m_a1";
const TCID = "call_080b35d8ad574e2c97ab4d7d35a0bc1c";
const SUB = "session-ec1970da-7773-494f-a76e-23de19f073cd";
const TASK = "在工作区项目源码中独立调研现有中控轨迹审计页面";

/** 最小 store 替身：契约与真实 store 同形（对齐 streamProjector.test.ts 的 createStore） */
function createStore() {
  // 断言按"目标存在"书写，mock 内部放宽为 any，但仍编译期实现投影器接口
  const state = {
    loaded: true,
    turns: [] as any[],
    eventLog: [] as any[],
    pendingAsks: undefined as any,
    subAgentLinks: undefined as any,
    appliedSeq: undefined as number | undefined,
  };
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
    upsertSubAgentLink: (_sid: string, toolCallId: string, link: any) => {
      state.subAgentLinks = { ...(state.subAgentLinks ?? {}), [toolCallId]: link };
    },
    clearSubAgentLinks: () => {
      state.subAgentLinks = undefined;
    },
    applyRemotePlanEnabled: () => {},
    refreshPlans: () => {},
    getAppliedSeq: () => state.appliedSeq,
    setAppliedSeq: (_sid: string, seq: number) => {
      state.appliedSeq = seq;
    },
    resetAppliedSeq: (_sid: string, seq?: number) => {
      state.appliedSeq = seq;
    },
  };
  return { store: store as any, state };
}

/** 落库事件页（形态与 JSONL 一致） */
function persistedPage(text: string) {
  return [
    { type: "turn/start", seq: 1, time: 1000, data: { turnId: TID, modelName: "gpt6.1-sol" } },
    {
      type: "user/message",
      seq: 2,
      time: 1001,
      data: { messageId: "u_1", turnId: TID, blocks: [{ type: "text", text: "分析中控轨迹审计页面" }] },
    },
    { type: "step/start", seq: 3, time: 1002, data: { turnId: TID } },
    {
      type: "assistant/message",
      seq: 4,
      time: 1003,
      data: {
        messageId: MID,
        content: [
          { type: "text", text },
          {
            type: "tool-call",
            toolCallId: TCID,
            name: "subagent_spawn",
            arguments: JSON.stringify({ agentId: "generic", mode: "foreground", name: "审计轨迹源码调研", task: TASK }),
          },
        ],
        metadata: { finishReason: "tool_calls" },
      },
    },
    { type: "context/stats", seq: 5, time: 1004, data: { turnId: TID, usedTokens: 100 } },
  ] as any[];
}

/** 实时帧：同一 assistant 消息的流式增量 + 完整块 */
function liveChunks(text: string) {
  return [
    { type: "turn_start", turnId: TID, modelName: "gpt6.1-sol" },
    { type: "block_start", messageId: MID, turnId: TID, index: 0, blockType: "text" },
    ...text.match(/[\s\S]{1,6}/g)!.map((seg) => ({
      type: "text_delta",
      messageId: MID,
      turnId: TID,
      index: 0,
      text: seg,
    })),
    { type: "tool_call_delta", messageId: MID, turnId: TID, index: 1, toolCallId: TCID, name: "subagent_spawn", argumentsDelta: '{"name":"审计轨迹源码调研"}' },
    {
      type: "block_end",
      messageId: MID,
      turnId: TID,
      index: 1,
      block: { type: "tool-call", toolCallId: TCID, name: "subagent_spawn", arguments: '{"name":"审计轨迹源码调研","task":"x"}' },
    },
  ] as any[];
}

/** 取树里那条 tool-call 条目（与渲染层读的是同一个对象） */
function toolCallEntry(state: { turns: any[] }) {
  for (const turn of state.turns) {
    for (const msg of turn.messages ?? []) {
      for (const block of msg.blocks ?? []) {
        for (const tc of block.metadata?.toolCalls ?? []) {
          if (tc.id === TCID) return tc;
        }
      }
    }
  }
  return undefined;
}

function textOf(state: { turns: any[] }) {
  for (const turn of state.turns) {
    for (const msg of turn.messages ?? []) {
      if (msg.messageId !== MID) continue;
      return (msg.blocks ?? [])
        .filter((b: any) => typeof b.content === "string" && b.content)
        .map((b: any) => b.content)
        .join("");
    }
  }
  return "";
}

describe("A. chunk 是否有损（正文口径）", () => {
  it("实时 delta 拼出正文；随后整页快照（页 + 被覆盖的 tail）不重复、不缺字", () => {
    const { store, state } = createStore();
    // 1) 实时：先来一版流式内容
    for (const chunk of liveChunks("我先看看")) applyLiveChunk(store, SID, chunk);
    expect(textOf(state)).toBe("我先看看");

    // 2) 刷新/重开：页是持久态（完整正文），tail 是"页已覆盖"的旧增量
    const full = "我先看看，然后派一个子代理去调研。";
    applySessionSnapshot(store, SID, {
      requestId: "r1",
      sessionId: SID,
      events: persistedPage(full),
      endSeq: 5,
      nextBeforeSeq: null,
      hasMore: false,
      bootId: "boot-1",
      tail: liveChunks("我先看看").map((c: any) => ({ ...c, logSeq: 4, baseSeq: 4, chunkSeq: 1 })),
    } as any);

    // 页里已有完整正文；tail 被覆盖过滤，不应叠加
    expect(textOf(state)).toBe(full);
    expect(toolCallEntry(state)?.name).toBe("subagent_spawn");
  });
});

describe("C. 长流中途接入：客户端收到的帧本身就是截断的", () => {
  it("后端 buffer 只保留后 2000 帧 → 投影出的正文缺少前 1000 段（终态未到）", () => {
    const { store, state } = createStore();
    applyLiveChunk(store, SID, { type: "turn_start", turnId: TID, modelName: "gpt6.1-sol" } as any);
    applyLiveChunk(store, SID, {
      type: "block_start",
      messageId: MID,
      turnId: TID,
      index: 0,
      blockType: "text",
    } as any);

    // 客户端实际收到的只有 buffer 里的后 2000 帧（T1001..T3000）
    for (let i = 1001; i <= 3000; i += 1) {
      applyLiveChunk(store, SID, {
        type: "text_delta",
        messageId: MID,
        turnId: TID,
        index: 0,
        text: `T${String(i).padStart(4, "0")}|`,
      } as any);
    }

    const text = textOf(state);
    expect(text.startsWith("T1001|")).toBe(true);
    expect(text).toContain("T3000|");
    expect(text).not.toContain("T1000|");
    expect(text).not.toContain("T0001|");
  });
});

describe("B. subagent_link 在切会话往返后是否存活", () => {
  it("live 写入会话级索引；增量重放 assistant/message 后仍可解析", () => {
    const { store, state } = createStore();
    foldEvents(store, SID, persistedPage("我先看看"), "snapshot");

    // live：子代理创建帧到达 → 会话级索引拿到关联
    applyLiveChunk(store, SID, {
      type: "subagent_link",
      toolCallId: TCID,
      subSessionId: SUB,
      name: "审计轨迹源码调研",
    } as any);
    expect(state.subAgentLinks?.[TCID]?.subSessionId).toBe(SUB);

    // 切走再切回：增量补拉把 assistant/message 重放一遍（应用水位停在它之前）
    applyEventsIncremental(store, SID, [persistedPage("我先看看")[3]], {});

    // 这是渲染层实际调用的解析函数（第三参 = 会话级索引）
    const link = resolveSubAgentLink(
      toolCallEntry(state) as any,
      undefined,
      state.subAgentLinks?.[TCID],
    );
    expect(link?.subSessionId).toBe(SUB);
  });

  it("持久事件 sub_agent/link 折叠出索引；不含该事件的页会清空索引", () => {
    const { store, state } = createStore();
    foldEvents(
      store,
      SID,
      [
        ...persistedPage("我先看看"),
        {
          type: "sub_agent/link",
          seq: 6,
          time: 1005,
          data: { toolCallId: TCID, subSessionId: SUB, name: "审计轨迹源码调研" },
        },
      ] as any,
      "snapshot",
    );
    expect(state.subAgentLinks?.[TCID]).toEqual({
      subSessionId: SUB,
      name: "审计轨迹源码调研",
    });

    // 整页重折（例如打开了不含该事件的更早一页）：索引重建为"本页内容"
    foldEvents(store, SID, persistedPage("我先看看"), "snapshot");
    expect(state.subAgentLinks).toBeUndefined();
  });
});
