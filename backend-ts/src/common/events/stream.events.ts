import { SessionEvent } from "../../modules/chat/session-events.service";
import type { UserQueueSnapshot } from "../../modules/chat/user-input-queue.service";

/**
 * 会话流状态改变事件（内部模块间使用）
 *
 * 事件名：stream.status_changed
 * 统一表达"会话是否在工作"的生命周期状态,取代旧 stream.started/stream.finished 两事件。
 * status=running 表示流开始;completed/user_cancel/error 表示流结束。
 */
export interface StreamStatusChangedEvent {
  sessionId: string;
  timestamp: string;
  source?: string;
  payload: {
    status: "running" | "completed" | "user_cancel" | "error";
    // running 时：与 SQLite 会话行一致的服务端权威活跃时间
    lastActiveAt?: string | null;
    messageId?: string;
    replaceTurnId?: string | null;
    /** running 时的侧栏会话投影（仅 web；接收端本地缺会话时可直接插入） */
    session?: any;
    // 结束态时
    reason?: "completed" | "user_cancel" | "error";
    /** 正式定时任务的回合终态，另有 scheduler_task_finished 通知；试跑不标记 */
    scheduled?: boolean;
    workspacePath?: string;
    sessionType?: string;
    error?: string;
    /** 流类型：chat=对话回合；maintenance=维护任务（手动压缩伪流）。缺省按 chat 处理 */
    kind?: "chat" | "maintenance";
    /**
     * 终态帧稳定标识（后端在广播前生成；连接补发的重放沿用同一 id）。
     * 前端据此对"实时终态 + 重连重放"去重，避免桌宠动画/列表重拉/历史校准重复触发。
     */
    terminalId?: string;
    /** 最后入库 seq 的保守下界（baseSeq 聚合；诊断/增量补拉用） */
    lastSeq?: number | null;
    /** true = 连接补发重放的终态快照（非完成当刻的实时帧） */
    replayed?: boolean;
  };
}

/**
 * 会话创建事件（内部模块间使用）
 *
 * 事件名：session.created
 */
export interface SessionCreatedEvent {
  sessionId: string;
  timestamp: string;
  source?: string;
  payload: {
    session: any;
  };
}

/**
 * 会话更新事件（内部模块间使用）
 *
 * 事件名：session.updated
 */
export interface SessionUpdatedEvent {
  sessionId: string;
  timestamp: string;
  source?: string;
  payload: {
    session: any;
  };
}

/**
 * 会话删除事件（内部模块间使用）
 *
 * 事件名：session.deleted
 */
export interface SessionDeletedEvent {
  sessionId: string;
  timestamp: string;
  source?: string;
  payload?: Record<string, any>;
}

/**
 * 会话聊天记录清空事件（内部模块间使用）
 *
 * 事件名：session.cleared
 *
 * 语义：该会话的 JSONL 事件日志已被整目录删除并会在下次读写时重建（seq 从 0 起）。
 * 其他窗口收到后必须丢弃本地树/水位/邮箱，按新日志整页重拉——seq 是日志位置，
 * 重建后与旧日志的 seq 不再对应。
 */
export interface SessionClearedEvent {
  sessionId: string;
  timestamp: string;
  source?: string;
  payload?: Record<string, any>;
}

/**
 * 子 Agent 创建事件（内部模块间使用）
 *
 * 事件名：subagent.created
 */
export interface SubAgentCreatedEvent {
  sessionId: string;
  timestamp: string;
  source?: string;
  payload: {
    subSessionId: string;
    name: string;
    mode: string;
    session: any;
  };
}

/**
 * 子 Agent 运行结束事件（内部模块间使用）
 *
 * 事件名：subagent.run_ended
 *
 * 语义：一次运行结束了（完成/失败/被停止），**不是会话被关闭**。
 * 会话与历史始终保留，后续仍可 sendMessage 开新回合。
 */
export interface SubAgentRunEndedEvent {
  sessionId: string;
  timestamp: string;
  source?: string;
  payload: {
    subSessionId: string;
    /** 停止原因（对齐 SubAgentStopReason：completed/aborted/error/max_tokens/refusal/stopped） */
    stopReason?: string;
    /** 结果摘要（截断 200 字符） */
    content?: string;
  };
}

