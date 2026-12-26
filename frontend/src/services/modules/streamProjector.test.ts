/**
 * StreamProjector 折叠器测试
 *
 * 覆盖（前端自折叠核心，三层结构 turn → messages(MessageBundle) → blocks）：
 * - foldEvents 事件页折叠 → turn 树（turn_start/user_message/assistant 消息束/turn_end）
 * - 消息级字段（role/kind/source/metadata/usage/finishReason）只挂 MessageBundle，不逐块复制
 * - compaction_summary：in-turn → 回合内 event 消息束；out-of-turn → 独立 event 回合；遮蔽消息束被标记
 * - turn_delete：移除回合
 * - 收敛：replay 完整块（block_end 覆盖）与 live delta（text_delta 累加）折叠到同一棵树
 * - 多块消息在 bundle.blocks 内按 (messageId, index) 寻址；user 多块（文本+文件）同一 bundle；
 *   tool_calls_response 按 toolCallId 挂载到块
 * - 重放/实时的副作用分界：foldEvents（历史重放）不刷计划缓存、不动会话级交互卡；
 *   applyLiveChunk（实时/暂存消费）两者照常执行
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { ref } from "vue";
vi.mock("@/services/ApiService", () => ({ apiService: {} }));
import {
  clearTokenStats,
  useSessionTokenStats,
} from "@/composables/useSessionTokenStats";
import {
  foldEvents,
  applyLiveChunk,
  applyEventsIncremental,
  projectChunk,
  resetTurnTransientState,
  resetSessionTurnsTransientState,
  type ProjectorSessionStore,
  type ProjectorSessionState,
} from "./streamProjector";
import type { WireStreamEvent } from "@/types/stream";
import type { Turn } from "@/types/message";
import type { PendingAsk } from "@/types/session";

function createStore() {
  // 测试断言按"目标存在"编写：turns/eventLog 放宽为 any[]，让 find/index 访问不必逐处非空断言；
  // mock 本身仍需 satisfies 接口（编译期保证 mock 与投影器契约一致）
  const state = {
    loaded: true,
    turns: [] as any[],
    eventLog: [] as any[],
    pendingAsks: undefined as ProjectorSessionState["pendingAsks"],
    subAgentLinks: undefined as ProjectorSessionState["subAgentLinks"],
  };
  // refreshPlans 必须显式实现：它是可选成员（投影器用 ?. 调用），缺省会静默 no-op，
  // 让"重放期是否误触发计划列表刷新"这一整类 bug 在测试里完全不可观测
  const refreshPlans = vi.fn((_sessionId: string): void => {});
  return {
    state,
    refreshPlans,
    getSessionState: () => state,
    getTurns: () => state.turns,
    setTurns: (_sid: string, t: Turn[]) => { state.turns = t; },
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
    clearSessionPendingAsks: () => { state.pendingAsks = undefined; },
    peekSessionPendingAskQueue: () => Object.values(state.pendingAsks ?? {}),
    sessionPendingAskQueue: () => Object.values(state.pendingAsks ?? {}),
    upsertSubAgentLink: (_sid: string, toolCallId: string, link: any) => {
      state.subAgentLinks = { ...(state.subAgentLinks ?? {}), [toolCallId]: link };
    },
    clearSubAgentLinks: () => {
      state.subAgentLinks = undefined;
    },
  } satisfies ProjectorSessionStore & {
    state: typeof state;
    refreshPlans: typeof refreshPlans;
    sessionPendingAskQueue: () => PendingAsk[];
  };
}

// 测试断言按"目标束/块必然存在"编写：返回值保持宽松，避免逐处非空断言噪声
function blocksOf(turn: Turn | undefined): any[] {
  return (turn?.messages ?? []).flatMap((m) => m.blocks ?? []);
}
function bundleOf(turn: Turn | undefined, messageId: string): any {
  return (turn?.messages ?? []).find((m) => m.messageId === messageId);
}

function textChunks(mid: string, tid: string, text: string): WireStreamEvent[] {
  return [
    { type: "block_start", messageId: mid, turnId: tid, index: 0, blockType: "text" } as any,
    { type: "block_end", messageId: mid, turnId: tid, index: 0, block: { type: "text", contentId: "c1", text } } as any,
    { type: "usage", messageId: mid, turnId: tid, usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 } } as any,
    { type: "finish", messageId: mid, turnId: tid, finishReason: "stop" } as any,
  ];
}
function turnPage(tid: string, userText: string, answer: string): WireStreamEvent[] {
  return [
    { type: "turn_start", turnId: tid, modelName: "m1" } as any,
    { type: "user_message", messageId: `${tid}_u`, turnId: tid, userMessage: { id: `${tid}_u`, role: "user", kind: "user", metadata: {}, content: [{ type: "text", contentId: `${tid}_uc`, text: userText }] } } as any,
    ...textChunks(`${tid}_a`, tid, answer),
    { type: "turn_end", turnId: tid, finishReason: "stop", usage: { promptTokens: 5 } } as any,
  ];
}

/** 一条消息里 N 个并行 tool-call 块（块 index 从 startIndex 起，与真实流一致：tool-call 不占 index 0） */
function parallelToolCalls(
  mid: string,
  tid: string,
  startIndex: number,
  ids: string[],
): WireStreamEvent[] {
  return ids.flatMap((id, i) => [
    { type: "block_start", messageId: mid, turnId: tid, index: startIndex + i, blockType: "tool-call" } as any,
    { type: "tool_call_delta", messageId: mid, turnId: tid, index: startIndex + i, toolCallId: id, name: "subagent_spawn", argumentsDelta: `{"name":"${id}"}` } as any,
    { type: "block_end", messageId: mid, turnId: tid, index: startIndex + i, block: { type: "tool-call", toolCallId: id, name: "subagent_spawn", arguments: `{"name":"${id}"}` } } as any,
  ]);
}

