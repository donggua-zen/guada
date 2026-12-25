import { Injectable, Logger, OnModuleInit, Inject, Optional } from "@nestjs/common";
import { OnEvent } from "@nestjs/event-emitter";
import { randomUUID } from "crypto";
import { SESSION_STORE_TOKEN } from '../chat/session-store.facade';
import type { SessionStoreFacade } from '../chat/session-store.facade';
import { AgentFileStore } from "../agents/agent-file.store";
import { ChatRunnerService } from "../chat/chat-runner.service";
import { UserInputQueueService } from "../chat/user-input-queue.service";
import { EventBusService } from "../../common/events/event-bus.service";
import { normalizeSandboxMode } from "../../common/services/sandbox-policy";
import { ASSISTANT_AGENT_ID } from "../personal-assistant/personal-assistant.constants";
import { UrlService } from "../../common/services/url.service";
import { ISessionContext } from "../chat/session-context";
import { HOOKS } from "../chat/types/hooks.contract";
import type { DeliveryMode } from "../../common/types/delivery.types";
import { safeTruncate } from "../../common/utils/string.utils";
import { WorkRegistryService } from "../work/work-registry.service";
import { WorkRecoveryService } from "../work/work-recovery.service";
import type { WorkRecoveryHandler } from "../work/work-recovery.service";
import { sliceJobText } from "../work/work-output.util";
import {
  shouldSpillWorkOutput,
  writeWorkOutputLogFile,
} from "../work/work-output-file.util";
import { WORK_NOTICE_MAX_BYTES } from "../work/work.types";
import { createAbortError } from "../llm-core/utils/abort-error.util";
import type {
  WorkAddress,
  WorkOutcome,
  WorkOutputRead,
  WorkReadOptions,
  WorkSendResult,
  WorkSnapshot,
} from "../work/work.types";
import type { SessionRow } from "../../common/store/ports/types";
import {
  MESSAGE_STORE_TOKEN,
  IMessageStore,
} from "../../common/persistence/message-store.interface";
import type {
  Message,
  TextBlock,
  ReasoningBlock,
} from "../../common/types/conversation.types";

/**
 * 子 Agent 默认系统提示词
 *
 * 当子 Agent 没有自定义智能体提示词时，使用此提示词作为基础身份定义。
 * 通过 session.settings.systemPrompt 注入，与工具配置走相同的继承机制。
 */
const SUB_AGENT_DEFAULT_PROMPT = `You are a Sub Agent, delegated by the main Agent to execute a specific task.

## Core Responsibilities
- Focus on the task assigned by the main Agent, analyze deeply and complete it independently
- Use available tools to gather information, process data, and perform actions
- Return clear, structured results for the main Agent to integrate

## Guidelines
- Proactively use tools to complete the task; do not rely solely on existing knowledge
- When facing complex problems, break them down into multiple steps and solve them incrementally
- When the task is complete, provide a concise summary and key conclusions
- If the task cannot be completed, explain the reason and what approaches have been attempted

## Notes
- Your tool permissions are assigned by the main Agent; make full use of them
- The working directory is shared with the main Agent; be mindful of file operation consistency
- Do not ask the user questions; make decisions and execute the task independently`;

/**
 * 子代理停止原因
 *
 * merge-extensible：新增原因不破坏既有消费者；
 * 未知/缺失原因一律按 error 处理（未知原因不误报成功）。
 */
export type SubAgentStopReason =
  | "completed"
  | "aborted"
  | "error"
  | "max_tokens"
  | "refusal"
  | "stopped";

/**
 * finishReason → 结构化停止原因
 *
 * error 场景由调用方显式置位（event.error / onError / abort），不走本映射；
 * 无显式原因（undefined/空）视为正常完成。
 *
 * handoff 必须算正常收尾：它是「本轮在工具边界让位给排队消息」（chat-runner 的
 * NORMAL_FINISH 同口径），子会话队列消费后以新回合继续跑，整次运行并未失败。
 * 漏掉它会落到 default → error，把一次正常派生记成失败（子代理行整行转红）。
 */
export function mapFinishReason(reason?: string): SubAgentStopReason {
  if (!reason) return "completed";
  switch (reason) {
    case "stop":
    case "tool-calls":
    case "tool_calls":
    case "handoff":
      return "completed";
    case "length":
    case "max_tokens":
      return "max_tokens";
    case "content_filter":
    case "refusal":
    case "content_filtered":
      return "refusal";
    case "user_cancel":
    case "aborted":
      return "aborted";
    default:
      // 未知原因（含 timeout/error 等）→ 保守按 error 处理
      return "error";
  }
}

/** 子 Agent 结果是否失败（与 finalizeSubAgent / toWorkOutcome 同口径） */
function isSubAgentError(result: SubAgentResult): boolean {
  return (
    result.status === "error" ||
    (result.stopReason !== undefined && result.stopReason !== "completed")
  );
}

/** 子 Agent 结果 → 通用 job 终态（与 finalizeSubAgent 的 isError 口径一致） */
function toWorkOutcome(result: SubAgentResult): WorkOutcome {
  const isError = isSubAgentError(result);
  const output = result.content || undefined;
  if (result.stopReason === "aborted" || result.stopReason === "stopped") {
    return {
      status: "killed",
      detail: result.stopReason,
      output,
      exitCode: null,
    };
  }
  if (isError) {
    return {
      status: "failed",
      detail: result.error ?? result.stopReason,
      output,
      exitCode: null,
    };
  }
  return {
    status: "completed",
    detail: result.stopReason,
    output,
    exitCode: 0,
  };
}

/**
 * 子 Agent 执行结果
 */
export interface SubAgentResult {
  subSessionId: string;
  /** 后台作业 id（仅后台 spawn / 前台超时转后台时存在） */
  jobId?: WorkAddress;
  status: "completed" | "error" | "running";
  /** 结构化停止原因（P2；unknown 一律 error） */
  stopReason?: SubAgentStopReason;
  content: string;
  reasoningContent?: string;
  finishReason?: string;
  error?: string;
}

/**
 * deliver() 的投递回执
 *
 * 补充消息与人类用户输入共用会话队列，唯一区别是投递时机与 source.kind：
 * - queued：目标忙，消息已入其会话队列（默认 delivery=inject：
 *   当前回合跑到工具批次结束、该发下一次请求的边界时结束本回合，
 *   随后以**新回合**送达）
 * - started：目标空闲，已直接开启新回合（阻塞至回合完成）
 */
export interface SubAgentDeliveryReceipt {
  subSessionId: string;
  delivery: "queued" | "started";
  /** queued 时的队列深度 */
  pending?: number;
  /** started 路径的回合结果（accept-only：status 通常为 running） */
  result?: SubAgentResult;
  /** 附加说明（如 accept-only 的「回复走通知」） */
  detail?: string;
  /** 兼容旧调用方；accept-only 不再同步返回回复正文 */
  output?: string;
}

/**
 * 单次 run 的收尾屏障
 *
 * finishing 在首轮执行结束后同步置位；done 在结算/收尾全部完成后 resolve。
 * deliver 借此关闭「本轮已结束、settle 未完成」窗口内的投递竞态
 * （避免消息搁浅或在收尾与开新回合之间夹出脏状态）。
 */
interface SubAgentRunLifecycle {
  finishing: boolean;
  stopped: boolean;
  /** settle 已开始并封口：此后的投递不能再进入当前 run 的队列 */
  settling?: boolean;
  done: Promise<void>;
  resolveDone: () => void;
  /** 本 run 开始前的消息数；settle 时只读此 floor 之后的正文 */
  runFloor?: number;
}

type SubAgentSettleOutcome = "settled" | "retry" | "aborted";

interface DeferredSubAgentDelivery {
  parentSessionId: string;
  sessionId: string;
  message: string;
  delivery: DeliveryMode;
  signal?: AbortSignal;
  /** 入队时捕获的 stop generation；stop 后旧代际的 defer 必须丢弃 */
  stopGeneration: number;
}

interface SubAgentTurnFinishedEvent {
  sessionId: string;
  sessionType?: string;
  reason?: string;
  normalFinish?: boolean;
}

/**
 * 父会话下的子 Agent 状态管理
 */
interface ParentSessionState {
  // 正在运行的子 Agent sessionId 集合（由 executeSubAgentStream 维护）
  running: Set<string>;
  // 已完成的子 Agent（携带完整输出结果）
  completed: {
    subSessionId: string;
    name: string;
    result: SubAgentResult;
    jobId?: WorkAddress;
    /** 该结果的 Work runId；旧 run 的消费/清理不能落到新 run */
    jobRunId?: string;
  }[];
  // 等待中的 completer
  completers: SubAgentCompleter[];
}

interface SubAgentCompleter {
  resolve: () => void;
  reject: (error: Error) => void;
  timeout?: NodeJS.Timeout;
}

/**
 * 子 Agent 管理器
 *
 * 核心设计：
 * 1. spawn：创建子 Agent 并启动，支持前台（阻塞）和后台（非阻塞）两种模式
 * 2. 生命周期唯一：一次运行结束即记录结束时间（保留供回放）；继续交互走 job_send，
 *    发送时直接开启新回合——模型面没有 lifecycle 概念
 * 3. 内部通过 startStream 的 callbacks 监听完成，自动广播 sub_agent_finish
 * 4. waitForComplete：供主 Agent 主动等待子 Agent 完成
 */
@Injectable()
export class SubAgentManager implements OnModuleInit {
  private readonly logger = new Logger(SubAgentManager.name);
  private readonly states = new Map<string, ParentSessionState>();
  /** 子会话 → 通用后台作业 id（确定性地址 `job-<subSessionId>`，仅后台/超时路径） */
  private readonly jobIds = new Map<string, WorkAddress>();
  /** 子会话 -> 当前 Work runId；旧 run 收尾必须精确到 run，不能按地址命中新 run */
  private readonly jobRunIds = new Map<string, string>();
  /**
   * 子会话 → 当前 job 的 generation。
   *
   * 同一个子会话可以被 job_send 反复开新回合，job id 是稳定的，但 run 不是。
   * 旧 run 迟到的 onReported/onDisposed 不能清理新 run 的 completed/jobIds 状态，
   * 所有 job 钩子都带上注册时的 generation，对不上直接忽略。
   */
  private readonly jobGenerations = new Map<string, number>();
  /** 子会话 → stop 代际；stop 时递增，使已捕获旧代际的 deliver/defer 失效 */
  private readonly stopGenerations = new Map<string, number>();
  /** 子会话 → 当前 deferred flush 的调度 token；旧 flush 迟到时不得清掉新调度 */
  private readonly deferredFlushTokens = new Map<string, number>();
  /** 子会话 → 本次 run 的收尾屏障；deliver 借此关闭收尾窗口竞态 */
  private readonly lifecycles = new Map<string, SubAgentRunLifecycle>();
  /** 子会话 → 正在准备启动的新回合，阻止并发 job_send 重复启动 */
  private readonly startingRuns = new Set<string>();
  /**
   * 子会话 → 挂起的结算唤醒器（结算静默门）。
   * 队列排空 + 流空闲就绪时由事件监听 resolve；超时/停止兜底直接 resolve。
   */
  private readonly quiesceWaiters = new Map<
    string,
    Set<{ resolve: (forced?: boolean) => void; settled: boolean }>
  >();
  /**
   * 子会话 → 等待当前回合真正结束（chat.turn_finished）的 run。
   *
   * stream 的 onComplete 只表示流关闭；stream recovery/transport retry 会中途停流，
   * 回合仍在继续。run 的最终结果与正文必须等 turn_finished 后才推导。
   */
  private readonly turnFinishedWaiters = new Map<
    string,
    Set<(event: SubAgentTurnFinishedEvent) => void>
  >();
  /**
   * settle 已封口期间到达的投递：不能在旧 run 的队列里启动新回合，等 lifecycle.done
   * 后重新 deliver（空闲路径会注册新的 Work run）。
   */
  private readonly deferredDeliveries = new Map<
    string,
    DeferredSubAgentDelivery[]
  >();
  /** 已为某 session 挂上 post-settle flush，避免重复调度 */
  private readonly deferredFlushScheduled = new Set<string>();
  /**
   * 子会话 → 最近一次回合的结束原因（`chat.turn_finished` 的 reason）。
   *
   * 用来以「最后一轮」裁决整次运行的成败：`runSubAgentStream` 的首轮 Promise 在
   * handoff 让位后就 resolve 了，后续轮次由 chat-runner 另起流完成，结果对象停在
   * 首轮快照上。只看快照会把「首轮正常、末轮失败」误报为完成（以及 handoff 的镜面）。
   */
  private readonly lastTurnReason = new Map<string, string | undefined>();

  constructor(
    @Inject(SESSION_STORE_TOKEN) private sessionStore: SessionStoreFacade,
    private chatRunnerService: ChatRunnerService,
    private eventBus: EventBusService,
    private agentStore: AgentFileStore,
    @Inject(MESSAGE_STORE_TOKEN) private messageStore: IMessageStore,
    // 允许直接 new 的测试/嵌入场景不挂 Registry；生产由 SubAgentModule imports WorkModule 注入。
    @Optional() private readonly workRegistry?: WorkRegistryService,
    // 子代理的补充消息走与人类用户相同的会话队列（仅 source.kind 不同）。
    // 测试/嵌入场景可不注入：此时降级为直接入 ChatRunner 系统队列。
    @Optional() private readonly userInputQueue?: UserInputQueueService,
    // 无状态作业恢复：job 记录被 TTL/重启清掉后，按 `job-<subSessionId>` 读回/续聊。
    @Optional() private readonly workRecovery?: WorkRecoveryService,
    // 子代理事件里的 agent 头像需要与 REST 会话详情一致的绝对地址。
    @Optional() private readonly urlService?: UrlService,
  ) {}