/**
 * 通用消息投递事件（内部模块间使用）
 *
 * 事件名：session.message.enqueue
 * 投递者自行构建完整消息内容，监听者只负责转发到会话消息队列。
 */
export interface EnqueueMessageEvent {
  sessionId: string;
  content: string;
  source: Record<string, any>;
}

/**
 * 用户输入队列快照变化（内部模块间使用）
 *
 * 事件名：chat.user_queue_changed
 * payload 为全量快照；前端整块替换，不做增量。
 */
export interface UserQueueChangedEvent {
  sessionId: string;
  timestamp: string;
  source?: string;
  payload: UserQueueSnapshot;
}

/**
 * 待办更新事件（内部模块间使用）
 *
 * 事件名：todo.updated
 */
export interface TodoUpdatedEvent {
  sessionId: string;
  timestamp: string;
  source?: string;
}

/**
 * 会话目标更新事件（内部模块间使用）
 *
 * 事件名：goal.updated
 * 非流事件：SSE 不补发，前端重连靠 GET /sessions/:id/goal 补拉。
 */
export interface GoalUpdatedEvent {
  sessionId: string;
  timestamp: string;
  source?: string;
  payload?: {
    action?: string;
    goal?: unknown;
    lastSeq?: number;
    failure?: string | null;
  };
}

/**
 * 机器人运行状态变化事件（内部模块间使用）
 *
 * 事件名：bot.status_changed
 *
 * BotInstanceManager 在生命周期状态迁移点发射（connecting/connected/reconnecting/
 * stopped/error）。前端据此即时更新侧栏状态点与 lastError，不必等会话列表轮询。
 */
export interface BotStatusChangedEvent {
  botId: string;
  timestamp: string;
  /** 管理器生命周期状态（BotRuntimeStatus：connecting/connected/reconnecting/stopped） */
  runtimeStatus: string;
  /** 持久化/UI 状态（running/connecting/stopped/error）；重连中不改写，避免与落盘值漂移 */
  status?: string;
  /** 重连耗尽落盘的错误信息（如 fetch failed），侧栏 tooltip 展示 */
  lastError?: string | null;
  /** 触发原因，便于排查：start/connect/disconnect/reconnect/cleanup/exhausted */
  reason?: string;
}

/**
 * 机器人配置变化事件（内部模块间使用）
 *
 * 事件名：bot.changed
 *
 * BotAdminService 在 create/update/delete/reorder 成功后发射，用于多窗口同步。
 */
export interface BotChangedEvent {
  /** 变更的机器人；reorder 这类批量动作可留空（前端收到即全量重拉） */
  botId?: string;
  timestamp: string;
  action: "created" | "updated" | "deleted" | "reordered";
}

/**
 * 定时任务执行终态事件（内部模块间使用）
 *
 * 事件名：scheduler.task_finished
 *
 * 只在一次执行真正结束（completed/failed）时发射；「错过窗口」不通知。
 */
export interface SchedulerTaskFinishedEvent {
  taskId: string;
  taskName: string;
  /** 本次执行写入的会话；执行前失败时为 null */
  sessionId: string | null;
  status: "completed" | "failed";
  /** 用户主动停止；保留原有 failed 状态和错误信息 */
  cancelled?: boolean;
  error: string | null;
  finishedAt: string;
  timestamp: string;
  source?: string;
}

/**
 * 将内部事件转换为 SSE 事件格式
 */
export function toSessionEvent(
  type: SessionEvent["type"],
  event:
    | StreamStatusChangedEvent
    | SessionCreatedEvent
    | SessionUpdatedEvent
    | SessionDeletedEvent
    | SessionClearedEvent
    | SubAgentCreatedEvent
    | SubAgentRunEndedEvent
    | TodoUpdatedEvent
    | GoalUpdatedEvent
    | UserQueueChangedEvent,
): SessionEvent {
  return {
    type,
    sessionId: event.sessionId,
    timestamp: event.timestamp,
    source: event.source,
    payload: "payload" in event ? event.payload : undefined,
  };
}
