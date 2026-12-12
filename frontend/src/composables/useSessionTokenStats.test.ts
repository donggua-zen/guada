import { describe, it, expect, beforeEach, vi } from "vitest";
import { ref } from "vue";
import { setActivePinia, createPinia } from "pinia";
// 切断 ApiService → locales → localStorage 导入链（node 环境无 localStorage）
vi.mock("@/services/ApiService", () => ({ apiService: {} }));
import {
  useSessionTokenStats,
  applyContextStatsFromEvents,
  updateTokenStatsFromSSE,
  rebaseTokenStatsWindow,
  clearTokenStats,
} from "./useSessionTokenStats";

/**
 * 上下文占用锚点逆向扫描测试
 *
 * 覆盖：
 * - applyContextStatsFromEvents：事件日志逆序取最后一个锚点（领域 turn/finish、live
 *   chunk、compaction/end 混合形状），按会话填充环形指示器切片
 * - 锚点携带 messageCount/breakdown 时一并写入（新事件）；缺省时保留旧值（旧事件兼容）
 * - 无锚点 / 非法窗口 → 返回 false（调用方显示空状态）
 * - 会话隔离：后台会话的锚点不污染其他会话切片（主会话 × 子代理同屏并存）
 */
describe("applyContextStatsFromEvents（上下文占用锚点逆向扫描）", () => {
  let tokenStats: ReturnType<typeof useSessionTokenStats>["tokenStats"];

  beforeEach(() => {
    setActivePinia(createPinia());
    clearTokenStats();
    tokenStats = useSessionTokenStats(ref("s1")).tokenStats;
  });

  it("取最后一个有效锚点（领域 compaction/end、live turn_end 混合，逆序；turn/finish 不再是锚点源）", () => {
    const events = [
      { type: "turn/finish", data: { usedTokens: 100, effectiveContextWindow: 1000 } },
      { type: "turn_end", contextStats: { usedTokens: 300, effectiveContextWindow: 1000 } },
      { type: "compaction/end", data: { usedTokens: 150, effectiveContextWindow: 1000 } },
      { type: "user/message", data: { messageId: "u1" } },
    ];
    expect(applyContextStatsFromEvents("s1", events as any)).toBe(true);
    expect(tokenStats.value?.usedTokens).toBe(150);
    expect(tokenStats.value?.totalTokens).toBe(1000);
    expect(tokenStats.value?.percentage).toBe(15);
  });

  it("live 形状（compression_end / compaction_summary 携带 contextStats）同样生效", () => {
    const events = [
      { type: "turn/finish", data: { usedTokens: 800, effectiveContextWindow: 1000 } },
      { type: "compression_end", contextStats: { usedTokens: 500, effectiveContextWindow: 1000 } },
    ];
    expect(applyContextStatsFromEvents("s1", events as any)).toBe(true);
    expect(tokenStats.value?.usedTokens).toBe(500);
  });

  it("锚点未携带 breakdown/messageCount 时保留已有值（旧事件兼容）", () => {
    updateTokenStatsFromSSE("s1", {
      usedTokens: 0,
      effectiveContextWindow: 1000,
      messageCount: 9,
      breakdown: { systemPrompt: 10, history: 40, tools: 50 },
    });
    const events = [
      { type: "context/stats", data: { turnId: "t1", usedTokens: 250, effectiveContextWindow: 1000 } },
    ];
    expect(applyContextStatsFromEvents("s1", events as any)).toBe(true);
    expect(tokenStats.value?.breakdown).toEqual({
      systemPrompt: 10, history: 40, tools: 50,
    });
    expect(tokenStats.value?.messageCount).toBe(9);
  });

  it("锚点携带 breakdown/messageCount（live 或领域形状）时一并写入", () => {
    const events = [
      { type: "turn/finish", data: { usedTokens: 100, effectiveContextWindow: 1000 } },
      {
        type: "turn_end",
        contextStats: {
          usedTokens: 400,
          effectiveContextWindow: 1000,
          messageCount: 12,
          breakdown: { systemPrompt: 50, history: 300, tools: 50 },
        },
      },
    ];
    expect(applyContextStatsFromEvents("s1", events as any)).toBe(true);
    expect(tokenStats.value?.usedTokens).toBe(400);
    expect(tokenStats.value?.messageCount).toBe(12);
    expect(tokenStats.value?.breakdown).toEqual({
      systemPrompt: 50, history: 300, tools: 50,
    });
  });

  it("形状非法的 breakdown 被忽略（防御旧数据/脏数据）", () => {
    const events = [
      {
        type: "compaction/end",
        data: {
          usedTokens: 200,
          effectiveContextWindow: 1000,
          messageCount: 3,
          breakdown: { systemPrompt: "x", history: 1 },
        },
      },
    ];
    expect(applyContextStatsFromEvents("s1", events as any)).toBe(true);
    expect(tokenStats.value?.breakdown).toBeUndefined();
    expect(tokenStats.value?.messageCount).toBe(3);
  });

  it("context/stats（小轮次持久化锚点）可恢复中断回合的占用", () => {
    // 模拟流式中意外退出：没有正常 turn/finish 的占用字段，
    // 但最后一个小轮次已写入 context/stats。
    const events = [
      { type: "turn/start", seq: 1, data: { turnId: "t1" } },
      {
        type: "assistant/message",
        seq: 2,
        data: { messageId: "a1", metadata: { usage: { promptTokens: 500 } } },
      },
      {
        type: "context/stats",
        seq: 3,
        data: {
          turnId: "t1",
          usedTokens: 512,
          effectiveContextWindow: 2000,
          messageCount: 6,
          breakdown: { systemPrompt: 100, history: 400, tools: 12 },
        },
      },
      // 冷加载收口合成的中断回合收尾：没有 usedTokens/effectiveContextWindow
      { type: "turn/finish", seq: 4, data: { turnId: "t1", finishReason: "interrupted" } },
    ];
    expect(applyContextStatsFromEvents("s1", events as any)).toBe(true);
    expect(tokenStats.value?.usedTokens).toBe(512);
    expect(tokenStats.value?.totalTokens).toBe(2000);
    expect(tokenStats.value?.percentage).toBe(25.6);
    expect(tokenStats.value?.messageCount).toBe(6);
    expect(tokenStats.value?.breakdown).toEqual({
      systemPrompt: 100, history: 400, tools: 12,
    });
  });

  it("已删除回合的锚点被跳过（领域与 live 两种形状）", () => {
    const events = [
      // 有效锚点（更早）
      {
        type: "context/stats",
        data: { turnId: "t_valid", usedTokens: 200, effectiveContextWindow: 1000 },
      },
      // 该回合已被重答/删除：其后的锚点都不能用于恢复
      { type: "turn/delete", data: { turnId: "t_deleted" } },
      {
        type: "context/stats",
        data: { turnId: "t_deleted", usedTokens: 900, effectiveContextWindow: 1000 },
      },
      {
        type: "context_stats",
        turnId: "t_deleted",
        contextStats: { usedTokens: 950, effectiveContextWindow: 1000 },
      },
    ];
    expect(applyContextStatsFromEvents("s1", events as any)).toBe(true);
    expect(tokenStats.value?.usedTokens).toBe(200);
  });

  it("无锚点返回 false", () => {
    const events = [
      { type: "user/message", data: { messageId: "u1" } },
      { type: "assistant/message", data: { messageId: "a1" } },
    ];
    expect(applyContextStatsFromEvents("s1", events as any)).toBe(false);
    expect(tokenStats.value).toBeNull();
  });

  it("非数组 / 非法窗口 / 缺字段 → false", () => {
    expect(applyContextStatsFromEvents("s1", null as any)).toBe(false);
    expect(applyContextStatsFromEvents("s1", undefined as any)).toBe(false);
    expect(applyContextStatsFromEvents(null, [])).toBe(false);
    expect(
      applyContextStatsFromEvents("s1", [
        { type: "turn/finish", data: { usedTokens: 5, effectiveContextWindow: 0 } },
      ] as any),
    ).toBe(false);
    expect(
      applyContextStatsFromEvents("s1", [
        { type: "turn/finish", data: { usedTokens: 5 } },
      ] as any),
    ).toBe(false);
  });

  it("会话隔离：SSE 锚点按 sessionId 写入，后台会话不污染前台切片", () => {
    const mainStats = useSessionTokenStats(ref("main")).tokenStats;
    const subStats = useSessionTokenStats(ref("sub")).tokenStats;

    applyContextStatsFromEvents("main", [
      { type: "context/stats", data: { turnId: "t1", usedTokens: 100, effectiveContextWindow: 1000 } },
    ]);
    // 后台子代理回合结束（真实互染路径：projector 对所有会话喂 updateTokenStatsFromSSE）
    updateTokenStatsFromSSE("sub", {
      usedTokens: 900,
      effectiveContextWindow: 2000,
      messageCount: 4,
    });

    expect(mainStats.value?.usedTokens).toBe(100);
    expect(mainStats.value?.totalTokens).toBe(1000);
    expect(subStats.value?.usedTokens).toBe(900);
    expect(subStats.value?.percentage).toBe(45);
  });

  it("request：不带 request 的后续锚点保留旧值", () => {
    updateTokenStatsFromSSE("s1", {
      usedTokens: 10,
      effectiveContextWindow: 1000,
      request: {
        mediaBytes: 2048,
        mediaBudgetBytes: 1024 * 1024,
        retainedImages: 2,
        omittedImages: 1,
      },
    });
    updateTokenStatsFromSSE("s1", {
      usedTokens: 20,
      effectiveContextWindow: 1000,
    });

    expect(tokenStats.value?.usedTokens).toBe(20);
    expect(tokenStats.value?.request).toEqual({
      mediaBytes: 2048,
      mediaBudgetBytes: 1024 * 1024,
      retainedImages: 2,
      omittedImages: 1,
    });
  });

  it("request：最新锚点（compaction/end）无 request 时回退到最近一条 context/stats", () => {
    const events = [
      {
        type: "context/stats",
        data: {
          turnId: "t1",
          usedTokens: 100,
          effectiveContextWindow: 1000,
          request: {
            mediaBytes: 4096,
            mediaBudgetBytes: 24 * 1024 * 1024,
            retainedImages: 3,
            omittedImages: 0,
          },
        },
      },
      {
        type: "compaction/end",
        data: { turnId: "t1", usedTokens: 120, effectiveContextWindow: 1000 },
      },
    ];
    expect(applyContextStatsFromEvents("s1", events as any)).toBe(true);
    // 占用取最新锚点，request 取最近一条携带它的锚点
    expect(tokenStats.value?.usedTokens).toBe(120);
    expect(tokenStats.value?.request).toEqual({
      mediaBytes: 4096,
      mediaBudgetBytes: 24 * 1024 * 1024,
      retainedImages: 3,
      omittedImages: 0,
    });
  });

  it("request：被删除回合的 request 不参与回退", () => {
    const events = [
      {
        type: "context/stats",
        data: {
          turnId: "t_deleted",
          usedTokens: 50,
          effectiveContextWindow: 1000,
          request: { mediaBytes: 999, mediaBudgetBytes: 1000, retainedImages: 1 },
        },
      },
      { type: "turn/delete", data: { turnId: "t_deleted" } },
      {
        type: "context/stats",
        data: { turnId: "t_ok", usedTokens: 100, effectiveContextWindow: 1000 },
      },
    ];
    expect(applyContextStatsFromEvents("s1", events as any)).toBe(true);
    expect(tokenStats.value?.usedTokens).toBe(100);
    expect(tokenStats.value?.request).toBeUndefined();
  });

  it("anchor-stats（context/stats + heuristicTokens）可作为最新占用锚点", () => {
    const events = [
      {
        type: "context/stats",
        data: {
          turnId: "t1",
          usedTokens: 480,
          effectiveContextWindow: 8000,
          heuristicTokens: 300,
          beforeTokens: 900,
        },
      },
    ];
    expect(applyContextStatsFromEvents("s1", events as any)).toBe(true);
    expect(tokenStats.value?.usedTokens).toBe(480);
    expect(tokenStats.value?.totalTokens).toBe(8000);
  });
});