describe("StreamProjector 折叠器", () => {
  let store: ReturnType<typeof createStore>;
  beforeEach(() => { store = createStore(); clearTokenStats(); });

  it("foldEvents 事件页 → turn 树（user/assistant 各为消息束，消息级字段挂 bundle）", () => {
    foldEvents(store as any, "s1", turnPage("T1", "你好", "回答"));
    const turn = store.state.turns[0];
    expect(turn.id).toBe("T1");
    expect(turn.metadata.modelName).toBe("m1");
    const userB = bundleOf(turn, "T1_u");
    expect(userB.role).toBe("user");
    expect(userB.blocks[0].content).toBe("你好");
    const asstB = bundleOf(turn, "T1_a");
    expect(asstB.role).toBe("assistant");
    expect(asstB.blocks[0].content).toBe("回答");
    expect(asstB.metadata.usage?.promptTokens).toBe(5);
    expect(asstB.metadata.finishReason).toBe("stop");
    expect(asstB.blocks[0].state.isStreaming).toBe(false);
    expect(turn.metadata.finishReason).toBe("stop");
  });

  it("多块 assistant 消息在 bundle.blocks 内按 (messageId, index) 寻址", () => {
    const events: WireStreamEvent[] = [
      { type: "turn_start", turnId: "T1" } as any,
      { type: "block_start", messageId: "T1_a", turnId: "T1", index: 0, blockType: "reasoning" } as any,
      { type: "reasoning_delta", messageId: "T1_a", turnId: "T1", index: 0, text: "思考" } as any,
      { type: "block_end", messageId: "T1_a", turnId: "T1", index: 0, block: { type: "reasoning", contentId: "r1", summary: "思考", timing: { startedAt: 1000, finishedAt: 2000 } } } as any,
      { type: "block_start", messageId: "T1_a", turnId: "T1", index: 1, blockType: "text" } as any,
      { type: "text_delta", messageId: "T1_a", turnId: "T1", index: 1, text: "回答" } as any,
      { type: "block_end", messageId: "T1_a", turnId: "T1", index: 1, block: { type: "text", contentId: "c1", text: "回答" } } as any,
      { type: "usage", messageId: "T1_a", turnId: "T1", usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 } } as any,
      { type: "finish", messageId: "T1_a", turnId: "T1", finishReason: "stop" } as any,
      { type: "turn_end", turnId: "T1" } as any,
    ];
    foldEvents(store as any, "s1", events);
    const bundle = bundleOf(store.state.turns[0], "T1_a");
    const blocks = bundle.blocks;
    expect(blocks).toHaveLength(2);
    const r = blocks.find((b: any) => b.blockIndex === 0);
    const t = blocks.find((b: any) => b.blockIndex === 1);
    expect(r.reasoningContent).toBe("思考");
    expect(r.thinkingDurationMs).toBe(1000);
    expect(t.content).toBe("回答");
    expect(bundle.metadata.usage?.promptTokens).toBe(5);
    expect(t.metadata.usage).toBeUndefined();
  });

  it("user 多块（文本+图片）同一消息束", () => {
    const events: WireStreamEvent[] = [
      { type: "turn_start", turnId: "T1" } as any,
      { type: "user_message", messageId: "T1_u", turnId: "T1", userMessage: { id: "T1_u", role: "user", kind: "user", metadata: {}, content: [
        { type: "text", contentId: "uc1", text: "看图" },
        { type: "image", contentId: "uc2", attachment: { attachmentId: "att1", mediaType: "image/png", name: "a.png", url: "/files/1" } },
      ] } } as any,
      { type: "turn_end", turnId: "T1" } as any,
    ];
    foldEvents(store as any, "s1", events);
    const userBundles = store.state.turns[0].messages.filter((m: any) => m.role === "user");
    expect(userBundles).toHaveLength(1);
    expect(userBundles[0].blocks).toHaveLength(2);
    expect(userBundles[0].blocks[0].content).toBe("看图");
    expect(userBundles[0].blocks[1].files?.[0]?.name).toBe("a.png");
  });

  it("tool_calls_response 按 toolCallId 挂到对应 tool-call 块", () => {
    const events: WireStreamEvent[] = [
      { type: "turn_start", turnId: "T1" } as any,
      { type: "block_start", messageId: "T1_a", turnId: "T1", index: 0, blockType: "tool-call" } as any,
      { type: "tool_call_delta", messageId: "T1_a", turnId: "T1", index: 0, toolCallId: "tc1", name: "web_search", argumentsDelta: "{}" } as any,
      { type: "block_end", messageId: "T1_a", turnId: "T1", index: 0, block: { type: "tool-call", contentId: "tc_c1", toolCallId: "tc1", name: "web_search", arguments: "{}" } } as any,
      { type: "tool_calls_response", turnId: "T1", toolCallsResponse: [{ messageId: "m_t1", name: "web_search", content: "结果", toolCallId: "tc1", outcome: "success" }] } as any,
      { type: "turn_end", turnId: "T1" } as any,
    ];
    foldEvents(store as any, "s1", events);
    const block = blocksOf(store.state.turns[0]).find((b: any) => b.role === "assistant");
    expect(block.metadata.toolCalls[0].name).toBe("web_search");
    expect(block.metadata.toolCalls[0].outcome).toBe("success");
    expect(block.metadata.toolCallsResponse[0].content).toBe("结果");
  });

  it("tool_calls_response 携带 images 时原样挂到结果条目", () => {
    const images = [
      {
        mediaType: "image/jpeg",
        bytes: 10,
        name: "shot.jpg",
        url: "sessions/s1/images/shot.jpg",
        previewUrl: "sessions/s1/previews/shot.jpg",
        refType: "session",
      },
    ] as any[];
    const events: WireStreamEvent[] = [
      { type: "turn_start", turnId: "T1" } as any,
      { type: "block_start", messageId: "T1_a", turnId: "T1", index: 0, blockType: "tool-call" } as any,
      { type: "tool_call_delta", messageId: "T1_a", turnId: "T1", index: 0, toolCallId: "tc1", name: "image_view", argumentsDelta: "{}" } as any,
      { type: "block_end", messageId: "T1_a", turnId: "T1", index: 0, block: { type: "tool-call", contentId: "tc_c1", toolCallId: "tc1", name: "image_view", arguments: "{}" } } as any,
      {
        type: "tool_calls_response",
        turnId: "T1",
        toolCallsResponse: [
          { messageId: "m_t1", name: "image_view", content: "loaded", toolCallId: "tc1", outcome: "success", images },
        ],
      } as any,
      { type: "turn_end", turnId: "T1" } as any,
    ];
    foldEvents(store as any, "s1", events);
    const block = blocksOf(store.state.turns[0]).find((b: any) => b.role === "assistant");
    expect(block.metadata.toolCallsResponse[0].images).toEqual(images);
  });

  it("并行调用：一条 tool_calls_response 逐条挂回各自的块（首条失败不吞掉其它工具终态）", () => {
    // 并行调用各占一个块（wire index 0 / 1）——后端按 wire index 分通道，前端按 index 建块
    const events: WireStreamEvent[] = [
      { type: "turn_start", turnId: "T1" } as any,
      { type: "block_start", messageId: "T1_a", turnId: "T1", index: 0, blockType: "tool-call" } as any,
      { type: "tool_call_delta", messageId: "T1_a", turnId: "T1", index: 0, toolCallId: "tc1", name: "read_file", argumentsDelta: "{}" } as any,
      { type: "block_end", messageId: "T1_a", turnId: "T1", index: 0, block: { type: "tool-call", toolCallId: "tc1", name: "read_file", arguments: "{}" } } as any,
      { type: "block_start", messageId: "T1_a", turnId: "T1", index: 1, blockType: "tool-call" } as any,
      { type: "tool_call_delta", messageId: "T1_a", turnId: "T1", index: 1, toolCallId: "tc2", name: "web_search", argumentsDelta: "{}" } as any,
      { type: "block_end", messageId: "T1_a", turnId: "T1", index: 1, block: { type: "tool-call", toolCallId: "tc2", name: "web_search", arguments: "{}" } } as any,
      // 后端整批结果只发一条事件，两条条目一次到达
      {
        type: "tool_calls_response",
        turnId: "T1",
        toolCallsResponse: [
          { messageId: "m_t1", name: "read_file", content: "Error: 文件不存在", toolCallId: "tc1", outcome: "error" },
          { messageId: "m_t2", name: "web_search", content: "搜索结果", toolCallId: "tc2", outcome: "success" },
        ],
      } as any,
      { type: "turn_end", turnId: "T1" } as any,
    ];
    foldEvents(store as any, "s1", events);
    const blocks = blocksOf(store.state.turns[0]).filter((b: any) => b.metadata?.toolCalls?.length);
    expect(blocks).toHaveLength(2);

    // 块 0（tc1 失败）：自己的终态 + 只挂自己那一条结果
    expect(blocks[0].metadata.toolCalls[0].outcome).toBe("error");
    expect(blocks[0].metadata.toolCallsResponse).toHaveLength(1);
    expect(blocks[0].metadata.toolCallsResponse[0].toolCallId).toBe("tc1");
    expect(blocks[0].metadata.toolCallsResponse[0].content).toBe("Error: 文件不存在");

    // 块 1（tc2 成功）：不能被首块吞掉——否则该行永远停在"执行中"，只能刷新才恢复
    expect(blocks[1].metadata.toolCalls[0].outcome).toBe("success");
    expect(blocks[1].metadata.toolCallsResponse).toHaveLength(1);
    expect(blocks[1].metadata.toolCallsResponse[0].toolCallId).toBe("tc2");
    expect(blocks[1].metadata.toolCallsResponse[0].content).toBe("搜索结果");
  });

  it("live 路径重复下发同一条 tool_calls_response 不重复累加（SSE 重连重放幂等）", () => {
    const blockEvents: WireStreamEvent[] = [
      { type: "turn_start", turnId: "T1" } as any,
      { type: "block_start", messageId: "T1_a", turnId: "T1", index: 0, blockType: "tool-call" } as any,
      { type: "tool_call_delta", messageId: "T1_a", turnId: "T1", index: 0, toolCallId: "tc1", name: "read_file", argumentsDelta: "{}" } as any,
      { type: "block_end", messageId: "T1_a", turnId: "T1", index: 0, block: { type: "tool-call", toolCallId: "tc1", name: "read_file", arguments: "{}" } } as any,
    ];
    for (const e of blockEvents) applyLiveChunk(store as any, "s1", e);
    const response = {
      type: "tool_calls_response",
      turnId: "T1",
      toolCallsResponse: [
        { messageId: "m_t1", name: "read_file", content: "Error: 文件不存在", toolCallId: "tc1", outcome: "error" },
      ],
    } as any;
    applyLiveChunk(store as any, "s1", response);
    applyLiveChunk(store as any, "s1", response);
    const block = blocksOf(store.state.turns[0]).find((b: any) => b.metadata?.toolCalls?.length);
    expect(block.metadata.toolCallsResponse).toHaveLength(1);
    expect(block.metadata.toolCalls[0].outcome).toBe("error");
  });

  it("并行调用（真实形状）：reasoning+text 之后的 3 个 tool-call 块各自拿到终态与结果", () => {
    // 复刻线上真实形状（会话 f7394c82 13:26:13 那批 subagent_spawn）：
    // 一条 assistant 消息 = reasoning(0) + text(1) + tool-call(2/3/4)，整批结果只发一条事件。
    // 修复前只取首个 toolCallId 定位块 → 另外两个块永远没有 outcome/结果，
    // 行内一直显"执行中"（子代理行是水波纹），直到整轮结束 isStreaming 转 false 才停。
    const ids = ["call_00_spawn", "call_01_spawn", "call_02_spawn"];
    const events: WireStreamEvent[] = [
      { type: "turn_start", turnId: "T1" } as any,
      { type: "block_start", messageId: "T1_a", turnId: "T1", index: 0, blockType: "reasoning" } as any,
      { type: "block_end", messageId: "T1_a", turnId: "T1", index: 0, block: { type: "reasoning", summary: "先盘点现状" } } as any,
      { type: "block_start", messageId: "T1_a", turnId: "T1", index: 1, blockType: "text" } as any,
      { type: "block_end", messageId: "T1_a", turnId: "T1", index: 1, block: { type: "text", text: "派三个只读调研" } } as any,
      ...parallelToolCalls("T1_a", "T1", 2, ids),
      {
        type: "tool_calls_response",
        turnId: "T1",
        toolCallsResponse: ids.map((id) => ({
          messageId: `m_${id}`,
          name: "subagent_spawn",
          content: `[Sub-agent completed. Session ID: sub-${id}]`,
          toolCallId: id,
          outcome: "success" as const,
        })),
      } as any,
      { type: "turn_end", turnId: "T1" } as any,
    ];
    foldEvents(store as any, "s1", events);
    const toolBlocks = blocksOf(store.state.turns[0]).filter(
      (b: any) => b.metadata?.toolCalls?.length,
    );
    expect(toolBlocks).toHaveLength(3);
    toolBlocks.forEach((b: any, i: number) => {
      expect(b.metadata.toolCalls[0].outcome).toBe("success");
      expect(b.metadata.toolCallsResponse).toHaveLength(1);
      expect(b.metadata.toolCallsResponse[0].toolCallId).toBe(ids[i]);
    });
  });

  it("并行调用（真实形状）：12 个 tool-call 同批全部拿到终态（subagent_manager 批量关停）", () => {
    const ids = Array.from({ length: 12 }, (_, i) => `call_${String(i).padStart(2, "0")}_close`);
    const events: WireStreamEvent[] = [
      { type: "turn_start", turnId: "T1" } as any,
      { type: "block_start", messageId: "T1_a", turnId: "T1", index: 0, blockType: "reasoning" } as any,
      { type: "block_end", messageId: "T1_a", turnId: "T1", index: 0, block: { type: "reasoning", summary: "关掉一些" } } as any,
      ...parallelToolCalls("T1_a", "T1", 1, ids),
      {
        type: "tool_calls_response",
        turnId: "T1",
        toolCallsResponse: ids.map((id) => ({
          messageId: `m_${id}`,
          name: "subagent_spawn",
          content: "closed",
          toolCallId: id,
          outcome: "success" as const,
        })),
      } as any,
      { type: "turn_end", turnId: "T1" } as any,
    ];
    foldEvents(store as any, "s1", events);
    const toolBlocks = blocksOf(store.state.turns[0]).filter(
      (b: any) => b.metadata?.toolCalls?.length,
    );
    expect(toolBlocks).toHaveLength(12);
    const missing = toolBlocks.filter((b: any) => !b.metadata.toolCalls[0].outcome);
    expect(missing).toHaveLength(0);
  });

  it("subagent_link 写会话级索引（工具结果落库前即可用，且不挂树）", () => {
    const events: WireStreamEvent[] = [
      { type: "turn_start", turnId: "T1" } as any,
      { type: "block_start", messageId: "T1_a", turnId: "T1", index: 0, blockType: "tool-call" } as any,
      { type: "tool_call_delta", messageId: "T1_a", turnId: "T1", index: 0, toolCallId: "tc1", name: "subagent_spawn", argumentsDelta: '{"name":"分析架构"}' } as any,
      { type: "block_end", messageId: "T1_a", turnId: "T1", index: 0, block: { type: "tool-call", contentId: "tc_c1", toolCallId: "tc1", name: "subagent_spawn", arguments: '{"name":"分析架构"}' } } as any,
      // 工具结果尚未到达（前台 spawn 阻塞期间），关联键只能来自这条流事件
      { type: "subagent_link", toolCallId: "tc1", subSessionId: "sub-9", name: "分析架构" } as any,
    ];
    foldEvents(store as any, "s1", events);
    // 会话级索引：不挂在工具条目上（块对象会被重建，挂上去必丢）
    expect(store.state.subAgentLinks?.tc1).toEqual({
      subSessionId: "sub-9",
      name: "分析架构",
    });
    const block = blocksOf(store.state.turns[0]).find((b: any) => b.role === "assistant");
    // 结果还没到：不应误建 toolCallsResponse
    expect(block.metadata.toolCallsResponse).toBeUndefined();
  });

  it("subagent_link 找不到对应 tool-call 时静默忽略（不抛错）", () => {
    const events: WireStreamEvent[] = [
      { type: "turn_start", turnId: "T1" } as any,
      { type: "subagent_link", toolCallId: "nope", subSessionId: "sub-9" } as any,
      { type: "turn_end", turnId: "T1" } as any,
    ];
    expect(() => foldEvents(store as any, "s1", events)).not.toThrow();
  });

  it("tool_call_result 按 toolCallId 即时写 outcome（同批其它工具还没返回）", () => {
    const events: WireStreamEvent[] = [
      { type: "turn_start", turnId: "T1" } as any,
      { type: "block_start", messageId: "T1_a", turnId: "T1", index: 0, blockType: "tool-call" } as any,
      { type: "tool_call_delta", messageId: "T1_a", turnId: "T1", index: 0, toolCallId: "tc1", name: "run_command", argumentsDelta: '{"command":"ls"}' } as any,
      { type: "block_end", messageId: "T1_a", turnId: "T1", index: 0, block: { type: "tool-call", contentId: "tc_c1", toolCallId: "tc1", name: "run_command", arguments: '{"command":"ls"}' } } as any,
      // 同批另一个工具仍在跑：这条事件让本行走完，不必等整批
      { type: "tool_call_result", turnId: "T1", toolCallId: "tc1", name: "run_command", content: "a.txt", outcome: "success" } as any,
    ];
    foldEvents(store as any, "s1", events);
    const block = blocksOf(store.state.turns[0]).find((b: any) => b.role === "assistant");
    expect(block.metadata.toolCalls[0].outcome).toBe("success");
    expect(block.metadata.toolCallsResponse).toHaveLength(1);
    expect(block.metadata.toolCallsResponse[0]).toMatchObject({
      toolCallId: "tc1",
      content: "a.txt",
      outcome: "success",
    });
  });

  it("tool_call_result + 批量 tool_calls_response 幂等合并：不重复、批量补齐 images/messageId", () => {
    const events: WireStreamEvent[] = [
      { type: "turn_start", turnId: "T1" } as any,
      { type: "block_start", messageId: "T1_a", turnId: "T1", index: 0, blockType: "tool-call" } as any,
      { type: "tool_call_delta", messageId: "T1_a", turnId: "T1", index: 0, toolCallId: "tc1", name: "image_view", argumentsDelta: "{}" } as any,
      { type: "block_end", messageId: "T1_a", turnId: "T1", index: 0, block: { type: "tool-call", contentId: "tc_c1", toolCallId: "tc1", name: "image_view", arguments: "{}" } } as any,
      // 单工具事件先到（无 images/messageId）
      { type: "tool_call_result", turnId: "T1", toolCallId: "tc1", name: "image_view", content: "ok", outcome: "success" } as any,
      // 同一工具重复下发（SSE 重连补发）→ 不累加
      { type: "tool_call_result", turnId: "T1", toolCallId: "tc1", name: "image_view", content: "ok", outcome: "success" } as any,
      // 批量最终结果后到：补齐 messageId 与物化图片，且不覆盖已有 content/outcome
      {
        type: "tool_calls_response",
        turnId: "T1",
        toolCallsResponse: [
          {
            messageId: "m_tool_1",
            name: "image_view",
            content: "ok",
            toolCallId: "tc1",
            outcome: "success",
            images: [{ url: "/tmp/a.png", media_type: "image/png" }],
          },
        ],
      } as any,
    ];
    foldEvents(store as any, "s1", events);
    const block = blocksOf(store.state.turns[0]).find((b: any) => b.role === "assistant");
    expect(block.metadata.toolCallsResponse).toHaveLength(1);
    expect(block.metadata.toolCallsResponse[0]).toMatchObject({
      toolCallId: "tc1",
      messageId: "m_tool_1",
      content: "ok",
      outcome: "success",
    });
    expect(block.metadata.toolCallsResponse[0].images).toHaveLength(1);
  });

  it("compaction_summary in-turn：只添加回合内事件卡，不改原消息", () => {
    const events: WireStreamEvent[] = [
      { type: "turn_start", turnId: "T1", modelName: "m1" } as any,
      { type: "user_message", messageId: "m_01ARZ3NDEKTSV4RRFFQ69G5FAV", turnId: "T1", userMessage: { id: "m_01ARZ3NDEKTSV4RRFFQ69G5FAV", role: "user", kind: "user", metadata: {}, content: [{ type: "text", contentId: "m_01ARZ3NDEKTSV4RRFFQ69G5FAVc", text: "旧" }] } } as any,
      { type: "compaction_summary", shadowedEndId: "m_01ARZ3NDEKTSV4RRFFQ69G5FAV", shadowedCount: 1, summary: "已优化对话历史", messageId: "c_01ARZ3NDEKTSV4RRFFQ69G5FAX" } as any,
      { type: "turn_end", turnId: "T1", finishReason: "stop" } as any,
    ];
    foldEvents(store as any, "s1", events);
    const turn = store.state.turns.find((t: any) => t.id === "T1");
    const original = bundleOf(turn, "m_01ARZ3NDEKTSV4RRFFQ69G5FAV");
    expect(original.metadata).not.toHaveProperty("compacted");
    expect(original.blocks[0].content).toBe("旧");
    const evt = turn.messages.find((m: any) => m.role === "event");
    expect(evt.metadata.eventType).toBe("compaction");
    expect(evt.metadata.compactInfo.summary).toBe("已优化对话历史");
    expect(store.state.turns.some((t: any) => t.kind === "event")).toBe(false);
  });

  it("compaction_summary out-of-turn：独立 event 回合", () => {
    const events: WireStreamEvent[] = [
      { type: "turn_start", turnId: "T1", modelName: "m1" } as any,
      { type: "user_message", messageId: "m_01ARZ3NDEKTSV4RRFFQ69G5FAV", turnId: "T1", userMessage: { id: "m_01ARZ3NDEKTSV4RRFFQ69G5FAV", role: "user", kind: "user", metadata: {}, content: [{ type: "text", contentId: "m_01ARZ3NDEKTSV4RRFFQ69G5FAVc", text: "你好" }] } } as any,
      ...textChunks("m_01ARZ3NDEKTSV4RRFFQ69G5FAW", "T1", "回答"),
      { type: "turn_end", turnId: "T1", finishReason: "stop" } as any,
      { type: "compaction_summary", shadowedEndId: "m_01ARZ3NDEKTSV4RRFFQ69G5FAW", shadowedCount: 2, summary: "已优化对话历史", messageId: "c_01ARZ3NDEKTSV4RRFFQ69G5FAX" } as any,
    ];
    foldEvents(store as any, "s1", events);
    expect(store.state.turns[0].messages).toHaveLength(2);
    for (const message of store.state.turns[0].messages) {
      expect(message.metadata).not.toHaveProperty("compacted");
    }
    const evtTurn = store.state.turns.find((t: any) => t.kind === "event");
    expect(evtTurn.messages[0].role).toBe("event");
    expect(evtTurn.messages[0].metadata.compactInfo.summary).toBe("已优化对话历史");
  });

  it("compression_start：列表末尾生成'压缩中'占位卡且幂等（维护流/无宿主回合）", () => {
    foldEvents(store as any, "s1", turnPage("T1", "你好", "回答"));
    applyLiveChunk(store as any, "s1", { type: "compression_start" } as any);
    applyLiveChunk(store as any, "s1", { type: "compression_start" } as any);
    const evtTurns = store.state.turns.filter((t: any) => t.kind === "event");
    expect(evtTurns.length).toBe(1);
    expect(evtTurns[0].metadata.eventType).toBe("compaction");
    expect(evtTurns[0].metadata.compressing).toBe(true);
    expect(evtTurns[0].messages[0].metadata.compressing).toBe(true);
  });

  /**
   * 卡片身份：**一次运行一张卡**，状态就地迁移。
   *
   * 旧实现"摘掉占位 → 插一张结果卡"是两次提交：尾部内容先变矮再变高，贴底状态机
   * 两次重设 scrollTop，消息区就抖两次（"压缩完毕后页面往上滚一点"）。
   * 就地改 metadata 时 bundle / 块 id 都不变，Vue 原地 patch 同一个节点。
   */
  it("compaction_summary 复用同一张卡（就地换状态，卡 id 不变）", () => {
    foldEvents(store as any, "s1", turnPage("T1", "你好", "回答"));
    applyLiveChunk(store as any, "s1", { type: "compression_start" } as any);
    const eventTurnOf = () => store.state.turns.filter((t: any) => t.kind === "event");
    const before = eventTurnOf();
    expect(before).toHaveLength(1);
    const cardId = before[0].messages[0].messageId;

    applyLiveChunk(store as any, "s1", {
      type: "compaction_summary",
      shadowedEndId: "m_01ARZ3NDEKTSV4RRFFQ69G5FAW",
      shadowedCount: 1,
      summary: "已优化对话历史",
      messageId: "c_01ARZ3NDEKTSV4RRFFQ69G5FAX",
    } as any);

    const after = eventTurnOf();
    expect(after).toHaveLength(1);
    // 卡身份不变 = DOM 原地 patch，布局不产生"摘卡 + 插卡"
    expect(after[0].messages[0].messageId).toBe(cardId);
    expect(after[0].metadata.compressing).toBeUndefined();
    // 三处 metadata 都要同步：外壳（独立 event 回合）/ 束 / 束内首块（回合内卡走块 metadata）
    expect(after[0].metadata.compactInfo.summary).toBe("已优化对话历史");
    expect(after[0].messages[0].metadata.compactInfo.summary).toBe("已优化对话历史");
    expect(after[0].messages[0].blocks[0].metadata.compactInfo.summary).toBe("已优化对话历史");
  });

  it("compression_end（摘要路径）就地收口为『已压缩 · 折叠 N 条』，摘卡留给下一次运行", () => {
    foldEvents(store as any, "s1", turnPage("T1", "你好", "回答"));
    applyLiveChunk(store as any, "s1", { type: "compression_start" } as any);
    applyLiveChunk(store as any, "s1", {
      type: "compression_end",
      compacted: true,
      shadowedCount: 3,
    } as any);

    const turn = store.state.turns.find((t: any) => t.kind === "event");
    expect(turn).toBeTruthy();
    expect(turn.metadata.compressing).toBeUndefined();
    expect(turn.metadata.compactInfo.shadowedCount).toBe(3);
    const cardId = turn.messages[0].messageId;

    // 随后的摘要帧只富化同一张卡：卡数、卡 id 都不变
    applyLiveChunk(store as any, "s1", {
      type: "compaction_summary",
      shadowedCount: 3,
      summary: "摘要",
      messageId: "c_01ARZ3NDEKTSV4RRFFQ69G5FAX",
    } as any);
    const after = store.state.turns.filter((t: any) => t.kind === "event");
    expect(after).toHaveLength(1);
    expect(after[0].messages[0].messageId).toBe(cardId);
    expect(after[0].metadata.compactInfo.summary).toBe("摘要");
  });

  it("compression_end（compacted 但无遮蔽）：同样收口，不会永远停在『正在压缩』", () => {
    foldEvents(store as any, "s1", turnPage("T1", "你好", "回答"));
    applyLiveChunk(store as any, "s1", { type: "compression_start" } as any);
    // 这种运行后端不会再发 compaction_summary（shadowedCount=0）
    applyLiveChunk(store as any, "s1", {
      type: "compression_end",
      compacted: true,
      shadowedCount: 0,
    } as any);

    const turn = store.state.turns.find((t: any) => t.kind === "event");
    expect(turn.metadata.compressing).toBeUndefined();
    expect(turn.metadata.compactInfo.shadowedCount).toBe(0);
  });

  it("实时摘要帧 + 事件页重放同一 summaryMessageId：仍只有一张卡", () => {
    foldEvents(store as any, "s1", turnPage("T1", "你好", "回答"));
    applyLiveChunk(store as any, "s1", { type: "compression_start" } as any);
    applyLiveChunk(store as any, "s1", {
      type: "compaction_summary",
      shadowedCount: 1,
      summary: "摘要",
      messageId: "sum_1",
    } as any);
    // 补拉/重放：落库事件再折一遍
    applyLiveChunk(store as any, "s1", {
      type: "compaction/summary",
      seq: 9,
      data: { shadowedCount: 1, summary: "摘要", summaryMessageId: "sum_1" },
    } as any);

    const cards = store.state.turns
      .flatMap((t: any) => t.messages ?? [])
      .filter((m: any) => m.metadata?.compactInfo);
    expect(cards).toHaveLength(1);
    expect(cards[0].metadata.compactInfo.summaryMessageId).toBe("sum_1");
  });

  it("compression_error 有 seq：把运行中的卡就地迁移成失败卡（一张卡，不新建）", () => {
    foldEvents(store as any, "s1", turnPage("T1", "你好", "回答"));
    applyLiveChunk(store as any, "s1", { type: "compression_start" } as any);
    const before = store.state.turns.find((t: any) => t.kind === "event");
    const cardId = before.messages[0].messageId;

    applyLiveChunk(store as any, "s1", {
      type: "compression_error",
      seq: 9,
      errorKind: "rate_limited",
      error: "429 inference exceeds tpm/rpm limit",
      trigger: "manual",
      tier: "llm",
    } as any);

    const cards = store.state.turns
      .flatMap((t: any) => t.messages ?? [])
      .filter((m: any) => m.metadata?.eventType === "compaction-error");
    expect(cards).toHaveLength(1);
    expect(cards[0].messageId).toBe(cardId);
    expect(before.metadata.eventType).toBe("compaction-error");
  });

  it("compression_error：移除'压缩中'占位（无 seq 的取消帧不插卡）", () => {
    foldEvents(store as any, "s1", turnPage("T1", "你好", "回答"));
    applyLiveChunk(store as any, "s1", { type: "compression_start" } as any);
    applyLiveChunk(store as any, "s1", { type: "compression_error", error: "llm failed", cancelled: true } as any);
    expect(store.state.turns.some((t: any) => t.kind === "event")).toBe(false);
  });

  it("compression_error 带 seq：生成持久失败卡且同 seq 去重", () => {
    foldEvents(store as any, "s1", turnPage("T1", "你好", "回答"));
    const chunk = {
      type: "compression_error",
      seq: 9,
      errorKind: "rate_limited",
      error: "429 inference exceeds tpm/rpm limit",
      trigger: "manual",
      tier: "llm",
    } as any;
    applyLiveChunk(store as any, "s1", chunk);
    applyLiveChunk(store as any, "s1", chunk);
    const cards = store.state.turns.flatMap((t: any) =>
      (t.messages ?? []).filter((m: any) => m.metadata?.eventType === "compaction-error"),
    );
    expect(cards).toHaveLength(1);
    expect(cards[0].metadata.compactionError).toMatchObject({
      seq: 9,
      errorKind: "rate_limited",
      error: "429 inference exceeds tpm/rpm limit",
    });
  });

  it("compaction/error 事件页回放：生成失败卡；连续失败只保留最近一张", () => {
    const errorEvent = (seq: number, error: string): any => ({
      type: "compaction/error",
      seq,
      data: {
        errorKind: "rate_limited",
        error,
        trigger: "manual",
        tier: "llm",
        status: 429,
      },
    });
    foldEvents(store as any, "s1", [
      ...turnPage("T1", "你好", "回答"),
      errorEvent(10, "429 first"),
      errorEvent(11, "429 second"),
    ]);
    const cards = store.state.turns.flatMap((t: any) =>
      (t.messages ?? []).filter((m: any) => m.metadata?.eventType === "compaction-error"),
    );
    expect(cards).toHaveLength(1);
    expect(cards[0].messageId).toBe("__compaction_error_11");
    expect(cards[0].metadata.compactionError.error).toBe("429 second");
  });

  it("下一次压缩开始不误删失败卡（独立 eventType）", () => {
    foldEvents(store as any, "s1", turnPage("T1", "你好", "回答"));
    applyLiveChunk(store as any, "s1", {
      type: "compression_error",
      seq: 12,
      errorKind: "network_error",
      error: "Connection error.",
    } as any);
    applyLiveChunk(store as any, "s1", { type: "compression_start" } as any);
    const cards = store.state.turns.flatMap((t: any) =>
      (t.messages ?? []).filter((m: any) => m.metadata?.eventType === "compaction-error"),
    );
    expect(cards).toHaveLength(1);
  });

  it("context_window_changed：生成上下文窗口提示卡，重复事件只保留最近一条", () => {
    foldEvents(store as any, "s1", turnPage("T1", "你好", "回答"));
    applyLiveChunk(store as any, "s1", {
      type: "context_window_changed",
      reason: "model-switch",
      previousModelName: "long",
      modelName: "short",
      previousEffectiveContextWindow: 1_000_000,
      effectiveContextWindow: 128_000,
      usedTokens: 450_000,
      triggerRatio: 0.9,
      willAutoCompact: true,
      overWindow: true,
    } as any);
    applyLiveChunk(store as any, "s1", {
      type: "context_window_changed",
      reason: "token-limit",
      modelName: "short",
      effectiveContextWindow: 64_000,
      usedTokens: 450_000,
      triggerRatio: 0.9,
      willAutoCompact: true,
      overWindow: true,
    } as any);
    const notices = store.state.turns
      .flatMap((t: any) => t.messages ?? [])
      .filter(
        (m: any) =>
          m.role === "event" && m.metadata?.eventType === "context-notice",
      )
      .map((m: any) => m.metadata.contextNotice);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      reason: "token-limit",
      effectiveContextWindow: 64_000,
      overWindow: true,
    });
  });

  it("context_window_changed：提示卡与环形指示器同步换分母（不等压缩或下一次请求）", () => {
    foldEvents(store as any, "s1", turnPage("T1", "你好", "回答"));
    // 调小上限前的占用：按旧窗口计
    applyLiveChunk(store as any, "s1", {
      type: "context_stats",
      turnId: "T1",
      contextStats: {
        usedTokens: 450,
        effectiveContextWindow: 1000,
        totalContextWindow: 1100,
        outputReserveTokens: 100,
        messageCount: 2,
      },
    } as any);
    const tokenStats = useSessionTokenStats(ref("s1")).tokenStats;
    expect(tokenStats.value?.percentage).toBe(45);

    applyLiveChunk(store as any, "s1", {
      type: "context_window_changed",
      reason: "token-limit",
      modelName: "short",
      previousEffectiveContextWindow: 1000,
      effectiveContextWindow: 500,
      totalContextWindow: 600,
      outputReserveTokens: 100,
      usedTokens: 450,
      triggerRatio: 0.9,
      willAutoCompact: true,
      overWindow: false,
    } as any);

    // 占用不变、分母换成新窗口；细分/消息数沿用上一条锚点
    expect(tokenStats.value).toMatchObject({
      usedTokens: 450,
      totalTokens: 500,
      remainingTokens: 50,
      percentage: 90,
      totalContextWindow: 600,
      outputReserveTokens: 100,
      messageCount: 2,
    });
  });

  it("compaction_summary 携带 degraded：摘要卡 metadata 保留降级信息", () => {
    foldEvents(store as any, "s1", turnPage("T1", "你好", "回答"));
    const degraded = {
      reason: "budget-infeasible",
      strippedToolResults: 16,
      strippedReasoning: 3,
      strippedImages: 0,
      strippedFiles: 0,
      truncatedRounds: 2,
      droppedMessages: 6,
      droppedTokens: 12_345,
      summaryInputTokens: 100_000,
      budgetTokens: 118_000,
    };
    applyLiveChunk(store as any, "s1", {
      type: "compaction_summary",
      shadowedEndId: "m_01ARZ3NDEKTSV4RRFFQ69G5FAW",
      shadowedCount: 1,
      summary: "已优化对话历史",
      messageId: "c_01ARZ3NDEKTSV4RRFFQ69G5FAX",
      degraded,
    } as any);
    const carrier = store.state.turns
      .flatMap((t: any) => [t, ...(t.messages ?? [])])
      .find((x: any) => x.metadata?.compactInfo);
    expect(carrier?.metadata.compactInfo.degraded).toEqual(degraded);
  });

  it("compression_end 携带 degraded：结果卡 metadata 保留降级信息", () => {
    foldEvents(store as any, "s1", turnPage("T1", "你好", "回答"));
    const degraded = {
      reason: "provider-window-exceeded",
      strippedToolResults: 0,
      strippedReasoning: 0,
      strippedImages: 0,
      strippedFiles: 0,
      truncatedRounds: 3,
      droppedMessages: 9,
      droppedTokens: 20_000,
      summaryInputTokens: 90_000,
      budgetTokens: 118_000,
    };
    applyLiveChunk(store as any, "s1", { type: "compression_start" } as any);
    applyLiveChunk(store as any, "s1", {
      type: "compression_end",
      contextStats: { usedTokens: 100, effectiveContextWindow: 1000 },
      compacted: false,
      skipReason: "retain-budget-exceeds-history",
      degraded,
    } as any);
    const carrier = store.state.turns
      .flatMap((t: any) => [t, ...(t.messages ?? [])])
      .find((x: any) => x.metadata?.compressResult);
    expect(carrier?.metadata.compressResult.degraded).toEqual(degraded);
  });

  it("compression_end（纯裁剪）：'压缩中'占位替换为压缩结果卡（不再一闪而过）", () => {
    foldEvents(store as any, "s1", turnPage("T1", "你好", "回答"));
    applyLiveChunk(store as any, "s1", { type: "compression_start" } as any);
    applyLiveChunk(store as any, "s1", {
      type: "compression_end",
      contextStats: { usedTokens: 100, effectiveContextWindow: 1000 },
      pruneEvents: 3,
      compacted: false,
      skipReason: "retain-budget-exceeds-history",
    } as any);
    // 纯裁剪无 compaction_summary：保留一张结果卡说明本次做了什么
    const resultCarrier = (t: any) =>
      t.metadata?.compressResult ??
      t.messages?.find((m: any) => m.metadata?.compressResult)?.metadata
        ?.compressResult;
    const resultTurns = store.state.turns.filter((t: any) => !!resultCarrier(t));
    expect(resultTurns.length).toBe(1);
    expect(resultCarrier(resultTurns[0])).toMatchObject({
      pruneEvents: 3,
      compacted: false,
      skipReason: "retain-budget-exceeds-history",
    });
    // "压缩中"占位不得残留
    expect(store.state.turns.some((t: any) => t.metadata?.compressing)).toBe(false);
  });

  it("compression_end（微压缩）：结果卡携带 tier=micro 与思考剥离数", () => {
    foldEvents(store as any, "s1", turnPage("T1", "你好", "回答"));
    applyLiveChunk(store as any, "s1", { type: "compression_start", tier: "micro" } as any);
    applyLiveChunk(store as any, "s1", {
      type: "compression_end",
      tier: "micro",
      contextStats: { usedTokens: 100, effectiveContextWindow: 1000 },
      pruneEvents: 2,
      thinkingStrippedCount: 5,
      compacted: false,
    } as any);
    const resultCarrier = (t: any) =>
      t.metadata?.compressResult ??
      t.messages?.find((m: any) => m.metadata?.compressResult)?.metadata
        ?.compressResult;
    const resultTurns = store.state.turns.filter((t: any) => !!resultCarrier(t));
    expect(resultTurns.length).toBe(1);
    expect(resultCarrier(resultTurns[0])).toMatchObject({
      tier: "micro",
      pruneEvents: 2,
      thinkingStrippedCount: 5,
      compacted: false,
    });
  });

  /**
   * 结果卡是「每次运行一条」的时间线记录，位置 = 那一刻的尾部。
   *
   * 旧实现每次压缩都先 remove 再 push 到尾部（"只保留最近一次"），长回合里微压缩
   * 每步都可能触发，于是卡片被反复搬到回合末尾——表现为"压缩明明发生在中段，
   * 卡片却一路跳到最后"。这里锁住两条：不删历史卡、新卡落在当时的尾部。
   */
  it("多次压缩：每次都插一张，历史卡不被删除（不再被搬到末尾）", () => {
    foldEvents(store as any, "s1", turnPage("T1", "你好", "回答"));
    const resultCount = () =>
      store.state.turns.filter((t: any) =>
        t.messages?.some((m: any) => m.metadata?.compressResult),
      ).length;

    applyLiveChunk(store as any, "s1", { type: "compression_start" } as any);
    applyLiveChunk(store as any, "s1", {
      type: "compression_end",
      tier: "micro",
      seq: 11,
      pruneEvents: 1,
      thinkingStrippedCount: 2,
      compacted: false,
    } as any);
    expect(resultCount()).toBe(1);

    // 第二次运行：不得清掉上一张
    applyLiveChunk(store as any, "s1", { type: "compression_start" } as any);
    applyLiveChunk(store as any, "s1", {
      type: "compression_end",
      tier: "micro",
      seq: 12,
      pruneEvents: 3,
      thinkingStrippedCount: 4,
      compacted: false,
    } as any);
    expect(resultCount()).toBe(2);
  });

  it("同一 seq 重复到达（回放 + 实时重合）：不重复插卡", () => {
    foldEvents(store as any, "s1", turnPage("T1", "你好", "回答"));
    const chunk = {
      type: "compression_end",
      tier: "micro",
      seq: 21,
      pruneEvents: 2,
      compacted: false,
    } as any;
    applyLiveChunk(store as any, "s1", chunk);
    applyLiveChunk(store as any, "s1", chunk);
    const cards = store.state.turns.filter((t: any) =>
      t.messages?.some((m: any) => m.metadata?.compressResult),
    );
    expect(cards.length).toBe(1);
  });

  it("回放 compaction/result：在原位重建结果卡（刷新后不丢）", () => {
    foldEvents(store as any, "s1", [
      { type: "turn_start", turnId: "T1", modelName: "m1" } as any,
      { type: "user_message", messageId: "T1_u", turnId: "T1", userMessage: { id: "T1_u", role: "user", kind: "user", metadata: {}, content: [{ type: "text", contentId: "T1_uc", text: "你好" }] } } as any,
      { type: "assistant/message", seq: 3, data: { messageId: "T1_a", content: [{ type: "text", text: "回答" }], metadata: {} } } as any,
      // 压缩结果事件落在回合中段
      { type: "compaction/result", seq: 4, time: 4, data: { reason: "auto", tier: "micro", pruneEvents: 2, thinkingStrippedCount: 29, compacted: false } } as any,
      { type: "assistant/message", seq: 5, data: { messageId: "T1_a2", content: [{ type: "text", text: "后续" }], metadata: {} } } as any,
    ] as any);

    const card = store.state.turns
      .flatMap((t: any) => t.messages ?? [])
      .find((m: any) => m.metadata?.compressResult);
    expect(card).toBeTruthy();
    expect(card.metadata.compressResult).toMatchObject({
      tier: "micro",
      pruneEvents: 2,
      thinkingStrippedCount: 29,
    });
    // 位置：介于两条 assistant 消息之间（原位），而非回合末尾
    const turn = store.state.turns.find((t: any) => t.id === "T1") as any;
    const ids = turn.messages.map((m: any) => m.messageId);
    expect(ids.indexOf(card.messageId)).toBeGreaterThan(ids.indexOf("T1_a"));
    expect(ids.indexOf(card.messageId)).toBeLessThan(ids.indexOf("T1_a2"));
  });

  it("thinking/prune 展示链路忽略：不生成卡片、思考保留原文", () => {
    foldEvents(store as any, "s1", [
      { type: "turn/start", seq: 1, data: { turnId: "T1", modelName: "m1" } },
      { type: "user/message", seq: 2, data: { messageId: "T1_u", kind: "user", blocks: [{ type: "text", text: "你好" }], metadata: {}, source: { kind: "user" } } },
      {
        type: "assistant/message",
        seq: 3,
        data: {
          messageId: "T1_a",
          content: [
            { type: "reasoning", summary: "思考原文" },
            { type: "text", text: "回答" },
          ],
          metadata: {},
        },
      },
      {
        type: "thinking/prune",
        seq: 4,
        data: {
          throughMessageId: "T1_a",
          throughTurnId: "T1",
          strippedTurns: 1,
          strippedMessages: 1,
          prunedBytes: 8,
          prunedTokens: 2,
        },
      },
    ] as any);

    const turn = store.state.turns.find((t: any) => t.id === "T1") as any;
    // 不新增任何事件卡/消息束
    expect(turn.messages.map((m: any) => m.messageId)).toEqual(["T1_u", "T1_a"]);
    // 展示链路保留思考原文（剥离只作用于模型视图）
    const reasoning = bundleOf(turn, "T1_a").blocks.find((b: any) => b.reasoningContent != null);
    expect(reasoning.reasoningContent).toBe("思考原文");
  });

  it("compaction_summary 旧格式 shadowedMessageIds", () => {
    foldEvents(store as any, "s1", [
      { type: "turn_start", turnId: "T1", modelName: "m1" } as any,
      { type: "user_message", messageId: "T1_u", turnId: "T1", userMessage: { id: "T1_u", role: "user", kind: "user", metadata: {}, content: [{ type: "text", contentId: "T1_uc", text: "旧" }] } } as any,
      { type: "compaction_summary", shadowedMessageIds: ["T1_u"], summary: "旧格式摘要", messageId: "sum_1" } as any,
    ]);
    const turn = store.state.turns[0];
    expect(bundleOf(turn, "T1_u").metadata).not.toHaveProperty("compacted");
    expect(bundleOf(turn, "sum_1").metadata.compactInfo).toMatchObject({
      shadowedMessageIds: ["T1_u"], summary: "旧格式摘要",
    });
  });

  it("实时压缩不替换已有消息的 metadata，摘要计数留在卡片上", () => {
    foldEvents(store as any, "s1", turnPage("T1", "原问题", "原回答"));
    const user = bundleOf(store.state.turns[0], "T1_u");
    const metadata = user.metadata;
    applyLiveChunk(store as any, "s1", {
      type: "compaction_summary", messageId: "summary", summary: "本轮摘要",
      shadowedMessageIds: ["T1_u"], shadowedCount: 1,
    });
    expect(user.metadata).toBe(metadata);
    expect(store.state.turns[1].metadata.compactInfo.shadowedCount).toBe(1);
  });

  /**
   * 摘要卡同样"每次运行留一张"。
   *
   * 旧实现每次压缩都 removeCompactionPlaceholders('summary') 再 push，只留最新一张；
   * 用户看不出"历史上什么时候压缩过"。现在历史摘要卡保留，位置在各次运行发生处，
   * 幂等键 = summaryMessageId（实时帧与回放共用）。
   */
  it("多次摘要压缩：每次各留一张摘要卡（不被后一次替换）", () => {
    foldEvents(store as any, "s1", [
      { type: "turn/start", seq: 1, data: { turnId: "T1", modelName: "m1" } },
      { type: "user/message", seq: 2, data: { messageId: "T1_u", kind: "user", blocks: [{ type: "text", text: "你好" }], metadata: {}, source: { kind: "user" } } },
      { type: "assistant/message", seq: 3, data: { messageId: "T1_a", content: [{ type: "text", text: "回答一" }], metadata: {} } },
      { type: "compaction/summary", seq: 4, data: { shadowedCount: 1, shadowedEndId: "T1_u", summary: "摘要一", summaryMessageId: "sum_1" } },
      { type: "assistant/message", seq: 5, data: { messageId: "T1_a2", content: [{ type: "text", text: "回答二" }], metadata: {} } },
      { type: "compaction/summary", seq: 6, data: { shadowedCount: 2, shadowedEndId: "T1_a", summary: "摘要二", summaryMessageId: "sum_2" } },
    ] as any);

    const cards = store.state.turns
      .flatMap((t: any) => t.messages ?? [])
      .filter((m: any) => m.metadata?.compactInfo);
    expect(cards).toHaveLength(2);
    expect(cards.map((c: any) => c.messageId)).toEqual(["sum_1", "sum_2"]);
    // 各自带自己的遮蔽条数
    expect(cards[0].metadata.compactInfo.shadowedCount).toBe(1);
    expect(cards[1].metadata.compactInfo.shadowedCount).toBe(2);
  });

  it("同一 summaryMessageId 重复到达：摘要卡不重复插入", () => {
    foldEvents(store as any, "s1", [
      { type: "turn/start", seq: 1, data: { turnId: "T1", modelName: "m1" } },
      { type: "user/message", seq: 2, data: { messageId: "T1_u", kind: "user", blocks: [{ type: "text", text: "你好" }], metadata: {}, source: { kind: "user" } } },
      { type: "compaction/summary", seq: 4, data: { shadowedCount: 1, summary: "摘要", summaryMessageId: "sum_1" } },
      { type: "compaction/summary", seq: 5, data: { shadowedCount: 1, summary: "摘要", summaryMessageId: "sum_1" } },
    ] as any);

    const cards = store.state.turns
      .flatMap((t: any) => t.messages ?? [])
      .filter((m: any) => m.metadata?.compactInfo);
    expect(cards).toHaveLength(1);
  });

  it("turn_delete：移除回合", () => {
    foldEvents(store as any, "s1", [...turnPage("T1", "你好", "回答"), { type: "turn_delete", turnId: "T1" } as any]);
    expect(store.state.turns.some((t: any) => t.id === "T1")).toBe(false);
  });

  it("收敛：replay 完整块与 live delta 折叠到同一内容", () => {
    foldEvents(store as any, "s1", [{ type: "turn_start", turnId: "T1" } as any, ...textChunks("T1_a", "T1", "Hello World"), { type: "turn_end", turnId: "T1" } as any]);
    const ls = createStore();
    foldEvents(ls as any, "s1", [
      { type: "turn_start", turnId: "T1" } as any,
      { type: "block_start", messageId: "T1_a", turnId: "T1", index: 0, blockType: "text" } as any,
      { type: "text_delta", messageId: "T1_a", turnId: "T1", index: 0, text: "Hello " } as any,
      { type: "text_delta", messageId: "T1_a", turnId: "T1", index: 0, text: "World" } as any,
      { type: "block_end", messageId: "T1_a", turnId: "T1", index: 0, block: { type: "text", contentId: "c1", text: "Hello World" } } as any,
      { type: "turn_end", turnId: "T1" } as any,
    ]);
    const r = bundleOf(store.state.turns[0], "T1_a").blocks[0].content;
    const l = bundleOf(ls.state.turns[0], "T1_a").blocks[0].content;
    expect(l).toBe("Hello World");
    expect(r).toBe(l);
  });

  it("applyLiveChunk：live 终态事件追加进 eventLog", () => {
    foldEvents(store as any, "s1", turnPage("T1", "你好", "回答"));
    applyLiveChunk(store as any, "s1", { type: "compaction_summary", shadowedMessageIds: [], summary: "x" } as any);
    applyLiveChunk(store as any, "s1", { type: "text_delta", messageId: "T1_a", index: 0, text: "x" } as any);
    expect(store.state.eventLog.map((e: any) => e.type)).toContain("compaction_summary");
    expect(store.state.eventLog.map((e: any) => e.type)).not.toContain("text_delta");
  });

  it("领域事件：user/assistant 各折叠为消息束", () => {
    foldEvents(store as any, "s1", [
      { type: "turn/start", seq: 1, data: { turnId: "T1" } },
      { type: "user/message", seq: 2, data: { messageId: "T1_u", kind: "user", blocks: [{ type: "text", text: "你好" }], metadata: {} } },
      { type: "assistant/message", seq: 3, data: { messageId: "T1_a", content: [
        { type: "reasoning", summary: "思考", timing: { startedAt: 1000, finishedAt: 2000 } },
        { type: "text", text: "回答" },
      ], metadata: { modelName: "m1", finishReason: "stop", usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 } } } },
      { type: "turn/finish", seq: 4, data: { turnId: "T1", promptTokens: 5, completionTokens: 3, totalTokens: 8, finishReason: "stop", modelName: "m1", totalDurationMs: 1234 } },
    ]);
    const turn = store.state.turns[0];
    const ub = bundleOf(turn, "T1_u");
    expect(ub.blocks[0].content).toBe("你好");
    const ab = bundleOf(turn, "T1_a");
    expect(ab.blocks).toHaveLength(2);
    expect(ab.blocks[0].reasoningContent).toBe("思考");
    expect(ab.blocks[1].content).toBe("回答");
    expect(ab.metadata.modelName).toBe("m1");
    expect(ab.metadata.finishReason).toBe("stop");
    expect(ab.metadata.usage?.promptTokens).toBe(5);
  });

  it("回放 tool/result：按 toolCallId 聚类挂结果", () => {
    foldEvents(store as any, "s1", [
      { type: "turn/start", seq: 1, data: { turnId: "T1" } },
      { type: "user/message", seq: 2, data: { messageId: "m_u1", kind: "user", blocks: [{ type: "text", text: "q" }], metadata: {} } },
      { type: "assistant/message", seq: 3, data: { messageId: "m_a1", content: [
        { type: "text", text: "分析中" },
        { type: "tool-call", toolCallId: "call_1", name: "shell", arguments: "{}" },
        { type: "tool-call", toolCallId: "call_2", name: "read", arguments: "{}" },
      ], metadata: {} } },
      { type: "tool/result", seq: 4, data: { messageId: "m_t1", toolCallId: "call_1", name: "shell", content: "结果A", isError: false } },
      { type: "tool/result", seq: 5, data: { messageId: "m_t2", toolCallId: "call_2", name: "read", content: "结果B", isError: true } },
      { type: "turn/finish", seq: 6, data: { turnId: "T1", promptTokens: 1, completionTokens: 1, totalTokens: 2 } },
    ]);
    const all = blocksOf(store.state.turns[0]);
    const c1 = all.find((b: any) => (b.metadata?.toolCalls || []).some((tc: any) => tc.id === "call_1"));
    const c2 = all.find((b: any) => (b.metadata?.toolCalls || []).some((tc: any) => tc.id === "call_2"));
    expect(c1.metadata.toolCallsResponse[0].content).toBe("结果A");
    expect(c2.metadata.toolCallsResponse[0].content).toBe("结果B");
    expect(c2.metadata.toolCalls.find((tc: any) => tc.id === "call_2").outcome).toBe("error");
  });

  it("回放 tool/result：images 随条目挂到 toolCallsResponse", () => {
    const images = [
      {
        mediaType: "image/jpeg",
        bytes: 10,
        name: "shot.jpg",
        url: "sessions/s1/images/shot.jpg",
        previewUrl: "sessions/s1/previews/shot.jpg",
        refType: "session",
      },
    ] as any[];
    foldEvents(store as any, "s1", [
      { type: "turn/start", seq: 1, data: { turnId: "T1" } },
      {
        type: "assistant/message",
        seq: 2,
        data: {
          messageId: "m_a1",
          content: [
            { type: "tool-call", toolCallId: "call_1", name: "image_view", arguments: "{}" },
          ],
          metadata: {},
        },
      },
      {
        type: "tool/result",
        seq: 3,
        data: {
          messageId: "m_t1",
          toolCallId: "call_1",
          name: "image_view",
          content: "loaded",
          images,
        },
      },
      { type: "turn/finish", seq: 4, data: { turnId: "T1" } },
    ]);
    const block = blocksOf(store.state.turns[0]).find((b: any) =>
      (b.metadata?.toolCalls || []).some((tc: any) => tc.id === "call_1"),
    );
    expect(block.metadata.toolCallsResponse[0].images).toEqual(images);
  });

  it("领域事件 context/stats：不改变回合树（只供冷启动扫描）", () => {
    foldEvents(store as any, "s1", [
      ...turnPage("T1", "你好", "回答"),
      {
        type: "context/stats",
        seq: 99,
        data: {
          turnId: "T1",
          usedTokens: 500,
          effectiveContextWindow: 1000,
          messageCount: 2,
        },
      } as any,
    ]);
    expect(store.state.turns).toHaveLength(1);
    expect(store.state.turns[0].messages).toHaveLength(2);
  });

  it("context_stats：每次小轮次请求后即时更新环形指示器", () => {
    foldEvents(store as any, "s1", turnPage("T1", "你好", "回答"));
    applyLiveChunk(store as any, "s1", {
      type: "context_stats",
      turnId: "T1",
      contextStats: {
        usedTokens: 321,
        effectiveContextWindow: 1000,
        messageCount: 4,
        breakdown: { systemPrompt: 100, history: 200, tools: 21 },
        request: {
          mediaBytes: 4096,
          mediaBudgetBytes: 24 * 1024 * 1024,
          retainedImages: 2,
          omittedImages: 1,
        },
      },
    } as any);

    const tokenStats = useSessionTokenStats(ref("s1")).tokenStats;
    expect(tokenStats.value).toMatchObject({
      usedTokens: 321,
      totalTokens: 1000,
      remainingTokens: 679,
      percentage: 32.1,
      messageCount: 4,
      breakdown: { systemPrompt: 100, history: 200, tools: 21 },
      request: {
        mediaBytes: 4096,
        mediaBudgetBytes: 24 * 1024 * 1024,
        retainedImages: 2,
        omittedImages: 1,
      },
    });
    // 终态事件入 eventLog：同会话切走再切回可按锚点恢复最新小轮次值
    expect(store.state.eventLog.map((e: any) => e.type)).toContain("context_stats");
  });

  it("tool_image/prune：生成独立事件卡（保留计数/字节/轮数）", () => {
    foldEvents(store as any, "s1", [
      ...turnPage("T1", "你好", "回答"),
      {
        type: "tool_image/prune",
        seq: 9,
        data: {
          keepTurns: 3,
          keepFromSeq: 100,
          boundaryMessageId: "T1_u",
          imageCount: 7,
          prunedBytes: 2_000_000,
          prunedTokens: 10_500,
        },
      } as any,
    ]);

    const eventTurn = store.state.turns.find((t: any) => t.kind === "event");
    expect(eventTurn?.metadata?.eventType).toBe("tool-image-prune");
    expect(eventTurn?.messages?.[0]?.metadata?.toolImagePrune).toMatchObject({
      keepTurns: 3,
      imageCount: 7,
      prunedBytes: 2_000_000,
      prunedTokens: 10_500,
      pruneSeq: 9,
    });
  });

  it("tool_image_prune live：同一 seq 重复帧只保留一张卡", () => {
    foldEvents(store as any, "s1", turnPage("T1", "你好", "回答"));
    const chunk = {
      type: "tool_image_prune",
      seq: 9,
      keepTurns: 2,
      keepFromSeq: 100,
      imageCount: 4,
      prunedBytes: 1024,
      prunedTokens: 6000,
    } as any;

    applyLiveChunk(store as any, "s1", chunk);
    applyLiveChunk(store as any, "s1", chunk);

    const cards = store.state.turns.flatMap((t: any) =>
      (t.messages ?? []).filter(
        (m: any) => m.metadata?.eventType === "tool-image-prune",
      ),
    );
    expect(cards).toHaveLength(1);
    expect(cards[0].metadata.toolImagePrune).toMatchObject({
      keepTurns: 2,
      imageCount: 4,
      pruneSeq: 9,
    });
    expect(store.state.eventLog.map((e: any) => e.type)).toContain(
      "tool_image_prune",
    );
  });

  it("context_stats 不影响回合工作态（只更新占用）", () => {
    foldEvents(store as any, "s1", turnPage("T1", "你好", "回答"));
    applyLiveChunk(store as any, "s1", { type: "turn_start", turnId: "T2" } as any);
    applyLiveChunk(store as any, "s1", {
      type: "context_stats",
      turnId: "T2",
      contextStats: { usedTokens: 10, effectiveContextWindow: 1000 },
    } as any);
    const turn = store.state.turns.find((t: any) => t.id === "T2");
    expect(turn.state.isWorking).toBe(true);
  });

});

