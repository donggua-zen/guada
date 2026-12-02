/**
 * 流帧的「持久类别」契约（单一真相）。
 *
 * 判定标准只有一句：**这条帧丢了之后，会不会有一份持久数据能把它重建出来？**
 * - `persisted`：有持久等价物（丢失只影响"即时性"）；
 * - `derived`：帧本身是增量/派生，信息全部由 `assistant/message` 承载；
 * - `external`：不进会话 JSONL，但存在别处（workflow 归档 + 独立 store）。
 *
 * `Record<SessionStreamEvent["type"], …>` 是**编译期穷尽**：新增流帧不分类就编译不过。
 * 运行时再有一条 spec 校验 key 集合与联合一致（防 `as` 绕过）。
 *
 * 注意：`persisted` 只表示"有持久等价物"。绝大多数帧的落库由各自的生产者完成
 * （appendMessages / appendAskAsked / appendSessionModeChanged …）；
 * **只有下面 AUTO_DURABLE_FRAMES 里的帧需要在发布前由本模块自动落库**——
 * 它们此前根本没有落库点，是最初那批"刷新即丢"的瞬态帧。
 */
import type { SessionStreamEvent } from "./types/event-chunk.types";
import type {
  ContextWindowChangedData,
  TurnRetryData,
} from "../../common/persistence/types";

export type StreamDurability = "persisted" | "derived" | "external";

/** 全部流帧的持久类别（新增帧必须在这里表态） */
export const STREAM_DURABILITY: Record<
  SessionStreamEvent["type"],
  StreamDurability
> = {
  // ── 有持久等价物 ──
  turn_start: "persisted",
  turn_end: "persisted",
  turn_delete: "persisted",
  user_message: "persisted",
  context_stats: "persisted",
  tool_call_result: "persisted",
  tool_calls_response: "persisted",
  compression_start: "persisted",
  compression_error: "persisted",
  compression_end: "persisted",
  compaction_summary: "persisted",
  ask_requested: "persisted",
  ask_resolved: "persisted",
  subagent_link: "persisted",
  plan_mode_changed: "persisted",
  tool_image_prune: "persisted",
  // 本文件负责自动落库的两条（此前无任何落库点）
  retry: "persisted",
  context_window_changed: "persisted",

  // ── 不进会话日志，但有外部归档 ──
  workflow_event: "external",

  // ── 纯派生（信息由 assistant/message 承载）──
  block_start: "derived",
  text_delta: "derived",
  reasoning_delta: "derived",
  tool_call_delta: "derived",
  block_end: "derived",
  usage: "derived",
  finish: "derived",
  block_state: "derived",
};

/** 需要在 publishStream 之前自动落库的帧（当前仅两条） */
export const AUTO_DURABLE_FRAMES: ReadonlySet<SessionStreamEvent["type"]> =
  new Set(["retry", "context_window_changed"]);

/** 自动落库所需的最小能力面（可选：测试替身/其它上下文实现可只实现其一） */
export interface AutoDurableSink {
  appendTurnRetry?(data: TurnRetryData): Promise<number>;
  appendContextWindowChanged?(data: ContextWindowChangedData): Promise<number>;
}

/**
 * 把"需要在发布前落库"的帧写进日志。
 *
 * 调用方（`JsonlSessionContext.publishStream`）负责 fail-soft：写失败只 warn，
 * 不阻断实时广播——丢一条重试徽标 < 卡住整个流。
 */
export async function persistAutoDurableFrame(
  sink: AutoDurableSink,
  chunk: SessionStreamEvent,
): Promise<void> {
  switch (chunk.type) {
    case "retry": {
      // turnId 是重放时的定位键；缺失说明这不是一次可重建的重试信号，跳过落库
      if (!chunk.turnId) return;
      await sink.appendTurnRetry?.({
        turnId: chunk.turnId,
        ...(chunk.messageId === undefined ? {} : { messageId: chunk.messageId }),
        ...(chunk.retrySource === undefined
          ? {}
          : { retrySource: chunk.retrySource }),
        retryReason: chunk.retryReason,
        retryAttempt: chunk.retryAttempt,
        retryMaxAttempts: chunk.retryMaxAttempts,
        retryDelayMs: chunk.retryDelayMs,
        ...(chunk.anchorId === undefined ? {} : { anchorId: chunk.anchorId }),
        ...(chunk.failedRequestId === undefined
          ? {}
          : { failedRequestId: chunk.failedRequestId }),
        ...(chunk.message === undefined ? {} : { message: chunk.message }),
      });
      return;
    }
    case "context_window_changed": {
      await sink.appendContextWindowChanged?.({
        reason: chunk.reason,
        ...(chunk.previousModelId === undefined
          ? {}
          : { previousModelId: chunk.previousModelId }),
        ...(chunk.previousModelName === undefined
          ? {}
          : { previousModelName: chunk.previousModelName }),
        modelId: chunk.modelId,
        modelName: chunk.modelName,
        ...(chunk.previousEffectiveContextWindow === undefined
          ? {}
          : {
              previousEffectiveContextWindow:
                chunk.previousEffectiveContextWindow,
            }),
        effectiveContextWindow: chunk.effectiveContextWindow,
        ...(chunk.totalContextWindow === undefined
          ? {}
          : { totalContextWindow: chunk.totalContextWindow }),
        ...(chunk.outputReserveTokens === undefined
          ? {}
          : { outputReserveTokens: chunk.outputReserveTokens }),
        usedTokens: chunk.usedTokens,
        triggerRatio: chunk.triggerRatio,
        willAutoCompact: chunk.willAutoCompact,
        overWindow: chunk.overWindow,
      });
      return;
    }
    default:
      return;
  }
}
