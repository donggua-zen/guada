/**
 * 流帧持久类别契约（单一真相）。
 *
 * 目的不是测实现，而是**钉死分类**：以后新增一个流帧，必须先回答
 * "它丢了之后有没有持久数据能重建它"，否则 `Record<union, …>` 编译不过、
 * 这里的 key 集合断言也会红。
 */
import {
  AUTO_DURABLE_FRAMES,
  STREAM_DURABILITY,
  persistAutoDurableFrame,
} from "./stream-durability";

const ALL_STREAM_TYPES = [
  // 有持久等价物
  "turn_start",
  "turn_end",
  "turn_delete",
  "user_message",
  "context_stats",
  "tool_call_result",
  "tool_calls_response",
  "compression_start",
  "compression_error",
  "compression_end",
  "compaction_summary",
  "ask_requested",
  "ask_resolved",
  "subagent_link",
  "plan_mode_changed",
  "tool_image_prune",
  "retry",
  "context_window_changed",
  // 外部归档
  "workflow_event",
  // 纯派生
  "block_start",
  "text_delta",
  "reasoning_delta",
  "tool_call_delta",
  "block_end",
  "usage",
  "finish",
  "block_state",
] as const;

describe("流帧持久类别契约", () => {
  it("STREAM_DURABILITY 覆盖且仅覆盖全部流帧", () => {
    expect(Object.keys(STREAM_DURABILITY).sort()).toEqual(
      [...ALL_STREAM_TYPES].sort(),
    );
  });

  it("只有 retry / context_window_changed 需要发布前自动落库", () => {
    expect([...AUTO_DURABLE_FRAMES].sort()).toEqual([
      "context_window_changed",
      "retry",
    ]);
    for (const type of AUTO_DURABLE_FRAMES) {
      expect(STREAM_DURABILITY[type]).toBe("persisted");
    }
  });

  it("派生类别不得包含需要落库的帧（防被图省事划成 derived）", () => {
    for (const type of AUTO_DURABLE_FRAMES) {
      expect(STREAM_DURABILITY[type]).not.toBe("derived");
    }
    // 派生：信息全部由 assistant/message 承载
    for (const type of [
      "text_delta",
      "reasoning_delta",
      "tool_call_delta",
      "block_end",
      "usage",
      "finish",
      "block_state",
    ] as const) {
      expect(STREAM_DURABILITY[type]).toBe("derived");
    }
  });

  it("workflow_event 是外部归档（不进会话 JSONL）", () => {
    expect(STREAM_DURABILITY.workflow_event).toBe("external");
  });

  it("缺 turnId 的 retry 不落库（无法重建归属，避免写脏事件）", async () => {
    const appendTurnRetry = jest.fn();
    await persistAutoDurableFrame(
      { appendTurnRetry } as any,
      { type: "retry", retryReason: "network_error", retryAttempt: 1, retryMaxAttempts: 3, retryDelayMs: 1000 } as any,
    );
    expect(appendTurnRetry).not.toHaveBeenCalled();
  });

  it("retry 落库字段完整；context_window_changed 同理", async () => {
    const appendTurnRetry = jest.fn().mockResolvedValue(7);
    const appendContextWindowChanged = jest.fn().mockResolvedValue(8);
    const sink = { appendTurnRetry, appendContextWindowChanged } as any;

    await persistAutoDurableFrame(sink, {
      type: "retry",
      turnId: "t1",
      messageId: "m1",
      retrySource: "transport",
      retryReason: "network_error",
      retryAttempt: 2,
      retryMaxAttempts: 5,
      retryDelayMs: 1500,
      anchorId: "a1",
      failedRequestId: "req1",
      message: "网络重试",
    } as any);
    expect(appendTurnRetry).toHaveBeenCalledWith({
      turnId: "t1",
      messageId: "m1",
      retrySource: "transport",
      retryReason: "network_error",
      retryAttempt: 2,
      retryMaxAttempts: 5,
      retryDelayMs: 1500,
      anchorId: "a1",
      failedRequestId: "req1",
      message: "网络重试",
    });

    await persistAutoDurableFrame(sink, {
      type: "context_window_changed",
      reason: "model-switch",
      modelId: "m2",
      modelName: "M2",
      effectiveContextWindow: 200000,
      totalContextWindow: 256000,
      outputReserveTokens: 8192,
      usedTokens: 100000,
      triggerRatio: 0.9,
      willAutoCompact: true,
      overWindow: false,
    } as any);
    expect(appendContextWindowChanged).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "model-switch",
        totalContextWindow: 256000,
        outputReserveTokens: 8192,
        willAutoCompact: true,
      }),
    );
  });

  it("其它帧不触发自动落库", async () => {
    const appendTurnRetry = jest.fn();
    const appendContextWindowChanged = jest.fn();
    await persistAutoDurableFrame(
      { appendTurnRetry, appendContextWindowChanged } as any,
      { type: "workflow_event", runId: "r1" } as any,
    );
    await persistAutoDurableFrame(
      { appendTurnRetry, appendContextWindowChanged } as any,
      { type: "text_delta", text: "x" } as any,
    );
    expect(appendTurnRetry).not.toHaveBeenCalled();
    expect(appendContextWindowChanged).not.toHaveBeenCalled();
  });
});
