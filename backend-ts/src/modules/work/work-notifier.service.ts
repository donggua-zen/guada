import { Injectable, Logger, Optional } from "@nestjs/common";
import { OnEvent } from "@nestjs/event-emitter";
import { wrapSystemReminder } from "../../common/utils/system-reminder.util";
import { createAbortError } from "../llm-core/utils/abort-error.util";
import type {
  Message,
  MessageSource,
} from "../../common/types/conversation.types";
import { ChatRunnerService } from "../chat/chat-runner.service";
import type { QueueSource } from "../chat/chat-runner.service";
import { HOOKS, type StepHandoffPayload } from "../chat/types/hooks.contract";
import type { RolePluginConfig } from "../plugins/types/plugin.types";
import { WorkRegistryService, type WorkNoticeClaim } from "./work-registry.service";
import type { WorkSnapshot, WorkSettledEvent } from "./work.types";

/** 回合收尾事件（ChatRunner finally 发出；normalFinish 与 processQueue 同一道门） */
interface TurnFinishedEvent {
  sessionId: string;
  sessionType?: string;
  reason?: string;
  normalFinish: boolean;
}

interface BuiltNotice {
  claim: WorkNoticeClaim;
  notice: string;
}

/**
 * 后台 Work 完成通知的唯一投递点。
 *
 * 投递时机（投递时判定，不抢占正在运行的回合）：
 * - 会话运行中 → 不打断回合，只置挂起标记；
 * - 会话空闲 → 立即投递（enqueue 后立即 processQueue）；
 * - 工具边界（STEP_HANDOFF）→ 挂起通知落库为回合内 user 消息；
 * - 回合正常收尾 → 仍未投出的挂起通知批量投出；
 * - user_cancel / error 收尾 → 不在该收尾投递，挂起保留到下一次机会。
 *
 * 通知正文 = 一次自动化的 work_read：所有 source 统一走 registry.readIncremental，
 * claim 时捕获游标；落库/入队成功后才 ack(delivered)，失败 ack(retry) 恢复游标。
 *
 * 去重：claim/ack 是唯一真相；同一批次合并成一条消息、多个 text block。
 */
@Injectable()
export class WorkNotifierService {
  private readonly logger = new Logger(WorkNotifierService.name);

  constructor(
    private readonly chatRunner: ChatRunnerService,
    private readonly registry: WorkRegistryService,
    /**
     * 通知正文里的 "Use work_read" 指引依赖 work 工具族可见。
     * @Optional 兼容未注入 PluginManager 的测试场景。
     */
    @Optional()
    private readonly pluginManager?: {
      resolvePlugins: (
        session?: unknown,
        roleCfg?: RolePluginConfig,
        skipHandler?: boolean,
      ) => Promise<
        Array<{
          plugin: { id: string };
          enabledToolKits: Array<{ id: string; loadMode: string }>;
        }>
      >;
    },
    /** 取会话/智能体的 plugins 配置；@Optional 兼容纯单测 */
    @Optional()
    private readonly sessionService?: {
      getSessionById: (
        sessionId: string,
      ) => Promise<{ settings?: any; agent?: { settings?: any } } | null>;
    },
  ) {}

  @OnEvent("work.settled")
  async handleWorkSettled(event: WorkSettledEvent): Promise<void> {
    if (this.registry.isShuttingDown()) return;
    if (!event.notify) return;
    if (event.work.reported) return;

    this.registry.markNoticePending({
      address: event.work.address,
      runId: event.work.runId,
    });
    if (this.chatRunner.hasActiveStream(event.ownerSessionId)) return;

    await this.deliverBatch(
      this.registry.claimPendingNotices(event.ownerSessionId, "work-notifier"),
    );
  }

