import { Injectable, Logger, HttpException, HttpStatus } from "@nestjs/common";
import { randomUUID } from "crypto";
import { AgentEngine } from "./agent-engine.service";
import { SessionStreamManager } from "./session-stream.manager";
import { SessionService } from "./session.service";
import { SessionContextFactory } from "./session-context.factory";
import { WireStreamEvent } from "./types/event-chunk.types";
import {
  applyTurnSettingsOverride,
  type TurnSettingsOverride,
} from "./types/turn-settings-override";
import {
  StreamStatusChangedEvent,
} from "../../common/events/stream.events";
import { ISessionContext } from "./session-context";
import type { ContentBlock } from "../../common/types/conversation.types";
import { EventBusService } from "../../common/events/event-bus.service";
import { OnEvent } from "@nestjs/event-emitter";
import {
  UserInputQueueService,
  type UserQueueSnapshot,
} from "./user-input-queue.service";
import {
  HOOKS,
  type StepHandoffDecision,
  type StepHandoffPayload,
} from "./types/hooks.contract";

/**
 * 流订阅回调
 */
export interface StreamCallbacks {
  onEvent: (data: WireStreamEvent) => void;
  onComplete: (reason: string) => void;
  onError: (err: any) => void;
}

/**
 * 队列消息来源（P4a：与 Message.source.kind 同一词汇；kind 为合并分组键）
 *
 * 约定：投递方必须用 kind 而非 type 标记来源，与三层消息的 MessageSource 对齐；
 * 附加业务字段经索引签名保留。
 */
export type QueueSource =
  | { kind: "sub_agent"; subSessionId?: string; agentName?: string; [key: string]: any }
  | { kind: "scheduler"; schedulerId?: string; dryRun?: boolean; [key: string]: any }
  | { kind: "process_monitor"; processId?: string; event?: string; [key: string]: any }
  | {
      kind: "session_work";
      targetSessionId?: string;
      address?: string;
      title?: string;
      jobId?: string;
      [key: string]: any;
    }
  /**
   * 计划审批反馈（工具转交的用户输入）：submit_plan 被拒且用户留下文字时，
   * 引擎终止本轮并把文字随 run() 返回值交回，这里作为**真实用户消息**入队开启新轮次。
   * 刻意不进 toMessageSource 映射——折叠时走默认 kind='user'，渲染与手打消息无异。
   */
  | { kind: "plan_feedback"; [key: string]: any }
  /**
   * 会话目标自动续跑：校验器判未完成后入队的下一轮指令。
   * hidden:true 会随 source 合并进 userMessage.metadata，前端据此隐藏该消息。
   */
  | { kind: "goal"; goalId?: string; iteration?: number; hidden?: boolean; [key: string]: any }
  /**
   * 协调者投递（主 Agent → 运行中子会话的兜底路径）：目标忙且非 manager 跟踪时，
   * SubAgentManager.deliver 走 enqueueMessage 入队，当前流结束后开新回合投递。
   */
  | { kind: "coordinator"; senderSessionId?: string; [key: string]: any }
  /**
   * 个人助理通道入站。kind 带 channel+conversation+batch 后缀，使不同会话 /
   * 不同批次在队列里**不会**被按同来源合并（合并批次会串消息、重复回发）；
   * toMessageSource 走默认，前端按真实用户输入渲染。
   */
  | {
      kind: `assistant_channel:${string}`;
      channel?: string;
      conversationId?: string;
      senderId?: string;
      senderName?: string;
      [key: string]: any;
    }
  /**
   * 个人助理主动触发：唯一 kind 避免不同触发被队列合并；
   * hidden:true 让触发 prompt 只对模型可见，前端不展示。
   */
  | {
      kind: `assistant_proactive:${string}`;
      triggerId?: string;
      triggerKind?: string;
      hidden?: boolean;
      [key: string]: any;
    };

/**
 * QueueSource → MessageSource（P4b：队列来源真正进入三层消息的 source）
 *
 * 仅映射有明确语义的非用户来源；未识别 kind（含缺省）→ undefined，
 * 折叠时走默认 kind='user'（即真实用户输入）。
 */
export function toMessageSource(
  source: Record<string, any> | undefined,
): import("../../common/types/conversation.types").MessageSource | undefined {
  const kind = source?.kind as string | undefined;
  if (kind?.startsWith("assistant_proactive:")) {
    return { kind: "plugin", plugin: "assistant_proactive" };
  }
  switch (kind) {
    case "sub_agent":
      return {
        kind: "sub_agent",
        subSessionId: source.subSessionId,
        agentName: source.agentName ?? source.subAgentName,
        ...(source.jobId ? { jobId: source.jobId } : {}),
      };
    case "scheduler":
      return { kind: "scheduler", schedulerId: source.schedulerId };
    case "process_monitor":
      return {
        kind: "process_monitor",
        processId: source.processId,
        ...(source.jobId ? { jobId: source.jobId } : {}),
      };
    case "session_work":
      return {
        kind: "session_work",
        targetSessionId: source.targetSessionId,
        address: source.address,
        ...(source.title ? { title: source.title } : {}),
        ...(source.jobId ? { jobId: source.jobId } : {}),
      };
    case "goal":
      // 目标续跑：模型可见但前端隐藏（metadata.hidden 由 startStream 合并 source 时写入）
      return { kind: "plugin", plugin: "goal" };
    case "coordinator":
      // 协调者投递：结构化来源进 MessageSource，前端可按 coordinator 样式渲染
      return {
        kind: "coordinator",
        ...(source.senderSessionId
          ? { senderSessionId: source.senderSessionId }
          : {}),
      };
    default:
      return undefined;
  }
}

/**
 * 队列消息项
 */