// ── 思考态跨块复位（OpenAI 系 adapter block_end 延迟防御） ──
// OpenAI 兼容流（DeepSeek/Gemini 等）的 block_end[reasoning] 可能延迟到流收尾；
// text/tool 通道首见即代表思考已让位，投影器需跨块复位 reasoning 块的 isThinking，
// 保证 UI 在正文输出开始时立即切换为"已思考"。
describe("思考态跨块复位", () => {
  let store: ReturnType<typeof createStore>;
  beforeEach(() => { store = createStore(); });

  function seedLiveTurn(tid: string) {
    foldEvents(store as any, "s1", [
      { type: "turn_start", turnId: tid, modelName: "m1" } as any,
    ]);
  }

  function applyThinkStart(mid: string, tid: string) {
    applyLiveChunk(store as any, "s1", { type: "block_start", messageId: mid, turnId: tid, index: 0, blockType: "reasoning" } as any);
    applyLiveChunk(store as any, "s1", { type: "reasoning_delta", messageId: mid, turnId: tid, index: 0, text: "思考中" } as any);
  }

  function thinkBlockOf(mid: string): any {
    return bundleOf(store.state.turns[0], mid).blocks[0];
  }

  it("block_start[text] 到达时复位 reasoning 块的 isThinking", () => {
    seedLiveTurn("T1");
    applyThinkStart("T1_a", "T1");
    expect(thinkBlockOf("T1_a").state.isThinking).toBe(true);

    applyLiveChunk(store as any, "s1", { type: "block_start", messageId: "T1_a", turnId: "T1", index: 1, blockType: "text" } as any);
    expect(thinkBlockOf("T1_a").state.isThinking).toBe(false);
  });

  it("text_delta 到达时复位 reasoning 块的 isThinking", () => {
    seedLiveTurn("T1");
    applyThinkStart("T1_a", "T1");

    applyLiveChunk(store as any, "s1", { type: "text_delta", messageId: "T1_a", turnId: "T1", index: 1, text: "正文" } as any);
    expect(thinkBlockOf("T1_a").state.isThinking).toBe(false);
  });

  it("tool_call_delta 到达时复位 reasoning 块的 isThinking", () => {
    seedLiveTurn("T1");
    applyThinkStart("T1_a", "T1");

    applyLiveChunk(store as any, "s1", {
      type: "tool_call_delta", messageId: "T1_a", turnId: "T1", index: 1,
      toolCallId: "call_1", name: "run_command", argumentsDelta: "{}",
    } as any);
    expect(thinkBlockOf("T1_a").state.isThinking).toBe(false);
  });

  it("block_end[reasoning] 权威路径不受影响：复位 + timing 派生时长", () => {
    seedLiveTurn("T1");
    applyThinkStart("T1_a", "T1");

    applyLiveChunk(store as any, "s1", {
      type: "block_end", messageId: "T1_a", turnId: "T1", index: 0,
      block: { type: "reasoning", contentId: "r1", summary: "思考中", timing: { startedAt: 1000, finishedAt: 3500 } },
    } as any);
    const b = thinkBlockOf("T1_a");
    expect(b.state.isThinking).toBe(false);
    expect(b.reasoningContent).toBe("思考中");
    expect(b.thinkingDurationMs).toBe(2500);
  });

  // ===== 流终止瞬态复位（resetTurnTransientState / resetSessionTurnsTransientState）=====

  it("turn_end 错误收尾（无 finish chunk）复位块级瞬态", () => {
    seedLiveTurn("T1");
    applyThinkStart("T1_a", "T1");
    const bundle = bundleOf(store.state.turns[0], "T1_a");
    expect(bundle.blocks[0].state.isThinking).toBe(true);
    expect(bundle.blocks[0].state.isStreaming).toBe(true);

    // 错误路径：LLM 报错后只有 turn_end，finish chunk 永不到达
    applyLiveChunk(store as any, "s1", { type: "turn_end", turnId: "T1", finishReason: "error", error: "boom" } as any);
    expect(store.state.turns[0].state.isWorking).toBe(false);
    expect(bundle.blocks[0].state.isThinking).toBe(false);
    expect(bundle.blocks[0].state.isStreaming).toBe(false);
  });

  it("resetTurnTransientState：一次性复位回合级与块级全部瞬态", () => {
    const turn: any = {
      id: "T9", kind: "turn", metadata: {},
      messages: [{
        messageId: "m1", role: "assistant", metadata: {},
        blocks: [
          { state: { isStreaming: true, isThinking: true } },
          { state: { isStreaming: true, isThinking: false } },
        ],
        state: { isStreaming: true, isThinking: true },
      }],
      state: { isWorking: true, startedAt: 1, retry: { retryReason: "timeout", retryAttempt: 1, retryMaxAttempts: 3, retryDelayMs: 100 } },
    };
    resetTurnTransientState(turn);
    expect(turn.state.isWorking).toBe(false);
    expect(turn.state.retry).toBeUndefined();
    expect(turn.messages[0].state.isStreaming).toBe(false);
    expect(turn.messages[0].state.isThinking).toBe(false);
    for (const b of turn.messages[0].blocks) {
      expect(b.state.isStreaming).toBe(false);
      expect(b.state.isThinking).toBe(false);
    }
  });

  it("resetTurnTransientState：历史回合（无 state）安全通过", () => {
    const turn: any = { id: "T8", kind: "turn", metadata: {}, messages: [] };
    expect(() => resetTurnTransientState(turn)).not.toThrow();
    expect(turn.state).toBeUndefined();
  });

  it("resetSessionTurnsTransientState：复位会话下所有回合的瞬态", () => {
    foldEvents(store as any, "s1", [
      { type: "turn_start", turnId: "T1", modelName: "m1" } as any,
      { type: "turn_start", turnId: "T2", modelName: "m1" } as any,
    ]);
    applyThinkStart("T1_a", "T1");
    for (const t of store.state.turns) t.state.isWorking = true;

    resetSessionTurnsTransientState(store as any, "s1");
    expect(store.state.turns.every((t: any) => !t.state.isWorking)).toBe(true);
    expect(thinkBlockOf("T1_a").state.isThinking).toBe(false);
  });

  it("foldEvents 重放无 turn/finish 的回合不复活工作态（后端重启残留）", () => {
    foldEvents(store as any, "s1", [
      { type: "turn_start", turnId: "T1", modelName: "m1" } as any,
      { type: "user_message", messageId: "T1_u", turnId: "T1", userMessage: { id: "T1_u", role: "user", kind: "user", metadata: {}, content: [{ type: "text", contentId: "T1_uc", text: "你好" }] } } as any,
    ]);
    // turn_start 折叠置位的工作态被折叠后复位：会话未在流式中 → 视为已终止
    expect(store.state.turns[0].state.isWorking).toBe(false);
  });

  it("foldEvents 流式中重折保留工作态", () => {
    store.sessionIsStreaming = () => true;
    foldEvents(store as any, "s1", [
      { type: "turn_start", turnId: "T1", modelName: "m1" } as any,
    ]);
    expect(store.state.turns[0].state.isWorking).toBe(true);
  });
});

