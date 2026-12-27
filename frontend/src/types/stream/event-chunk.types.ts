/**
 * 会话流内事件（判别联合）—— 前端本地定义
 *
 * 与后端 backend-ts/src/modules/chat/types/event-chunk.types.ts 逐字段同构
 * （命名/判别字面量/字段结构一致）——SSE 流协议的事件载体。
 *
 * 两层结构：
 * - 回合级事件（turn_start/turn_resume/turn_end/turn_delete）：只描述回合生命周期，
 *   绝不携带任何 Message 字段（messageId/content 等一律禁止）
 * - 消息级事件（StreamChunk 直通 + user_message/tool_calls_response）：
 *   携带 messageId 关联所属 assistant 消息，消息内容完全由这一层承载
 *
 * 传输层信封：WireStreamEvent = SessionStreamEvent & { sessionId?, baseSeq?, chunkSeq?, logSeq?, streamBootId? }
 * （chat-runner 注入 logSeq 落库游标，session-events 注入 sessionId 后经 SSE 下发，
 *  manager 盖戳传输位置 chunkSeq 与未钳制的落库水位 logSeq）
 *
 * 迁移说明：将来做前后端共享包时，本文件整体搬入 packages/shared/src/stream/，
 * 消费方 import 路径从 "@/types/stream" 改为 "@guada/shared" 即可（零成本迁移）。
 */

import type { StreamChunk, StreamUsage } from "./stream-chunk.types";
import type { ContentBlock, FileRef } from "./content-block.types";
import type { RequestMetrics } from "./request-metrics.types";

// ==================== 回合级事件 ====================

/** 单次模型请求（小轮次）结束后的上下文占用快照。
 *  后端 agent loop 每次迭代落库 assistant 消息后推送，环形指示器无需等待 turn_end。 */
export interface ContextStatsEvent {
  type: "context_stats";
  /** 所属回合外壳 id（仅作关联，不改变回合状态） */
  turnId?: string;
  contextStats: {
    usedTokens: number;
    /** 压缩有效窗口（总窗口 − 封顶输出预留，最多 21K） */
    effectiveContextWindow: number;
    /** 输入 + 输出共享总窗口（旧后端缺省） */
    totalContextWindow?: number;
    /** 压缩决策扣掉的输出预留（0..21K；旧后端缺省） */
    outputReserveTokens?: number;
    /** 可见视图消息数（旧锚点/旧后端缺省） */
    messageCount?: number;
    /** 细分 token（旧锚点/旧后端缺省） */
    breakdown?: {
      systemPrompt: number;
      history: number;
      tools: number;
    };
    /** 本次请求携带的媒体负载（图片 base64 字节/预算/张数；旧锚点缺省） */
    request?: RequestMetrics;
  };
}

/** 回合开始（正常流）：只携带回合外壳信息 */
export interface TurnStartEvent {
  type: "turn_start";
  turnId: string;
  modelName?: string;
}

/** 回合结束：回合级收尾信号（finishReason/error/usage/耗时/contextStats），不带消息内容 */
export interface TurnEndEvent {
  type: "turn_end";
  /** 收尾回合外壳 id（前端据此精确复位回合工作态） */
  turnId?: string;
  finishReason?: string;
  error?: string;
  usage?: StreamUsage;
  /**
   * 整轮耗时 ms（后端 finalizeTurn 落库于 turn/finish 事件，SSE 同步广播）。
   * 写入 turn.metadata.totalDurationMs，供结束后的耗时展示与刷新重放复用。
   */
  totalDurationMs?: number;
  /** 会话上下文统计（前端用于更新上下文使用率环形指示器） */
  contextStats?: {
    usedTokens: number;
    /** 压缩有效窗口（总窗口 − 封顶输出预留，最多 21K） */
    effectiveContextWindow: number;
    /** 输入 + 输出共享总窗口（旧后端缺省） */
    totalContextWindow?: number;
    /** 压缩决策扣掉的输出预留（0..21K；旧后端缺省） */
    outputReserveTokens?: number;
    /** 本次请求携带的媒体负载（旧后端缺省） */
    request?: RequestMetrics;
  };
  /**
   * 回合模型名：live 广播不带此字段；由领域事件 turn/finish 映射而来的 turn_end 会带上
   * （折叠器统一按可选字段读取）。
   */
  modelName?: string;
}

