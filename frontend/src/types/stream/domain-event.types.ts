/**
 * 领域事件类型（JSONL 存储事件 `BaseEvent` 的前端镜像）。
 *
 * 事件页端点直接返回后端 JSONL 领域事件（seq 序），前端折叠器（streamProjector）
 * 直接消费——不再要求后端转码为块级 SSE 事件。与 live SSE 的 WireStreamEvent
 * （块级增量协议）为两种独立输入形态，折叠器同时支持。
 */
import type { ContentBlock, FileRef } from "./content-block.types";
import type {
  CompactionErrorKind,
  CompactionErrorTier,
  CompactionErrorTrigger,
  SummaryDegradation,
} from "./event-chunk.types";
import type { RequestMetrics } from "./request-metrics.types";

/**
 * 用户消息附件（FileRef 前端镜像，self-contained 契约）。
 * 新事件 blocks 内嵌完整元数据；files 平铺仅旧数据读取兼容。
 */
export interface DomainFile {
  /** MIME 类型 */
  mediaType: string;
  /** 字节数 */
  bytes: number;
  name?: string;
  /** 相对存储路径（uploads/...） */
  url?: string;
  previewUrl?: string;
  fileExtension?: string;
  /** @deprecated 旧数据标识 */
  fileId?: string;
  /** @deprecated 旧数据字段 */
  fileName?: string;
  /** @deprecated 旧数据字段 */
  displayName?: string;
  /** @deprecated 旧数据字段 */
  fileSize?: number;
  /** @deprecated 旧数据字段 */
  fileType?: string;
}