// ── 重放不带实时副作用 ──
// foldEvents（历史重放）与 applyLiveChunk（实时）共用同一折叠器，但副作用必须分家：
// 重放每个历史回合都刷计划缓存 = 首屏数十次 GET /plans（load-more 重折还会累加）；
// 重放清会话级交互卡 = 把 SSE 补发回来的待批卡当场抹掉（刷新后待批状态丢失的真凶）。
describe("重放不带实时副作用", () => {
  let store: ReturnType<typeof createStore>;
  beforeEach(() => { store = createStore(); });

  /** 事件页真实形状：领域事件 turn/finish（非流式 turn_end） */
  function domainTurnPage(tid: string): any[] {
    return [
      { type: "turn/start", seq: 1, data: { turnId: tid, modelName: "m1" } },
      { type: "user/message", seq: 2, data: { messageId: `${tid}_u`, kind: "user", blocks: [{ type: "text", text: "你好" }], metadata: {} } },
      { type: "assistant/message", seq: 3, data: { messageId: `${tid}_a`, content: [{ type: "text", text: "回答" }], metadata: {} } },
      { type: "turn/finish", seq: 4, data: { turnId: tid, finishReason: "stop", promptTokens: 5, completionTokens: 3, totalTokens: 8 } },
    ];
  }

  it("foldEvents 折叠历史（含 turn/finish）不触发计划列表刷新", () => {
    foldEvents(store as any, "s1", domainTurnPage("T1"));
    expect(store.state.turns[0].metadata.finishReason).toBe("stop");
    expect(store.refreshPlans).not.toHaveBeenCalled();
  });

  it("applyLiveChunk 实时 turn_end 照常触发计划列表刷新", () => {
    applyLiveChunk(store as any, "s1", { type: "turn_end", turnId: "T1", finishReason: "stop" } as any);
    expect(store.refreshPlans).toHaveBeenCalledTimes(1);
    expect(store.refreshPlans).toHaveBeenCalledWith("s1");
  });

  it("foldEvents 重放不清理会话级交互卡（刷新后待批卡存活的关键）", () => {
    store.state.pendingAsks = { req1: { requestId: "req1", kind: "approval", title: "计划审批", questions: [] } } as any;
    foldEvents(store as any, "s1", domainTurnPage("T1"));
    expect(store.state.pendingAsks?.req1?.requestId).toBe("req1");
  });

  it("applyLiveChunk 实时 turn_end 清空待答队列", () => {
    store.state.pendingAsks = { req1: { requestId: "req1", kind: "approval", title: "计划审批", questions: [] } } as any;
    applyLiveChunk(store as any, "s1", { type: "turn_end", turnId: "T1", finishReason: "stop" } as any);
    expect(store.state.pendingAsks).toBeUndefined();
  });

  it("并发审批：连续两个 ask_requested 都入队，ask_resolved 只摘对应的那个", () => {
    applyLiveChunk(store as any, "s1", {
      type: "ask_requested", requestId: "A", kind: "approval", cardKind: "command-approval", title: "写文件", toolCallId: "c1", questions: [],
    } as any);
    applyLiveChunk(store as any, "s1", {
      type: "ask_requested", requestId: "B", kind: "approval", cardKind: "write-approval", title: "写文件", toolCallId: "c2", questions: [],
    } as any);
    expect(Object.keys(store.state.pendingAsks ?? {})).toEqual(["A", "B"]);
    // 显式卡片类型随帧落到待答队列（前端不再靠 toolName/title 反推）
    expect(store.state.pendingAsks?.A?.cardKind).toBe("command-approval");
    expect(store.state.pendingAsks?.B?.cardKind).toBe("write-approval");

    // 答掉 B：A 必须还在（旧实现会整队清空 → A 永远无人应答 → 回合挂死）
    applyLiveChunk(store as any, "s1", { type: "ask_resolved", requestId: "B", outcome: "answered" } as any);
    expect(Object.keys(store.state.pendingAsks ?? {})).toEqual(["A"]);

    applyLiveChunk(store as any, "s1", { type: "ask_resolved", requestId: "A", outcome: "answered" } as any);
    expect(store.state.pendingAsks).toBeUndefined();
  });

  it("tool_calls_response 只摘 toolCallId 命中的待答（不误伤同会话其它待答）", () => {
    store.state.turns = [{ id: "T1", kind: "turn", metadata: {}, visible: true, messages: [] }] as any;
    store.state.pendingAsks = {
      A: { requestId: "A", kind: "approval", toolCallId: "c1", questions: [] },
      B: { requestId: "B", kind: "approval", toolCallId: "c2", questions: [] },
    } as any;
    applyLiveChunk(store as any, "s1", {
      type: "tool_calls_response",
      toolCallsResponse: [{ toolCallId: "c1", result: "ok" }],
    } as any);
    expect(Object.keys(store.state.pendingAsks ?? {})).toEqual(["B"]);
  });

  it("重放 plan_mode_changed 仍恢复计划模式状态，但不刷计划缓存", () => {
    const applied: Array<{ sid: string; enabled: boolean }> = [];
    (store as any).applyRemotePlanEnabled = (sid: string, enabled: boolean) => { applied.push({ sid, enabled }); };
    // plan_mode_changed 是终态流事件：会进 eventLog，load-more 重折时会再次命中该分支
    foldEvents(store as any, "s1", [{ type: "plan_mode_changed", planEnabled: false } as any]);
    expect(applied).toEqual([{ sid: "s1", enabled: false }]);
    expect(store.refreshPlans).not.toHaveBeenCalled();
  });
});

