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
 *
 * 【为什么 claim 不会与"正在进行中的 work_read"并发 —— 审计时请勿误判】
 *
 * 上面的三个时机都与"同一回合内的 work_read 仍在 await"互斥：
 * - 空闲投递要求 `!hasActiveStream(owner)`，而 work_read 是工具调用，必有活跃流；
 * - STEP_HANDOFF 只在**整批工具执行完**、即将发起下一次请求时发出
 *   （agent-engine 的 atToolBoundary），批次没结束就不会发；
 * - chat.turn_finished 只在本回合收尾时发出。
 * 再加上 work_read 受 ownerSessionId 校验（只能读本会话），所以"模型读到终态"与
 * "通知仍在 claim→构建中"不会同时成立。真正的去重闸门是 claimPendingNotices 里
 * 对 `observed` 的过滤：模型在同一批工具里读完 → 批次结束 → claim 直接跳过。
 * 若在 API 层（直接调 registry.claim + registry.read）构造出并发，那只是接口可
 * 组合，不是系统可达时序；要改的话必须按"显式线性化点"设计，不要加锁+TTL。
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

    // 账本：只有"已落库成功"的 claim 才移出，finally 把剩余的一律退回 pending。
    //
    // 曾经的实现按循环下标释放（slice(i) / slice(i+1) / built.map(...)），任何
    // 提前 return 都会漏掉"已构建正文但尚未落库"的前几条 claim：它们停在
    // claimed，直到 30s claim watchdog 才回到 pending，而 watchdog 只恢复状态
    // 与游标、不触发重投 —— 表现为通知被延迟到下一个投递时机。
    const uncommitted = new Map<string, WorkNoticeClaim>(
      claims.map((claim) => [claim.claimId, claim]),
    );

    try {
      const built: BuiltNotice[] = [];
      for (const claim of claims) {
        if (payload.abortSignal?.aborted) return; // 中止：整批交给 finally 退回
        try {
          built.push({
            claim,
            notice: await this.buildNotice(claim.snapshot, payload.abortSignal),
          });
        } catch (error: any) {
          // 中止不是"构建成功"：用户刚按了停止，往队列里投半条通知会开启新回合。
          if (error?.name === "AbortError") return;
          // 单条构建失败（读取器异常等）：留在账本里，finally 退回后重试。
          this.logger.error(
            `边界注入构建 work 完成通知失败 (${claim.address}): ${error?.message ?? error}`,
          );
        }
      }
      if (built.length === 0 || payload.abortSignal?.aborted) return;

      const message = this.composeBatchMessage(
        payload.sessionContext.generateMessageId(),
        built,
      );
      // 落库失败会抛出 → 外层 catch 记录 → finally 把整批退回 pending。
      await payload.sessionContext.appendMessages([message]);

      // 落库成功才算交付：先 ack delivered，再把账本里的条目移除（顺序不可倒）。
      for (const { claim } of built) {
        this.registry.ackNotice(claim.claimId, { delivered: true });
        uncommitted.delete(claim.claimId);
      }

      // 实时广播：turnId 归属当前回合（与落库的回合括号一致，刷新重放同位）。
      // 广播失败不回滚：消息已落库，重投只会重复。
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
    } catch (error: any) {
      this.logger.error(
        `边界注入落库失败 (session=${ownerSessionId}): ${error?.message ?? error}`,
      );
    } finally {
      if (uncommitted.size > 0) {
        this.ackRetry(
          [...uncommitted.values()],
          payload.abortSignal?.aborted
            ? "turn aborted"
            : "boundary injection not committed",
        );
      }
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
      // 中止不是"构建成功"：降级成纯状态正文会让调用方把它当成已构建的通知
      // 继续落库/入队，等于在用户刚按停止之后又开启一个新回合。必须上抛，
      // 由调用方整批放弃并把 claim 退回 pending。
      if (error?.name === "AbortError") throw error;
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