  onModuleInit() {
    this.workRecovery?.register("subagent", this.buildWorkRecoveryHandler());
    this.logger.log("SubAgentManager initialized");
  }

  // ─── 结算静默门（Job 等子会话静默才结算） ───

  /** 结算等待上限：防止队列故障（drain 失败永久搁浅）把 Job 卡死占配额 */
  private static readonly JOB_SETTLE_QUIESCE_TIMEOUT_MS = 10 * 60_000;

  /**
   * 子会话是否已静默（可安全结算）
   *
   * 三条件同查：队列排空、流空闲、无处理中投递。
   * turn_finished 发出时下一回合可能已启动（收尾消费先于事件），
   * 因此事件到达后仍需重查 hasActiveStream。
   */
  private isSubAgentQuiescent(subSessionId: string): boolean {
    if (!this.userInputQueue) return true;
    // activeTurn/stream 优先于 paused：暂停不能把仍在运行的回合判成可结算。
    if (this.hasActiveTurnOrStream(subSessionId)) return false;
    const state = this.userInputQueue.getState(subSessionId);
    if (state?.paused) return true;
    if (this.userInputQueue.getCount(subSessionId) > 0) return false;
    if (this.userInputQueue.isProcessing(subSessionId)) return false;
    return true;
  }

  /** 回合是否仍在推进（activeTurn 覆盖 retry 停流间隙；stream 兜底旧 ChatRunner）。 */
  private hasActiveTurnOrStream(subSessionId: string): boolean {
    return (
      this.chatRunnerService.hasActiveTurn?.(subSessionId) === true ||
      this.chatRunnerService.hasActiveStream(subSessionId)
    );
  }

  /**
   * 等待子会话静默（事件驱动 + 超时兜底）
   *
   * - 队列 paused：不会再自主续跑，立即返回（带告警，结果可能不含后续轮）
   * - 超时：兜底结算（带告警），避免 Job 永久占用每会话配额
   * - 无队列（测试/嵌入）：立即返回，保持旧语义
   *
   * 【"回合仍活跃时无限延期"是已知设计，不是缺陷，请勿按 bug 处理】
   *
   * 超时到点时若回合仍活跃，会重新排一个 10 分钟窗口，没有次数上限。看似
   * "Job 可能永不结算"，但：
   * - 子代理不触发审批（触发也会被拒绝），所以不存在"回合卡在等人审批"这种
   *   可达的长阻塞；回合能持续的唯一正常原因是工具/请求本身还在跑；
   * - 回合真的卡死时，是否无限延期不影响正确性——此时任何"强制结算"都只会
   *   产出半截结果并让主代理误判完成，比一直 running 更坏；
   * - 出口是人工 `work_stop`（走 cancel 钩子停流并清理），或进程重启。
   * 如果将来要让卡死可观测，正确做法是加"推进心跳 + 无进展判定"，而不是把
   * 这里改回硬超时强制结算。
   */
  private async waitForSubAgentQuiesce(
    subSessionId: string,
  ): Promise<boolean> {
    // 门只挂在生产路径（有 Registry 的后台 Job）：测试/嵌入降级（无 Registry）
    // 保持即时结算，避免嵌入方被接续投递卡住收尾。
    if (!this.workRegistry || !this.userInputQueue) return false;
    if (this.isSubAgentQuiescent(subSessionId)) return false;

    const state = this.userInputQueue?.getState(subSessionId);
    if (state?.paused && !this.hasActiveTurnOrStream(subSessionId)) {
      this.logger.warn(
        `子 Agent 队列已暂停，按当前内容结算: ${subSessionId}`,
      );
      return false;
    }

    const timeoutMs = SubAgentManager.JOB_SETTLE_QUIESCE_TIMEOUT_MS;
    return new Promise<boolean>((resolve) => {
      const waiter = {
        resolve: (forced?: boolean) => resolve(forced === true),
        settled: false,
      };
      const waiters = this.quiesceWaiters.get(subSessionId) ?? new Set();
      waiters.add(waiter);
      this.quiesceWaiters.set(subSessionId, waiters);
      let timer: NodeJS.Timeout | undefined;

      const arm = (delayMs: number): void => {
        timer = setTimeout(() => {
          if (waiter.settled) return;
          // 超时只处理“队列卡死但已无回合”的场景。回合仍在运行（含 transport
          // retry 的停流间隙）时延长等待，绝不把进行中的回合强制结算成终态。
          if (this.hasActiveTurnOrStream(subSessionId)) {
            this.logger.warn(
              `子 Agent 结算等待超时(${timeoutMs}ms)但回合仍在运行，延长等待: ${subSessionId}`,
            );
            arm(timeoutMs);
            return;
          }
          waiter.settled = true;
          waiters.delete(waiter);
          this.logger.warn(
            `子 Agent 结算等待超时(${timeoutMs}ms)，按当前内容强制结算: ${subSessionId}`,
          );
          resolve(true);
        }, Math.max(1, delayMs));
      };
      arm(timeoutMs);

      // 兜底防泄漏：正常 resolve 时清掉超时定时器
      waiter.resolve = (forced?: boolean) => {
        if (timer) clearTimeout(timer);
        resolve(forced === true);
      };
    });
  }

  /** 静默就绪时唤醒挂起的结算（幂等） */
  private releaseQuiesceWaiters(subSessionId: string): void {
    const waiters = this.quiesceWaiters.get(subSessionId);
    if (!waiters?.size) return;
    this.quiesceWaiters.delete(subSessionId);
    for (const waiter of waiters) {
      if (waiter.settled) continue;
      waiter.settled = true;
      waiter.resolve();
    }
  }

  /** 子会话回合正常收尾：复查静默条件，就绪则触发挂起结算 */
  @OnEvent("chat.turn_finished")
  handleSubAgentTurnFinished(event: SubAgentTurnFinishedEvent): void {
    if (event.sessionType !== "sub_agent") return;
    // 先记末轮原因、再判静默：唤醒后 settle 在同一微任务里就会读这张表定裁决，
    // 顺序颠倒会让结算读到上一轮（甚至读不到）的结束原因。
    this.lastTurnReason.set(event.sessionId, event.reason);

    const turnWaiters = this.turnFinishedWaiters.get(event.sessionId);
    if (turnWaiters) {
      this.turnFinishedWaiters.delete(event.sessionId);
      for (const waiter of [...turnWaiters]) waiter(event);
    }

    if (!this.quiesceWaiters.has(event.sessionId)) return;
    if (this.isSubAgentQuiescent(event.sessionId)) {
      this.releaseQuiesceWaiters(event.sessionId);
    }
  }

  /** 子会话队列变化（入队/消费/清空）：复查静默条件 */
  @OnEvent("chat.user_queue_changed")
  handleSubAgentQueueChanged(event: { sessionId?: string }): void {
    const sessionId = event?.sessionId;
    if (!sessionId || !this.quiesceWaiters.has(sessionId)) return;
    if (this.isSubAgentQuiescent(sessionId)) {
      this.releaseQuiesceWaiters(sessionId);
    }
  }

  /**
   * 向子会话投递主代理消息（统一队列入口）
   *
   * 与人类用户输入完全同一条路径：写入子会话自己的会话队列，
   * delivery=inject 表示「工具批次跑完后结束本回合、以新回合一送达」。
   * 与旧实现的区别：不再写 metadata.hidden，因此这条消息是可见的真实回合锚点，
   * 前端据 source.kind='coordinator' 渲染成「主代理补充指令」。
   */
  private async enqueueCoordinatorMessage(
    subSessionId: string,
    parentSessionId: string,
    text: string,
    delivery: DeliveryMode,
  ): Promise<void> {
    if (this.userInputQueue) {
      this.userInputQueue.enqueue({
        sessionId: subSessionId,
        content: text,
        delivery,
        messageSource: {
          kind: "coordinator",
          senderSessionId: parentSessionId,
        },
        messageMetadata: { inputPresentation: "coordinator_steer" },
      });
      // 队列自身会广播 queue_updated；这里补一次消费尝试，
      // 覆盖「子会话已空闲（无活跃流）」的场景（等价于用户发消息）。
      void this.chatRunnerService.drainUserQueue(subSessionId);
      return;
    }

    // 降级路径（无队列注入，如直接 new 的测试）：仍以真实 user 消息开启新回合。
    await this.chatRunnerService.enqueueMessage({
      sessionId: subSessionId,
      blocks: [{ type: "text", text }],
      source: { kind: "coordinator", senderSessionId: parentSessionId },
    });
  }

  /**
  /**
   * 创建子 Agent 并执行
   *
   * 前台模式（默认）：阻塞直到子 Agent 执行完毕并返回完整结果
   * 后台模式：立即返回 SubAgentResult（status=running + jobId），结果经 Job 通知交付
   *
   * 生命周期唯一：一次运行结束即记下结束时间（保留供回放；前台=结果返回时；
   * 后台=结果被消费时）。继续交互走 job_send，无需 AI 管理生命周期。
   */
  async spawn(
    params: {
      parentContext: ISessionContext;
      name: string;
      task: string;
      agentId?: string;
      /** 派生这次子代理的工具调用 id：据此发布 subagent_link 流事件（可选，非工具路径不传） */
      toolCallId?: string;
    },
    mode: "foreground" | "background" = "foreground",
    abortSignal?: AbortSignal,
  ): Promise<SubAgentResult> {
    const { parentContext } = params;
    const parentSessionId = parentContext.sessionId;
    // 豆豆固定只能派生 generic 通用子代理，避免借命名智能体绕过固定工具/技能边界。
    if (
      parentContext.agentId === ASSISTANT_AGENT_ID &&
      params.agentId &&
      params.agentId !== "generic"
    ) {
      throw new Error(
        `Agent "${params.agentId}" is not allowed for the personal assistant; only the generic sub-agent is available.`,
      );
    }

    // 从父会话上下文提取已合并的工具配置
    // PersistentSessionContext.mergeSettings() 已自动处理
    // sessionSettings.xxx ?? agentSettings.xxx 回退
    const inheritedPlugins = parentContext.getSettings("plugins");
    const inheritedSkillsConfig = parentContext.getSettings("skills");

    // 智能体驱动的子 Agent 创建
    let finalModelId: string | null = parentContext.getModelConfig().id;
    let finalAgentId: string | null = null;
    let finalAvatarUrl: string | undefined;

    // 配置继承策略委托给 PersistentSessionContext.mergeSettings()，
    // 它自动处理 sessionSettings.xxx ?? agentSettings.xxx 回退。
    //
    // 有智能体时: 智能体设定自动生效，spawn 只需设 agentId，不设重复值
    // 无智能体时: 显式设置父会话的继承值作为 sessionSettings
    const settings: Record<string, any> = {};

    // 思考强度：无论是否有智能体，都从父会话继承
    settings.thinkingEffort = parentContext.getSettings("thinkingEffort");
    // 安全模式：从父会话继承，防止子代理权限逃逸（如 workspace-write → danger-full-access）。
    // 计划模式刻意不下沉给子代理：计划阶段靠委派子代理做调研，而子代理不能再派子代理，
    // 继承计划门会让它困在一个自己无法完成的流程里。计划模式下的只读要求由主代理写进
    // 任务描述（subagent_spawn 描述 / # Sub-Agents 2b / 计划模式提醒三处同此口径）。
    settings.sandboxMode = normalizeSandboxMode(parentContext.getSandboxMode());
    // 附加连接配置：从父会话继承（如 ssh-connection 远程连接），使子代理可复用主代理绑定的连接
    settings.attachments = parentContext.getSettings("attachments") ?? {};

    if (params.agentId && params.agentId !== "generic") {
      // ── 智能体模式（定义来自 agents/<id>/AGENT.md） ──
      const agent = await this.agentStore.findById(params.agentId);
      if (!agent) {
        throw new Error(
          `Agent "${params.agentId}" does not exist. Please check if the ID is correct or if the agent has been deleted.`,
        );
      }
      finalModelId = agent.modelId || parentContext.getModelConfig().id;
      finalAgentId = params.agentId;
      finalAvatarUrl = agent.avatarUrl || undefined;
      this.logger.log(
        `子 Agent 将继承智能体设定: ${agent.name} (${params.agentId})`,
      );
    } else {
      // ── 通用子 Agent ──
      // 继承父会话的 agentId，使 visibleTo 专属技能/工具包对通用子代理可见；
      // 同时保留 SUB_AGENT_DEFAULT_PROMPT，不把子代理变成父智能体人格。
      finalAgentId = parentContext.agentId ?? null;
      // 模型优先级与指定智能体子代理一致：主代理（智能体）配置的默认模型
      // → 父会话当前模型（父会话临时切换模型时仍以智能体默认模型为准）
      finalModelId = await this.resolveParentAgentModelId(parentContext);
      settings.systemPrompt = SUB_AGENT_DEFAULT_PROMPT;
      settings.plugins = inheritedPlugins;
      settings.skills = inheritedSkillsConfig;
    }

    return this.createSubSessionAndRun(
      parentContext,
      params,
      mode,
      abortSignal,
      settings,
      finalModelId,
      finalAgentId,
      finalAvatarUrl,
    );
  }

  /**
   * 子代理创建事件的 session 视图：补 agent 名称/头像。
   *
   * 通用子代理继承父 agentId 后，agentId 本身已足以让前端按可见性加载专属能力，
   * 但前端回合头需要 agent.name 才能显示角色名；原始 SessionRow 没有这个字段。
   */
  private async buildSubAgentEventSession(subSession: any): Promise<any> {
    let agent: any = null;
    if (subSession.agentId) {
      try {
        agent = await this.agentStore.findById(subSession.agentId);
      } catch {
        agent = null;
      }
    }
    const absolute = (value: string | null | undefined): string | null => {
      if (!value) return null;
      return this.urlService
        ? this.urlService.toResourceAbsoluteUrl(value)
        : value;
    };
    return {
      ...subSession,
      avatarUrl: absolute(subSession.avatarUrl),
      agent: agent
        ? {
            id: agent.id,
            name: agent.name,
            avatarUrl: absolute(agent.avatarUrl),
          }
        : null,
    };
  }