// ── projectChunk：会话级交互卡先于缓存门控 ──
// 侧边栏等会话级消费者要看到「未打开过内容的会话」的待批状态（刷新后的非当前会话、
// 另一窗口正在跑的会话）：ask_requested/ask_resolved 必须先于 hasCache 门控直写 store，
// 否则这些会话的 pendingAsk 永远为空。
describe("projectChunk 会话级交互卡先于缓存门控", () => {
  let store: ReturnType<typeof createStore>;
  beforeEach(() => { store = createStore(); });

  it("无缓存会话收到 ask_requested 也写入交互卡（不建树、不暂存）", () => {
    store.state.loaded = false;
    store.state.turns = [];

    projectChunk(store as any, "s-uncached", {
      type: "ask_requested",
      requestId: "req1",
      kind: "approval",
      title: "计划审批",
      questions: [],
    } as any);

    expect(store.state.pendingAsks?.req1?.requestId).toBe("req1");
    expect(store.state.pendingAsks?.req1?.title).toBe("计划审批");
    // 无缓存路径不建回合树：在飞帧由服务端快照通道在打开时补发
    expect(store.state.turns).toHaveLength(0);
  });

  it("无缓存会话收到 ask_resolved 清除交互卡", () => {
    store.state.loaded = false;
    store.state.turns = [];
    store.state.pendingAsks = { req1: { requestId: "req1", kind: "approval", questions: [] } } as any;

    projectChunk(store as any, "s-uncached", {
      type: "ask_resolved",
      requestId: "req1",
      outcome: "answered",
    } as any);

    expect(store.state.pendingAsks).toBeUndefined();
  });

  it("retry 事件保留来源/次数/anchor（流恢复与长度续写可区分）", () => {
    applyLiveChunk(store as any, "s1", {
      type: "turn_start",
      turnId: "T1",
    } as any);
    applyLiveChunk(store as any, "s1", {
      type: "retry",
      turnId: "T1",
      messageId: "m1",
      retrySource: "stream_recovery",
      retryReason: "network_error",
      retryAttempt: 2,
      retryMaxAttempts: 10,
      retryDelayMs: 0,
      anchorId: "m1:previous-message-anchor",
      failedRequestId: "resp_123",
      message: "上游流中断，正在恢复 2/10...",
    } as any);

    const turn = store.state.turns.find((t: any) => t.id === "T1");
    expect(turn?.state?.retry).toMatchObject({
      retrySource: "stream_recovery",
      retryAttempt: 2,
      retryMaxAttempts: 10,
      anchorId: "m1:previous-message-anchor",
      failedRequestId: "resp_123",
    });
  });

  it("finish(stream_recovery_discarded) 给消息束打丢弃标记（实时路径）", () => {
    applyLiveChunk(store as any, "s1", {
      type: "turn_start",
      turnId: "T1",
    } as any);
    applyLiveChunk(store as any, "s1", {
      type: "block_start",
      messageId: "m1",
      turnId: "T1",
      index: 0,
      blockType: "text",
    } as any);
    applyLiveChunk(store as any, "s1", {
      type: "text_delta",
      messageId: "m1",
      turnId: "T1",
      index: 0,
      text: "半截正文",
    } as any);
    applyLiveChunk(store as any, "s1", {
      type: "finish",
      messageId: "m1",
      turnId: "T1",
      finishReason: "stream_recovery_discarded",
    } as any);

    const turn = store.state.turns.find((t: any) => t.id === "T1");
    const bundle = turn?.messages?.find((m: any) => m.messageId === "m1");
    expect(bundle?.metadata?.streamRecoveryDiscarded).toBe(true);
    expect(bundle?.metadata?.finishReason).toBe("stream_recovery_discarded");
  });

  it("工具结算：结果挂到新的 committed 消息束，不挂回已丢弃的旧束", () => {
    applyLiveChunk(store as any, "s1", {
      type: "turn_start",
      turnId: "T1",
    } as any);
    // 旧 attempt：正文 + tool-call，随后被丢弃
    applyLiveChunk(store as any, "s1", {
      type: "block_start",
      messageId: "old",
      turnId: "T1",
      index: 0,
      blockType: "text",
    } as any);
    applyLiveChunk(store as any, "s1", {
      type: "text_delta",
      messageId: "old",
      turnId: "T1",
      index: 0,
      text: "半截正文",
    } as any);
    applyLiveChunk(store as any, "s1", {
      type: "block_end",
      messageId: "old",
      turnId: "T1",
      index: 1,
      block: {
        type: "tool-call",
        toolCallId: "call_1",
        name: "read",
        arguments: "{}",
        argumentsComplete: true,
      },
    } as any);
    applyLiveChunk(store as any, "s1", {
      type: "finish",
      messageId: "old",
      turnId: "T1",
      finishReason: "stream_recovery_discarded",
    } as any);
    // 工具结算：新 committed 消息束重放同一个 tool-call
    applyLiveChunk(store as any, "s1", {
      type: "block_end",
      messageId: "committed",
      turnId: "T1",
      index: 0,
      block: {
        type: "tool-call",
        toolCallId: "call_1",
        name: "read",
        arguments: "{}",
        argumentsComplete: true,
      },
    } as any);
    applyLiveChunk(store as any, "s1", {
      type: "finish",
      messageId: "committed",
      turnId: "T1",
      finishReason: "tool-calls",
    } as any);
    applyLiveChunk(store as any, "s1", {
      type: "tool_calls_response",
      turnId: "T1",
      toolCallsResponse: [
        {
          messageId: "m_result",
          name: "read",
          content: "ok",
          toolCallId: "call_1",
          outcome: "success",
        },
      ],
    } as any);

    const turn = store.state.turns.find((t: any) => t.id === "T1");
    const oldBundle = turn?.messages?.find((m: any) => m.messageId === "old");
    const committed = turn?.messages?.find(
      (m: any) => m.messageId === "committed",
    );
    expect(oldBundle?.metadata?.streamRecoveryDiscarded).toBe(true);
    const committedTool = committed?.blocks?.find(
      (b: any) => b.metadata?.toolCalls?.length,
    );
    expect(committedTool?.metadata?.toolCallsResponse).toHaveLength(1);
    expect(committedTool?.metadata?.toolCallsResponse[0].content).toBe("ok");
    const oldTool = oldBundle?.blocks?.find(
      (b: any) => b.metadata?.toolCalls?.length,
    );
    expect(oldTool?.metadata?.toolCallsResponse).toBeUndefined();
  });
});