/** 回合删除（重答）：从视图直接移除该回合 */
export interface TurnDeleteEvent {
  type: "turn_delete";
  turnId: string;
}

// ==================== 消息级事件 ====================

/**
 * 后端三层 Message 的线上镜像（user_message 广播载荷）。
 * 与 types/message.ts 的展示型 Message 不同层：content 是 ContentBlock[]（后端块协议）。
 */
export interface WireMessage {
  id: string;
  /** 与前端 MessageRole 同域：system 消息不进流广播 */
  role: "user" | "assistant" | "tool" | "event";
  kind?: "user" | "model";
  /** 消息来源（判断"是不是人说的话"的单一真相） */
  source?: { kind: string; [key: string]: unknown };
  metadata: Record<string, unknown>;
  content: ContentBlock[];
  /** Unix 毫秒时间戳（replayer 从事件 time 还原） */
  createdAt?: number;
}

/** 用户消息入库广播（携带三层 userMessage 对象） */
export interface UserMessageEvent {
  type: "user_message";
  messageId?: string;
  turnId?: string;
  userMessage: WireMessage;
}

/** 重试来源：传输层 / 核心流恢复 / 输出长度续写 / 上下文溢出恢复 */
export type RetrySource =
  | "transport"
  | "stream_recovery"
  | "output_continuation"
  | "overflow";

export type RetryReason =
  | "timeout"
  | "rate_limited"
  | "network_error"
  | "stream_failed"
  | "output_limit";

/** LLM 流重试信号（引擎级，非模型输出）——轮次级瞬态，前端挂 turn.state.retry（不落库） */
export interface RetryEvent {
  type: "retry";
  /** 所属回合外壳 id（retry 是回合级瞬态，与 isWorking 同层） */
  turnId?: string;
  /** 本次尝试的 assistant 消息 id（流恢复时是即将被丢弃的尝试） */
  messageId?: string;
  /** 重试来源，前端据此显示“网络重试 / 流中断恢复 / 继续生成” */
  retrySource?: RetrySource;
  /** 重试原因分类 */
  retryReason: RetryReason;
  /** 当前重试次数（1-based） */
  retryAttempt: number;
  /** 最大重试次数 */
  retryMaxAttempts: number;
  /** 等待毫秒数 */
  retryDelayMs: number;
  /** 流恢复 anchor（前一条消息 / 最后一个已提交工具结果） */
  anchorId?: string;
  /** 触发恢复的上游请求 id */
  failedRequestId?: string;
  message?: string;
}

/** 工具执行结果汇总（引擎级：一轮工具执行完成后整体下发）。
 *  每个条目携带独立 tool 结果消息 id（= 入库 tool/result.messageId，独立于含调用的 assistant 消息）；
 *  关联键是 toolCallId（对齐回放 tool/result 语义），不依赖 messageId。 */
export interface ToolCallsResponseEvent {
  type: "tool_calls_response";
  turnId?: string;
  toolCallsResponse: Array<{
    /** 独立 tool 结果消息 id（与持久化 tool/result.messageId 一致） */
    messageId?: string;
    name: string;
    content: string;
    toolCallId: string;
    outcome?: 'success' | 'error' | 'rejected' | 'aborted' | 'skipped';
    /** 工具产出的图片引用（物化后的 FileRef；前端据此渲染缩略图/大图） */
    images?: FileRef[];
    /** UI 渲染元数据（仅前端消费，不进 LLM 上下文），来自工具返回的 meta */
    meta?: Record<string, unknown>;
  }>;
}

/** 单工具结算（引擎级实时事件）：并发批次里某个工具一返回就发，不等整批。
 *  只表达「这次调用已返回」；内容最终以批量 tool_calls_response / 持久化 tool/result 为准。 */