/** 领域事件（判别联合；type 为后端 EventType，含 '/'） */
export type DomainEvent =
  | {
      type: "turn/start";
      seq: number;
      /**
       * 事件落盘时间（Unix 毫秒；JSONL `BaseEvent.time`）。旧事件可能缺省。
       *
       * 前端唯一的「回合真实起点」来源：历史重放（切会话/刷新/load-more）用它作
       * 工作时长秒表锚点，避免把 `Date.now()` 当起点导致秒表归零。live 的
       * turn_start 无此字段（实时收到，本地时钟即为起点）。
       */
      time?: number;
      data: {
        turnId: string;
        kind?: string;
        metadata?: Record<string, unknown>;
        /** 随事件自包含的回合模型名（旧事件无此字段，向后兼容） */
        modelName?: string;
      };
    }
  | {
      type: "turn/resume";
      seq: number;
      /** 事件落盘时间（Unix 毫秒）；语义同 turn/start.time */
      time?: number;
      data: { turnId: string };
    }
  | {
      type: "turn/finish";
      seq: number;
      data: {
        turnId: string;
        promptTokens?: number;
        completionTokens?: number;
        cachedTokens?: number;
        totalTokens?: number;
        finishReason?: string;
        totalDurationMs?: number;
        errorDetail?: string;
        modelName?: string;
        /** 回合后完整请求 token（envelope + 可见视图；前端上下文占用锚点） */
        usedTokens?: number;
        /** 有效上下文窗口（与 usedTokens 配套） */
        effectiveContextWindow?: number;
      };
    }
  | {
      type: "user/message";
      seq: number;
      /**
       * 事件落盘时间（Unix 毫秒）。**消息的真实写入时间**：折叠时下放到
       * bundle/块上的 createdAt，历史重放（打开/刷新/load-more）不得用拉取时刻替代。
       */
      time?: number;
      data: {
        messageId: string;
        kind?: "user" | "model";
        /** P6：事件格式统一为 blocks（content/files 平铺已废弃） */
        blocks?: ContentBlock[];
        /** live 广播透传（user_message 事件携带完整三层 userMessage，含 source/metadata） */
        userMessage?: {
          source?: { kind: string; [key: string]: unknown };
          metadata?: Record<string, unknown>;
        };
        source?: { kind: string; [key: string]: unknown };
        /** @deprecated 旧格式平铺字段（读取兼容） */
        content?: string;
        /** @deprecated 旧格式平铺字段（读取兼容） */
        files?: DomainFile[];
        metadata?: Record<string, unknown>;
      };
    }
  | {
      type: "assistant/message";
      seq: number;
      /**
       * 事件落盘时间（Unix 毫秒）。**该次模型产出的完成时间**：折叠时下放到块的
       * createdAt（回合页脚展示的消息时间），与 user/message.time 同一语义。
       */
      time?: number;
      data: {
        messageId: string;
        content: ContentBlock[];
        /** @deprecated 旧格式平铺字段（读取兼容） */
        files?: DomainFile[];
        metadata?: Record<string, unknown>;
      };
    }
  | {
      type: "tool/result";
      seq: number;
      data: {
        messageId: string;
        toolCallId: string;
        name?: string;
        content: string;
        isError?: boolean;
        /** 工具产出的图片引用（物化后的 FileRef，与 name/toolCallId 同条事件） */
        images?: FileRef[];
        /** UI 渲染元数据（仅前端消费，不进 LLM 上下文） */
        meta?: Record<string, unknown>;
        metadata?: Record<string, unknown>;
      };
    }
  | { type: "turn/delete"; seq: number; data: { turnId: string } }
  | {
      type: "compaction/summary";
      seq: number;
      data: {
        /** 遮蔽末位（分界点）消息 id——前端标记"已压缩"的唯一依据 */
        shadowedEndId?: string;
        /** 遮蔽消息条数 */
        shadowedCount?: number;
        /** 旧格式：被遮蔽消息的离散 id 清单（防御回退） */
        shadowedMessageIds?: string[];
        summary: string;
        summaryMessageId?: string;
        /** 摘要输入降级统计（为适配窗口剥离/丢弃过内容时写入） */
        degraded?: SummaryDegradation;
      };
    }
  | { type: "message/prune"; seq: number; data: { messageId: string; newContent: string; strategy?: string; prunedBytes?: number } }
  | {
      type: "thinking/prune";
      seq: number;
      data: {
        /** 分界线消息 id：该消息及其之前的消息全部剥离思考（仅模型视图；展示保留原文） */
        throughMessageId: string;
        throughTurnId?: string;
        strippedTurns: number;
        strippedMessages: number;
        prunedBytes: number;
        prunedTokens?: number;
      };
    }
  | {
      type: "tool_image/prune";
      seq: number;
      data: {
        keepTurns: number;
        keepFromSeq: number;
        boundaryMessageId?: string;
        imageCount: number;
        prunedBytes: number;
        prunedTokens: number;
      };
    }
  | { type: "command/run"; seq: number; data: Record<string, unknown> }
  | { type: "command/done"; seq: number; data: Record<string, unknown> }
  | {
      type: "compaction/error";
      seq: number;
      data: {
        errorKind: CompactionErrorKind;
        error: string;
        trigger: CompactionErrorTrigger;
        tier: CompactionErrorTier;
        status?: number;
        retryAfterMs?: number;
      };
    }
  | {
      type: "compaction/result";
      seq: number;
      data: {
        /** 触发来源：自动压力 / 用户手动 / 溢出恢复 */
        reason?: "auto" | "manual" | "overflow";
        /** 压缩层级：本地微压缩 / LLM 压缩 */
        tier?: "micro" | "llm";
        /** 本次裁剪的工具结果条数 */
        pruneEvents?: number;
        /** 本次剥离的历史思考条数 */
        thinkingStrippedCount?: number;
        /** 是否发生了摘要压缩（false = 纯裁剪/空跑） */
        compacted?: boolean;
        skipReason?: string;
        degraded?: Record<string, unknown>;
      };
    }
  | { type: "compaction/start"; seq: number; data: Record<string, unknown> }
  | {
      type: "compaction/end";
      seq: number;
      data: {
        sourceCommandId?: string;
        /** 压缩后完整请求 token（展示/压缩历史用；不再作为计量锚点） */
        usedTokens?: number;
        /** 有效上下文窗口（与 usedTokens 配套） */
        effectiveContextWindow?: number;
        totalContextWindow?: number;
        outputReserveTokens?: number;
        /** 压缩前占用（历史 before/after 对比） */
        beforeTokens?: number;
        messageCount?: number;
        breakdown?: {
          systemPrompt: number;
          history: number;
          tools: number;
        };
        /** 旧版压缩锚点字段（仅旧日志兼容，不再参与计量） */
        heuristicTokens?: number;
      };
    }
  | { type: "ask/asked"; seq: number; data: Record<string, unknown> }
  | { type: "ask/answered"; seq: number; data: Record<string, unknown> }
  | {
      type: "context/stats";
      seq: number;
      data: {
        /** 所属回合（重答/删除回合过滤用） */
        turnId: string;
        /** 当前完整请求 token（与 turn/finish 同口径） */
        usedTokens: number;
        /** 有效上下文窗口 */
        effectiveContextWindow: number;
        /** 可见视图消息数 */
        messageCount?: number;
        /** 细分 token */
        breakdown?: {
          systemPrompt: number;
          history: number;
          tools: number;
        };
        /** 本次请求携带的媒体负载（旧数据缺省） */
        request?: RequestMetrics;
        /** 旧版裁剪锚点字段（仅旧日志兼容；新计量不再使用） */
        heuristicTokens?: number;
        /** 可选：裁剪前占用（压缩历史 before） */
        beforeTokens?: number;
      };
    }
  | {
      /** 轮次重试信号（持久形态）：重放时按同一套 apply 逻辑恢复徽标 */
      type: "turn/retry";
      seq: number;
      data: {
        turnId: string;
        messageId?: string;
        retrySource?: string;
        retryReason: string;
        retryAttempt: number;
        retryMaxAttempts: number;
        retryDelayMs: number;
        anchorId?: string;
        failedRequestId?: string;
        message?: string;
      };
    }
  | {
      /** 上下文窗口变化提示（持久形态）：对话流提示卡刷新后仍在 */
      type: "context/window_changed";
      seq: number;
      data: {
        reason: "model-switch" | "token-limit" | "model-config" | "over-window";
        previousModelId?: string;
        previousModelName?: string;
        modelId?: string;
        modelName?: string;
        previousEffectiveContextWindow?: number;
        effectiveContextWindow?: number;
        totalContextWindow?: number;
        outputReserveTokens?: number;
        usedTokens?: number;
        triggerRatio?: number;
        willAutoCompact?: boolean;
        overWindow?: boolean;
      };
    }
  | {
      /** 个人助理「新对话」边界：模型上下文从此之后重新开始，UI 只插入分隔线 */
      type: "assistant/segment";
      seq: number;
      data: {
        segmentId: string;
        createdAt: string;
        mode?: "segment";
      };
    }
  | { type: "workflow/event"; seq: number; data: import("./workflow.types").WorkflowEventData }
  | {
      /** 工具调用 ↔ 子会话关联（一次性状态的事实源；切会话/刷新后据此重建索引） */
      type: "sub_agent/link";
      seq: number;
      data: {
        /** 触发 spawn 的工具调用 id（父会话 assistant 消息里的 tool-call 块 id） */
        toolCallId: string;
        subSessionId: string;
        name?: string;
      };
    }
  | { type: "session/init"; seq: number; data: Record<string, unknown> }
  | { type: "session/rotate"; seq: number; data: Record<string, unknown> }
  | { type: "envelope"; seq: number; data: Record<string, unknown> };