// ── 工作时长秒表锚点 ──
// 「已工作 N 秒」流式期间读 turn.state.startedAt。历史重放会把整棵回合树推倒重建，
// 若锚点仍按 Date.now() 置位，切会话 / 刷新 / load-more 都会让秒表归零。
// 修复：重放路径用事件落盘时间（turn/start.time）作锚点；live 路径无此字段，仍用本地时钟。
describe("工作时长秒表锚点", () => {
  let store: ReturnType<typeof createStore>;
  beforeEach(() => { store = createStore(); });

  /** 未收尾回合：领域事件里没有 turn/finish（模拟流式中途重放） */
  function openTurnPage(tid: string, time?: number): any[] {
    return [
      {
        type: "turn/start",
        seq: 1,
        ...(time != null ? { time } : {}),
        data: { turnId: tid, modelName: "m1" },
      },
      {
        type: "user/message",
        seq: 2,
        data: { messageId: `${tid}_u`, kind: "user", blocks: [{ type: "text", text: "你好" }], metadata: {} },
      },
    ];
  }

  it("重放用事件落盘时间作锚点（切会话/刷新不归零）", () => {
    foldEvents(store as any, "s1", openTurnPage("T1", 1000));
    expect(store.state.turns[0].state.startedAt).toBe(1000);
  });

  it("重放时间缺失（旧事件）时回落本地时钟，不为 undefined", () => {
    const before = Date.now();
    foldEvents(store as any, "s1", openTurnPage("T1"));
    const startedAt = store.state.turns[0].state.startedAt;
    expect(startedAt).toBeGreaterThanOrEqual(before);
    expect(startedAt).toBeLessThanOrEqual(Date.now());
  });

  it("已收尾回合：锚点保留事件时间，展示走 totalDurationMs", () => {
    foldEvents(store as any, "s1", [
      ...openTurnPage("T1", 1000),
      { type: "turn/finish", seq: 3, data: { turnId: "T1", finishReason: "stop", totalDurationMs: 42000 } },
    ]);
    const turn = store.state.turns[0];
    expect(turn.metadata.finishReason).toBe("stop");
    expect(turn.metadata.totalDurationMs).toBe(42000);
    expect(turn.state.startedAt).toBe(1000);
  });

  it("增量补发的 turn/start 不覆写已收尾回合的锚点", () => {
    foldEvents(store as any, "s1", [
      ...openTurnPage("T1", 1000),
      { type: "turn/finish", seq: 3, data: { turnId: "T1", finishReason: "stop", totalDurationMs: 42000 } },
    ]);
    // 断点续传重复下发 turn/start（同一回合）→ 已收尾，锚点不得被改成"此刻"
    applyEventsIncremental(store as any, "s1", [
      { type: "turn/start", seq: 1, time: 999999, data: { turnId: "T1", modelName: "m1" } },
    ]);
    expect(store.state.turns[0].state.startedAt).toBe(1000);
    expect(store.state.turns[0].metadata.finishReason).toBe("stop");
  });

  it("live turn_start 无事件时间，锚点取本地时钟", () => {
    const before = Date.now();
    applyLiveChunk(store as any, "s1", { type: "turn_start", turnId: "T1" } as any);
    const startedAt = store.state.turns[0].state.startedAt;
    expect(startedAt).toBeGreaterThanOrEqual(before);
    expect(startedAt).toBeLessThanOrEqual(Date.now());
  });

  it("turn/resume 同样用事件落盘时间作锚点", () => {
    foldEvents(store as any, "s1", [
      { type: "turn/resume", seq: 1, time: 2500, data: { turnId: "T1" } },
    ]);
    expect(store.state.turns[0].state.startedAt).toBe(2500);
  });
});