export interface ToolCallResultEvent {
  type: "tool_call_result";
  turnId?: string;
  toolCallId: string;
  name: string;
  content: string;
  outcome: 'success' | 'error' | 'rejected' | 'aborted' | 'skipped';
  meta?: Record<string, unknown>;
}

/** 上下文压缩开始（引擎级：压缩是同步阻塞操作，期间前端可展示"压缩中"） */
export interface CompressionStartEvent {
  type: "compression_start";
  /** 压缩触发方式：auto（token 压力）/ manual（用户手动）/ overflow（上下文溢出恢复） */
  reason?: "auto" | "manual" | "overflow";
  /** 压缩层级：micro=微压缩（本地工具结果裁剪 + 思考剥离）/ llm=摘要压缩；缺省视为 llm（旧事件兼容） */
  tier?: "micro" | "llm";
  message?: string;
}

/** 上下文压缩失败（引擎级：压缩异常时通知前端） */
export interface CompressionErrorEvent {
  type: "compression_error";
  error?: string;
  message?: string;
  /** true = 用户中止（维护流 abort）；false/缺省 = 真失败。据此决定提示形态 */
  cancelled?: boolean;
  /** 已落库 compaction/error 的 seq（真实失败才有；live 与 replay 卡片按它去重） */
  seq?: number;
  /** 稳定错误分类（i18n 白名单；未知分类降级为原文展示） */
  errorKind?: CompactionErrorKind;
  /** 触发来源（自动压力 / 手动 / 溢出恢复） */
  trigger?: CompactionErrorTrigger;
  /** 压缩层级（本地微压缩 / LLM 摘要压缩） */
  tier?: CompactionErrorTier;
  /** 上游 HTTP 状态 / 建议重试等待（与持久化事件同字段） */
  status?: number;
  retryAfterMs?: number;
}

/** 压缩失败分类（与后端 CompactionErrorData 同构） */
export type CompactionErrorKind =
  | "rate_limited"
  | "network_error"
  | "timeout"
  | "request_error"
  | "summary_truncated"
  | "summary_empty"
  | "summary_upstream_empty"
  | "unknown";
export type CompactionErrorTrigger = "auto" | "manual" | "overflow";
export type CompactionErrorTier = "micro" | "llm";

/** 摘要输入降级统计（与后端 SummaryDegradation 逐字段同构） */
export interface SummaryDegradation {
  reason: "budget-infeasible" | "provider-window-exceeded";
  strippedToolResults: number;
  strippedReasoning: number;
  strippedImages: number;
  strippedFiles: number;
  truncatedRounds: number;
  droppedMessages: number;
  droppedTokens: number;
  summaryInputTokens: number;
  budgetTokens?: number;
}

/** 上下文压缩结束（引擎级：任何一次压缩运行成功后广播；微压缩与摘要压缩都发）。
 *  携带压缩后占用（contextStats）——前端据此即时更新环形指示器，无需 REST；
 *  并携带本次结果（裁剪条数/思考剥离数/是否压缩/跳过原因），用于展示"这次压缩做了什么"。 */
export interface CompressionEndEvent {
  type: "compression_end";
  /** 压缩触发方式：auto（token 压力）/ manual（用户手动）/ overflow（上下文溢出恢复） */
  reason?: "auto" | "manual" | "overflow";
  /** 压缩层级：micro=微压缩（本地）/ llm=摘要压缩；缺省视为 llm（旧事件兼容） */
  tier?: "micro" | "llm";
  /** 压缩后当前完整请求 token + 窗口（与 turn_end.contextStats 同构） */
  contextStats?: {
    usedTokens: number;
    /** 压缩有效窗口（总窗口 − 封顶输出预留，最多 21K） */
    effectiveContextWindow: number;
    /** 输入 + 输出共享总窗口（旧后端缺省） */
    totalContextWindow?: number;
    /** 压缩决策扣掉的输出预留（0..21K；旧后端缺省） */
    outputReserveTokens?: number;
  };
  /** 本次写入的工具结果裁剪事件数（微压缩） */
  pruneEvents?: number;
  /** 本次剥离思考的消息数（微压缩） */
  thinkingStrippedCount?: number;
  /** 是否发生二级压缩（遮蔽 + 摘要/丢弃） */
  compacted?: boolean;
  /** 遮蔽消息条数 */
  shadowedCount?: number;
  /** 未压缩原因（below-threshold / no-summary-provider / retain-budget-exceeds-history / tier-disabled；prune-sufficient 为旧事件遗留） */
  skipReason?: string;
  /** 摘要输入降级统计（为适配窗口剥离工具结果/思考或丢弃最旧轮次时给出） */
  degraded?: SummaryDegradation;
  /** 本次结果对应 compaction/result 事件的 seq（卡片 id 的稳定键：live 与回放按它幂等对齐）；
   *  落库失败时缺省。 */
  seq?: number;
}