export interface QueueItem {
  id: string;
  sessionId: string;
  /** 原生内容块（S2：结构化入站消息统一载体；文本即 text 块） */
  blocks: ContentBlock[];
  source: QueueSource;
  createdAt: Date;
  callbacks?: StreamCallbacks;
  /** 附加到 user message 的 metadata（通知类消息用 noticeSources 等） */
  metadata?: Record<string, unknown>;
  /** 有效性检查：返回 false 时 processQueue 丢弃此消息 */
  isValid?: () => boolean;
  /** 消息被消费后回调（startStream 成功后调用） */
  onConsumed?: () => void;
  /**
   * 启动失败且不会重试（非忙碌错误）时回调。
   *
   * 供需要"确认交付"的投递方回滚已置的标记（如 Work 完成通知从 delivered
   * 退回 pending）。忙碌重排不算失败，不会触发本回调。
   */
  onFailed?: (error: unknown) => void;
}

/**
 * 会话队列状态
 */
interface SessionQueueState {
  items: QueueItem[];
  isProcessing: boolean;
}

/**
 * 随 stream_status_changed(running) 下发的侧栏会话投影。
 *
 * 消息活动不 bump 侧栏修订号；如果事件本身也不带会话对象，其它端在本地
 * 没有这条会话（落在分页窗口外/已被对账剪除）时只能干等刷新。这里只带
 * 侧栏渲染与排序所需的最小字段，让接收端可以直接 setSession 插入；不含
 * data/settings/subSessions 等重字段，也不含 bot 扩展数据。
 *
 * 仅 web 会话使用；bot/sub_agent/side_chat/assistant 有自己的同步面，
 * 且前端本来就会在 isSubOrBot 处提前返回。
 */
function toSidebarSessionProjection(
  session: any,
  lastActiveAt: string | null,
): Record<string, any> | undefined {
  if (!session) return undefined;
  return {
    id: session.id,
    title: session.title ?? "",
    avatarUrl: session.avatarUrl ?? null,
    groupId: session.groupId ?? null,
    pinned: !!session.pinned,
    archived: !!session.archived,
    workspacePath: session.workspacePath ?? null,
    workspaceKey: session.workspaceKey ?? null,
    lastActiveAt: lastActiveAt ?? session.lastActiveAt ?? null,
    // updateLastActiveAt 同步刷新 updated_at；用持久化活跃时间避免下发旧值
    updatedAt: lastActiveAt ?? session.updatedAt ?? null,
    createdAt: session.createdAt ?? null,
    sessionType: session.sessionType ?? "web",
    isStreaming: true,
    modelId: session.modelId ?? null,
    agentId: session.agentId ?? null,
    closeReason: session.closeReason ?? null,
  };
}

/** startStream 的入参契约（对外不变；内部拆成"回合占位 + 实际执行"两段）。 */
export interface StartStreamParams {
  sessionId: string;
  userMessage?: {
    id?: string;
    content?: string;
    /** 原生内容块（S2：结构化入站消息，存在时优先于 content 构造） */
    blocks?: ContentBlock[];
    /** 命令标记解析产物注入块（TagParserPipeline 产出，origin='system'，随消息落库） */
    injectedBlocks?: ContentBlock[];
    /** 三层消息来源（P4b：队列投递显式写入；缺省按 kind 推导） */
    source?: import("../../common/types/conversation.types").MessageSource;
    files?: import("../../common/types/conversation.types").FileRef[];
    replaceTurnId?: string;
    knowledgeBaseIds?: string[];
    metadata?: Record<string, any>;
  };
  regenerationMode?: string;
  resumeData?: any;
  source?: Record<string, any>;
  /** 预解析的会话对象（跳过 DB 重查，保留内存挂载的 model/agent） */
  preloadedSession?: any;
  /**
   * 回合级设置覆盖（排队消息补发）：只影响本回合上下文，不写回会话设置。
   * 见 types/turn-settings-override.ts。
   */
  settingsOverride?: TurnSettingsOverride;
}

/**
 * Chat 运行器服务
 *
 * 封装完整的对话执行业务逻辑，供 HTTP 请求和定时任务复用。
 * 集成消息队列能力，支持异步任务完成后自动注入消息并唤醒 Agent 循环。
 */
@Injectable()
export class ChatRunnerService {
  private readonly logger = new Logger(ChatRunnerService.name);
  private readonly queues = new Map<string, SessionQueueState>();
  /** 非正常收尾后的队列重试：每 session 一个 timer + 已用次数 */
  private readonly queueRetryTimers = new Map<string, NodeJS.Timeout>();
  private readonly queueRetryAttempts = new Map<string, number>();
  private static readonly QUEUE_RETRY_DELAYS_MS = [1_000, 3_000, 9_000];

  constructor(
    private streamManager: SessionStreamManager,
    private sessionService: SessionService,
    private agentEngine: AgentEngine,
    private sessionContextFactory: SessionContextFactory,
    private eventBus: EventBusService,
    private userInputQueue: UserInputQueueService,
  ) {}

  /**
   * 启动会话的流式对话（完整业务逻辑）
   *
   * 处理以下全部流程：
   * 1. 获取会话
   * 2. overwrite 模式下创建用户消息
   * 3. 检查活跃流状态
   * 4. 情况1：已有活跃流 → 加入订阅
   * 5. 情况2：无活跃流 → 启动新流 + 运行 AgentEngine
   *
   * Controller 只需提供回调函数处理 HTTP 响应，无需关心内部实现。
   *
   * @param params 启动参数
   * @param callbacks 流事件回调（Controller 提供 HTTP 响应处理）
   * @returns 订阅清理函数
   * @throws HttpException 各种业务错误（会话不存在、活跃流冲突、缺少内容等）
   *
   * @warning 该方法只为发起流/订阅流，本身不会阻塞到流结束
   */
  async startStream(
    params: StartStreamParams,
    callbacks?: StreamCallbacks,
  ): Promise<() => void> {
    const { sessionId } = params;

    // 回合占位必须在第一个 await 之前登记：准备阶段（getSessionById /
    // createFromSession）还没有 ActiveStream，删除/归档护栏若只看"流"就会
    // 把这一段当成空闲而放行删除。
    const abortController = new AbortController();
    if (this.streamManager.isClosing(sessionId)) {
      throw new HttpException(
        { error: "会话正在删除中", code: "SESSION_CLOSING" },
        HttpStatus.CONFLICT,
      );
    }
    if (this.streamManager.hasActiveTurn(sessionId)) {
      throw new HttpException(
        { error: "当前已有任务正在进行，请等待结束", code: "SESSION_BUSY" },
        HttpStatus.CONFLICT,
      );
    }
    this.streamManager.beginTurn(sessionId, abortController);

    try {
      return await this.startStreamInner(params, callbacks, abortController);
    } catch (error) {
      // 未交给引擎就失败：释放占位，避免会话被永久判成"回合进行中"。
      this.streamManager.endTurn(sessionId, abortController);
      throw error;
    }
  }