  /**
   * 工具边界注入（HOOKS.STEP_HANDOFF，parallel 订阅者：只做副作用，返回 undefined）。
   *
   * 会话忙碌期间挂起的通知，在下一次 LLM 请求派发前落库——engine 在钩子后重读
   * getHistory()，落库消息自然进入本次请求。
   */
  @OnEvent(HOOKS.STEP_HANDOFF)
  async handleStepHandoffBoundary(payload: StepHandoffPayload): Promise<void> {
    if (payload.abortSignal?.aborted) return;
    if (this.registry.isShuttingDown()) return;
    const ownerSessionId = payload.sessionContext.sessionId;
    const claims = this.registry.claimPendingNotices(ownerSessionId, "work-notifier");
    if (claims.length === 0) return;

    const built: BuiltNotice[] = [];
    for (let i = 0; i < claims.length; i++) {
      const claim = claims[i]!;
      if (payload.abortSignal?.aborted) {
        this.ackRetry(claims.slice(i), "turn aborted");
        return;
      }
      try {
        built.push({
          claim,
          notice: await this.buildNotice(claim.snapshot, payload.abortSignal),
        });
      } catch (error: any) {
        const aborted = error?.name === "AbortError";
        if (!aborted) {
          this.logger.error(
            `边界注入构建 work 完成通知失败 (${claim.address}): ${error?.message ?? error}`,
          );
        }
        this.registry.ackNotice(claim.claimId, {
          delivered: false,
          retry: true,
          error: String(error?.message ?? error),
        });
        // 用户已停止：不再继续构建后续通知，未处理的 claim 全部回 pending。
        if (aborted) {
          this.ackRetry(claims.slice(i + 1), "turn aborted");
          return;
        }
      }
    }
    if (payload.abortSignal?.aborted) {
      this.ackRetry(built.map((b) => b.claim), "turn aborted");
      return;
    }
    if (built.length === 0) return;

    const message = this.composeBatchMessage(
      payload.sessionContext.generateMessageId(),
      built,
    );
    try {
      await payload.sessionContext.appendMessages([message]);
    } catch (error: any) {
      // 落库失败：ack(retry) 恢复 pending + 游标，回合收尾重试。
      this.logger.error(
        `边界注入落库失败 (session=${ownerSessionId}): ${error?.message ?? error}`,
      );
      for (const { claim } of built) {
        this.registry.ackNotice(claim.claimId, {
          delivered: false,
          retry: true,
          error: String(error?.message ?? error),
        });
      }
      return;
    }
    for (const { claim } of built) {
      this.registry.ackNotice(claim.claimId, { delivered: true });
    }

    // 实时广播：turnId 归属当前回合（与落库的回合括号一致，刷新重放同位）。
    try {
      await payload.sessionContext.publishStream({
        type: "user_message",
        messageId: message.id,
        turnId: payload.turnId ?? message.id,
        userMessage: message,
      });
    } catch (error: any) {
      this.logger.warn(
        `边界注入实时广播失败 (${message.id}): ${error?.message ?? error}`,
      );
    }
  }

  /** 回合正常收尾：投出本轮挂起的通知。 */
  @OnEvent("chat.turn_finished")
  async handleTurnFinished(event: TurnFinishedEvent): Promise<void> {
    if (!event.normalFinish) return;
    if (this.registry.isShuttingDown()) return;
    await this.deliverBatch(
      this.registry.claimPendingNotices(event.sessionId, "work-notifier"),
    );
  }

  /** 把一批已 claim 的通知退回 pending（恢复 claim 时捕获的游标），供下次重投。 */
  private ackRetry(
    claims: ReadonlyArray<WorkNoticeClaim>,
    error: string,
  ): void {
    for (const claim of claims) {
      this.registry.ackNotice(claim.claimId, {
        delivered: false,
        retry: true,
        error,
      });
    }
  }