  /**
   * 通用子代理的模型解析：主代理（父会话绑定的智能体）配置的默认模型
   * → 父会话当前模型。
   *
   * 与指定智能体子代理的 `agent.modelId || 父会话模型` 保持同一优先级语义：
   * 通用子代理无独立智能体配置，沿用主代理的智能体默认模型。
   */
  private async resolveParentAgentModelId(
    parentContext: ISessionContext,
  ): Promise<string> {
    const parentSessionModelId = parentContext.getModelConfig().id;
    const parentAgentId = parentContext.agentId;
    if (!parentAgentId) return parentSessionModelId;
    try {
      const agent = await this.agentStore.findById(parentAgentId);
      return agent?.modelId || parentSessionModelId;
    } catch (error) {
      this.logger.warn(
        `读取主代理智能体模型失败，回退父会话模型: ${parentAgentId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return parentSessionModelId;
    }
  }

  /**
   * 创建子会话记录、广播事件并启动执行
   * 抽离为私有方法，供普通智能体和轻量 Agent 共用
   */
  private async createSubSessionAndRun(
    parentContext: ISessionContext,
    params: {
      name: string;
      task: string;
      agentId?: string;
      toolCallId?: string;
    },
    mode: "foreground" | "background",
    abortSignal: AbortSignal | undefined,
    settings: Record<string, any>,
    modelId: string | null,
    agentId: string | null,
    avatarUrl: string | undefined,
  ): Promise<SubAgentResult> {
    const parentSessionId = parentContext.sessionId;

    // 父会话正在删除：不再创建子会话，否则级联删除枚举之后新建的 child
    // 会变成孤儿（父行已删、子行还在写）。chatRunner 的封闭状态与
    // SessionService.deleteSession 是同一份（SessionStreamManager）。
    if (this.chatRunnerService.isSessionClosing?.(parentSessionId)) {
      throw new Error(
        "Parent session is being deleted; refusing to create a sub-agent session.",
      );
    }

    const subSession = await this.sessionStore.create({
      parentId: parentSessionId,
      title: params.name,
      agentId,
      modelId,
      settings,
      sessionType: "sub_agent",
      workspacePath: parentContext.workspacePath,
      avatarUrl: avatarUrl || null,
    });

    this.logger.log(
      `子 Agent 会话创建成功: ${subSession.id}, 父会话: ${parentSessionId}, 模式: ${mode}`,
    );

    const eventSession = await this.buildSubAgentEventSession(subSession);
    this.eventBus.emit("subagent.created", {
      sessionId: parentSessionId,
      timestamp: new Date().toISOString(),
      payload: {
        subSessionId: subSession.id,
        name: params.name,
        mode,
        session: eventSession,
      },
    });

    // 工具调用 ↔ 子会话的关联键：**先落库，再发流帧**。
    // 1) 落库（sub_agent/link）：前端切会话/刷新时按事件页重建"会话级索引"，这是唯一
    //    能被重算的来源；只走流帧的话，任何一次整树重建都会把它永久抹掉。
    //    顺序必须先于 publish——流帧的 logSeq 取"发布时刻的日志尾"，先落库才能覆盖自身。
    // 2) 流帧（subagent_link）：给正在看这个会话的客户端**立即**提供入口。
    // 两段都 fail-soft：spawn 是启动路径，审计/广播失败不能拖垮子代理。
    if (params.toolCallId) {
      try {
        await parentContext.appendSubAgentLink?.({
          toolCallId: params.toolCallId,
          subSessionId: subSession.id,
          name: params.name,
        });
      } catch (error) {
        this.logger.warn(
          `子 Agent 关联落库失败（不影响启动）: ${subSession.id}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      try {
        await parentContext.publishStream({
          type: "subagent_link",
          toolCallId: params.toolCallId,
          subSessionId: subSession.id,
          name: params.name,
        });
      } catch (error) {
        this.logger.warn(
          `subagent_link 流帧发布失败: ${subSession.id}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    this.getOrCreateState(parentSessionId);

    return this.executeSubAgentStream(
      subSession.id,
      params.task,
      parentSessionId,
      mode,
      abortSignal,
    );
  }

  /**
   * 向已存在的子 Agent 发送消息继续交互
   *
   * 1. 验证子会话存在且属于该父会话
   * 2. 检查子 Agent 是否正在运行，若运行中则报错
   * 3. 复用 executeSubAgentStream 启动流式执行
   *
   * 会话没有「冻结」态：上一次运行结束与本次能否继续无关，
   * closedAt 只是「最近一次运行结束时间」的展示时间戳，直接开新回合即可。
   */
  async sendMessage(
    params: {
      parentSessionId: string;
      sessionId: string;
      message: string;
    },
    mode: "foreground" | "background" = "foreground",
    abortSignal?: AbortSignal,
    options?: { stopGeneration?: number },
  ): Promise<SubAgentResult> {
    // 1. 验证子会话存在且属于该父会话
    await this.assertSubSessionOwnership(
      params.parentSessionId,
      params.sessionId,
    );

    // 2. 检查子 Agent 是否正在运行
    if (this.isSubAgentRunning(params.sessionId)) {
      throw new Error(
        "Sub-agent is currently running. Please wait for it to complete before sending a message.",
      );
    }

    this.logger.log(
      `向子 Agent 发送消息: ${params.sessionId}, 父会话: ${params.parentSessionId}, 模式: ${mode}`,
    );

    // 3. 复用执行逻辑
    return this.executeSubAgentStream(
      params.sessionId,
      params.message,
      params.parentSessionId,
      mode,
      abortSignal,
      options?.stopGeneration,
    );
  }

  /** 校验子会话存在且属于该父会话（sendMessage / deliver 共用），返回子会话记录 */
  private async assertSubSessionOwnership(
    parentSessionId: string,
    sessionId: string,
  ) {
    const subSession = await this.sessionStore.get(sessionId);
    if (!subSession) {
      throw new Error("Sub-agent session does not exist.");
    }
    if (subSession.parentId !== parentSessionId) {
      throw new Error("Sub-agent does not belong to this parent session.");
    }
    return subSession;
  }

  /**
   * 向子 Agent 投递消息（与人类用户走同一条会话队列）
   *
   * - 运行中：写入子会话队列，delivery=inject → 当前回合跑到「工具批次结束、
   *   该发下一次请求」的边界时结束本回合，随后以**新回合**送达（可见、可回放）
   * - 收尾窗口（run 已排空、settle/stop 未完成）：等 finish barrier 后按空闲处理
   * - 空闲：直接开新回合（started，阻塞至完成）
   */
  async deliver(params: {
    parentSessionId: string;
    sessionId: string;
    message: string;
    /** 投递时机；子代理默认 inject（工具边界接管） */
    delivery?: DeliveryMode;
    /** work_send 的调用方中止信号：已中止则不再投递/起新回合 */
    signal?: AbortSignal;
  }): Promise<SubAgentDeliveryReceipt> {
    if (params.signal?.aborted) {
      throw createAbortError("sub-agent deliver aborted");
    }
    const stopGeneration = this.currentStopGeneration(params.sessionId);
    await this.assertSubSessionOwnership(params.parentSessionId, params.sessionId);
    if (params.signal?.aborted) {
      throw createAbortError("sub-agent deliver aborted");
    }
    if (this.currentStopGeneration(params.sessionId) !== stopGeneration) {
      throw new Error("Sub-agent run is stopping; message was not delivered.");
    }
    const delivery = params.delivery ?? "inject";

    const lifecycle = this.lifecycles.get(params.sessionId);
    if (lifecycle?.settling) {
      if (
        lifecycle.stopped ||
        this.currentStopGeneration(params.sessionId) !== stopGeneration
      ) {
        throw new Error(
          "Sub-agent run is stopping; message was not delivered.",
        );
      }
      // settle 已封口：旧 run 的结果正在写入终态，此时入旧队列会让新回合
      // 与 settle 并发（提前通知/未托管回合）。等 done 后重新 deliver，
      // 空闲路径会注册新的 Work run。
      this.deferDelivery({
        parentSessionId: params.parentSessionId,
        sessionId: params.sessionId,
        message: params.message,
        delivery,
        signal: params.signal,
        stopGeneration,
      });
      return {
        subSessionId: params.sessionId,
        delivery: "queued",
        detail:
          "current run is settling; message will start a new run after it finishes",
      };
    }

    if (lifecycle?.finishing) {
      if (
        lifecycle.stopped ||
        this.currentStopGeneration(params.sessionId) !== stopGeneration
      ) {
        throw new Error(
          "Sub-agent run is stopping; message was not delivered.",
        );
      }
      // finishing 窗口的消息必须立刻进入子会话队列：静默门才能看到它们，
      // 当前 run 会一直保持 running，直到这些补充回合全部处理完。
      await this.enqueueCoordinatorMessage(
        params.sessionId,
        params.parentSessionId,
        params.message,
        delivery,
      );
      return {
        subSessionId: params.sessionId,
        delivery: "queued",
        pending: this.userInputQueue?.getCount(params.sessionId) ?? 1,
        detail: "queued for the current run's next turn",
      };
    }

    const trackedRunning =
      this.states.get(params.parentSessionId)?.running.has(params.sessionId) ===
      true;
    if (trackedRunning) {
      await this.enqueueCoordinatorMessage(
        params.sessionId,
        params.parentSessionId,
        params.message,
        delivery,
      );
      this.logger.log(
        `子 Agent 运行中，消息已入会话队列: ${params.sessionId}, delivery=${delivery}`,
      );
      return {
        subSessionId: params.sessionId,
        delivery: "queued",
        pending: this.userInputQueue?.getCount(params.sessionId) ?? 1,
      };
    }

    // 非 manager 跟踪但确有活跃流（用户直接在子会话交互中）：同样入队列
    if (this.chatRunnerService.hasActiveStream(params.sessionId)) {
      await this.enqueueCoordinatorMessage(
        params.sessionId,
        params.parentSessionId,
        params.message,
        delivery,
      );
      this.logger.log(
        `子 Agent 非跟踪运行中，消息入会话队列: ${params.sessionId}`,
      );
      return { subSessionId: params.sessionId, delivery: "queued" };
    }

    // 空闲路径也要先占位：startStream 的忙碌检查与 manager 状态登记之间存在异步窗口。
    // 该占位只覆盖启动阶段，成功后由 executeSubAgentStream 建立 lifecycle。
    if (this.startingRuns.has(params.sessionId)) {
      throw new Error(
        "Sub-agent is starting a new turn. Please wait before sending another message.",
      );
    }
    this.startingRuns.add(params.sessionId);
    try {
      // accept-only：后台起新回合并立即返回；回合结果通过 work.settled 通知 /
      // work_read 交付，不在本次工具调用里等待。
      const result = await this.sendMessage(
        {
          parentSessionId: params.parentSessionId,
          sessionId: params.sessionId,
          message: params.message,
        },
        "background",
        undefined,
        { stopGeneration },
      );
      return {
        subSessionId: params.sessionId,
        delivery: "started",
        result,
        detail:
          "new turn accepted; the reply will arrive in the completion notice (use work_read to read it)",
      };
    } finally {
      this.startingRuns.delete(params.sessionId);
    }
  }

  private currentStopGeneration(sessionId: string): number {
    return this.stopGenerations.get(sessionId) ?? 0;
  }

  private bumpStopGeneration(sessionId: string): number {
    const next = this.currentStopGeneration(sessionId) + 1;
    this.stopGenerations.set(sessionId, next);
    return next;
  }

  /** settle 封口期间暂存投递；旧 run done 后顺序重新 deliver（新 run）。 */
  private deferDelivery(request: DeferredSubAgentDelivery): void {
    const sessionId = request.sessionId;
    const list = this.deferredDeliveries.get(sessionId) ?? [];
    list.push(request);
    this.deferredDeliveries.set(sessionId, list);

    if (this.deferredFlushScheduled.has(sessionId)) return;
    this.deferredFlushScheduled.add(sessionId);
    const flushToken = (this.deferredFlushTokens.get(sessionId) ?? 0) + 1;
    this.deferredFlushTokens.set(sessionId, flushToken);

    const lifecycle = this.lifecycles.get(sessionId);
    const wait = lifecycle?.done ?? Promise.resolve();
    void wait
      .then(() => this.flushDeferredDeliveries(sessionId, flushToken))
      .catch((error) =>
        this.logger.warn(
          `子 Agent 延迟投递 flush 失败: ${sessionId}: ${String(error)}`,
        ),
      );
  }

  /** lifecycle.done 后按顺序重新 deliver；第一条空闲投递会注册新的 Work run。 */
  private async flushDeferredDeliveries(
    sessionId: string,
    flushToken: number,
  ): Promise<void> {
    if (this.deferredFlushTokens.get(sessionId) !== flushToken) {
      // stop 之后旧 flush 迟到：不得接管新调度。
      return;
    }
    this.deferredFlushScheduled.delete(sessionId);
    this.deferredFlushTokens.delete(sessionId);
    const list = this.deferredDeliveries.get(sessionId);
    if (!list?.length) return;
    this.deferredDeliveries.delete(sessionId);

    // 让 WorkRegistry 的 done.then(settleRecord) 先跑完；否则旧 run 仍 running，
    // 首条 idle 投递会被 registerSubAgentJob 的 running 短路复用旧记录。
    await Promise.resolve();

    const currentGeneration = this.currentStopGeneration(sessionId);
    for (const request of list) {
      if (request.signal?.aborted) continue;
      if (request.stopGeneration !== currentGeneration) {
        this.logger.warn(
          `子 Agent 延迟投递已失效（stop 代际变化）: ${sessionId}`,
        );
        continue;
      }
      const lifecycle = this.lifecycles.get(sessionId);
      if (lifecycle?.stopped) continue;
      try {
        await this.deliver(request);
      } catch (error) {
        this.logger.warn(
          `子 Agent 延迟投递失败: ${sessionId}: ${String(error)}`,
        );
      }
    }
  }

  /** stop/清理：丢弃 deferred 并让旧 flush 失效。 */
  private discardDeferredDeliveries(sessionId: string): void {
    this.deferredDeliveries.delete(sessionId);
    this.deferredFlushScheduled.delete(sessionId);
    this.deferredFlushTokens.delete(sessionId);
  }

  /**
   * settle 最终复核发现新活动（retry）时，把封口期间暂存的消息放回当前 run
   * 的队列——当前 run 还没终态，应继续覆盖这些补充回合。
   */
  private flushDeferredIntoCurrentRun(sessionId: string): void {
    const list = this.deferredDeliveries.get(sessionId);
    if (!list?.length) return;
    this.deferredDeliveries.delete(sessionId);
    for (const request of list) {
      if (request.signal?.aborted) continue;
      void this.enqueueCoordinatorMessage(
        request.sessionId,
        request.parentSessionId,
        request.message,
        request.delivery,
      ).catch((error) =>
        this.logger.warn(
          `子 Agent 重试前回填投递失败: ${sessionId}: ${String(error)}`,
        ),
      );
    }
  }

  /**
   * 为 Workflow 编排引擎创建并执行子代理
   *
   * 与 spawn() 的差异：
   * - 不走 states Map / completer / 信箱：workflow 引擎自己就是等待者，
   *   结果直接经返回的 Promise 交付，绝不投递 <system_reminder> 唤醒父循环
   * - 跳过每父会话 10 个上限（并发由 workflow 引擎的槽位控制）
   * - 本轮结束即记录运行结束（只写 closedAt 时间戳、不删除，执行过程仍可回放）
   * - settings.workflow 记录来源（runId/label/phase），照常广播 subagent.created
   */
  async spawnForWorkflow(
    params: {
      parentContext: ISessionContext;
      name: string;
      task: string;
      agentId?: string;
      workflow: { runId: string; label?: string; phase?: string | null };
      onCreated?: (subSessionId: string) => void;
    },
    abortSignal?: AbortSignal,
  ): Promise<SubAgentResult> {
    const { parentContext } = params;
    const parentSessionId = parentContext.sessionId;
    if (
      parentContext.agentId === ASSISTANT_AGENT_ID &&
      params.agentId &&
      params.agentId !== "generic"
    ) {
      throw new Error(
        `Agent "${params.agentId}" is not allowed for the personal assistant; only the generic sub-agent is available.`,
      );
    }

    // 继承策略与 spawn() 一致（PersistentSessionContext.mergeSettings 语义）
    const settings: Record<string, any> = {
      thinkingEffort: parentContext.getSettings("thinkingEffort"),
      // 安全模式：从父会话继承，防止子代理权限逃逸（如 workspace-write → danger-full-access）
      sandboxMode: normalizeSandboxMode(parentContext.getSandboxMode()),
      attachments: parentContext.getSettings("attachments") ?? {},
      workflow: {
        runId: params.workflow.runId,
        ...(params.workflow.label ? { label: params.workflow.label } : {}),
        ...(params.workflow.phase ? { phase: params.workflow.phase } : {}),
      },
    };

    let finalModelId: string | null = parentContext.getModelConfig().id;
    let finalAgentId: string | null = null;
    let finalAvatarUrl: string | undefined;

    if (params.agentId && params.agentId !== "generic") {
      const agent = await this.agentStore.findById(params.agentId);
      if (!agent) {
        throw new Error(
          `Agent "${params.agentId}" does not exist. Please check if the ID is correct or if the agent has been deleted.`,
        );
      }
      finalModelId = agent.modelId || parentContext.getModelConfig().id;
      finalAgentId = params.agentId;
      finalAvatarUrl = agent.avatarUrl || undefined;
    } else {
      // 通用子代理：继承父 agentId（visibleTo 能力），但保留通用子代理 prompt。
      finalAgentId = parentContext.agentId ?? null;
      finalModelId = await this.resolveParentAgentModelId(parentContext);
      settings.systemPrompt = SUB_AGENT_DEFAULT_PROMPT;
      settings.plugins = parentContext.getSettings("plugins");
      settings.skills = parentContext.getSettings("skills");
    }

    const subSession = await this.sessionStore.create({
      parentId: parentSessionId,
      title: params.name,
      agentId: finalAgentId,
      modelId: finalModelId,
      settings,
      sessionType: "sub_agent",
      workspacePath: parentContext.workspacePath,
      avatarUrl: finalAvatarUrl || null,
    });

    this.logger.log(
      `Workflow 子代理会话创建: ${subSession.id}, run: ${params.workflow.runId}, 父会话: ${parentSessionId}`,
    );

    const eventSession = await this.buildSubAgentEventSession(subSession);
    this.eventBus.emit("subagent.created", {
      sessionId: parentSessionId,
      timestamp: new Date().toISOString(),
      payload: {
        subSessionId: subSession.id,
        name: params.name,
        mode: "foreground",
        session: eventSession,
      },
    });

    params.onCreated?.(subSession.id);

    // 直接等待流执行结果：不走 settle/信箱（workflow 引擎是唯一等待者）；
    // abortSignal 中止时 runSubAgentStream 内部联动 cancelStream 并以 aborted 结算
    const finished = await this.runSubAgentStream(
      subSession.id,
      params.task,
      parentSessionId,
      abortSignal,
    );
    // 与 spawn 路径同口径：workflow 成员同样是「首轮快照 + 可能的后续轮次」
    const result = this.resolveFinalVerdict(subSession.id, finished);

    // 本轮结束即记录运行结束（只写时间戳，不删除，仍可回放）。
    // 本路径绕过 executeSubAgentStream 与 settle，是唯一没有收尾调用点的分支，
    // 必须在此显式记录，否则该子会话的结束时间永不落库。
    await this.markRunEnded(subSession.id, parentSessionId, result);

    return result;
  }

  /**
   * 执行子 Agent 流式执行（前台/后台模式）
   *
   * 统一架构（参考 shell execute）：
   * - 始终 fire-and-forget 启动 runSubAgentStream
   * - 前台模式：Promise.race 等待结果（20min 超时），完成直接返回，超时转后台
   * - 后台模式：不等待，pending 完成后入队通知
   * - 一次运行结束即记下结束时间（前台=结果返回时；后台=信箱消费时）
   */
  private async executeSubAgentStream(
    subSessionId: string,
    content: string,
    parentSessionId: string,
    mode: "foreground" | "background",
    abortSignal?: AbortSignal,
    expectedStopGeneration?: number,
  ): Promise<SubAgentResult> {
    const state = this.getOrCreateState(parentSessionId);
    state.running.add(subSessionId);

    // 收尾屏障：deliver 借此识别「run 已排空 inbox、结算/收尾未完成」窗口
    const lifecycle = this.createLifecycle(subSessionId);

    if (
      expectedStopGeneration !== undefined &&
      this.currentStopGeneration(subSessionId) !== expectedStopGeneration
    ) {
      lifecycle.stopped = true;
      state.running.delete(subSessionId);
      this.releaseLifecycle(subSessionId, lifecycle);
      throw new Error("Sub-agent run was stopped before it started.");
    }

    const pending = this.runSubAgentRounds(
      subSessionId,
      content,
      parentSessionId,
      mode === "foreground" ? abortSignal : undefined,
      lifecycle,
    );

    // 后台作业结算：done 必须在 settle（completed 入队/收尾记录）之后 resolve，
    // 否则 notifier 可能早于状态登记投递，wait/stop 的清理会与投递竞争。
    let resolveJobDone: ((outcome: WorkOutcome) => void) | undefined;
    const jobDone = new Promise<WorkOutcome>((resolve) => {
      resolveJobDone = resolve;
    });

    // 后台完成后的统一处理（入队通知主 Agent）
    const onSettled = () => {
      void pending.then(
        async (result) => {
          try {
            // 结算静默门：子会话队列里还有接续投递（inject 消息将驱动新回合）时，
            // 等「队列排空 + 流空闲」再结算。结算期间若又有活动（settle 复核 retry），
            // 重新等待，不能把仍在跑的补充回合漏在终态之后。
            while (!lifecycle.stopped) {
              const forced = await this.waitForSubAgentQuiesce(subSessionId);
              const outcome = await this.settle(
                subSessionId,
                result,
                parentSessionId,
                lifecycle,
                forced,
              );
              if (outcome !== "retry") break;
            }
          } catch (error) {
            this.logger.error(`子 Agent 结算失败: ${subSessionId}`, error);
          } finally {
            resolveJobDone?.(toWorkOutcome(result));
            this.releaseLifecycle(subSessionId, lifecycle);
          }
        },
        async (error) => {
          // 基建故障（startStream 失败）也编码为一条 error 结果，走同一结算通道
          const errorMsg = error instanceof Error ? error.message : String(error);
          const errorResult: SubAgentResult = {
            subSessionId,
            status: "error",
            stopReason: "error",
            content: "",
            error: errorMsg,
          };
          try {
            while (!lifecycle.stopped) {
              const forced = await this.waitForSubAgentQuiesce(subSessionId);
              const outcome = await this.settle(
                subSessionId,
                errorResult,
                parentSessionId,
                lifecycle,
                forced,
              );
              if (outcome !== "retry") break;
            }
          } catch (settleError) {
            this.logger.error(`子 Agent 结算失败: ${subSessionId}`, settleError);
          } finally {
            resolveJobDone?.(toWorkOutcome(errorResult));
            this.releaseLifecycle(subSessionId, lifecycle);
          }
        },
      );
    };

    if (mode === "background") {
      const name = await this.getSubAgentName(subSessionId);
      // 注册失败（配额满等）直接抛错：子 Agent 不注册 job 就不让跑，
      // 否则配额被回退路径架空，且模型管不到这个进程。
      // 此时流已启动（pending 先行），必须同步回收 running/inbox/lifecycle 并取消流，
      // 否则 registerSubAgentJob 抛错会让这个 run 永久泄漏。
      let jobId: WorkAddress | undefined;
      try {
        jobId = this.registerSubAgentJob(
          subSessionId,
          parentSessionId,
          name,
          jobDone,
        );
      } catch (error) {
        state.running.delete(subSessionId);
        this.cleanupParentStateIfEmpty(parentSessionId);
        this.clearInbox(subSessionId, "job 注册失败");
        this.releaseLifecycle(subSessionId, lifecycle);
        this.chatRunnerService.cancelStream(subSessionId);
        throw error;
      }
      // 先登记 job 再接 pending：避免 pending 先结算、wait 先取走结果时产生 job 重复通知。
      onSettled();
      return { subSessionId, status: "running", content: "", jobId };
    }

    // 前台模式：等待结果，超时 20 分钟转后台
    const FOREGROUND_TIMEOUT_MS = 20 * 60 * 1000;
    let settled = false;
    let timeoutHandle: NodeJS.Timeout | undefined;

    const timeoutPromise = new Promise<"timeout">((resolve) => {
      timeoutHandle = setTimeout(() => {
        if (!settled) resolve("timeout");
      }, FOREGROUND_TIMEOUT_MS);
    });

    try {
      const raceResult = await Promise.race([
        pending.then(
          (r) => ({ kind: "completed" as const, result: r }),
          (e) => ({
            kind: "error" as const,
            error: e instanceof Error ? e.message : String(e),
          }),
        ),
        timeoutPromise.then(() => ({ kind: "timeout" as const })),
      ]);

      settled = true;

      if (raceResult.kind === "completed") {
        // 前台完成（含 abort 导致的 resolve）：直接返回结果
        // abort 时 runSubAgentStream 的监听器已 cancelStream + resolve error result
        state.running.delete(subSessionId);
        this.cleanupParentStateIfEmpty(parentSessionId);
        // 与 settle 同口径裁决（前台通常只有一轮，此处多为等值通过）
        const verdict = this.resolveFinalVerdict(subSessionId, raceResult.result);
        // 工具行的终态由通用 tool_call_result 事件负责（executeTool 返回即结算）；
        // 子代理这里只维护会话级生命周期，不再向前端发专用状态事件。
        // 结果已作为工具结果交付，记录本次运行结束（fire-and-forget，失败仅告警）。
        // 记录完成后才释放收尾屏障：deliver 不会在收尾与开新回合之间夹入脏状态。
        void this.markRunEnded(
          subSessionId,
          parentSessionId,
          verdict,
        ).finally(() => this.releaseLifecycle(subSessionId, lifecycle));
        return verdict;
      }

      if (raceResult.kind === "error") {
        // startStream 本身失败（如会话不存在）
        state.running.delete(subSessionId);
        this.cleanupParentStateIfEmpty(parentSessionId);
        const errorResult: SubAgentResult = {
          subSessionId,
          status: "error",
          stopReason: "error",
          content: "",
          error: raceResult.error,
          finishReason: "error",
        };
        void this.markRunEnded(
          subSessionId,
          parentSessionId,
          errorResult,
        ).finally(() => this.releaseLifecycle(subSessionId, lifecycle));
        return errorResult;
      }

      // 超时：转后台，pending 完成后入队
      const name = await this.getSubAgentName(subSessionId);
      // 注册失败（配额满等）直接抛错——此时子 Agent 已跑了一轮，结果会随错误返回，
      // 不再产生模型管不到的无 job 后台会话。已跑的轮次挂无 job 结算（信箱回退），
      // 防止 state.running/lifecycle 泄漏。
      try {
        const jobId = this.registerSubAgentJob(
          subSessionId,
          parentSessionId,
          name,
          jobDone,
        );
        // 先登记 job 再接 pending，避免 wait 先取走结果时 job 仍发完成通知。
        onSettled();
        return {
          subSessionId,
          status: "running",
          content: "",
          jobId,
          error: `Sub-agent exceeded ${FOREGROUND_TIMEOUT_MS / 60_000}-minute foreground timeout and was moved to background.`,
        };
      } catch (error) {
        onSettled();
        throw error;
      }
    } finally {
      // 清理定时器
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  }

  private getOrCreateState(parentSessionId: string): ParentSessionState {
    let state = this.states.get(parentSessionId);
    if (!state) {
      state = { running: new Set(), completed: [], completers: [] };
      this.states.set(parentSessionId, state);
    }
    return state;
  }

  /**
   * 父会话状态为空（无运行中 / 无已完成 / 无等待者）时移除，防止 Map 泄漏
   */
  private cleanupParentStateIfEmpty(parentSessionId: string): void {
    const state = this.states.get(parentSessionId);
    if (
      state &&
      state.completed.length === 0 &&
      state.completers.length === 0 &&
      state.running.size === 0
    ) {
      this.states.delete(parentSessionId);
    }
  }

  /** 为一次 run 建收尾屏障（executeSubAgentStream 专属） */
  private createLifecycle(subSessionId: string): SubAgentRunLifecycle {
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const lifecycle: SubAgentRunLifecycle = {
      finishing: false,
      stopped: false,
      done,
      resolveDone,
    };
    this.lifecycles.set(subSessionId, lifecycle);
    return lifecycle;
  }

  /** run 的结算/收尾记录全部完成后释放对应屏障（幂等，不释放后续新 run） */
  private releaseLifecycle(
    subSessionId: string,
    expected?: SubAgentRunLifecycle,
  ): void {
    const lifecycle = this.lifecycles.get(subSessionId);
    if (!lifecycle || (expected && lifecycle !== expected)) return;
    this.lifecycles.delete(subSessionId);
    // 本次 run 的回合表随之释放（未释放新 run 的条目，语义与屏障一致）
    this.lastTurnReason.delete(subSessionId);
    lifecycle.resolveDone();
  }

  /**
   * 丢弃指定子会话的待投递消息（stop/kill/注册失败等终态路径），返回丢弃条数。
   *
   * 补充消息现在存放在子会话的通用队列里，因此这里清的是该队列；
   * 没有注入队列（测试/嵌入）时无操作。
   */
  private clearInbox(subSessionId: string, reason: string): number {
    if (!this.userInputQueue) return 0;
    const count = this.userInputQueue.getCount(subSessionId);
    if (count === 0) return 0;
    this.userInputQueue.clearSession(subSessionId);
    this.logger.warn(
      `子 Agent 待投递消息被丢弃(${reason}): ${subSessionId}, 共 ${count} 条`,
    );
    return count;
  }

  /**
   * 运行子 Agent 的本次执行
   *
   * 补充消息不再由本方法续轮：它们进入子会话的通用队列，由
   * ChatRunner 的队列消费开启新回合（与人类用户输入同一条路径）。
   * 本方法只负责首轮执行 + 结果推导；Job 结算时机由 settle 决定。
   */
  private async runSubAgentRounds(
    subSessionId: string,
    firstContent: string,
    parentSessionId: string,
    abortSignal: AbortSignal | undefined,
    lifecycle: SubAgentRunLifecycle,
  ): Promise<SubAgentResult> {
    const result = await this.runSubAgentStream(
      subSessionId,
      firstContent,
      parentSessionId,
      abortSignal,
      lifecycle,
    );
    // 与 deliver 的同步检查互斥：置位必须在同一同步段内（无 await 间隔）
    lifecycle.finishing = true;
    return result;
  }

  /**
   * 记录「本次运行结束」（唯一生命周期收尾动作）
   *
   * fire-and-forget：清理失败仅记录日志，不吞没已交付的业务结果。
   * result 用于向 subagent.run_ended 事件携带结束原因与结果摘要。
   *
   * 关键语义：这不是「关闭会话」，会话没有关闭态。写 closedAt 只是记下
   * 「最近一次运行结束时间」供展示；继续交互（job_send）不受它影响。
   */
  private markRunEnded(
    subSessionId: string,
    parentSessionId: string,
    result?: SubAgentResult,
  ): Promise<void> {
    return this.recordRunEnd(subSessionId, parentSessionId, {
      stopReason: result
        ? result.stopReason ??
          (result.status === "error" ? "error" : "completed")
        : undefined,
      content: result?.content,
    }).catch((err) => {
      this.logger.error(
        `子 Agent 运行结束记录失败: ${subSessionId}`,
        err instanceof Error ? err.stack : err,
      );
    });
  }

  /**
   * 写入「最近一次运行结束」时间戳并广播 subagent.run_ended。
   *
   * closedAt 非空 => 该子会话上一次运行已结束（仅供展示/回放判断）。
   * 它不表示会话被销毁，也不阻止后续 sendMessage/job_send 开新回合；
   * 生命周期判定一律看活跃流，不看本字段。
   */
  private async recordRunEnd(
    subSessionId: string,
    parentSessionId: string,
    extra?: { stopReason?: string; content?: string },
  ): Promise<void> {
    const closedAt = new Date().toISOString();
    await this.sessionStore.update(subSessionId, {
      closedAt,
      closeReason: extra?.stopReason ?? null,
    });

    this.eventBus.emit("subagent.run_ended", {
      sessionId: parentSessionId,
      timestamp: closedAt,
      payload: {
        subSessionId,
        closedAt,
        ...(extra?.stopReason ? { stopReason: extra.stopReason } : {}),
        ...(extra?.content
          ? { content: safeTruncate(extra.content, 200) }
          : {}),
      },
    });

    this.logger.log(`子 Agent 运行结束: ${subSessionId}`);
  }

  /**
   * 判断子 Agent 是否正在运行
   *
   * 以 SessionStreamManager 中的活跃流状态为真实来源，
   * 支持感知所有方式启动的子 Agent（spawn 或用户直接交互）。
   */
  private isSubAgentRunning(subSessionId: string): boolean {
    return this.chatRunnerService.hasActiveStream(subSessionId);
  }

  /**
   * 从数据库获取子 Agent 名称
   */
  private async getSubAgentName(subSessionId: string): Promise<string> {
    const session = await this.sessionStore.get(subSessionId);
    return session?.title || "Unknown Sub-Agent";
  }

  /**
   * wait 取走 completed 后的单通道交付：
   * - 无 jobId：旧路径，直接补记录；
   * - 通知通道已持有正文：返回状态条目，不 markObserved，让通知交付；
   * - wait 赢得内容 claim：推进游标、markObserved、返回正文。
   */

  /**
   * 等待子 Agent 完成（阻塞）
   *
   * 供主 Agent 通过工具调用主动等待子 Agent 执行结果。
   * 任意一个子 Agent 完成即可返回所有已完成的子 Agent ID 及完整输出。
   * 若全部完成则立刻返回空数组告知没有进行中的任务。
   */
  async waitForComplete(
    parentSessionId: string,
    timeoutMs = 120000,
    abortSignal?: AbortSignal,
  ): Promise<{ subSessionId: string; name: string; result: SubAgentResult }[]> {
    // 如果已收到中止信号，立即返回空数组
    if (abortSignal?.aborted) {
      return [];
    }

    const state = this.states.get(parentSessionId);

    // 如果有已完成的子 Agent，取出全部返回
    if (state && state.completed.length > 0) {
      const items = [...state.completed];
      state.completed = [];

      // 清理空状态（运行中也为空时才清理）
      this.cleanupParentStateIfEmpty(parentSessionId);
      // 队列中的消息通过 isValid 检测到 state.completed 已清空，processQueue 自动丢弃
      return this.settleCompletedReadDelivery(parentSessionId, items);
    }

    // 无运行中的子 Agent 且无已完成结果 → 立即返回空数组
    if (state && state.running.size === 0) {
      return [];
    }

    // 确保状态存在，用于注册 completer
    const activeState = this.getOrCreateState(parentSessionId);

    // 等待任意一个子 Agent 完成（支持 abortSignal 中止）
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.removeCompleter(parentSessionId, completer);
        reject(new Error("Timeout waiting for sub-agent to complete."));
      }, timeoutMs);

      // 监听 abortSignal，中止时清理并返回空数组
      const onAbort = () => {
        clearTimeout(timeout);
        this.removeCompleter(parentSessionId, completer);
        resolve([]);
      };

      if (abortSignal) {
        abortSignal.addEventListener("abort", onAbort, { once: true });
      }

      const completer: SubAgentCompleter = {
        resolve: () => {
          clearTimeout(timeout);
          if (abortSignal) {
            abortSignal.removeEventListener("abort", onAbort);
          }
          const completed = [...activeState.completed];
          activeState.completed = [];
          void this.settleCompletedReadDelivery(
            parentSessionId,
            completed,
          ).then(resolve, reject);
        },
        reject: (error) => {
          clearTimeout(timeout);
          if (abortSignal) {
            abortSignal.removeEventListener("abort", onAbort);
          }
          reject(error);
        },
      };
      activeState.completers.push(completer);
    });
  }

  /**
   * 拉取交付 claim：wait 和通知可能同时想交付同一结果。只有 claim 成功者
   * 返回正文；失败方返回状态条目，让通知在下一次请求交付正文。
   */
  private async settleCompletedReadDelivery(
    parentSessionId: string,
    items: ParentSessionState["completed"],
  ): Promise<{ subSessionId: string; name: string; result: SubAgentResult }[]> {
    const delivered: {
      subSessionId: string;
      name: string;
      result: SubAgentResult;
    }[] = [];
    for (const item of items) {
      if (!item.jobId || !this.workRegistry) {
        delivered.push(item);
        void this.markRunEnded(
          item.subSessionId,
          parentSessionId,
          item.result,
        );
        continue;
      }
      const runId = item.jobRunId ?? this.jobRunIds.get(item.subSessionId);
      if (!runId) {
        // 老条目没有 runId：按旧语义直接交付并清理。
        this.workRegistry.markObserved(item.jobId);
        delivered.push(item);
        continue;
      }
      const ref = { address: item.jobId, runId };
      const current = this.workRegistry.get(ref, parentSessionId);
      if (!current) {
        // 记录已被 TTL 清掉：没有可竞争的 Work 状态，直接交付结果。
        delivered.push(item);
        continue;
      }
      if (this.workRegistry.isContentDelivered(ref)) {
        // 通知/其他读取路径已经交付过正文：只返回状态，不再重复。
        delivered.push({
          ...item,
          result: { ...item.result, content: "", reasoningContent: undefined },
        });
        continue;
      }
      if (!this.workRegistry.tryClaimReadDelivery(ref, parentSessionId)) {
        // 通知通道已持有正文：只返回状态，不 markObserved，让通知交付。
        delivered.push({
          ...item,
          result: { ...item.result, content: "", reasoningContent: undefined },
        });
        continue;
      }
      try {
        await this.workRegistry.advanceReadCursorToLatest(
          ref,
          parentSessionId,
        );
        this.workRegistry.markContentDelivered(ref);
        this.workRegistry.markObserved(ref);
        delivered.push(item);
      } catch (error) {
        this.logger.warn(
          `wait 交付后推进游标失败，按已交付处理: ${item.subSessionId}: ${String(error)}`,
        );
        this.workRegistry.markContentDelivered(ref);
        this.workRegistry.markObserved(ref);
        delivered.push(item);
      } finally {
        this.workRegistry.releaseReadDelivery(ref);
      }
    }
    return delivered;
  }

  /**
   * 停止子 Agent 的当前运行（不关闭会话）。
   *
   * 只终止「这一次执行」：会话本身、历史与后续可续聊能力全部保留，
   * 再次 job_send / sendMessage 会直接开新回合。停止后 closedAt 记下
   * 结束时间，仅作展示。
   *
   * @param parentSessionId 父会话 ID
   * @param subSessionId 子 Agent 会话 ID
   */
  async stopSubAgent(
    parentSessionId: string,
    subSessionId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    // 先递增 stop 代际：任何已捕获旧代际的 deliver/deferred flush 都失效。
    const stopGeneration = this.bumpStopGeneration(subSessionId);
    // 主动停止不产生完成通知；同时触发 completed/jobIds 清理。
    this.suppressSubAgentJob(subSessionId);

    const lifecycle = this.lifecycles.get(subSessionId);
    // 先标记 finishing，阻止新的 deliver 在停止清理期间排入本 run。
    if (lifecycle) lifecycle.finishing = true;
    if (lifecycle) lifecycle.stopped = true;
    const stateForStop = this.states.get(parentSessionId);
    stateForStop?.running.delete(subSessionId);

    // 停止不是工具调用终态：工具行在 spawn 返回时已由通用 tool_call_result 落定。
    // 后台运行被停止由胶囊（work_snapshot → killed）与子代理列表（closeReason=stopped）表达。

    // 停止是本次运行的终态：未消费的接续投递随之丢弃（运行中注入无意义），
    // 清空子会话队列让结算静默门立即就绪
    this.clearInbox(subSessionId, "stop/kill");
    // settle 封口期间暂存的投递也一并丢弃：停止后不再启动新 run。
    this.discardDeferredDeliveries(subSessionId);
    this.releaseQuiesceWaiters(subSessionId);

    // 如果子 Agent 正在运行，取消流并从运行中集合移除
    // 后续 finalizeSubAgent 因 lifecycle.stopped / running 不存在而早退
    if (this.isSubAgentRunning(subSessionId)) {
      this.logger.log(`子 Agent 运行中，取消流: ${subSessionId}`);
      this.chatRunnerService.cancelStream(subSessionId);

      // 等待流完全停止（最多 30s），避免直接删除数据库导致异常。
      // 用户中止时不继续等：清理照常做完，但工具调用立即返回。
      const deadline = Date.now() + 30000;
      while (
        !signal?.aborted &&
        this.isSubAgentRunning(subSessionId) &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      if (signal?.aborted) {
        this.logger.warn(
          `停止等待被中止，跳过剩余等待直接清理: ${subSessionId}`,
        );
      } else if (this.isSubAgentRunning(subSessionId)) {
        this.logger.warn(
          `子 Agent 流在 30s 内未完全停止，仍继续清理: ${subSessionId}`,
        );
      }
    }

    // stop 的 await 窗口内可能已有新 run 启动：只清理本次 stop 捕获的 run，
    // 不能删新 run 的 completed，也不能把新 run 的 closedAt 覆写成 stopped。
    const stillSameRun =
      this.currentStopGeneration(subSessionId) === stopGeneration &&
      this.lifecycles.get(subSessionId) === lifecycle;
    if (stillSameRun) {
      // 清理 state 中该子 Agent 的残留（completed 中的条目、completers）
      // 此时 finalizeSubAgent 已被跳过，settle 推入的条目需手动清理
      // 队列中的消息通过 isValid 检测到 state.completed 已清空，processQueue 自动丢弃
      const state = this.states.get(parentSessionId);
      if (state) {
        state.completed = state.completed.filter(
          (c) => c.subSessionId !== subSessionId,
        );
        // 通知所有等待者，避免挂起
        for (const completer of state.completers) {
          completer.resolve();
        }
        state.completers = [];
        this.cleanupParentStateIfEmpty(parentSessionId);
      }

      // 记录本次运行结束并广播事件（手动 stop → stopReason=stopped）
      await this.recordRunEnd(subSessionId, parentSessionId, {
        stopReason: "stopped",
      });

      // 收尾完成后释放屏障（幂等；onSettled 路径可能已释放）
      this.releaseLifecycle(subSessionId, lifecycle);
    }

    this.logger.log(`子 Agent 已停止: ${subSessionId}`);
  }

  /**
   * 获取当前父会话下的子 Agent 列表。
   *
   * 从数据库查询所有子 Agent 会话，结合内存状态判断是否正在运行。
   * 系统重启后内存状态丢失，但仍能从数据库获取子 Agent 列表：
   * 「是否运行」只看活跃流，运行过与否由 close_reason 派生。
   *
   * @param parentSessionId 父会话 ID
   * @returns 子 Agent 列表，包含 subSessionId、名称、状态
   */
  async getSubAgents(
    parentSessionId: string,
  ): Promise<{ subSessionId: string; name: string; status: string }[]> {
    // 从数据库查询子 Agent 会话（辅助对话 side_chat 也是子会话，但不属于子代理列表：
    // 它有独立的右侧标签与可写面板；只排除 side_chat，保留既有其他子会话类型）
    const dbSessions = (await this.sessionStore.childrenOf(
      parentSessionId,
    )).filter((session) => session.sessionType !== "side_chat");

    // 从内存状态获取已完成的子 Agent
    const state = this.states.get(parentSessionId);

    const agents: { subSessionId: string; name: string; status: string }[] = [];

    for (const session of dbSessions) {
      let status = "completed";
      if (this.isSubAgentRunning(session.id)) {
        status = "running";
      } else if (session.closeReason === "stopped") {
        // 主动停止既不是完成也不是失败：单独一档，避免调用方把它渲染成报错
        status = "stopped";
      } else if (session.closeReason && session.closeReason !== "completed") {
        // 上一次运行非正常收尾（error/aborted/max_tokens/refusal）
        status = "error";
      } else if (state) {
        const completed = state.completed.find(
          (c) => c.subSessionId === session.id,
        );
        if (completed) {
          status = completed.result.status;
        }
      }
      agents.push({
        subSessionId: session.id,
        name: session.title || "Sub-Agent",
        status,
      });
    }

    return agents;
  }

  private removeCompleter(
    parentSessionId: string,
    completer: SubAgentCompleter,
  ): void {
    const state = this.states.get(parentSessionId);
    if (!state) return;
    const index = state.completers.indexOf(completer);
    if (index >= 0) state.completers.splice(index, 1);
    this.cleanupParentStateIfEmpty(parentSessionId);
  }

  /**
   * 为后台子 Agent 注册通用作业。
   *
   * Registry 未注入（测试/嵌入场景直接 new）时返回 undefined；注册抛错（配额满等）
   * 一律向上抛——子 Agent 不注册 job 就不让跑，否则配额被回退路径架空，
   * 且模型管不到（job_stop/job_list 都查不到）这个进程。
   *
   * id 是确定性地址 `job-<subSessionId>`：job 记录过期/进程重启后，仍能从 id 解析回
   * 子会话读结果、续聊（见 JobRecovery）。同一子会话的新一轮 run 复用同一地址，
   * 靠 generation 区分记录。
   */
  private registerSubAgentJob(
    subSessionId: string,
    parentSessionId: string,
    name: string,
    done: Promise<WorkOutcome>,
  ): WorkAddress | undefined {
    if (!this.workRegistry) return undefined;

    const jobId = subSessionId;
    const existing = this.jobIds.get(subSessionId);
    if (existing === jobId) {
      const snapshot = this.workRegistry.get(jobId);
      if (
        snapshot &&
        (snapshot.status === "running" || snapshot.status === "stopping")
      ) {
        this.jobRunIds.set(subSessionId, snapshot.runId);
        return existing;
      }
      // 旧记录已终态（尚未被 TTL 清掉）：不能复用——新一轮 run 的 done 必须绑定新记录
      this.jobIds.delete(subSessionId);
      this.jobRunIds.delete(subSessionId);
    }

    const generation = (this.jobGenerations.get(subSessionId) ?? 0) + 1;
    this.jobGenerations.set(subSessionId, generation);

    const started = this.workRegistry.start({
      source: "subagent",
      address: subSessionId,
      addressKind: "session",
      ownerSessionId: parentSessionId,
      subjectSessionId: subSessionId,
      handle: subSessionId,
      label: name,
      notify: true,
      read: (opts) => this.readSubAgentJobOutput(subSessionId, opts),
      cancel: () => {
        // stopSubAgent 会移除 running、清理 completed、记录运行结束；
        // finalizeSubAgent 因 running 不存在而早退，不会投递脏消息。
        void this.stopSubAgent(parentSessionId, subSessionId).catch(
          (error) => {
            this.logger.error(
              `work cancel 停止子 Agent 失败: ${subSessionId}`,
              error,
            );
          },
        );
      },
      send: (input, opts) =>
        // 运行中 → steer inbox（下一工具轮注入）；空闲 → 直接开新回合。
        // 回执经 WorkRegistry.send 透传给 work_send（accept-only）。
        this.deliver({
          parentSessionId,
          sessionId: subSessionId,
          message: input,
          signal: opts?.signal,
        }),
      onReported: () =>
        this.handleSubAgentJobReported(
          subSessionId,
          parentSessionId,
          jobId,
          generation,
        ),
      onDisposed: () =>
        this.handleSubAgentJobReported(
          subSessionId,
          parentSessionId,
          jobId,
          generation,
        ),
      done,
    });

    this.jobIds.set(subSessionId, jobId);
    this.jobRunIds.set(subSessionId, started.runId);
    this.attachWorkAddressToCompleted(
      subSessionId,
      parentSessionId,
      jobId,
      started.runId,
    );
    return jobId;
  }

  /**
   * job 读取入口（`registry.read` / `registry.readIncremental` 共用）。
   *
   * 两种语义按 opts.cursor 区分：
   * - **无 cursor**（`read`，settle 校验/REST 读取）：给"当前全部正文"——
   *   即最后一条非空 assistant 消息，与历史行为逐字节一致；
   * - **有 cursor**（`readIncremental`，模型增量读取）：给游标之后的新增。
   *
   * 为什么无 cursor 时不返回全部历史：`read` 被 settle 断言与前端读取使用，
   * 语义是"这个 job 的结果是什么"，不是"自上次以来的增量"。
   */
  private async readSubAgentJobOutput(
    subSessionId: string,
    opts: WorkReadOptions,
  ): Promise<WorkOutputRead> {
    if (opts.signal?.aborted) throw createAbortError("work read aborted");
    const maxBytes = opts.maxBytes ?? WORK_NOTICE_MAX_BYTES;

    if (opts.incremental !== true) {
      // 非增量：沿用"最后一条"语义（settle 校验、外部读取）
      const derived = await this.readSubAgentResult(subSessionId);
      const content = derived.content ?? "";
      const sliced = sliceJobText(content, { ...opts, maxBytes });
      const fullText = shouldSpillWorkOutput(
        content,
        maxBytes,
        sliced.truncated,
      )
        ? (await this.readSubAgentFullText(subSessionId, opts.signal)) || content
        : content;
      const logFilePath = await this.maybeSpillSubAgentOutput(
        subSessionId,
        content,
        fullText,
        maxBytes,
        sliced.truncated,
      );
      return logFilePath ? { ...sliced, logFilePath } : sliced;
    }

    // 增量：只给游标之后的正文（见 readSubAgentUnreadContent 注释）
    const unread = await this.readSubAgentUnreadContent(
      subSessionId,
      opts.cursor,
      maxBytes,
      opts.signal,
    );
    const fullText = unread.fullText ?? unread.text;
    const returnedBytes = Buffer.byteLength(unread.text, "utf8");
    const logFilePath = await this.maybeSpillSubAgentOutput(
      subSessionId,
      unread.text,
      fullText,
      maxBytes,
      unread.truncated,
    );
    const fullBytes = Buffer.byteLength(fullText, "utf8");
    return {
      text: unread.text,
      offset: 0,
      nextOffset: returnedBytes,
      size: logFilePath ? fullBytes : returnedBytes,
      truncated: unread.truncated,
      ...(logFilePath ? { logFilePath } : {}),
      ...(unread.nextCursor !== undefined ? { nextCursor: unread.nextCursor } : {}),
    };
  }

  /**
   * 输出超过读取上限或通知内联阈值时，把完整 assistant 文本临时落盘，
   * 让 work_read / 完成通知可以通过 logFilePath 交给 read 工具读取剩余内容。
   * 落盘失败不影响读取（fail-soft）。
   */
  private async maybeSpillSubAgentOutput(
    subSessionId: string,
    currentText: string,
    fullText: string,
    maxBytes: number,
    truncated = false,
  ): Promise<string | undefined> {
    if (!shouldSpillWorkOutput(currentText, maxBytes, truncated)) {
      return undefined;
    }
    const content = fullText || currentText;
    if (!content) return undefined;
    try {
      return await writeWorkOutputLogFile("subagent", subSessionId, content);
    } catch (error: any) {
      this.logger.warn(
        `子 Agent 输出落盘失败 (${subSessionId}): ${error?.message ?? error}`,
      );
      return undefined;
    }
  }

  /** 读取子会话全部 assistant 正文（用于超限落盘的完整内容）。 */
  private async readSubAgentFullText(
    subSessionId: string,
    signal?: AbortSignal,
  ): Promise<string> {
    if (signal?.aborted) throw createAbortError("work read aborted");
    try {
      const messages = await this.messageStore.loadContext({
        sessionId: subSessionId,
        keepReasoningContent: false,
      });
      if (signal?.aborted) throw createAbortError("work read aborted");
      const segments: string[] = [];
      for (const m of messages) {
        if (m.role !== "assistant") continue;
        const text = m.content
          .filter((b): b is TextBlock => b.type === "text")
          .map((b) => b.text)
          .join("");
        if (text.trim()) segments.push(text);
      }
      return segments.join("\n\n---\n\n");
    } catch (err) {
      if ((err as any)?.name === "AbortError") throw err;
      this.logger.warn(
        `子 Agent 完整输出读取失败: ${subSessionId}`,
        err instanceof Error ? err.message : err,
      );
      return "";
    }
  }

  // ─── 无状态恢复（work 记录已被 TTL/重启清掉） ───

  private buildWorkRecoveryHandler(): WorkRecoveryHandler {
    return {
      // 子代理地址是子会话 id（生产为 session-*，测试/嵌入可能是任意 id）。
      // 具体归属由 resolveRecoverableSubSession 查库裁决；非 sub_agent 会话会抛 unknown。
      canRecover: () => true,
      read: async (address, parentSessionId, options) => {
        if (options.signal?.aborted) throw createAbortError("work read aborted");
        const session = await this.resolveRecoverableSubSession(
          address,
          parentSessionId,
        );
        if (options.signal?.aborted) throw createAbortError("work read aborted");
        const derived = await this.readSubAgentResult(session.id);
        if (options.signal?.aborted) throw createAbortError("work read aborted");
        const sliced = sliceJobText(derived.content ?? "", options);
        const maxBytes = options.maxBytes ?? WORK_NOTICE_MAX_BYTES;
        let logFilePath: string | undefined;
        if (
          shouldSpillWorkOutput(
            derived.content ?? "",
            maxBytes,
            sliced.truncated,
          )
        ) {
          const fullText =
            (await this.readSubAgentFullText(session.id, options.signal)) ||
            derived.content ||
            "";
          if (fullText) {
            try {
              logFilePath = await writeWorkOutputLogFile(
                "subagent",
                session.id,
                fullText,
              );
            } catch (error: any) {
              this.logger.warn(
                `子 Agent 恢复输出落盘失败 (${session.id}): ${error?.message ?? error}`,
              );
            }
          }
        }
        return {
          output: logFilePath ? { ...sliced, logFilePath } : sliced,
          work: this.buildRecoveredWorkSnapshot(address, session, parentSessionId),
        };
      },
      send: async (address, parentSessionId, input, signal) => {
        if (signal?.aborted) throw createAbortError("work send aborted");
        const session = await this.resolveRecoverableSubSession(
          address,
          parentSessionId,
        );
        return this.deliver({
          parentSessionId,
          sessionId: session.id,
          message: input,
          signal,
        });
      },
      kill: async (address, parentSessionId, _reason, signal) => {
        if (signal?.aborted) throw createAbortError("work stop aborted");
        const session = await this.resolveRecoverableSubSession(
          address,
          parentSessionId,
        );
        if (!this.isRecoveredJobRunning(session.id)) return "already-finished";
        // 空闲时不要调用：stopSubAgent 会无条件把 closedAt 改写成现在。
        await this.stopSubAgent(parentSessionId, session.id, signal);
        return "requested";
      },
      list: async (parentSessionId, signal) => {
        if (signal?.aborted) throw createAbortError("work list aborted");
        const sessions = await this.sessionStore.query({
          sessionType: "sub_agent",
          parentId: parentSessionId,
          archived: false,
        });
        return sessions.map((session) =>
          this.buildRecoveredWorkSnapshot(
            session.id,
            session,
            parentSessionId,
          ),
        );
      },
    };
  }

  /**
   * 解析子会话地址并对子会话做归属校验。
   *
   * 这是安全边界：地址可预测，必须确认子会话存在、类型是 sub_agent、且父会话就是
   * 当前调用方；否则 work_read/work_send 会变成跨会话读取/注入通道。
   */
  private async resolveRecoverableSubSession(
    address: WorkAddress,
    parentSessionId: string,
  ): Promise<SessionRow> {
    const session = await this.sessionStore.get(address);
    if (!session || session.sessionType !== "sub_agent") {
      throw new Error(`unknown job ${address}`);
    }
    if (session.parentId !== parentSessionId) {
      throw new Error(`job ${address} belongs to another session`);
    }
    return session;
  }

  private isRecoveredJobRunning(subSessionId: string): boolean {
    if (this.isSubAgentRunning(subSessionId)) return true;
    return this.userInputQueue
      ? !this.isSubAgentQuiescent(subSessionId)
      : false;
  }

  private buildRecoveredWorkSnapshot(
    address: WorkAddress,
    session: SessionRow,
    parentSessionId: string,
  ): WorkSnapshot {
    const finishedAtRaw = session.closedAt
      ? Date.parse(session.closedAt)
      : Number.NaN;
    const running = this.isRecoveredJobRunning(session.id);
    return {
      sessionId: parentSessionId,
      address,
      addressKind: "session",
      runId: `recovered-${session.id}`,
      source: "subagent",
      sourceLabel: "Subagent",
      uiGroup: "subagent",
      readModel: "transcript",
      ownerSessionId: parentSessionId,
      subjectSessionId: session.id,
      label: session.title || "Sub-agent",
      status: running
        ? "running"
        : this.statusFromCloseReason(
            session.closeReason,
            Number.isFinite(finishedAtRaw),
          ),
      ...(session.closeReason ? { detail: session.closeReason } : {}),
      handle: session.id,
      startedAt: Date.parse(session.createdAt) || Date.now(),
      ...(Number.isFinite(finishedAtRaw) ? { finishedAt: finishedAtRaw } : {}),
      observed: false,
      recovered: true,
    };
  }

  private statusFromCloseReason(
    closeReason: string | null,
    hasClosedAt: boolean,
  ): WorkSnapshot["status"] {
    if (closeReason === "stopped" || closeReason === "aborted") return "killed";
    if (
      closeReason === "error" ||
      closeReason === "max_tokens" ||
      closeReason === "refusal"
    ) {
      return "failed";
    }
    if (closeReason === "completed") return "completed";
    // 无结束原因：有 closedAt 视为正常结束；连 closedAt 都没有 = 运行中被中断（重启）
    return hasClosedAt ? "completed" : "lost";
  }

  /** 结算晚于 job 注册时，把 jobId 补进已入队的 completed 条目。 */
  private attachWorkAddressToCompleted(
    subSessionId: string,
    parentSessionId: string,
    jobId: WorkAddress,
    jobRunId: string,
  ): void {
    const entry = this.states
      .get(parentSessionId)
      ?.completed.find((c) => c.subSessionId === subSessionId);
    if (!entry) return;
    entry.jobId = jobId;
    entry.jobRunId = jobRunId;
    entry.result.jobId = jobId;
  }

  /**
   * 结果已被 read/wait/通知消费，或 job 被 TTL/dispose 移除：
   * 清理 completed 条目与 jobId 映射，并补记录运行结束。
   */
  private handleSubAgentJobReported(
    subSessionId: string,
    parentSessionId: string,
    jobId: WorkAddress,
    generation: number,
  ): void {
    // 同一个子会话的新一轮 run 会复用同一个确定性 id；generation 对不上说明是旧 run
    // 迟到的 report/dispose，绝不能清理新 run 的 jobIds/completed。
    if (this.jobGenerations.get(subSessionId) !== generation) return;
    const currentWorkAddress = this.jobIds.get(subSessionId);
    if (currentWorkAddress !== jobId) return;
    this.jobIds.delete(subSessionId);
    this.jobRunIds.delete(subSessionId);
    const state = this.states.get(parentSessionId);
    const entry = state?.completed.find(
      (c) => c.subSessionId === subSessionId && (!c.jobId || c.jobId === jobId),
    );
    if (state && entry) {
      state.completed = state.completed.filter(
        (c) => !(c.subSessionId === subSessionId && (!c.jobId || c.jobId === jobId)),
      );
      this.cleanupParentStateIfEmpty(parentSessionId);
    }
    if (!this.isSubAgentRunning(subSessionId)) {
      // 运行中的 stop/kill 由 stopSubAgent 在流停止后记录运行结束，避免提前给活跃会话打 closedAt。
      void this.markRunEnded(
        subSessionId,
        parentSessionId,
        entry?.result,
      );
    }
  }

  /** 主动 close / kill 时抑制完成通知。 */
  private suppressSubAgentJob(subSessionId: string): void {
    const jobId = this.jobIds.get(subSessionId);
    if (!jobId || !this.workRegistry) return;
    const runId = this.jobRunIds.get(subSessionId);
    this.workRegistry.markObserved(
      runId ? { address: jobId, runId } : jobId,
    );
  }

  /**
   * 按「最后一轮」校正整次运行的裁决
   *
   * `runSubAgentStream` 只跑首轮：handoff 让位、job_send 注入续跑等后续轮次由
   * chat-runner 另起流完成，返回的 result 停在首轮快照上。单看快照会两头出错：
   * - 首轮 handoff（正常让位）+ 末轮 stop → 误报失败
   * - 首轮 stop + 末轮 error → 误报完成
   * 因此结算前用 `chat.turn_finished` 记下的末轮原因覆盖裁决。
   *
   * 只在末轮原因与快照口径不一致时覆写，避免把首轮已捕获的真实错误
   * （如 onError 置位的 errorMsg）抹平——此时末轮原因通常也是 error，口径一致。
   */
  private resolveFinalVerdict(
    subSessionId: string,
    result: SubAgentResult,
  ): SubAgentResult {
    if (!this.lastTurnReason.has(subSessionId)) return result;
    const lastReason = this.lastTurnReason.get(subSessionId);
    const verdict = mapFinishReason(lastReason);
    if (verdict === result.stopReason) return result;
    const isError = verdict !== "completed";
    return {
      ...result,
      status: isError ? "error" : "completed",
      stopReason: verdict,
      finishReason: lastReason ?? result.finishReason,
    };
  }

  /**
   * 子 Agent 结算单通道
   *
   * 完成与失败统一为一条 SubAgentResult（含结构化 stopReason），
   * 由 finalizeSubAgent 决定交付方式（completer 直传 / 信箱投递）。
   */
  private async settle(
    subSessionId: string,
    result: SubAgentResult,
    parentSessionId: string,
    lifecycle: SubAgentRunLifecycle,
    forced = false,
  ): Promise<SubAgentSettleOutcome> {
    if (!lifecycle || lifecycle.stopped || this.lifecycles.get(subSessionId) !== lifecycle) {
      return "aborted";
    }
    const state = this.states.get(parentSessionId);
    if (!state || !state.running.has(subSessionId)) return "aborted";

    // 从这里开始当前 run 封口：新投递不再进入旧队列，等 done 后另起新 run。
    lifecycle.settling = true;

    const name = await this.getSubAgentName(subSessionId);
    // stopSubAgent may win while the database lookup is pending.
    if (
      lifecycle.stopped ||
      this.lifecycles.get(subSessionId) !== lifecycle ||
      !state.running.has(subSessionId)
    ) return "aborted";

    const jobId = this.jobIds.get(subSessionId);
    if (jobId) result.jobId = jobId;

    // quiesce 之后重新从日志推导本轮最终正文：runSubAgentStream 的 result 可能
    // 停留在首轮/中途（handoff、transport retry 停流），不能作为最终答案。
    const finalAnswer = await this.readSubAgentResult(
      subSessionId,
      lifecycle.runFloor ?? 0,
    );
    if (
      lifecycle.stopped ||
      this.lifecycles.get(subSessionId) !== lifecycle ||
      !state.running.has(subSessionId)
    ) return "aborted";

    // 读盘期间可能又启动了补充回合：settle 已封口，但当前 run 还可以继续覆盖
    // 这些回合，因此放弃本次终态、回填封口期间暂存的投递并重新等待。
    // 无 Registry/无队列的嵌入场景保持旧的即时结算语义，不看队列积压。
    const gateEnabled = !!this.workRegistry && !!this.userInputQueue;
    if (
      gateEnabled &&
      (this.hasActiveTurnOrStream(subSessionId) ||
        (!forced && !this.isSubAgentQuiescent(subSessionId)))
    ) {
      lifecycle.settling = false;
      this.flushDeferredIntoCurrentRun(subSessionId);
      return "retry";
    }

    if (finalAnswer.content) result.content = finalAnswer.content;
    if (finalAnswer.reasoningContent) {
      result.reasoningContent = finalAnswer.reasoningContent;
    }

    // 结算前按末轮校正裁决（quiesce 已排空后续轮次，此刻末轮原因才是最终事实）
    const verdict = this.resolveFinalVerdict(subSessionId, result);

    state.completed.push({ subSessionId, name, result: verdict, jobId });

    // 后台路径的 closedAt 不再推迟到通知投递/TTL 清理：结算即写。
    // 无等待者时 finalizeSubAgent 会因 jobId 早退（完成通知由 WorkRegistry 统一投递），
    // 这里补记运行结束，恢复读取（WorkRecovery）才能按 closedAt/closeReason 判终态。
    if (jobId && state.completers.length === 0) {
      void this.markRunEnded(subSessionId, parentSessionId, verdict);
    }

    await this.finalizeSubAgent(subSessionId, parentSessionId, state, name, {
      result: verdict,
      jobId,
    });
    return "settled";
  }

  /**
   * settle 共同的收尾逻辑
   *
   * 后台路径的清理时机必须晚于结果交付：
   * - 有等待者：结果经 completer 直接交付 → resolve 后立即记录运行结束
   * - 无等待者（信箱）：主 Agent 消费消息（onConsumed）后才记录结束时间。
   *   不能提前删：isValid 依赖 state.completed 含该条目，提前清理会导致
   *   信箱消息被 processQueue 当作脏消息丢弃，结果永远无法送达主 Agent
   */
  private async finalizeSubAgent(
    subSessionId: string,
    parentSessionId: string,
    state: ParentSessionState | undefined,
    name: string,
    options: {
      result: SubAgentResult;
      jobId?: WorkAddress;
    },
  ): Promise<void> {
    // 如果子 Agent 不在运行中集合（已被 stopSubAgent 移除），说明被主动停止，跳过所有后续处理
    if (!state?.running.has(subSessionId)) return;

    // 从运行中集合移除
    state.running.delete(subSessionId);

    const result = options.result;
    // 停止原因缺失时按 status 推导（兼容旧结算路径）；aborted/max_tokens/refusal 均视为失败态
    const isError =
      result.status === "error" ||
      (result.stopReason !== undefined && result.stopReason !== "completed");

    // 有等待者时直接通传，不投递消息
    if (state.completers.length > 0) {
      for (const completer of state.completers) {
        completer.resolve();
      }
      state.completers = [];

      this.cleanupParentStateIfEmpty(parentSessionId);
      // 结果已通过 completer 交付给主 Agent，记录运行结束
      this.markRunEnded(subSessionId, parentSessionId, result);
      return;
    }

    // 有 jobId：完成通知由 JobRegistry/JobNotifier 统一投递，这里不再写信箱，
    // 避免同一次完成产生两条 reminder。
    if (options.jobId) return;

    // 无 jobId（Registry 未注入：测试/嵌入场景）→ 投递消息到信箱
    // P5b：只保留 <system_reminder> 包裹的模型面内容（用户文案已移除——文案混入
    // LLM 上下文会被误判为用户发言；展示全靠前端解析 source.kind 渲染为通知样式）。
    const reminderDetail = isError
      ? `Sub-agent "${name}" (${subSessionId}) failed${result.stopReason ? `, stopReason: ${result.stopReason}` : ""}${result.error ? `\nError: ${result.error}` : ""}`
      : `Sub-agent "${name}" (${subSessionId}) completed${result.stopReason ? `, stopReason: ${result.stopReason}` : ""}${result.finishReason ? `, finishReason: ${result.finishReason}` : ""}`;

    const resultText = result.content
      ? `${reminderDetail}\nResult:\n${safeTruncate(result.content, 1000)}${result.content.length > 1000 ? "..." : ""}`
      : reminderDetail;

    await this.chatRunnerService
      .enqueueMessage({
        sessionId: parentSessionId,
        blocks: [
          {
            type: "text",
            text: `<system_reminder>\n${resultText}\n</system_reminder>`,
          },
        ],
        // 结构化标识进 source（merge-extensible；systemPayload 已移除）
        source: { kind: "sub_agent", subSessionId, agentName: name },
        isValid: () => {
          const s = this.states.get(parentSessionId);
          return (
            !!s && s.completed.some((c) => c.subSessionId === subSessionId)
          );
        },
        onConsumed: () => {
          const s = this.states.get(parentSessionId);
          if (!s) return;
          const entry = s.completed.find(
            (c) => c.subSessionId === subSessionId,
          );
          s.completed = s.completed.filter(
            (c) => c.subSessionId !== subSessionId,
          );
          this.cleanupParentStateIfEmpty(parentSessionId);
          // 主 Agent 已消费结果，此时才记录运行结束
          // 运行中（deliver 已开新回合）不记录：避免给活跃会话打 closedAt
          if (!this.isSubAgentRunning(subSessionId)) {
            this.markRunEnded(
              subSessionId,
              parentSessionId,
              entry?.result,
            );
          }
        },
      })
      .catch((error) => {
        this.logger.error(`投递子Agent结果失败: ${subSessionId}`, error);
      });
  }

  /**
   * 按**消息级游标**切出未读的 assistant 正文（job_read / job_send 回执专用）。
   *
   * 与 readSubAgentResult 的分工（务必区分，语义不同）：
   * - `readSubAgentResult`：取**最后一条**非空 assistant 消息 —— settle 的"最终答案"语义；
   * - 本函数：取**游标之后的全部** —— job_read 的"增量"语义。
   *
   * 为什么需要它：主代理发补充指令后，子代理往往只回一句「收到」。若读取语义是
   * "当前最后一条"，上一次的完整回答会被这句「收到」从读取视角冲掉，等于白读。
   * 按消息游标推进后，两次读取分别拿到「A+B」和「收到」。
   *
   * 只取正文，不返回 reasoning：思考留在子会话日志里（job_read 不承载 thinking）。
   * 纯 reasoning 消息不产出文本，因此不推进游标——它没有可交付内容，推进只会白扫。
   */
  private async readSubAgentUnreadContent(
    subSessionId: string,
    cursor: string | undefined,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<{
    text: string;
    nextCursor?: string;
    truncated: boolean;
    /** 子会话全部 assistant 正文（超限落盘用，不随 cursor 截断） */
    fullText?: string;
  }> {
    if (signal?.aborted) throw createAbortError("work read aborted");
    let messages: Message[];
    try {
      messages = await this.messageStore.loadContext({
        sessionId: subSessionId,
        keepReasoningContent: false,
      });
    } catch (err) {
      this.logger.warn(
        `子 Agent 增量读取失败: ${subSessionId}`,
        err instanceof Error ? err.message : err,
      );
      return { text: "", truncated: false };
    }
    if (signal?.aborted) throw createAbortError("work read aborted");

    // 游标定位：找不到该 id（历史被压缩/裁剪）时降级为"全量未读"，
    // 宁可重复一次，也不能漏内容。
    let startIndex = 0;
    if (cursor) {
      const found = messages.findIndex((m) => m.id === cursor);
      startIndex = found >= 0 ? found + 1 : 0;
    }

    const segments: Array<{ id: string; text: string }> = [];
    const allTexts: string[] = [];
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]!;
      if (m.role !== "assistant") continue;
      const text = m.content
        .filter((b): b is TextBlock => b.type === "text")
        .map((b) => b.text)
        .join("");
      if (!text.trim()) continue;
      allTexts.push(text);
      if (i >= startIndex) segments.push({ id: m.id, text });
    }

    const SEPARATOR = "\n\n---\n\n";
    const fullText = allTexts.join(SEPARATOR);

    if (segments.length === 0) {
      return { text: "", truncated: false, fullText };
    }

    // 预算：超出单次上限时**从最早的段开始丢弃**，保留最新（与字节日志类同一取舍：
    // 关键信息在最新一段）。丢弃段数写进正文，模型知道还有更早的内容。
    let kept = segments;
    let omitted = 0;
    const joinLength = (list: typeof segments): number =>
      Buffer.byteLength(list.map((s) => s.text).join(SEPARATOR), "utf8");

    while (kept.length > 1 && joinLength(kept) > maxBytes) {
      kept = kept.slice(1);
      omitted += 1;
    }

    let text = kept.map((s) => s.text).join(SEPARATOR);
    let truncated = false;
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      // 只剩一段仍超限：尾部切片（最新内容优先）
      text = sliceJobText(text, { maxBytes }).text;
      truncated = true;
    }
    if (omitted > 0) {
      text =
        `[${omitted} earlier segment${omitted > 1 ? "s" : ""} omitted: exceeds the single-read limit]\n\n` +
        text;
      truncated = true;
    }

    return {
      text,
      nextCursor: kept[kept.length - 1]!.id,
      truncated,
      fullText,
    };
  }

  /**
   * P1：子 Agent 结果从会话日志重放推导
   *
   * 以子会话 JSONL 为单一事实源：取最后一条非空 assistant 消息的可见文本与推理内容。
   * - 取消/截断后部分内容仍落库（agent-engine 中断路径照常 appendMessages）→ 部分答案可回传
   * - 不再依赖流回调的 messageId 时序启发式；结果与落盘历史/前端展示逐字节一致
   * 失败时返回空内容（调用方回退到流累积文本），绝不抛错中断结算
   */
  private async readSubAgentResult(
    subSessionId: string,
    afterIndex = 0,
  ): Promise<{ content: string; reasoningContent?: string }> {
    try {
      const messages = await this.messageStore.loadContext({
        sessionId: subSessionId,
        keepReasoningContent: true,
      });
      let reasoningFallback = "";
      for (let i = messages.length - 1; i >= afterIndex; i--) {
        const m = messages[i];
        if (m.role !== "assistant") continue;
        const text = m.content
          .filter((b): b is TextBlock => b.type === "text")
          .map((b) => b.text)
          .join("");
        const reasoning = m.content
          .filter((b): b is ReasoningBlock => b.type === "reasoning")
          .map((b) => b.summary)
          .join("");
        // reasoning-only 的消息不是可交付正文：继续向前找真正有 text 的消息，
        // 否则真实回复会被一条只带思考的消息挡掉。
        if (text.trim()) {
          return {
            content: text,
            reasoningContent: reasoning.trim() ? reasoning : undefined,
          };
        }
        if (!reasoningFallback && reasoning.trim()) {
          reasoningFallback = reasoning;
        }
      }
      return {
        content: "",
        ...(reasoningFallback ? { reasoningContent: reasoningFallback } : {}),
      };
    } catch (err) {
      this.logger.warn(
        `子 Agent 结果重放失败，回退流累积文本: ${subSessionId}`,
        err instanceof Error ? err.message : err,
      );
      return { content: "" };
    }
  }

  /** 记录本次 run 开始前的消息数，读取结果时只认这个 floor 之后的消息。 */
  private async messageCount(subSessionId: string): Promise<number> {
    try {
      const messages = await this.messageStore.loadContext({
        sessionId: subSessionId,
        keepReasoningContent: false,
      });
      return messages.length;
    } catch {
      return 0;
    }
  }

  /**
   * 运行子 Agent 流式执行（内部方法）
   *
   * P1：流回调只负责中止/状态/原因，结果内容由子会话日志重放推导
   * （readSubAgentResult）。不再依赖 messageId 变化的时序启发式；
   * 取消/截断后部分内容仍落库，可稳定回传。重放失败时降级到流累积文本。
   */
  private async runSubAgentStream(
    subSessionId: string,
    task: string,
    parentSessionId: string,
    abortSignal?: AbortSignal,
    lifecycle?: SubAgentRunLifecycle,
  ): Promise<SubAgentResult> {
    // 本次 run 的消息 floor：读取结果时不得跨到上一轮（避免把旧回复当本轮 reply）。
    const runFloor = await this.messageCount(subSessionId);
    if (lifecycle) lifecycle.runFloor = runFloor;
    return new Promise<SubAgentResult>((resolve, reject) => {
      // 结算态：流回调更新；settle() 统一从日志重放推导内容后 resolve（幂等）
      let status: "completed" | "error" = "completed";
      let stopReason: SubAgentStopReason | undefined;
      let finishReason: string | undefined;
      let errorMsg: string | undefined;
      // 兜底文本：重放失败/中止竞态时回退（仅作降级，非主路径）
      let fallbackContent = "";
      let settled = false;
      let turnWaiter: ((event: SubAgentTurnFinishedEvent) => void) | undefined;

      const removeTurnWaiter = (): void => {
        if (!turnWaiter) return;
        const waiters = this.turnFinishedWaiters.get(subSessionId);
        if (waiters) {
          waiters.delete(turnWaiter);
          if (waiters.size === 0) this.turnFinishedWaiters.delete(subSessionId);
        }
        turnWaiter = undefined;
      };

      const settle = async (event?: SubAgentTurnFinishedEvent): Promise<void> => {
        if (settled) return;
        settled = true;
        removeTurnWaiter();
        // turn_finished 是回合真正的终态；若 onComplete 早于它（stream recovery
        // 停流），用事件原因补齐状态，避免把失败回合报成 completed。
        if (event) {
          if (event.reason === "user_cancel") {
            status = "error";
            stopReason = "aborted";
            errorMsg = errorMsg || "User cancelled";
            finishReason = finishReason || event.reason;
          } else if (event.normalFinish === false && !stopReason) {
            status = "error";
            stopReason = "error";
            errorMsg = errorMsg || `Turn finished abnormally: ${event.reason ?? "unknown"}`;
            finishReason = finishReason || event.reason;
          }
        }
        // 最后一轮结束后再重放日志，拿到本轮最终正文（runFloor 不跨旧回合）。
        const derived = await this.readSubAgentResult(subSessionId, runFloor);
        resolve({
          subSessionId,
          status,
          stopReason,
          content: derived.content || fallbackContent,
          reasoningContent: derived.reasoningContent,
          finishReason,
          error: errorMsg,
        });
      };

      // 父 Agent 中止时同步取消子 Agent 流
      if (abortSignal) {
        if (abortSignal.aborted) {
          status = "error";
          stopReason = "aborted";
          errorMsg = "Parent agent was aborted";
          void settle();
          return;
        }
        abortSignal.addEventListener(
          "abort",
          () => {
            status = "error";
            stopReason = "aborted";
            errorMsg = "Parent agent was aborted";
            this.chatRunnerService.cancelStream(subSessionId);
            // 竞态说明：中止后主循环可能仍在落盘最后一条 assistant 消息，
            // 此时重放可能读不到它 → settle 内回退到 fallbackContent
            void settle();
          },
          { once: true },
        );
      }

      // 回合结束才是 run 的终态。stream onComplete 只能说明流关闭（transport
      // retry/recovery 会中途停流），不能用来 resolve run。
      turnWaiter = (event) => {
        void settle(event);
      };
      const waiters =
        this.turnFinishedWaiters.get(subSessionId) ?? new Set();
      waiters.add(turnWaiter);
      this.turnFinishedWaiters.set(subSessionId, waiters);

      this.chatRunnerService
        .startStream(
          {
            sessionId: subSessionId,
            userMessage: {
              content: task,
            },
            regenerationMode: "overwrite",
          },
          {
            onEvent: (event) => {
              if (event.type === "text_delta") {
                fallbackContent += event.text;
              }
              if (event.type === "turn_end") {
                // 先看 finishReason：content_filtered 等业务原因自带 errorDetail，
                // 若先判 event.error 会把 refusal 吞成笼统的 "error"。
                const mapped = mapFinishReason(event.finishReason);
                status = event.error ? "error" : "completed";
                stopReason =
                  mapped !== "completed"
                    ? mapped
                    : event.error
                      ? "error"
                      : "completed";
                finishReason = event.finishReason;
                errorMsg = event.error;
              }
            },
            onComplete: (reason) => {
              // 如果是用户取消或错误，构造对应的错误结果
              if (reason === "user_cancel" || reason === "error") {
                status = "error";
                stopReason = reason === "user_cancel" ? "aborted" : "error";
                errorMsg =
                  reason === "user_cancel"
                    ? "User cancelled"
                    : "Stream ended with error";
                finishReason = finishReason || reason;
              }
              // 流关闭不等于回合结束；只有确认没有 active turn 时才直接结算
              // （防御 stream 事件丢失导致 run 永久挂起）。
              if (!this.chatRunnerService.hasActiveTurn?.(subSessionId)) {
                void settle();
              }
            },
            onError: (err: any) => {
              status = "error";
              stopReason = "error";
              errorMsg = err instanceof Error ? err.message : String(err);
              if (!this.chatRunnerService.hasActiveTurn?.(subSessionId)) {
                void settle();
              }
            },
          },
        )
        .catch((err) => {
          removeTurnWaiter();
          settled = true;
          // startStream 本身抛出异常（如会话不存在）
          const errorMsg2 = err instanceof Error ? err.message : String(err);
          reject(new Error(`Failed to start sub-agent stream: ${errorMsg2}`));
        });
    });
  }
}
