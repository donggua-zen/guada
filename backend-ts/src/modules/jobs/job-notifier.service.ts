import { Injectable, Logger, Optional } from "@nestjs/common";
import { OnEvent } from "@nestjs/event-emitter";
import { wrapSystemReminder } from "../../common/utils/system-reminder.util";
import type {
  Message,
  MessageSource,
} from "../../common/types/conversation.types";
import { ChatRunnerService } from "../chat/chat-runner.service";
import type { QueueSource } from "../chat/chat-runner.service";
import { HOOKS, type StepHandoffPayload } from "../chat/types/hooks.contract";
import { JobRegistryService } from "./job-registry.service";
import { JOB_NOTICE_MAX_BYTES } from "./job.types";
import type { JobId, JobSettledEvent, JobSnapshot } from "./job.types";
import { mergeJobSources, orderJobsForNotice, type MergedJobSource } from "./job-notice-batch";
import type { RolePluginConfig } from "../plugins/types/plugin.types";

/** 回合收尾事件（ChatRunner finally 发出；normalFinish 与 processQueue 同一道门） */
interface TurnFinishedEvent {
  sessionId: string;
  sessionType?: string;
  reason?: string;
  normalFinish: boolean;
}

/**
 * 后台作业完成通知的唯一投递点。
 *
 * 投递时机（投递时判定，不抢占正在运行的回合）：
 * - 会话运行中 → 不打断回合，只置挂起标记；
 * - 会话空闲 → 立即投递（enqueue 后立即 processQueue，近似"投递即消费"）；
 * - 工具边界（STEP_HANDOFF）→ 挂起通知落库为回合内 user 消息，在下一次 LLM
 *   请求边界自动送达（不结束当前回合）；
 * - 回合正常收尾 → 仍未投出的挂起通知批量投出（以新回合送达）；
 * - user_cancel / error 收尾 → 不在该收尾投递；挂起通知留给下一次边界/收尾机会
 *   （不再在回合开始时作废——通知不能丢，只会在下一机会送达）。
 *
 * 通知正文：**一次自动化的 job_read**。所有 kind 统一走 registry.readIncremental——
 * 有 modelReadOffset（运行期读过）时只给未读增量，无游标则从头读并在超限时丢最早、
 * 保留最新（上限 JOB_NOTICE_MAX_BYTES）。读取推进 modelReadOffset（通知即已读），
 * 但刻意不置 reported：正文要先落库成功，notifier 才在 appendMessages 之后统一标记，
 * 中途失败才能挂回 pending 重投。
 *
 * 合并：同一次边界/收尾的多个作业合成**一条消息、多个 text block**，避免模型在一条
 * 消息里逐个处理 N 个独立请求（见 job-notice-batch.ts）。
 *
 * 去重：投递成功（落库 / enqueueMessage 返回）那一刻才 markReported，且用 inFlight
 * 防并发双投。失败时保持 reported=false 并挂回待投递队列，下一次边界或回合收尾重试。
 */
@Injectable()
export class JobNotifierService {
  private readonly logger = new Logger(JobNotifierService.name);
  /** 正在投递中的 job：settle 直投与回合收尾 drain 可能同时命中同一条 */
  private readonly inFlight = new Set<JobId>();

  constructor(
    private readonly chatRunner: ChatRunnerService,
    private readonly registry: JobRegistryService,
    /**
     * 通知正文里的 "Use job_read" 指引依赖 job 工具族可见。
     * 决议用静态路径（无 session），@Optional 兼容未注入 PluginManager 的测试场景。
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
    /** 取会话/智能体的 plugins 配置（loadRolePluginConfig 用）；@Optional 兼容纯单测 */
    @Optional()
    private readonly sessionService?: {
      getSessionById: (
        sessionId: string,
      ) => Promise<{ settings?: any; agent?: { settings?: any } } | null>;
    },
  ) {}

  @OnEvent("job.settled")
  async handleJobSettled(event: JobSettledEvent): Promise<void> {
    if (this.registry.isShuttingDown()) return;
    // notify 的默认值已在 JobRegistryService.start 按 kind 归一化
    // （workflow / scheduler 默认静默，其余默认通知，显式传入优先）。
    // 这里只信事件里的布尔值，不再按 kind 二次判断——避免"哪些 kind 不通知"两处维护。
    if (!event.notify) return;
    if (event.job.reported) return;

    // 会话在跑：本轮自己会 drain/read，通知先挂起。
    // 空闲时也不能只投这一条——同批次里的其他作业要一起合并，因此先挂起再统一取批。
    this.registry.markNoticePending(event.job.id);
    if (this.chatRunner.hasActiveStream(event.job.sessionId)) return;

    await this.deliverBatch(this.registry.takePendingNotices(event.job.sessionId));
  }