  private async startStreamInner(
    params: StartStreamParams,
    callbacks: StreamCallbacks | undefined,
    abortController: AbortController,
  ): Promise<() => void> {
    const {
      sessionId,
      userMessage,
      regenerationMode = "overwrite",
      resumeData,
      source,
      preloadedSession,
      settingsOverride,
    } = params;

    // 提取前端传入的 clientId，用于广播事件的 source 字段
    const clientId = source?.clientId as string | undefined;
    if (userMessage) {
      userMessage.metadata = { ...userMessage?.metadata, ...source };
      // 命令标记解析产物注入块：显式传递通道（不藏在 metadata），由 agent-engine 透传给 addUserMessage 落库
      if (source?.injectedBlocks?.length) {
        userMessage.injectedBlocks = source.injectedBlocks;
      }
    }
    // 获取会话：优先使用预加载的会话（如 Bot 场景已 enrich），否则从 DB 查询
    const session =
      preloadedSession ??
      (await this.sessionService.getSessionById(sessionId));
    if (!session) {
      throw new HttpException(
        { error: "会话不存在", code: "SESSION_NOT_FOUND" },
        HttpStatus.NOT_FOUND,
      );
    }

    // 远程连接绑定变更检测已下沉到 jsonl-session-context.addUserMessage（与模式叙事同处）：
    // 基准取自「上一条仍在历史里的用户消息」的 metadata.sshBindings，重答/删轮次后自动重新判定，
    // 不再依赖会话级 lastInjectedIds 记账（那份记账不会随消息删除回退）。

    // 更新会话最后活跃时间；返回值就是持久化的排序时间，随 running 事件透传。
    const lastActiveAt = await this.sessionService.updateLastActiveAt(sessionId);

    // 侧栏投影：仅 web 会话随 running 事件下发，供其它端在本地缺会话时直接插入。
    const sidebarSession =
      (session.sessionType ?? "web") === "web"
        ? toSidebarSessionProjection(session, lastActiveAt)
        : undefined;

    const hasActiveStream = this.streamManager.hasActiveStream(sessionId);

    // 已有活跃流则拒绝（subscribe 模式已由前端常驻接收链路取代，不再有加入订阅的路径）
    if (hasActiveStream) {
      throw new HttpException(
        { error: "当前已有任务正在进行，请等待结束", code: "SESSION_BUSY" },
        HttpStatus.CONFLICT,
      );
    }

    // 瞬时订阅句柄（不落盘）：统一 crypto.randomUUID，禁止手搓 ts+rand
    const subscriberId = randomUUID();

    // 上下文构建上移到 startStream 之前：只读装配（模型解析/工作目录/设置合并），
    // 不发布流事件。失败（如 MODEL_NOT_RESOLVED）发生在 ActiveStream 创建之前，
    // 不会留下僵尸流把会话永久卡在 SESSION_BUSY（与维护流路径同序，
    // 见 session.service.ts 手动压缩段）。
    // 回合级覆盖只作用于克隆副本：排队消息按入队时冻结的设置执行，不改会话持久化设置。
    const effectiveSession = applyTurnSettingsOverride(session, settingsOverride);
    const sessionContext =
      await this.sessionContextFactory.createFromSession(effectiveSession);

    // 启动新流（abortController 由外层 startStream 创建并持有回合占位）
    const started = this.streamManager.startStream(
      sessionId,
      abortController,
      "chat",
      sessionContext.sessionType,
      lastActiveAt,
    );
    if (!started) {
      throw new HttpException(
        { error: "Session is busy", code: "STREAM_START_FAILED" },
        HttpStatus.CONFLICT,
      );
    }
    // 新回合已拿到流：重置该会话的非正常收尾重试预算。
    this.clearQueueRetry(sessionId);

    // startStream 成功之后、runAgentEngine 的错误兜底挂上之前：本段任何抛错
    // 都必须 stopStream 回收 ActiveStream，否则僵尸流把会话永久卡在 SESSION_BUSY
    // （/stop 只 abort，没有引擎运行时无人消费 abort 信号，永远等不到 stopStream）。
    try {
      // 注册订阅者（如果提供了回调）
      let unsubscribe: (() => void) | null = null;
      if (callbacks) {
        unsubscribe = this.streamManager.subscribe(
          sessionId,
          subscriberId,
          callbacks.onEvent,
          callbacks.onComplete,
          callbacks.onError,
        );
        if (!unsubscribe) {
          throw new HttpException(
            { error: "Stream not available", code: "SUBSCRIBE_FAILED" },
            HttpStatus.CONFLICT,
          );
        }
      }

      // 回合开括号 turn_start 由 agent-engine 在 executeAgentLoop 内广播(与 turn_end 成对,同一文件)。
      // 不再单独构造 stream_started(携带 session 对象) — 规范化:回合开始语义统一为 stream/turn_start。
      // 在后台启动 Agent 循环
      this.runAgentEngine(
        sessionContext,
        userMessage,
        abortController,
        regenerationMode,
        resumeData,
        clientId,
        lastActiveAt,
        sidebarSession,
      ).catch((error) => {
        this.logger.error(`Agent engine error stack:`, error?.stack);
        this.streamManager.publish(sessionId, {
          type: "error",
          error: error.message,
        } as any);
        this.streamManager.stopStream(sessionId, "error", {
          kind: "chat",
          abortController,
        });
      });

      return unsubscribe || (() => {});
    } catch (error) {
      this.streamManager.stopStream(sessionId, "error", {
        kind: "chat",
        abortController,
      });
      throw error;
    }
  }