  /**
   * 投递一批完成通知（合并成一条消息）。
   * 顺序：claim → 构建正文 → enqueue 成功后 ack(delivered)；失败 ack(retry)。
   */
  private async deliverBatch(claims: readonly WorkNoticeClaim[]): Promise<void> {
    if (claims.length === 0) return;
    const built: BuiltNotice[] = [];
    for (const claim of claims) {
      try {
        built.push({ claim, notice: await this.buildNotice(claim.snapshot) });
      } catch (error: any) {
        this.logger.error(
          `投递 work 完成通知失败 (${claim.address}): ${error?.message ?? error}`,
        );
        this.registry.ackNotice(claim.claimId, {
          delivered: false,
          retry: true,
          error: String(error?.message ?? error),
        });
      }
    }
    if (built.length === 0) return;

    const ordered = [...built].sort(
      (a, b) => a.claim.snapshot.startedAt - b.claim.snapshot.startedAt,
    );
    const merged = mergeWorkSources(ordered.map((b) => b.claim.snapshot));
    const noticeSources = ordered.map((b) =>
      this.buildMessageSource(b.claim.snapshot),
    );
    const first = ordered[0]!;
    const addresses = ordered.map((b) => b.claim.address).join(",");
    const ackDelivered = (): void => {
      for (const { claim } of ordered) {
        this.registry.ackNotice(claim.claimId, { delivered: true });
      }
    };
    const ackRetry = (error: unknown): void => {
      const detail = String((error as any)?.message ?? error);
      for (const { claim } of ordered) {
        this.registry.ackNotice(claim.claimId, {
          delivered: false,
          retry: true,
          error: detail,
        });
      }
    };

    try {
      // onFailed 可能在 enqueueMessage 内部同步触发（启动失败），用标记避免
      // 随后又把它 ack 成 delivered。
      let startFailed = false;
      await this.chatRunner.enqueueMessage({
        sessionId: first.claim.ownerSessionId,
        blocks: ordered.map((b) => ({
          type: "text",
          text: wrapSystemReminder(b.notice),
        })),
        source: this.buildSource(first.claim.snapshot, merged),
        // 块级 source：混合批次里每个 block 保留自己的 session_work / process_monitor。
        metadata: { noticeSources },
        // "入队"之后唯一的静默丢弃路径：回合启动失败且不会重试。
        // 那时回滚为 pending（恢复游标），下一回合重新投递。
        onFailed: (error) => {
          startFailed = true;
          this.logger.warn(
            `work 完成通知启动失败，回退为待投递 (${addresses}): ${String(
              (error as any)?.message ?? error,
            )}`,
          );
          ackRetry(error);
        },
      });
      if (!startFailed) ackDelivered();
    } catch (error: any) {
      this.logger.error(
        `批量投递 work 完成通知失败 (${addresses}): ${error?.message ?? error}`,
      );
      ackRetry(error);
    }
  }

  /**
   * 多条通知 → 一条消息（每段一个 text block）。
   */
  private composeBatchMessage(
    messageId: string,
    built: ReadonlyArray<{ claim: WorkNoticeClaim; notice: string }>,
  ): Message {
    const works = built.map((b) => b.claim.snapshot);
    const merged = mergeWorkSources(works);
    const first = works[0]!;
    return {
      id: messageId,
      role: "user",
      kind: "user",
      source: this.buildMessageSource(first, merged),
      metadata: {
        // 与 content 的 text block 一一对应；前端按 block 取自己的 source。
        noticeSources: built.map((b) =>
          this.buildMessageSource(b.claim.snapshot),
        ),
      },
      content: built.map((b) => ({
        type: "text",
        text: wrapSystemReminder(b.notice),
      })),
    };
  }

  /** work 工具族是否对该会话可见（决定通知正文要不要带 "Use work_read"）。 */
  private async isWorkToolkitVisible(sessionId: string): Promise<boolean> {
    if (!this.pluginManager) return true;
    try {
      const roleCfg = await this.loadRolePluginConfig(sessionId);
      const resolved = await this.pluginManager.resolvePlugins(
        undefined,
        roleCfg,
        true,
      );
      const jobPlugin = resolved.find((r) => r.plugin.id === "work");
      const kit = jobPlugin?.enabledToolKits.find((k) => k.id === "work");
      return !kit || kit.loadMode !== "none";
    } catch {
      return true;
    }
  }