/**
 * 调整 Token 上限 / 切换模型后的分母重算：圆环数字只来自后端统计事件，
 * 没有这一步就要等下一次请求（或压缩）才反映新窗口。
 */
describe("rebaseTokenStatsWindow（按新窗口预算重算分母）", () => {
  let tokenStats: ReturnType<typeof useSessionTokenStats>["tokenStats"];

  beforeEach(() => {
    setActivePinia(createPinia());
    clearTokenStats();
    tokenStats = useSessionTokenStats(ref("s1")).tokenStats;
  });

  it("占用不变，只换窗口并重算百分比；细分/消息数/媒体负载沿用", () => {
    const breakdown = { systemPrompt: 10, history: 60, tools: 20 };
    const request = { mediaBytes: 2048, retainedImages: 2 };
    updateTokenStatsFromSSE("s1", {
      usedTokens: 90,
      effectiveContextWindow: 1000,
      totalContextWindow: 1200,
      outputReserveTokens: 200,
      messageCount: 4,
      breakdown,
      request,
    });

    // 调小上限：128K 总窗口 − 21K 输出预留
    rebaseTokenStatsWindow("s1", {
      totalContextWindow: 128_000,
      effectiveContextWindow: 107_000,
      outputReserveTokens: 21_000,
    });

    expect(tokenStats.value).toMatchObject({
      usedTokens: 90,
      totalTokens: 107_000,
      remainingTokens: 106_910,
      percentage: 0.08,
      totalContextWindow: 128_000,
      outputReserveTokens: 21_000,
      messageCount: 4,
      breakdown,
      request,
    });
  });

  it("占用超出新窗口时封顶 100，剩余为 0", () => {
    updateTokenStatsFromSSE("s1", { usedTokens: 900, effectiveContextWindow: 1000 });

    rebaseTokenStatsWindow("s1", {
      totalContextWindow: 500,
      effectiveContextWindow: 400,
      outputReserveTokens: 100,
    });

    expect(tokenStats.value?.percentage).toBe(100);
    expect(tokenStats.value?.remainingTokens).toBe(0);
  });

  it("没有切片时什么都不做（分子只有后端统计能给）", () => {
    rebaseTokenStatsWindow("s1", {
      totalContextWindow: 500,
      effectiveContextWindow: 400,
      outputReserveTokens: 100,
    });

    expect(tokenStats.value).toBeNull();
  });

  it("非法/零窗口忽略，不用 NaN 污染切片", () => {
    updateTokenStatsFromSSE("s1", { usedTokens: 900, effectiveContextWindow: 1000 });

    rebaseTokenStatsWindow("s1", {
      totalContextWindow: 0,
      effectiveContextWindow: 0,
      outputReserveTokens: 0,
    });

    expect(tokenStats.value?.totalTokens).toBe(1000);
    expect(tokenStats.value?.percentage).toBe(90);
  });
});