  /**
   * 投递消息到队列
   *
   * 供定时任务、子Agent等异步任务调用。
   * 根据会话Agent状态决定立即执行或排队等待。
   *
   * 投递方若需要"确认交付"，用 `onFailed` 处理"入队后启动失败且不会重试"的
   * 情况——那是唯一会静默丢弃消息的路径。
   */
  async enqueueMessage(params: {
    sessionId: string;
    /** 原生内容块（S2：结构化入站消息统一载体；文本即 [{type:'text',text}]） */
    blocks: ContentBlock[];
    /** 队列消息来源（P4a：kind 风格，与 Message.source.kind 同一词汇） */
    source: QueueSource;
    callbacks?: StreamCallbacks;
    isValid?: () => boolean;
    onConsumed?: () => void;
    /** 启动失败且不会重试时回调（详见 QueueItem.onFailed） */
    onFailed?: (error: unknown) => void;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    const {
      sessionId,
      blocks,
      source,
      callbacks,
      isValid,
      onConsumed,
      onFailed,
      metadata,
    } = params;

    const queueItem: QueueItem = {
      id: randomUUID(),
      sessionId,
      blocks,
      source,
      createdAt: new Date(),
      callbacks,
      isValid,
      onConsumed,
      onFailed,
      metadata,
    };

    const queueState = this.getOrCreateQueueState(sessionId);

    // 使用 hasActiveStream 判断 Agent 是否正在运行，与 startStream 的冲突检测逻辑保持一致
    const hasActiveStream = this.streamManager.hasActiveStream(sessionId);

    queueState.items.push(queueItem);

    if (hasActiveStream) {
      this.logger.log(
        `消息已入队(Agent运行中): ${sessionId}, 队列长度: ${queueState.items.length}`,
      );
      return;
    }

    // 不阻塞调用方，后台消费队列并自行处理错误
    this.processQueue(sessionId).catch((error) => {
      this.logger.error(
        `队列消费异常: ${sessionId}, 错误: ${error?.message || error}`,
      );
    });
  }

  /**
   * 消费会话队列
   *
   * Agent循环结束后调用，按来源合并处理消息。
   * 只取出队首连续同来源的消息合并为一条执行，
   * 剩余消息留给 startStream 的 finally 再次触发消费。
   */
  async processQueue(sessionId: string): Promise<void> {
    // 用户输入优先：用户队列非空（含暂停/失败阻塞）时系统通知让路。
    // 暂停时系统通知等待下一次用户回合，与 user_cancel 的既有策略一致。
    if (this.userInputQueue.hasPending(sessionId)) return;

    const state = this.queues.get(sessionId);
    if (!state || state.isProcessing || state.items.length === 0) {
      return;
    }

    state.isProcessing = true;

    try {
      if (this.streamManager.hasActiveStream(sessionId)) {
        this.logger.warn(`会话 ${sessionId} 在队列处理期间被占用，暂停消费`);
        return;
      }

      // 过滤掉已失效的消息（被 poll/drain 等其他路径消费过）
      state.items = state.items.filter((item) => {
        if (item.isValid && !item.isValid()) {
          this.logger.debug(`丢弃已失效的队列消息: ${item.id}`);
          return false;
        }
        return true;
      });

      if (state.items.length === 0) return;

      // 提取队首连续同来源的消息进行合并（P4a：按 source.kind 分组）
      const firstSourceKind = state.items[0].source.kind;
      const batch: QueueItem[] = [];
      while (
        state.items.length > 0 &&
        state.items[0].source.kind === firstSourceKind
      ) {
        batch.push(state.items.shift()!);
      }

      await this.executeQueueItem(batch);
    } catch (error) {
      this.logger.error(`队列处理出错: ${sessionId}`, error);
    } finally {
      state.isProcessing = false;

      if (state.items.length === 0 && !state.isProcessing) {
        this.queues.delete(sessionId);
        this.clearQueueRetry(sessionId);
      }
    }
  }

  /**
   * 清空会话的内部队列（辅助对话关闭时调用）：
   * 排队中的调度器/子代理/工作流消息、以及非正常收尾后的重试 timer 一并丢弃，
   * 避免关闭后的隐藏会话被下一次 processQueue 重新唤醒。
   */
  clearSessionQueue(sessionId: string): void {
    this.queues.delete(sessionId);
    const timer = this.queueRetryTimers.get(sessionId);
    if (timer) clearTimeout(timer);
    this.queueRetryTimers.delete(sessionId);
    this.queueRetryAttempts.delete(sessionId);
  }

  /**
   * 获取队列状态（用于监控）
   */
  getQueueStatus(sessionId: string): {
    pendingCount: number;
    isProcessing: boolean;
  } | null {
    const state = this.queues.get(sessionId);
    if (!state) return null;
    return {
      pendingCount: state.items.length,
      isProcessing: state.isProcessing,
    };
  }

  /**
   * 用户输入队列消费：每次只取队首一条，启动成功后出队。
   *
   * 与系统队列一样受 streamManager 互斥约束；失败项保留并暂停队列，
   * 由前端重试/删除（不静默丢弃）。
   */
  async drainUserQueue(sessionId: string): Promise<void> {
    const state = this.userInputQueue.getState(sessionId);
    // 「立即发送」在消费 promotion 时统一放行，避免提升过程中同步触发出队。
    if (!state || state.isProcessing || state.paused || state.promotionId) return;
    if (this.streamManager.hasActiveStream(sessionId)) return;

    const head = this.userInputQueue.peekHead(sessionId);
    if (!head || head.status !== "queued") return;

    this.userInputQueue.setProcessing(sessionId, true);
    this.userInputQueue.markRunning(sessionId, head.id);
    try {
      await this.startStream({
        sessionId,
        userMessage: {
          content: head.content,
          ...(head.files?.length ? { files: head.files } : {}),
          ...(head.injectedBlocks?.length
            ? { injectedBlocks: head.injectedBlocks }
            : {}),
          ...(head.knowledgeBaseIds?.length
            ? { knowledgeBaseIds: head.knowledgeBaseIds }
            : {}),
          ...(head.replaceTurnId
            ? { replaceTurnId: head.replaceTurnId }
            : {}),
          // 来源随队列项一起透传：coordinator（主代理）与 user（人类）走同一路径，
          // 只有 source.kind 不同 → 前端据此渲染「主代理补充指令」而不是用户气泡。
          ...(head.messageSource ? { source: head.messageSource } : {}),
          ...(head.messageMetadata ? { metadata: head.messageMetadata } : {}),
        },
        settingsOverride: head.settingsOverride,
        source: {
          kind: "user",
          clientId: head.clientId,
          queueItemId: head.id,
          queueItemIds: [head.id],
          queuedAt: head.createdAt.toISOString(),
        },
      });
      // 启动成功（回合已在后台运行）：出队，等 turn_finished 再发下一条
      this.userInputQueue.completeHead(sessionId);
    } catch (error: any) {
      const code = error?.response?.code || error?.code;
      if (code === "SESSION_BUSY" || code === "STREAM_START_FAILED") {
        this.userInputQueue.resetToQueued(sessionId, head.id);
        return; // 等下一次 turn_finished
      }
      this.logger.error(`用户排队消息启动失败: ${head.id}`, error);
      this.userInputQueue.markFailed(
        sessionId,
        head.id,
        error?.message || String(error),
      );
      this.userInputQueue.pause(sessionId, "error");
    } finally {
      this.userInputQueue.setProcessing(sessionId, false);
    }
  }

  /**
   * 边界接管决策（STEP_HANDOFF，parallel 收集）：队首是 inject 项时，
   * 结束本回合，让 turn_finished 后的队列消费以新回合发送它。
   *
   * 不在这里写消息：inject 语义是"新回合"，不是注入当前请求。
   */
  @OnEvent(HOOKS.STEP_HANDOFF)
  handleStepHandoff(payload: StepHandoffPayload): StepHandoffDecision {
    if (payload.abortSignal?.aborted) return undefined;
    if (!payload.completedToolBatch) return undefined;
    if (!this.userInputQueue.hasPendingInject(payload.sessionContext.sessionId)) {
      return undefined;
    }
    return { kind: "handoff" };
  }

  /**
   * 立即发送：把目标提升到队首；有活跃流时先停当前回合，
   * 终态结算里消费 promotion 后恢复消费（不再因 user_cancel 暂停）。
   */
  async sendQueuedNow(
    sessionId: string,
    itemId: string,
  ): Promise<UserQueueSnapshot> {
    const snapshot = this.userInputQueue.requestSendNow(sessionId, itemId);
    if (this.streamManager.hasActiveStream(sessionId)) {
      this.streamManager.abortStream(sessionId);
      return snapshot;
    }
    // 空闲：没有需要抢断的回合，提升后直接消费；清掉 promotion 标记
    this.userInputQueue.consumePromotion(sessionId);
    void this.drainUserQueue(sessionId);
    return this.userInputQueue.getSnapshot(sessionId);
  }

  /** 队列状态变化（入队/删除/排序/暂停/提升）后尝试消费 */
  @OnEvent("chat.user_queue_changed")
  handleUserQueueChanged(event: { sessionId?: string }): void {
    if (event?.sessionId) {
      void this.drainUserQueue(event.sessionId);
    }
  }

  /** 维护流不经过 runAgentEngine 的 finally；只在其真实终态、释放锁后结算。 */
  @OnEvent("stream.status_changed")
  handleMaintenanceStatus({ sessionId, payload }: StreamStatusChangedEvent): void {
    if (payload.kind !== "maintenance" || payload.status === "running" || payload.replayed) return;
    const completed = payload.status === "completed";
    this.settleUserQueueAfterTurn(sessionId, payload.status, completed);
    // 维护期间排队的后台通知也要唤醒；processQueue 内部仍优先用户队列。
    if (completed) void this.processQueue(sessionId);
  }

  private settleUserQueueAfterTurn(
    sessionId: string,
    finalReason: string | undefined,
    normalFinish: boolean,
  ): void {
    const promotedId = this.userInputQueue.consumePromotion(sessionId);
    // requestSendNow 已解除旧暂停；若用户后来主动暂停，不能再覆盖。
    if (this.userInputQueue.getState(sessionId)?.paused) return;
    if (!promotedId && !normalFinish && this.userInputQueue.hasPending(sessionId)) {
      this.userInputQueue.pause(
        sessionId,
        finalReason === "user_cancel" ? "stopped" : "error",
      );
      return;
    }
    void this.drainUserQueue(sessionId);
  }

  /**
   * 非正常收尾后的队列重试。
   *
   * - 正常收尾（stop/plan_rejected）：调用方直接 processQueue，不经过这里；
   * - user_cancel：不自动重开用户刚停止的回合，通知保留到下一次用户主动回合；
   * - content_filtered：上游内容安全拦截不是瞬时故障，重发只会再被拦——
   *   与 user_cancel 同处理，保留到下一次用户主动输入；
   * - error/timeout/rate_limited：有界退避重试（1s/3s/9s，最多 3 次）。
   */
  private scheduleQueueRetry(
    sessionId: string,
    reason: string | undefined,
  ): void {
    const pending = this.queues.get(sessionId)?.items.length ?? 0;
    if (pending === 0) return;

    if (reason === "user_cancel") {
      this.logger.log(
        `回合被用户取消，保留 ${pending} 条队列消息等待下一次用户输入: ${sessionId}`,
      );
      return;
    }

    if (reason === "content_filtered") {
      this.logger.log(
        `回合被上游内容安全策略拦截，保留 ${pending} 条队列消息等待下一次用户输入: ${sessionId}`,
      );
      return;
    }

    if (this.queueRetryTimers.has(sessionId)) return;

    const attempt = this.queueRetryAttempts.get(sessionId) ?? 0;
    const delays = ChatRunnerService.QUEUE_RETRY_DELAYS_MS;
    if (attempt >= delays.length) {
      this.logger.error(
        `队列重试次数用尽: ${sessionId}, pending=${pending}`,
      );
      return;
    }

    const delay = delays[attempt];
    const timer = setTimeout(() => {
      this.queueRetryTimers.delete(sessionId);
      this.queueRetryAttempts.set(sessionId, attempt + 1);
      this.processQueue(sessionId).catch((error) => {
        this.logger.error(
          `队列重试失败: ${sessionId}, 错误: ${error?.message || error}`,
        );
      });
    }, delay);
    timer.unref?.();
    this.queueRetryTimers.set(sessionId, timer);
    this.logger.warn(
      `回合收尾(${reason ?? "unknown"})有 ${pending} 条队列消息，` +
        `${delay}ms 后重试 (${attempt + 1}/${delays.length}): ${sessionId}`,
    );
  }

  /** 正常回合开始/队列清空时重置重试预算 */
  private clearQueueRetry(sessionId: string): void {
    const timer = this.queueRetryTimers.get(sessionId);
    if (timer) clearTimeout(timer);
    this.queueRetryTimers.delete(sessionId);
    this.queueRetryAttempts.delete(sessionId);
  }

  /**
   * 是否还有会话在工作（正在跑一轮或队列里还有待处理消息）。
   *
   * 供 keep-awake 判定「后端是否在执行任务」：用户对话、定时任务派发、
   * 子 Agent/工作流、Bot 入站消息都经本队列，故这一处即可覆盖。
   */
  hasActiveWork(): boolean {
    if (this.userInputQueue.hasAnyPending()) return true;
    for (const state of this.queues.values()) {
      if (state.isProcessing || state.items.length > 0) return true;
    }
    return false;
  }

  /**
   * 从会话队列中查找并移除匹配指定条件的消息
   *
   * 适用于 waitForComplete、poll 撤回等场景：已通过其他方式获取了消息内容，
   * 需要从队列中移除以防止 processQueue 再次消费导致重复。
   *
   * @param sessionId 会话 ID
   * @param predicate 匹配条件函数，返回 true 的消息将被移除并返回
   * @returns 被移除的消息数组
   */
  peekQueuedMessage(
    sessionId: string,
    predicate: (item: QueueItem) => boolean,
  ): QueueItem[] {
    const state = this.queues.get(sessionId);
    if (!state || state.items.length === 0) return [];

    const removed: QueueItem[] = [];
    const kept: QueueItem[] = [];
    for (const item of state.items) {
      if (predicate(item)) {
        removed.push(item);
      } else {
        kept.push(item);
      }
    }
    state.items = kept;

    if (removed.length > 0) {
      this.logger.log(`从队列中移除了 ${removed.length} 条消息: ${sessionId}`);
    }

    // 清理空状态
    if (state.items.length === 0 && !state.isProcessing) {
      this.queues.delete(sessionId);
    }

    return removed;
  }

  /**
   * 检查会话是否有活跃流
   */
  hasActiveStream(sessionId: string): boolean {
    return this.streamManager.hasActiveStream(sessionId);
  }

  /**
   * 是否处于一个尚未结束的回合（从启动准备到收尾完成）。
   *
   * 与 hasActiveStream 的区别：准备阶段还没建流、收尾阶段流已关闭，两段都
   * 不属于"有活跃流"。真实状态登记在 SessionStreamManager（删除/归档护栏也读
   * 同一份），这里只做委托，避免出现两份"回合真相"。
   */
  hasActiveTurn(sessionId: string): boolean {
    return this.streamManager.hasActiveTurn(sessionId);
  }

  /** 会话是否处于删除中/刚删除的封闭窗口（创建子会话等入口据此拒绝）。 */
  isSessionClosing(sessionId: string): boolean {
    return this.streamManager.isClosing(sessionId);
  }

  /**
   * 取消指定会话的活跃流（用于子 Agent 在父 Agent 中止时同步停止）
   */
  cancelStream(sessionId: string): void {
    this.streamManager.stopStream(sessionId, "user_cancel", { kind: "chat" });
  }

  /**
   * 执行队列项（支持单条或同来源合并）
   */
  private async executeQueueItem(items: QueueItem[]): Promise<void> {
    const firstItem = items[0];
    const sessionId = firstItem.sessionId;
    const sourceKind = firstItem.source.kind;

    if (items.length === 1) {
      this.logger.log(
        `执行队列消息: ${firstItem.id}, 来源: ${sourceKind}, 会话: ${sessionId}`,
      );
    } else {
      this.logger.log(
        `执行队列消息(合并${items.length}条): 来源: ${sourceKind}, 会话: ${sessionId}`,
      );
    }

    // 合并内容块：扁平拼接 + 相邻 text 块合并（保持原"多条消息换行分隔"语义）。
    // 通知类消息带 noticeSources 时必须保留块边界，否则块级 source 会错位。
    const noticeSources = items.flatMap((item) =>
      Array.isArray(item.metadata?.noticeSources)
        ? (item.metadata!.noticeSources as unknown[])
        : [],
    );
    const mergedBlocks =
      noticeSources.length > 0
        ? items.flatMap((item) => item.blocks.map((block) => ({ ...block })))
        : mergeAdjacentTextBlocks(items.flatMap((item) => item.blocks));
    const mergedMetadata: Record<string, unknown> = {
      ...(firstItem.metadata ?? {}),
      ...(noticeSources.length > 0 ? { noticeSources } : {}),
    };
    // 块数与 source 数必须一一对应；对不上时宁可丢掉块级 source，也不能错位。
    if (
      noticeSources.length > 0 &&
      noticeSources.length !== mergedBlocks.length
    ) {
      delete mergedMetadata.noticeSources;
    }

    // 合并 source：其他字段保留第一条（P5：systemPayload 已移除，业务数据统一在 blocks）
    // 队列消息由后端构造、不含命令标记，无注入块；parseResult 通道已废除
    const mergedSource = {
      ...firstItem.source,
      queueItemCount: items.length,
      queueItemIds: items.map((item) => item.id),
      queuedAt: firstItem.createdAt.toISOString(),
    };
    // 同批可能既有试跑又有正式任务；只有全是试跑时才没有 scheduler_task_finished。
    if (mergedSource.kind === "scheduler" && mergedSource.dryRun) {
      mergedSource.dryRun = items.every((item) => item.source.dryRun === true);
    }
    // P4b：队列来源 → 三层消息 source（sub_agent/scheduler/process_monitor 显式写入）
    const messageSource = toMessageSource(mergedSource);

    // 合并批次：所有入队方都可能是回调持有者（典型是多个 scheduler 任务）。
    // 只取第一条会让其余日志永久 running / job 永不结算，这里 fan-out 到全部回调。
    const callbacksList = items
      .map((item) => item.callbacks)
      .filter((cb): cb is StreamCallbacks => !!cb);
    const callbacks: StreamCallbacks | undefined =
      callbacksList.length === 0
        ? undefined
        : callbacksList.length === 1
          ? callbacksList[0]
          : {
              onEvent: (event) => {
                for (const cb of callbacksList) {
                  try {
                    cb.onEvent(event);
                  } catch (error) {
                    this.logger.warn(
                      `队列合并回调 onEvent 失败: ${String(error)}`,
                    );
                  }
                }
              },
              onComplete: (reason) => {
                for (const cb of callbacksList) {
                  try {
                    cb.onComplete(reason);
                  } catch (error) {
                    this.logger.warn(
                      `队列合并回调 onComplete 失败: ${String(error)}`,
                    );
                  }
                }
              },
              onError: (error) => {
                for (const cb of callbacksList) {
                  try {
                    cb.onError(error);
                  } catch (callbackError) {
                    this.logger.warn(
                      `队列合并回调 onError 失败: ${String(callbackError)}`,
                    );
                  }
                }
              },
            };

    const userMetadata: Record<string, unknown> = {
      ...mergedMetadata,
      ...((mergedSource as Record<string, unknown>).hidden === true
        ? { hidden: true }
        : {}),
    };
    try {
      await this.startStream(
        {
          sessionId,
          userMessage: {
            blocks: mergedBlocks,
            ...(messageSource ? { source: messageSource } : {}),
            ...(Object.keys(userMetadata).length > 0
              ? { metadata: userMetadata }
              : {}),
          },
          regenerationMode: "overwrite",
          source: mergedSource,
        },
        callbacks,
      );
      // 派发成功 → 通知调用方资源可释放
      for (const item of items) {
        item.onConsumed?.();
      }
    } catch (error: any) {
      const code = error?.response?.code || error?.code;

      if (code === "SESSION_BUSY" || code === "STREAM_START_FAILED") {
        this.logger.warn(`启动失败(会话忙碌)，${items.length}条消息重新入队`);
        const state = this.queues.get(sessionId);
        if (state) {
          // 按原顺序塞回队列头部
          state.items.unshift(...items);
        }
        this.scheduleQueueRetry(sessionId, "busy");
        throw error;
      }

      this.logger.error(`执行队列消息失败: ${firstItem.id}`, error);
      // 非忙碌错误也视为已消费，避免消息卡死；先把错误交给每个回调，
      // 否则合并批次里的 scheduler 日志会永远停在 running。
      for (const item of items) {
        if (!item.callbacks) continue;
        try {
          item.callbacks.onError(error);
        } catch (callbackError) {
          this.logger.warn(
            `队列消息 onError 回调失败: ${String(callbackError)}`,
          );
        }
      }
      // 不会重试：让需要确认交付的投递方回滚"已交付"标记（如 Work 通知）。
      for (const item of items) {
        try {
          item.onFailed?.(error);
        } catch (failedHookError) {
          this.logger.warn(
            `队列消息 onFailed 回调失败: ${String(failedHookError)}`,
          );
        }
      }
      for (const item of items) {
        item.onConsumed?.();
      }
    }
  }

  /**
   * 获取或创建队列状态
   */
  private getOrCreateQueueState(sessionId: string): SessionQueueState {
    let state = this.queues.get(sessionId);
    if (!state) {
      state = { items: [], isProcessing: false };
      this.queues.set(sessionId, state);
    }
    return state;
  }

  /**
   * 后台运行 Agent Engine
   */

  private async runAgentEngine(
    sessionContext: ISessionContext,
    userMessage: any,
    abortController: AbortController,
    regenerationMode: string = "overwrite",
    resumeData?: any,
    clientId?: string,
    lastActiveAt?: string | null,
    sidebarSession?: Record<string, any>,
  ): Promise<void> {
    const sessionId = sessionContext.sessionId;
    // toMessageSource 只保留调度来源，dryRun 由 startStreamInner 合入 metadata。
    const terminalSource =
      userMessage?.source?.kind === "scheduler" && userMessage.metadata?.dryRun !== true
        ? { scheduled: true }
        : {};
    // 回合占位兜底：正常由 startStream 在准备阶段登记，这里再登记一次（幂等），
    // 覆盖直接调用 runAgentEngine 的路径与 startStream 提前释放的极端情况。
    this.streamManager.beginTurn(sessionId, abortController);
    let finalReason: string | undefined;
    /** 工具转交的用户输入（计划审批反馈）：在 finally 入队开新轮（try 内 const 对 finally 不可见） */
    let followUpUserInput: string | undefined;
    try {
      // 流开始:广播会话"工作中"状态(统一状态改变事件,running)
      const startEvent: StreamStatusChangedEvent = {
        sessionId,
        timestamp: new Date().toISOString(),
        source: clientId,
        payload: {
          status: "running",
          lastActiveAt,
          workspacePath: sessionContext.workspacePath,
          sessionType: sessionContext.sessionType,
          // web 会话的侧栏投影：接收端本地缺会话时可直接插入（仅 web 有值）
          session: sidebarSession,
        },
      };
      this.eventBus.emit("stream.status_changed", startEvent);

      // 引擎直发模式：流式事件由引擎经 sessionContext.publishStream 发布（baseSeq 在发布点组装），
      // chat-runner 只 await 完成并做流生命周期收尾（supervisor 职责）
      const result = await this.agentEngine.run(
        sessionContext,
        userMessage,
        regenerationMode,
        abortController.signal,
        resumeData,
      );
      finalReason = result.finishReason;
      followUpUserInput = result.followUpUserInput;
      // Agent 引擎内部已捕获 abort 并发布 finish/turn_end 事件，这里自然结束
      const reason = abortController.signal.aborted
        ? "user_cancel"
        : "completed";
      this.streamManager.stopStream(sessionId, reason, {
        kind: "chat",
        abortController,
      });

      const statusEvent: StreamStatusChangedEvent = {
        sessionId,
        timestamp: new Date().toISOString(),
        source: clientId,
        payload: {
          status: reason,
          reason,
          ...terminalSource,
          workspacePath: sessionContext.workspacePath,
          sessionType: sessionContext.sessionType,
        },
      };
      this.eventBus.emit("stream.status_changed", statusEvent);
    } catch (error: any) {
      if (error.name === "AbortError") {
        finalReason = "user_cancel";
        this.logger.log(`Stream ${sessionId} aborted`);
        this.streamManager.stopStream(sessionId, "user_cancel", {
          kind: "chat",
          abortController,
        });

        const statusEvent: StreamStatusChangedEvent = {
          sessionId,
          timestamp: new Date().toISOString(),
          source: clientId,
          payload: {
            status: "user_cancel",
            reason: "user_cancel",
            ...terminalSource,
            workspacePath: sessionContext.workspacePath,
            sessionType: sessionContext.sessionType,
          },
        };
        this.eventBus.emit("stream.status_changed", statusEvent);
      } else {
        finalReason = "error";
        this.streamManager.stopStream(sessionId, "error", {
          kind: "chat",
          abortController,
        });

        const statusEvent: StreamStatusChangedEvent = {
          sessionId,
          timestamp: new Date().toISOString(),
          source: clientId,
          payload: {
            status: "error",
            reason: "error",
            error: error.message,
            ...terminalSource,
            workspacePath: sessionContext.workspacePath,
            sessionType: sessionContext.sessionType,
          },
        };
        this.eventBus.emit("stream.status_changed", statusEvent);

        throw error;
      }
    } finally {
      // 本回合的引擎已退出：先清回合占位，再让队列/下一回合重新登记。
      // 这样 chat.turn_finished 的监听者能区分“真的静默”与“下一回合已启动”。
      this.streamManager.endTurn(sessionId, abortController);

      // 队列消息仅在回合正常结束时自动消费。approval 等统一交互为回合内原地阻塞
      // （回合不闭合、无 finish），无需在此处理；user_cancel / 限流 / 异常收尾的回合
      // 同样不自动消费（控制权交回用户，不重复触发）。plan_rejected 计入正常收尾：
      // 下面 plan_feedback 的入队消费依赖这扇门。

      // 计划审批反馈（工具转交的用户输入）：用户在审批卡里留下的文字 →
      // 作为**真实用户消息**入队并立即消费，开启新轮次。此刻已在 stopStream 之后
      // （finally 晚于 stopStream 执行，流互斥已释放），enqueueMessage 走即时消费路径；
      // 即使消费被抢占，下面的 NORMAL_FINISH 门也会把反馈带走。
      if (followUpUserInput?.trim()) {
        await this.enqueueMessage({
          sessionId,
          blocks: [{ type: "text", text: followUpUserInput.trim() }],
          source: { kind: "plan_feedback" },
        });
      }

      const NORMAL_FINISH = new Set([
        "stop",
        undefined,
        "plan_rejected",
        // 工具边界交接（DeliveryMode=inject）：本回合主动让位给排队消息，
        // 属于正常收尾——不触发退避重试，也不暂停队列。
        "handoff",
      ]);
      const normalFinish = NORMAL_FINISH.has(finalReason);

      // 用户队列先结算：正常收尾自动发下一条；停止/出错则暂停等用户操作；
      // 有"立即发送"意图时优先恢复消费（覆盖暂停）。
      this.settleUserQueueAfterTurn(sessionId, finalReason, normalFinish);

      if (normalFinish) {
        this.clearQueueRetry(sessionId);
        await this.processQueue(sessionId);
      } else {
        // user_cancel 不自动重开；error/timeout/rate_limited 有界退避重试。
        this.scheduleQueueRetry(sessionId, finalReason);
      }

      // 回合终结的单一内部信号：JobNotifier 据此在正常收尾时投递挂起的完成通知。
      // 放在队列处理之后——若残留队列项已经开启了下一回合，其 running 事件会先清掉
      // 挂起标记，这里自然不会再投。
      this.eventBus.emit("chat.turn_finished", {
        sessionId,
        sessionType: sessionContext.sessionType,
        reason: finalReason,
        normalFinish: NORMAL_FINISH.has(finalReason),
      });
    }
  }
}

/**
 * 合并相邻 text 块（换行分隔），保持"多条队列消息合并为一条连贯文本"的语义。
 * 非 text 块（图片/文件等）原样保留，作为 text 之间的天然分隔。
 */
function mergeAdjacentTextBlocks(blocks: ContentBlock[]): ContentBlock[] {
  const out: ContentBlock[] = [];
  for (const block of blocks) {
    const last = out[out.length - 1];
    if (block.type === "text" && last?.type === "text") {
      last.text = last.text ? `${last.text}\n${block.text}` : block.text;
    } else {
      out.push({ ...block });
    }
  }
  return out;
}