  /** 会话 plugins 配置优先，回退智能体配置（与 JsonlSessionContext.buildEffectiveSettings 同语义） */
  private async loadRolePluginConfig(
    sessionId: string,
  ): Promise<RolePluginConfig | undefined> {
    const session = await this.sessionService?.getSessionById(sessionId);
    const sessionPlugins = (session as any)?.settings?.plugins;
    return (
      sessionPlugins ?? (session as any)?.agent?.settings?.plugins ?? undefined
    );
  }

  private async buildNotice(
    work: WorkSnapshot,
    signal?: AbortSignal,
  ): Promise<string> {
    if (signal?.aborted) {
      throw createAbortError("work notice build aborted");
    }
    const exit =
      work.exitCode !== undefined && work.exitCode !== null
        ? `, exit code ${work.exitCode}`
        : "";
    const detail = work.detail ? ` (${work.detail})` : "";
    const handle = work.handle ? `, handle: ${work.handle}` : "";
    const log = work.logFilePath ? `\nLog file: ${work.logFilePath}` : "";
    const head = `Background work ${work.address} (${work.sourceLabel}: ${work.label}${handle}) finished [status: ${work.status}${exit}]${detail}.`;

    let outputSection = "";
    let outputTruncated = false;
    let readFailureHint = "";
    try {
      const { output } = await this.registry.readIncremental(
        { address: work.address, runId: work.runId },
        work.ownerSessionId,
        { markReported: false, observe: false, signal },
      );
      const text = (output.text ?? "").trim();
      if (text) {
        outputTruncated = output.truncated === true;
        outputSection = `\n--- output ---\n${text}\n--- end of output ---`;
      }
    } catch (error: any) {
      this.logger.warn(
        `通知读取 work 输出失败，降级为纯状态 (${work.address}): ${error?.message ?? error}`,
      );
      if (work.source === "subagent" || work.source === "session") {
        readFailureHint = `\nThe work record has expired; work_read ${work.address} still resolves the latest output.`;
      } else if (work.logFilePath) {
        readFailureHint = `\nRead the log file directly: ${work.logFilePath}`;
      }
    }

    const worksVisible = await this.isWorkToolkitVisible(work.ownerSessionId);
    let readHint = "";
    if (worksVisible) {
      if (!outputSection) {
        readHint = readFailureHint || `\nUse work_read ${work.address} to read the output.`;
      } else if (outputTruncated) {
        readHint = `\nUse work_read ${work.address} to read earlier output beyond this tail.`;
      } else {
        readHint = `\nThe output above is complete — no need to work_read.`;
      }
    }
    return `${head}${outputSection}${readHint}${log}`;
  }

  /**
   * 队列来源。`merged` 由 mergeWorkSources 给出（合并通知时它是整批的代表）。
   */
  private buildSource(
    work: WorkSnapshot,
    merged?: MergedWorkSource,
  ): QueueSource {
    if (merged) {
      if (merged.kind === "sub_agent") {
        return {
          kind: "sub_agent",
          subSessionId:
            merged.subSessionId ?? work.subjectSessionId ?? work.handle ?? work.address,
          agentName: merged.agentName ?? work.label,
          jobId: merged.workAddress,
        };
      }
      if (merged.kind === "session_work") {
        return {
          kind: "session_work",
          targetSessionId:
            merged.targetSessionId ?? work.subjectSessionId ?? work.address,
          address: work.address,
          title: merged.title ?? work.label,
          jobId: merged.workAddress,
        };
      }
      return {
        kind: "process_monitor",
        processId:
          merged.processId ??
          work.subjectSessionId ??
          work.handle ??
          work.address,
        jobId: merged.workAddress,
        event: work.status,
        exitCode: work.exitCode,
      };
    }
    if (work.source === "subagent") {
      return {
        kind: "sub_agent",
        subSessionId: work.subjectSessionId ?? work.handle ?? work.address,
        agentName: work.label,
        jobId: work.address,
      };
    }
    if (work.source === "session") {
      return {
        kind: "session_work",
        targetSessionId: work.subjectSessionId ?? work.address,
        address: work.address,
        title: work.label,
        jobId: work.address,
      };
    }
    return {
      kind: "process_monitor",
      processId: work.subjectSessionId ?? work.handle ?? work.address,
      jobId: work.address,
      event: work.status,
      exitCode: work.exitCode,
    };
  }