/**
 * 上下文窗口变化提示自带「当前占用 × 新窗口」：逆扫不认它的话，
 * 提示卡刷新了圆环，重开记忆弹窗重扫又会盖回旧窗口的锚点。
 */
describe("窗口变化提示参与逆扫", () => {
  let tokenStats: ReturnType<typeof useSessionTokenStats>["tokenStats"];

  beforeEach(() => {
    setActivePinia(createPinia());
    clearTokenStats();
    tokenStats = useSessionTokenStats(ref("s1")).tokenStats;
  });

  it("live 帧 context_window_changed：取当前占用 × 新窗口", () => {
    const events = [
      { type: "context/stats", data: { turnId: "t1", usedTokens: 300, effectiveContextWindow: 1000 } },
      {
        type: "context_window_changed",
        reason: "token-limit",
        usedTokens: 310,
        effectiveContextWindow: 500,
        totalContextWindow: 600,
        outputReserveTokens: 100,
      },
    ];

    expect(applyContextStatsFromEvents("s1", events as any)).toBe(true);
    expect(tokenStats.value).toMatchObject({
      usedTokens: 310,
      totalTokens: 500,
      percentage: 62,
      totalContextWindow: 600,
      outputReserveTokens: 100,
    });
  });

  it("持久化 context/window_changed 同样生效；其后有更新的统计则以后者为准", () => {
    const stale = [
      {
        type: "context/window_changed",
        data: { reason: "token-limit", usedTokens: 310, effectiveContextWindow: 500 },
      },
    ];
    expect(applyContextStatsFromEvents("s1", stale as any)).toBe(true);
    expect(tokenStats.value?.usedTokens).toBe(310);

    const withLaterStats = [
      ...stale,
      { type: "context/stats", data: { turnId: "t2", usedTokens: 200, effectiveContextWindow: 500 } },
    ];
    applyContextStatsFromEvents("s1", withLaterStats as any);
    expect(tokenStats.value?.usedTokens).toBe(200);
  });

  it("缺窗口字段的提示帧不作锚点", () => {
    expect(
      applyContextStatsFromEvents("s1", [
        { type: "context_window_changed", reason: "model-switch" },
      ] as any),
    ).toBe(false);
  });
});