  /**
   * 工具边界注入（HOOKS.STEP_HANDOFF，parallel 订阅者：只做副作用，返回 undefined）。
   *
   * 会话忙碌期间挂起的通知，在下一次 LLM 请求派发前落库——engine 在钩子后重读
   * getHistory()，落库消息自然进入本次请求。
   * 不返回 handoff 决策：注入不打断当前回合；若同一边界恰好有队列 inject 交接，
   * 已落库的通知会在新回合首个请求送达，不丢。
   *
   * 所有 kind 一视同仁走同一条路径（含 shell / remote-shell）：它们过去由进程层
   * turn.stopping 收割，那条通道已取消。保留跳过会让它们在"回合异常收尾"时
   * 永远等不到投递机会，直到 TTL 清掉记录——即「job 退出但 AI 不知道」。
   *
   * **同批次合并成一条消息**：逐条注入会让模型在一条消息里处理 N 个独立请求，
   * 拖慢回合。合并后每段仍是独立的 text block，模型一次看到全部。
   *
   * 逐条构建（单条失败挂回、不影响其他）→ 一次性 appendMessages → 成功后统一
   * markReported（落库失败则全部挂回，reported 未置位，回合收尾重试）→
   * 发一条 user_message 实时事件（projector 按 messageId 幂等）。
   */
  @OnEvent(HOOKS.STEP_HANDOFF)
  async handleStepHandoffBoundary(payload: StepHandoffPayload): Promise<void> {
    if (payload.abortSignal?.aborted) return;
    if (this.registry.isShuttingDown()) return;
    const sessionId = payload.sessionContext.sessionId;
    const pending = this.registry.takePendingNotices(sessionId);
    if (pending.length === 0) return;

    const built: Array<{ job: JobSnapshot; notice: string; cursor: { offset?: number; cursor?: string } }> = [];
    for (const job of pending) {
      if (job.reported || this.inFlight.has(job.id)) continue;
      this.inFlight.add(job.id);
      // 读之前快照：正文读出来后游标已推进，落库失败必须退回才能重投。
      const cursor = this.registry.snapshotReadCursor(job.id);
      try {
        built.push({ job, notice: await this.buildNotice(job), cursor });
      } catch (error: any) {
        this.logger.error(
          `边界注入构建作业完成通知失败 (${job.id}): ${error?.message ?? error}`,
        );
        this.registry.restoreReadCursor(job.id, cursor);
        this.registry.markNoticePending(job.id);
      } finally {
        this.inFlight.delete(job.id);
      }
    }
    if (built.length === 0) return;

    const message = this.composeBatchMessage(
      payload.sessionContext.generateMessageId(),
      built,
    );
    try {
      await payload.sessionContext.appendMessages([message]);
    } catch (error: any) {
      // 落库失败：reported 未置位，全部挂回待投递队列，回合收尾重试。
      // 同时把游标退回读取前——否则重投拿到的是空内容（正文已被这次失败的读"消费"了）。
      this.logger.error(
        `边界注入落库失败 (session=${sessionId}): ${error?.message ?? error}`,
      );
      for (const { job, cursor } of built) {
        this.registry.restoreReadCursor(job.id, cursor);
        this.registry.markNoticePending(job.id);
      }
      return;
    }
    for (const { job } of built) this.registry.markReported(job.id);

    // 实时广播：turnId 归属当前回合（与落库的回合括号一致，刷新重放同位）。
    // 广播失败只影响本窗口的实时展示，不影响模型可见性与重放。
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

  /**
   * 多条通知 → 一条消息（每段一个 text block）。
   *
   * 前端 `EventCard.noticeText` 会把 blocks 逐段取出、stripSystemReminder 再拼接，
   * 因此合并后仍能完整展开阅读；source 走 mergeJobSources 决定卡片形态。
   */
  private composeBatchMessage(
    messageId: string,
    built: ReadonlyArray<{ job: JobSnapshot; notice: string }>,
  ): Message {    const jobs = orderJobsForNotice(built.map((b) => b.job));
    const noticeByJobId = new Map(built.map((b) => [b.job.id, b.notice]));
    const merged = mergeJobSources(jobs);
    return {
      id: messageId,
      role: "user",
      kind: "user",
      source: this.buildMessageSource(jobs[0]!, merged),
      metadata: {},
      content: jobs.map((job) => ({
        type: "text",
        text: wrapSystemReminder(noticeByJobId.get(job.id) ?? ""),
      })),
    };
  }

  /** 回合正常收尾：投出本轮挂起的通知（含 drain 未消费的）。 */
  @OnEvent("chat.turn_finished")
  async handleTurnFinished(event: TurnFinishedEvent): Promise<void> {
    if (!event.normalFinish) return;
    if (this.registry.isShuttingDown()) return;

    const pending = this.registry.takePendingNotices(event.sessionId);
    if (pending.length === 0) return;
    // 同一批合并成一条消息入队（与边界注入同语义），避免一次收尾刷出 N 条通知。
    await this.deliverBatch(pending);
  }

  /**
   * 投递一批完成通知（合并成一条消息）。
   *
   * 顺序：判重（reported / inFlight）→ 构建正文 → enqueueMessage **成功后**才 markReported。
   * 旧实现是"先 markReported 再入队"，入队抛错就永久丢失通知（reported 已置位，
   * 任何后续 drain/重连都不会再投）。现在失败保持 reported=false 并挂回待投递队列，
   * 下一次回合正常收尾（handleTurnFinished）会重试。
   * markReported 仍是"结果已通告"的唯一真相：子 Agent 的 onReported 据此清 completed/补记运行结束。
   */
  private async deliverBatch(jobs: readonly JobSnapshot[]): Promise<void> {
    const built: Array<{ job: JobSnapshot; notice: string; cursor: { offset?: number; cursor?: string } }> = [];
    for (const job of jobs) {
      if (job.reported || this.inFlight.has(job.id)) continue;
      this.inFlight.add(job.id);
      const cursor = this.registry.snapshotReadCursor(job.id);
      try {
        // 先构建正文（内部要 await 判定 job 工具族可见性），避免拿着半成品入队
        built.push({ job, notice: await this.buildNotice(job), cursor });
      } catch (error: any) {
        // 通知失败不能让执行器结算流程抛错；挂回待投递队列，正常收尾时重试。
        this.logger.error(
          `投递作业完成通知失败 (${job.id}): ${error?.message ?? error}`,
        );
        this.registry.restoreReadCursor(job.id, cursor);
        this.registry.markNoticePending(job.id);
        this.inFlight.delete(job.id);
      }
    }
    if (built.length === 0) return;

    const jobsInOrder = orderJobsForNotice(built.map((b) => b.job));
    const noticeByJobId = new Map(built.map((b) => [b.job.id, b.notice]));
    try {
      await this.chatRunner.enqueueMessage({
        sessionId: jobsInOrder[0]!.sessionId,
        blocks: jobsInOrder.map((job) => ({
          type: "text",
          text: wrapSystemReminder(noticeByJobId.get(job.id) ?? ""),
        })),
        source: this.buildSource(jobsInOrder[0]!, mergeJobSources(jobsInOrder)),
      });
      for (const { job } of built) this.registry.markReported(job.id);
    } catch (error: any) {
      this.logger.error(
        `批量投递作业完成通知失败 (${built.map((b) => b.job.id).join(",")}): ${error?.message ?? error}`,
      );
      // 入队失败同样要退游标，否则重投读到空内容
      for (const { job, cursor } of built) {
        this.registry.restoreReadCursor(job.id, cursor);
        this.registry.markNoticePending(job.id);
      }
    } finally {
      for (const { job } of built) this.inFlight.delete(job.id);
    }
  }

  /**
   * job 工具族是否对该会话可见（决定通知正文要不要带 "Use job_read" 指引）。
   * 与会话初始化同一决议入口，skipHandler 走静态路径；任何失败按可见处理
   * （正文多一句指引无害，漏掉读取入口才有害）。
   */
  private async isJobsToolkitVisible(sessionId: string): Promise<boolean> {
    if (!this.pluginManager) return true;
    try {
      const roleCfg = await this.loadRolePluginConfig(sessionId);
      const resolved = await this.pluginManager.resolvePlugins(
        undefined,
        roleCfg,
        true,
      );
      const jobs = resolved.find((r) => r.plugin.id === "jobs");
      const kit = jobs?.enabledToolKits.find((k) => k.id === "jobs");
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

  private async buildNotice(job: JobSnapshot): Promise<string> {
    const exit =
      job.exitCode !== undefined && job.exitCode !== null
        ? `, exit code ${job.exitCode}`
        : "";
    const detail = job.detail ? ` (${job.detail})` : "";
    const handle = job.handle ? `, handle: ${job.handle}` : "";
    const log = job.logFilePath ? `\nLog file: ${job.logFilePath}` : "";
    const head = `Background job ${job.id} (${job.kind}: ${job.label}${handle}) finished [status: ${job.status}${exit}]${detail}.`;

    // 通知正文 = 一次自动化的 job_read：对所有 kind 统一走 readIncremental。
    // - 有 modelReadOffset（运行期读过）→ 只给未读增量，不重复投喂；
    // - 无游标 → 从头读，超上限时丢最早、保留最新（readIncremental 内已有该算法）；
    // - 读取本身推进 modelReadOffset（通知即已读），但 markReported 传 false：
    //   正文要先落库成功，notifier 才在 appendMessages 之后统一标记；
    //   observe:false 同理透传到执行器，避免 readProcessLog 提前置 reported 让重投被拒。
    let outputSection = "";
    let outputTruncated = false;
    let readFailureHint = "";
    // 读取前快照游标：落库失败要把游标退回去，否则重投只会读到空内容。
    const cursorSnapshot = this.registry.snapshotReadCursor(job.id);
    try {
      const { output } = await this.registry.readIncremental(job.id, job.sessionId, {
        markReported: false,
        observe: false,
      });
      const text = (output.text ?? "").trim();
      if (text) {
        outputTruncated = output.truncated === true;
        outputSection = `\n--- output ---\n${text}\n--- end of output ---`;
      }
    } catch (error: any) {
      // 读失败也要把游标退回去（可能已部分推进）
      this.registry.restoreReadCursor(job.id, cursorSnapshot);
      this.logger.warn(
        `通知读取作业输出失败，降级为纯状态 (${job.id}): ${error?.message ?? error}`,
      );
      // 记录可能已被 TTL/重启清掉。subagent 的确定性 id 仍能经无状态恢复读回；
      // 其他 kind 直接指到磁盘日志，避免给一个必然失败的 job_read 指引。
      if (job.kind === "subagent") {
        readFailureHint = `\nThe job record has expired; job_read ${job.id} still resolves the sub-agent's latest output.`;
      } else if (job.logFilePath) {
        readFailureHint = `\nRead the log file directly: ${job.logFilePath}`;
      }
    }
    const jobsVisible = await this.isJobsToolkitVisible(job.sessionId);
    let readHint = "";
    if (jobsVisible) {
      if (!outputSection) {
        readHint = readFailureHint || `\nUse job_read ${job.id} to read the output.`;
      } else if (outputTruncated) {
        readHint = `\nUse job_read ${job.id} to read earlier output beyond this tail.`;
      } else {
        // 输出已完整内联：给正向信号，避免模型按"完成任务前一律 job_read"的习惯再读一遍
        readHint = `\nThe output above is complete — no need to job_read.`;
      }
    }
    return `${head}${outputSection}${readHint}${log}`;
  }

  /**
   * 队列来源。`merged` 由 mergeJobSources 给出（合并通知时它是整批的代表），
   * 缺省则按单条 job 推导——保持既有单条投递行为不变。
   */
  private buildSource(
    job: JobSnapshot,
    merged?: MergedJobSource,
  ): QueueSource {
    if (merged) {
      return merged.kind === "sub_agent"
        ? {
            kind: "sub_agent",
            subSessionId: merged.subSessionId ?? job.handle ?? job.id,
            agentName: merged.agentName ?? job.label,
            jobId: merged.jobId,
          }
        : {
            kind: "process_monitor",
            processId: merged.processId ?? job.handle,
            jobId: merged.jobId,
            event: job.status,
            exitCode: job.exitCode,
          };
    }
    if (job.kind === "subagent") {
      return {
        kind: "sub_agent",
        subSessionId: job.handle,
        agentName: job.label,
        jobId: job.id,
      };
    }
    // shell / remote-shell / pty 沿用 process_monitor：前端已有渲染分支。
    return {
      kind: "process_monitor",
      processId: job.handle,
      jobId: job.id,
      event: job.status,
      exitCode: job.exitCode,
    };
  }

  /**
   * 边界注入落库用的严格 MessageSource（与 buildSource 的 QueueSource 分开：
   * MessageSource 的 subSessionId / processId 必填，落库形状必须满足 replayer 契约）。
   *
   * 合并通知传 `merged`（整批代表），单条传 `job`——两者都给出时 merged 优先。
   */
  private buildMessageSource(
    job: JobSnapshot,
    merged?: MergedJobSource,
  ): MessageSource {
    if (merged) {
      // MessageSource 是闭集（多作业不能带 count/逗号 id）：合并时取代表作业的身份，
      // 具体是哪几条由正文逐段写明。
      const representativeId = merged.count && merged.count > 1 ? job.id : merged.jobId;
      return merged.kind === "sub_agent"
        ? {
            kind: "sub_agent",
            subSessionId: merged.subSessionId ?? job.handle ?? representativeId,
            agentName: merged.agentName ?? job.label,
            jobId: representativeId,
          }
        : {
            kind: "process_monitor",
            processId: merged.processId ?? job.handle ?? representativeId,
            jobId: representativeId,
          };
    }
    if (job.kind === "subagent") {
      return {
        kind: "sub_agent",
        subSessionId: job.handle ?? job.id,
        agentName: job.label,
        jobId: job.id,
      };
    }
    return {
      kind: "process_monitor",
      processId: job.handle ?? job.id,
      jobId: job.id,
    };
  }
}