  /**
   * 边界注入落库用的严格 MessageSource（闭集：多作业时只能取代表）。
   */
  private buildMessageSource(
    work: WorkSnapshot,
    merged?: MergedWorkSource,
  ): MessageSource {
    if (merged) {
      const representativeId =
        merged.count && merged.count > 1 ? work.address : merged.workAddress;
      if (merged.kind === "sub_agent") {
        return {
          kind: "sub_agent",
          subSessionId:
            merged.subSessionId ??
            work.subjectSessionId ??
            work.handle ??
            representativeId,
          agentName: merged.agentName ?? work.label,
          jobId: representativeId,
        };
      }
      if (merged.kind === "session_work") {
        return {
          kind: "session_work",
          targetSessionId:
            merged.targetSessionId ??
            work.subjectSessionId ??
            work.address,
          address: representativeId,
          ...(merged.title ?? work.label
            ? { title: merged.title ?? work.label }
            : {}),
          jobId: representativeId,
        };
      }
      return {
        kind: "process_monitor",
        processId:
          merged.processId ??
          work.subjectSessionId ??
          work.handle ??
          representativeId,
        jobId: representativeId,
      };
    }
    if (work.source === "subagent") {
      return {
        kind: "sub_agent",
        subSessionId: work.subjectSessionId ?? work.handle ?? work.address,
        agentName: work.label,
        jobId: work.address,
      };
    }
    if (work.source === "session") {
      return {
        kind: "session_work",
        targetSessionId: work.subjectSessionId ?? work.address,
        address: work.address,
        title: work.label,
        jobId: work.address,
      };
    }
    return {
      kind: "process_monitor",
      processId: work.subjectSessionId ?? work.handle ?? work.address,
      jobId: work.address,
    };
  }
}

interface MergedWorkSource {
  kind: "process_monitor" | "sub_agent" | "session_work";
  workAddress: string;
  subSessionId?: string;
  agentName?: string;
  processId?: string;
  targetSessionId?: string;
  title?: string;
  count?: number;
}

/**
 * 合并多个 work 的来源标记。
 * - 全部是 subagent → sub_agent；
 * - 其余（含混合）→ process_monitor。
 */
function mergeWorkSources(works: readonly WorkSnapshot[]): MergedWorkSource {
  const allSubagent =
    works.length > 0 && works.every((work) => work.source === "subagent");
  const allSession =
    works.length > 0 && works.every((work) => work.source === "session");
  const workAddress = works.map((work) => work.address).join(",");

  if (allSession && works.length === 1) {
    const work = works[0]!;
    return {
      kind: "session_work",
      workAddress: work.address,
      ...(work.subjectSessionId
        ? { targetSessionId: work.subjectSessionId, title: work.label }
        : {}),
    };
  }
  if (allSession) {
    return {
      kind: "session_work",
      workAddress,
      count: works.length,
    };
  }

  if (allSubagent && works.length === 1) {
    const work = works[0]!;
    return {
      kind: "sub_agent",
      workAddress: work.address,
      ...(work.subjectSessionId
        ? { subSessionId: work.subjectSessionId, agentName: work.label }
        : {}),
    };
  }
  if (allSubagent) {
    return {
      kind: "sub_agent",
      workAddress,
      count: works.length,
    };
  }

  const single = works.length === 1 ? works[0] : undefined;
  return {
    kind: "process_monitor",
    workAddress,
    ...(single?.subjectSessionId
      ? { processId: single.subjectSessionId }
      : single?.handle
        ? { processId: single.handle }
        : {}),
    ...(works.length > 1 ? { count: works.length } : {}),
  };
}