/**
 * 压缩完成（引擎级：压缩落库后广播遮蔽信息）。
 * 与瞬态 compression_start/error 的区别：这是"压缩结果"事件，携带被遮蔽信息与摘要——
 * 前端只更新压缩事件卡（回合内 event 消息或独立 event 回合），保留原始对话。
 * 来源：live（协调器压缩成功后 emitStream）与事件页（compaction/summary 重建）。
 * 遮蔽表示：分界点消息 id（shadowedEndId，一个值）+ 条数（shadowedCount）；旧格式 shadowedMessageIds 保留为防御回退。
 */
export interface CompactionSummaryEvent {
  type: "compaction_summary";
  /** 摘要消息 id（占位标识） */
  messageId?: string;
  /** 模型上下文的遮蔽分界，展示层不据此回写历史消息。 */
  shadowedEndId?: string;
  /** 遮蔽消息条数（折叠计数依据） */
  shadowedCount?: number;
  /** 旧格式：被遮蔽（压缩）的消息 id 清单（防御回退） */
  shadowedMessageIds?: string[];
  /** 摘要文本 */
  summary: string;
  /** 摘要输入降级统计（为适配窗口剥离工具结果/思考或丢弃最旧轮次时给出） */
  degraded?: SummaryDegradation;
  /** 压缩后当前完整请求 token + 窗口（前端即时更新环形指示器，无需 REST） */
  contextStats?: {
    usedTokens: number;
    /** 压缩有效窗口（总窗口 − 封顶输出预留，最多 21K） */
    effectiveContextWindow: number;
    /** 输入 + 输出共享总窗口（旧后端缺省） */
    totalContextWindow?: number;
    /** 压缩决策扣掉的输出预留（0..21K；旧后端缺省） */
    outputReserveTokens?: number;
  };
}

/**
 * 上下文窗口变化提示（模型切换/会话 maxTokensLimit 调整后，历史相对新窗口过大）。
 * 纯 UI 提示：前端据此在对话流提醒"将自动压缩/可能丢弃早期内容"。
 */
export interface ContextWindowChangedEvent {
  type: "context_window_changed";
  reason: "model-switch" | "token-limit" | "model-config" | "over-window";
  previousModelId?: string;
  previousModelName?: string;
  modelId: string;
  modelName: string;
  previousEffectiveContextWindow?: number;
  effectiveContextWindow: number;
  /** 输入 + 输出共享总窗口（旧后端缺省） */
  totalContextWindow?: number;
  /** 压缩决策扣掉的输出预留（0..21K；旧后端缺省） */
  outputReserveTokens?: number;
  usedTokens: number;
  triggerRatio: number;
  willAutoCompact: boolean;
  overWindow: boolean;
}

/**
 * 统一人机交互（审批 / 询问共用一个闭环）。
 * 与后端 ask/asked 审计事件的区别：这是流内 UI 信号（eventBuffer 可重放 + SSE 直投）。
 * 无超时：等待只有三种终结——用户应答、用户停止（abort）、重启丢表（404）。
 * 与后端 common/types/ask.types.ts 逐字段同构。
 */
export interface AskOption {
  /** 选项文本（即答案值） */
  label: string;
  description?: string;
}