// ── 消息时间：真实生成时间 ≠ 拉取时刻 ──
// 打开会话 / 刷新 / load-more 都是"清树 + 按事件重折"。若折叠时用 Date.now() 给
// bundle/块打 createdAt，历史消息的时间会整体刷成"这次拉取的时刻"（用户报的 bug：
// 上滚加载更多后，所有消息时间都变成刚刚）。事实来源是 JSONL 每条事件自带的
// BaseEvent.time——后端 replayer 也是用它作 message.createdAt，两条路径必须同源。
describe("消息时间来自事件落盘时间（不是拉取时刻）", () => {
  let store: ReturnType<typeof createStore>;
  beforeEach(() => { store = createStore(); });

  const T0 = 1_700_000_000_000;

  /** 一页真实形状的领域事件：用户消息 T0+1s，模型产出 T0+60s */
  function page(): any[] {
    return [
      { type: "turn/start", seq: 1, time: T0, data: { turnId: "T1", modelName: "m1" } },
      {
        type: "user/message",
        seq: 2,
        time: T0 + 1000,
        data: { messageId: "T1_u", kind: "user", blocks: [{ type: "text", text: "hi" }], metadata: {} },
      },
      {
        type: "assistant/message",
        seq: 3,
        time: T0 + 60_000,
        data: { messageId: "T1_a", content: [{ type: "text", text: "answer" }], metadata: {} },
      },
      {
        type: "turn/finish",
        seq: 4,
        data: { turnId: "T1", finishReason: "stop", totalDurationMs: 60_000 },
      },
    ];
  }

  it("user/message: bundle 与块的时间都是事件落盘时间", () => {
    foldEvents(store as any, "s1", page());
    const u = bundleOf(store.state.turns[0], "T1_u");
    const expected = new Date(T0 + 1000).toISOString();
    expect(u.createdAt).toBe(expected);
    expect(u.blocks[0].createdAt).toBe(expected);
  });

  it("assistant/message: 块时间 = 该次产出的完成时间", () => {
    foldEvents(store as any, "s1", page());
    const a = bundleOf(store.state.turns[0], "T1_a");
    const expected = new Date(T0 + 60_000).toISOString();
    expect(a.createdAt).toBe(expected);
    expect(a.blocks[0].createdAt).toBe(expected);
  });

  it("load-more 重折不把已落盘时间改写成本次拉取时刻", () => {
    foldEvents(store as any, "s1", page());
    const first = bundleOf(store.state.turns[0], "T1_a").blocks[0].createdAt;
    // 重折 = 上滚加载更多：整树重建 + 同一批事件再来一遍
    foldEvents(store as any, "s1", page(), "load-more");
    const second = bundleOf(store.state.turns[0], "T1_a").blocks[0].createdAt;
    expect(second).toBe(first);
    expect(second).toBe(new Date(T0 + 60_000).toISOString());
  });

  it("旧事件没有 time: 不伪造，回落本地时钟（仍可展示）", () => {
    const before = Date.now();
    foldEvents(store as any, "s1", [
      { type: "turn/start", seq: 1, data: { turnId: "T1" } },
      {
        type: "assistant/message",
        seq: 2,
        data: { messageId: "T1_a", content: [{ type: "text", text: "answer" }], metadata: {} },
      },
    ] as any);
    const createdAt = bundleOf(store.state.turns[0], "T1_a").blocks[0].createdAt;
    expect(Date.parse(createdAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(createdAt)).toBeLessThanOrEqual(Date.now());
  });

  it("live user_message: bundle 取消息自带的 createdAt", () => {
    applyLiveChunk(store as any, "s1", {
      type: "user_message",
      turnId: "T1",
      userMessage: {
        id: "m1",
        role: "user",
        kind: "user",
        metadata: {},
        createdAt: T0,
        content: [{ type: "text", text: "hi" }],
      },
    } as any);
    const u = bundleOf(store.state.turns[0], "m1");
    expect(u.createdAt).toBe(new Date(T0).toISOString());
    expect(u.blocks[0].createdAt).toBe(new Date(T0).toISOString());
  });
});
describe("持久化的瞬态帧重放（turn/retry · context/window_changed）", () => {
  // 本 describe 在上一个 describe 作用域之外：需要自行建 store（原 describe 的 beforeEach 不外溢）
  let store: ReturnType<typeof createStore>;

  beforeEach(() => {
    store = createStore();
  });

  it("turn/retry 重放：重试信息恢复到回合上", () => {
    // 重试只可能发生在流式中：session 视为 streaming，否则 fold 收尾会复位瞬态（这是正确行为）
    store.sessionIsStreaming = () => true;
    foldEvents(store as any, "s1", [
      { type: "turn/start", seq: 1, data: { turnId: "T1" } },
      {
        type: "turn/retry",
        seq: 2,
        data: {
          turnId: "T1",
          retrySource: "transport",
          retryReason: "network_error",
          retryAttempt: 2,
          retryMaxAttempts: 5,
          retryDelayMs: 1200,
          message: "网络重试",
        },
      },
    ] as any);

    const turn = store.state.turns.find((t: any) => t.id === "T1");
    expect(turn.state.retry).toMatchObject({
      retryReason: "network_error",
      retryAttempt: 2,
      message: "网络重试",
    });
    expect(turn.state.isWorking).toBe(true);
  });

  it("已闭合回合的 turn/retry 不得复活工作态（守卫）", () => {
    // 故意乱序：finish 先到、retry 后到（增量补拉/跨页重放可能出现）
    // 保持 streaming=true，让"复位瞬态"不参与，单独验证 retry 分支的 finishReason 守卫
    store.sessionIsStreaming = () => true;
    foldEvents(store as any, "s1", [
      { type: "turn/start", seq: 1, data: { turnId: "T1" } },
      { type: "turn/finish", seq: 2, data: { turnId: "T1", finishReason: "stop" } },
      {
        type: "turn/retry",
        seq: 3,
        data: {
          turnId: "T1",
          retryReason: "network_error",
          retryAttempt: 1,
          retryMaxAttempts: 3,
          retryDelayMs: 500,
        },
      },
    ] as any);

    const turn = store.state.turns.find((t: any) => t.id === "T1");
    expect(turn.state?.isWorking).not.toBe(true);
  });

  it("context/window_changed 重放：提示卡存在且只保留最近一条", () => {
    foldEvents(store as any, "s1", [
      { type: "turn/start", seq: 1, data: { turnId: "T1" } },
      {
        type: "context/window_changed",
        seq: 2,
        data: {
          reason: "model-switch",
          modelName: "short",
          effectiveContextWindow: 128000,
          usedTokens: 450000,
          triggerRatio: 0.9,
          willAutoCompact: true,
          overWindow: true,
        },
      },
      {
        type: "context/window_changed",
        seq: 3,
        data: {
          reason: "token-limit",
          modelName: "short",
          effectiveContextWindow: 64000,
          usedTokens: 450000,
          triggerRatio: 0.9,
          willAutoCompact: true,
          overWindow: true,
        },
      },
      { type: "turn/finish", seq: 4, data: { turnId: "T1", finishReason: "stop" } },
    ] as any);

    const notices = store.state.turns
      .flatMap((t: any) => t.messages ?? [])
      .filter(
        (m: any) =>
          m.role === "event" && m.metadata?.eventType === "context-notice",
      );
    expect(notices).toHaveLength(1);
    expect(notices[0].metadata.contextNotice.reason).toBe("token-limit");
  });

  it("assistant/segment 追加分隔事件并保留之前的时间线", () => {
    foldEvents(store as any, "s1", [
      ...turnPage("T1", "上一段", "上一段回答"),
      {
        type: "assistant/segment",
        seq: 99,
        data: {
          segmentId: "seg-1",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      },
    ] as any);

    expect(store.state.turns).toHaveLength(2);
    expect(store.state.turns[0].id).toBe("T1");
    expect(store.state.turns[0].messages).toHaveLength(2);
    expect(store.state.turns[1].kind).toBe("event");
    expect(store.state.turns[1].metadata.eventType).toBe("assistant-segment");
    expect(store.state.turns[1].metadata.segmentId).toBe("seg-1");
  });
});