export interface AskQuestion {
  /** 稳定 id，答案按 id 回显 */
  id: string;
  question: string;
  /** 支撑文本（审批场景 = 命令/理由详情） */
  detail?: string;
  /** 选项列表（A/B/C… 按序渲染） */
  options: AskOption[];
  /** 缺省单选；true = 多选 */
  multiSelect?: boolean;
  /** 自由输入行类型：password = 掩码输入（sudo 密码卡），缺省 text */
  inputType?: "text" | "password";
  /** 自由输入行占位文案 */
  inputPlaceholder?: string;
  /** 「记住本轮」复选框文案（仅 sudo 密码卡；答案带 remember: true） */
  rememberLabel?: string;
}

export interface AskAnswerItem {
  id: string;
  selected: string[];
  custom?: string;
  /** 仅 sudo 密码卡：本轮内后续 sudo 不再询问 */
  remember?: boolean;
}

export type AskKind = "approval" | "ask";

/**
 * 卡片类型（显式分类，与后端 common/types/ask.types.ts 同构）。
 *
 * `kind` 只区分审批/询问；具体卡片（命令、敏感路径、写入、计划、提问）看这里，
 * 不要再靠 title / toolName 反推。旧帧可能缺省。
 */
export type AskCardKind =
  | "command-approval"
  | "sensitive-path"
  | "write-approval"
  | "plan-approval"
  | "generic-approval"
  | "computer-use-approval"
  | "sudo-password"
  | "question";

export interface AskRequestedEvent {
  type: "ask_requested";
  /** 订阅时重放的待答卡只还原状态，不重复发出声音。 */
  replayed?: boolean;
  /** 未打开的会话也会收到实时审批帧。 */
  sessionType?: string;
  /** 临时凭证（uuid），应答回传匹配等待者 */
  requestId: string;
  kind: AskKind;
  /** 卡片类型（显式分类；旧帧可能缺省） */
  cardKind?: AskCardKind;
  /** 卡片标题（如"进行文档处理"） */
  title?: string;
  toolCallId?: string;
  toolName?: string;
  questions: AskQuestion[];
}

export interface AskResolvedEvent {
  type: "ask_resolved";
  requestId: string;
  outcome: "answered" | "cancelled";
}

/**
 * 消息级流事件 = 规范 StreamChunk 直通 + 消息关联字段。
 * block_start/text_delta/reasoning_delta/tool_call_delta/block_end/usage/finish
 * 全部按 messageId 归属到同一条 assistant 消息（消息 id = messageId，与落库一致）。
 */
export type MessageChunkEvent = StreamChunk & {
  /** 所属 assistant 消息 id（= 落库消息 id） */
  messageId: string;
  /** 所属回合外壳 id */
  turnId?: string;
};

// ==================== Workflow 编排进度 ====================

/**
 * Workflow 编排进度事件（与后端 event-chunk.types.ts 同构）。
 * 与领域事件 workflow/event（事件页回放）双通道喂 streamProjector 同一 reducer。
 */
export interface WorkflowEvent {
  type: "workflow_event";
  event: import("./workflow.types").WorkflowEventData;
}

/**
 * 子代理已创建（与后端 event-chunk.types.ts 同构）：工具调用 ↔ 子会话的关联键。
 * 它比工具结果早到——前台 spawn 阻塞期间工具结果尚未落库，只有这条流事件能建立关联；
 * 走流通道（进 eventBuffer）故随 SSE 建连重放回来，刷新不丢。
 */
/**
 * 在飞块的**绝对态**（补发 / 快照尾部专用；不落库、不进 live、不进 eventLog）。
 *
 * 应用语义是**覆盖**该块（走 applyCompleteBlock），因此：
 * - 同一帧重复应用幂等；客户端游标落在中间也不会出现重复前缀；
 * - 帧数 = 在飞块数，与 delta 数量无关。
 */
export interface BlockStateEvent {
  type: "block_state";
  /** 所属回合外壳 id */
  turnId: string;
  /** 所属 assistant 消息 id */
  messageId: string;
  /** 块在消息内的序号 */
  index: number;
  blockType: "text" | "reasoning" | "tool";
  /** text / reasoning 的当前全文 */
  text?: string;
  /** tool：调用 id / 名称 / 绝对参数 */
  toolCallId?: string;
  name?: string;
  arguments?: string;
  /** 已收到 block_end 为 true；false = 该块仍在输出。
   *  缺省（旧后端）按仍在输出处理，由后续 text / tool 帧复位。 */
  completed?: boolean;
  /** 未完成块专有：自块开始起已输出的时长（缺省则沿用本地秒表锚点）。
   *  发时长而非时间戳，不依赖前后端时钟一致。 */
  elapsedMs?: number;
}

export interface SubAgentLinkEvent {
  type: "subagent_link";
  /** 派生子代理的那次工具调用 id */
  toolCallId: string;
  subSessionId: string;
  /** 子代理名称，仅用于展示 */
  name?: string;
}

/**
 * 计划模式变更（协作状态，正交于安全档位）。
 * 事实源是会话设置；本帧驱动指示器与多窗口同步。模型经 submit_plan 审批通过后
 * 关闭计划模式时，本帧是前端的唯一知情渠道。
 */
export interface PlanModeChangedEvent {
  type: "plan_mode_changed";
  planEnabled: boolean;
  previousPlanEnabled: boolean;
  /** 变更来源：user=界面开关 / tool=submit_plan 审批通过 */
  source: "user" | "tool";
  toolCallId?: string;
}

/**
 * 工具截图裁剪完成（用户手动维护操作；时间线事件卡）。
 * seq = 已落库 tool_image/prune 的 seq，live 与 replay 双路径用它去重。
 */
export interface ToolImagePruneEvent {
  type: "tool_image_prune";
  seq: number;
  keepTurns: number;
  keepFromSeq: number;
  boundaryMessageId?: string;
  imageCount: number;
  prunedBytes: number;
  prunedTokens: number;
}

// ==================== 联合 ====================

export type SessionStreamEvent =
  | ContextStatsEvent
  | TurnStartEvent
  | TurnEndEvent
  | TurnDeleteEvent
  | UserMessageEvent
  | RetryEvent
  | ToolCallsResponseEvent
  | ToolCallResultEvent
  | CompressionStartEvent
  | CompressionErrorEvent
  | CompressionEndEvent
  | CompactionSummaryEvent
  | ContextWindowChangedEvent
  | AskRequestedEvent
  | AskResolvedEvent
  | WorkflowEvent
  | SubAgentLinkEvent
  | PlanModeChangedEvent
  | ToolImagePruneEvent
  | BlockStateEvent
  | MessageChunkEvent;

/** 传输层事件（chat-runner 注入 logSeq；session-events 信封注入 sessionId；publish 盖戳 chunkSeq/logSeq/streamBootId） */
export type WireStreamEvent = SessionStreamEvent & {
  sessionId?: string;
  /**
   * 传输区间基座：与 chunkSeq 组成去重位置 `(baseSeq, chunkSeq)`。
   *
   * 后端 manager 会做单调钳制（抵御并发 publish 乱序），因此它可能不等于真实落库游标。
   * 本字段只用于重放去重与区间归属，**不推进已应用水位**（水位只由整页快照与
   * 通过连续性校验的增量批推进）。
   */
  baseSeq?: number;
  /**
   * 区间内帧序号：同一 baseSeq 下第 n 个帧（1 起，baseSeq 前进时归零）。
   * 与 baseSeq 组成传输位置 `(baseSeq, chunkSeq)`，hub 据此做重放去重与区间归属。
   */
  chunkSeq?: number;
  /**
   * 发布时刻真实最后已落库事件的 seq（未做传输钳制）。
   * 日志回绕（截断后 seq 复用、清空后重建）时它会随日志尾下降；裸运行时帧不带本字段。
   */
  logSeq?: number;
  /** 后端进程启动标识：重启后传输位置重置（chunkSeq 从 1 起），hub 据此重置幂等游标 */
  streamBootId?: string;
};