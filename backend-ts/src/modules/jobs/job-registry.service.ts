import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnApplicationShutdown,
} from "@nestjs/common";
import { EventBusService } from "../../common/events/event-bus.service";
import { APP_BOOT_ID } from "../../common/utils/boot-id.util";
import { mintId } from "../../common/utils/id.util";
import {
  JOB_CANCEL_WATCHDOG_MS,
  JOB_MAX_CONCURRENT_PER_SESSION,
  JOB_NOTICE_MAX_BYTES,
  JOB_READ_DEFAULT_MAX_BYTES,
  JOB_READ_MAX_MAX_BYTES,
  JOB_READ_MIN_MAX_BYTES,
  JOB_UNREPORTED_MAX_MS,
  defaultJobNotify,
  isByteLogJobKind,
  isJobTerminalStatus,
  terminalRetentionMs,
  type JobId,
  type JobListSnapshot,
  type JobOutcome,
  type JobOutputRead,
  type JobProgress,
  type JobReadOptions,
  type JobSendResult,
  type JobSettledEvent,
  type JobSnapshot,
  type JobStartSpec,
  type JobsSnapshotEvent,
} from "./job.types";

interface JobRecord {
  id: JobId;
  spec: JobStartSpec;
  status: JobSnapshot["status"];
  detail?: string;
  exitCode?: number | null;
  output?: string;
  logFilePath?: string;
  logSize?: number;
  /** 最近一次进度采样（getProgress）；结算时冻结一份，供终态读取/UI 展示 */
  progress?: JobProgress;
  startedAt: number;
  finishedAt?: number;
  reported: boolean;
  settled: boolean;
  /**
   * 模型侧自动增量游标（字节日志类 job 专用）：上次 job_read 已读到的字节位置。
   * 只挂模型路径；REST/前端继续显式传 offset，互不干扰。随 JobRecord 存灭。
   */
  modelReadOffset?: number;
  /**
   * 模型侧**消息级**游标（内存文本类 job 专用，目前只有 subagent}）：
   * 上次 job_read 已交付到的 assistant 消息 id。undefined = 从未读过。
   *
   * 为什么不用 modelReadOffset：子代理的输出每次整体重生成（没有稳定字节空间），
   * 按字节推进会让"上一次回答"在下一轮回答出现后被从读取视角冲掉。
   * 按消息 id 记，就能保证「A+B 之后回了『收到』」时两次读取分别拿到 A+B 和「收到」。
   */
  modelReadCursor?: string;
  /**
   * 完成通知挂起标记：settle 时会话不空闲（运行中/队列非空）→ 不投递，
   * 等回合正常收尾或下一次空闲边界再投。回合开始时统一清除。
   */
  noticePending?: boolean;
  /** 正在 wait 的调用者数量；结算时若有等待者，输出视为已交付 */
  waiters: number;
  settledPromise: Promise<void>;
  settledResolve: () => void;
  cleanupTimer?: NodeJS.Timeout;
  /** 取消看门狗：kill() 后等执行器 done；到期未结算则兜底 killed（见 JOB_CANCEL_WATCHDOG_MS） */
  cancelTimer?: NodeJS.Timeout;
}

/**
 * 进程内后台作业注册表。
 *
 * 设计边界：
 * - 不执行实际工作，不持有输出；read/cancel/send 都由执行器通过 start 时传入的钩子提供。
 * - 不做存活探测：进程存活由执行器自己负责（shell 的 exit/看门狗、remote 的 agent push
 *   与断线 lost）。将来若要让 registry 主动判定 lost，再引入 isAlive 钩子并按语义设计。
 * - 只做控制面：稳定 jobId、状态机、归属校验、每会话配额、TTL、通知事件。
 * - 不持久化：重启后 job 丢失，但执行器自己的日志文件仍可读。
 */
@Injectable()
export class JobRegistryService
  implements OnModuleDestroy, OnApplicationShutdown
{
  private readonly logger = new Logger(JobRegistryService.name);
  /**
   * 进程启动标识（全局 APP_BOOT_ID）：revision 只在同一 bootId 内单调，重启归零。
   * 随快照一起下发，前端据此重置（否则重启后的低 revision 会被当成过期快照丢弃）。
   */
  private readonly bootId = APP_BOOT_ID;
  private readonly jobs = new Map<JobId, JobRecord>();
  private readonly sessionJobs = new Map<string, Set<JobId>>();
  private readonly revisions = new Map<string, number>();
  /** 有 active job 的会话的 1s 快照 ticker */
  private readonly snapshotTimers = new Map<string, NodeJS.Timeout>();
  /** 退出收尾期间不再投递完成通知 */
  private shuttingDown = false;

  constructor(private readonly eventBus: EventBusService) {}

  beginShutdown(): void {
    this.shuttingDown = true;
  }

  isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  onApplicationShutdown(): void {
    this.beginShutdown();
  }

  onModuleDestroy(): void {
    for (const timer of this.snapshotTimers.values()) clearInterval(timer);
    this.snapshotTimers.clear();
    for (const record of this.jobs.values()) {
      if (record.cleanupTimer) {
        clearTimeout(record.cleanupTimer);
        record.cleanupTimer = undefined;
      }
      this.clearCancelTimer(record);
    }
  }

  /**
   * 注册一个后台作业。调用方必须在工作真正开始后、返回 jobId 前调用，
   * 这样完成事件不会早于登记。
   *
   * notify 在这里归一化（唯一默认值来源）：workflow / scheduler 默认静默，其余默认通知；
   * 显式传入优先。投递侧只信归一化后的 boolean，不再按 kind 二次判断。
   */
  start(input: JobStartSpec): JobId {
    if (!input.sessionId) {
      throw new Error("job sessionId is required");
    }
    if (!input.kind) {
      throw new Error("job kind is required");
    }
    if (!input.label) {
      throw new Error("job label is required");
    }

    const spec: JobStartSpec = {
      ...input,
      notify: input.notify ?? defaultJobNotify(input.kind),
    };

    const active = this.activeCount(spec.sessionId);
    if (active >= JOB_MAX_CONCURRENT_PER_SESSION) {
      throw new Error(
        `background job limit reached for this session (limit: ${JOB_MAX_CONCURRENT_PER_SESSION}); use job_stop to stop an unneeded job first`,
      );
    }

    // 显式 id：subagent 用确定性地址 `job-<subSessionId>`（子会话全局唯一）。
    // 同 id 重建只允许在旧记录已终态时发生——续聊/重启恢复会复用同一地址，
    // 此时旧记录的状态/通知都已结清，可以安全移除后重建。
    const id = input.id ?? (mintId("job-") as JobId);
    this.assertExplicitJobId(id, input.id !== undefined);
    const existing = this.jobs.get(id);
    if (existing) {
      if (existing.status === "running" || existing.status === "stopping") {
        throw new Error(`job ${id} is still running`);
      }
      this.removeRecord(existing);
    }

    let settledResolve!: () => void;
    const settledPromise = new Promise<void>((resolve) => {
      settledResolve = resolve;
    });
    const record: JobRecord = {
      id,
      spec,
      status: "running",
      startedAt: Date.now(),
      reported: false,
      settled: false,
      waiters: 0,
      settledPromise,
      settledResolve,
      logFilePath: spec.logFilePath,
    };

    this.jobs.set(id, record);
    let ids = this.sessionJobs.get(spec.sessionId);
    if (!ids) {
      ids = new Set();
      this.sessionJobs.set(spec.sessionId, ids);
    }
    ids.add(id);

    // 生产者的 done 必须被消费；reject 视为 failed，不能让 job 永久停在 running。
    // 关键：绑定**记录对象**而不是回查 id —— 确定性 id 被复用时，旧 run 迟到的
    // done 只能结算它自己那条记录，绝不能结算后来重建的新记录。
    void spec.done.then(
      (outcome) => this.settleRecord(record, outcome),
      (error: unknown) =>
        this.settleRecord(record, {
          status: "failed",
          detail: String(error instanceof Error ? error.message : error),
        }),
    );

    this.ensureSnapshotTicker(spec.sessionId);
    void this.emitSnapshot(spec.sessionId);
    return id;
  }

  /** 执行器结算入口；first-wins，重复调用无副作用。 */
  settle(id: JobId, outcome: JobOutcome): void {
    const record = this.jobs.get(id);
    if (!record) return;
    this.settleRecord(record, outcome);
  }

  /**
   * 按记录身份结算（确定性 id 复用时的安全边界）。
   *
   * 同一 id 会被同一子会话的下一轮 run 复用；旧 run 的 done 可能在重建之后才到达。
   * 若按 id 回查再结算，旧结果会覆盖新记录。这里要求记录仍是表里那一条，否则丢弃。
   */
  private settleRecord(record: JobRecord, outcome: JobOutcome): void {
    if (this.jobs.get(record.id) !== record || record.settled) return;

    // 运行时守卫：outcome 来自异步执行器（done 通道），非终态会让记录"已结算却仍算 running"，
    // 后果是永久占用每会话配额、1s 快照 ticker 停不下来、job_list 永不消失。统一按 failed 收敛。
    let status = outcome.status;
    let detail = outcome.detail;
    if (!isJobTerminalStatus(status)) {
      const invalid = String(outcome.status);
      this.logger.warn(
        `job ${record.id} settled with non-terminal status "${invalid}"; coerced to failed`,
      );
      status = "failed";
      detail = detail
        ? `${detail} (invalid terminal status: ${invalid})`
        : `invalid terminal status: ${invalid}`;
    }

    record.settled = true;
    record.status = status;
    record.detail = detail;
    record.exitCode = outcome.exitCode;
    record.output = outcome.output;
    record.finishedAt = Date.now();
    // 冻结终态进度：执行器可能在 onDisposed 后拿不到任务对象，UI 仍应显示"100%"。
    if (record.spec.getProgress) {
      try {
        const progress = record.spec.getProgress();
        if (progress) record.progress = progress;
      } catch {
        // 进度采样失败不影响结算
      }
    }
    this.clearCancelTimer(record);
    // 有等待者时，结算后的输出由等待者读取；先置 reported，避免同时再发通知。
    if (record.waiters > 0) this.markReported(record.id);
    record.settledResolve();

    this.scheduleCleanup(record);
    void this.emitSnapshot(record.spec.sessionId);
    this.eventBus.emit<JobSettledEvent>("job.settled", {
      sessionId: record.spec.sessionId,
      job: this.toSnapshot(record),
      notify: record.spec.notify !== false,
    });
  }

  /**
   * 非破坏性读取。终态读取会置 reported（抑制完成通知）；running 读取不置。
   * 读取器失败且已有终态兜底输出时返回兜底输出。
   */
  async read(
    id: JobId,
    sessionId: string,
    options: JobReadOptions = {},
    readOptions: { markReported?: boolean } = {},
  ): Promise<{ output: JobOutputRead; job: JobSnapshot }> {
    const record = this.getRecord(id, sessionId);
    const normalized = normalizeReadOptions(options);

    let output: JobOutputRead;
    try {
      output = await record.spec.read(normalized);
    } catch (error) {
      if (record.settled && record.output !== undefined) {
        const text = record.output;
        output = {
          text,
          offset: 0,
          nextOffset: Buffer.byteLength(text, "utf8"),
          size: Buffer.byteLength(text, "utf8"),
          truncated: false,
          logFilePath: record.logFilePath,
        };
      } else {
        throw error;
      }
    }

    if (output.logFilePath) record.logFilePath = output.logFilePath;
    // logSize 只对字节日志类有意义：subagent/workflow/scheduler 是内存文本，
    // 每次整体重生成，写进去只会让前端出现假的"日志大小"。
    if (isByteLogJobKind(record.spec.kind)) record.logSize = output.size;
    if (record.settled && readOptions.markReported !== false) {
      this.markReported(id);
    }

    return { output, job: this.toSnapshot(record) };
  }

  /**
   * 模型侧自动增量读取（job_read 专用）。
   *
   * 按 kind 分派：
   * - 字节日志类（shell/remote-shell/pty）：从游标读未读部分，**超上限只留末尾**——
   *   日志的关键信息（报错、最终状态）在尾部，所以宁可丢最早的一段，也要让模型
   *   一次调用就追到最新进度；被丢弃的字节数经 droppedBytes 交给调用方告知模型，
   *   完整内容仍在日志文件里。游标一律推进到 EOF，下次调用接着读新增。
   * - 内存文本类（subagent/workflow/scheduler）：无稳定字节空间（快照每次整体重生成），
   *   以最大上限一次给全。
   *
   * 终态 markReported / 兜底输出语义与 read() 一致。
   */
  async readIncremental(
    id: JobId,
    sessionId: string,
    readOptions: { markReported?: boolean; observe?: boolean } = {},
  ): Promise<{ output: JobOutputRead; job: JobSnapshot; incremental: boolean }> {
    const record = this.getRecord(id, sessionId);

    // markReported 决定了"读完是否认领终态"；observe 透传给执行器做同一件事。
    // 通知构建两者都传 false：正文先读、落库成功后才由 notifier 统一标记，
    // 中途失败才能挂回 pending 重投（否则执行器已置 reported，markNoticePending 会被拒）。
    const specOptions = readOptions.observe === false ? { observe: false } : {};

    if (!isByteLogJobKind(record.spec.kind)) {
      const result = await this.read(
        id,
        sessionId,
        {
          maxBytes: JOB_NOTICE_MAX_BYTES,
          // 消息级游标：执行器据此只返回"上次读到的消息之后"的内容。
          // incremental 明确告知执行器"这是增量读取"，即使游标尚未建立
          // （首次读要拿全部未读，而不是"最后一条"）。
          incremental: true,
          ...(record.modelReadCursor !== undefined
            ? { cursor: record.modelReadCursor }
            : {}),
          ...specOptions,
        },
        readOptions,
      );
      // 只有本次真的交付了内容才推进游标；空读保持不动，否则新增内容会被跳过。
      if (result.output.nextCursor !== undefined) {
        record.modelReadCursor = result.output.nextCursor;
      }
      return { ...result, incremental: record.modelReadCursor !== undefined };
    }

    const maxBytes = JOB_READ_DEFAULT_MAX_BYTES;
    const incremental = record.modelReadOffset !== undefined;
    const cursor = record.modelReadOffset ?? 0;

    // 先按游标正常读一段。读到的窗口没到 EOF，说明未读内容超过一次上限。
    let result = await this.read(
      id,
      sessionId,
      { offset: cursor, maxBytes, ...specOptions },
      readOptions,
    );
    let droppedBytes = 0;

    if (result.output.nextOffset < result.output.size) {
      // 超上限：丢掉最早的一段，只保留最新的 maxBytes，让模型一次调用就追到最新。
      const start = Math.max(cursor, result.output.size - maxBytes);
      droppedBytes = start - cursor;
      result = await this.read(
        id,
        sessionId,
        { offset: start, maxBytes, ...specOptions },
        readOptions,
      );
    }
    record.modelReadOffset = result.output.nextOffset;

    return {
      output: {
        ...result.output,
        droppedBytes,
        // 读取期间日志可能又增长：nextOffset 未到当时的 EOF 也算还有未读。
        truncated:
          droppedBytes > 0 || result.output.nextOffset < result.output.size,
      },
      job: result.job,
      incremental,
    };
  }

  /**
   * 有界等待。超时返回当前快照（不杀 job）；等待到终态会置 reported。
   */
  async wait(
    id: JobId,
    sessionId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<JobSnapshot> {
    const record = this.getRecord(id, sessionId);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error(
        `invalid wait timeout: expected a positive number, got ${JSON.stringify(timeoutMs)}`,
      );
    }

    if (!record.settled) {
      if (signal?.aborted) throw new Error("wait aborted");
      record.waiters += 1;
      try {
        await this.waitForSettled(record, timeoutMs, signal);
      } finally {
        record.waiters = Math.max(0, record.waiters - 1);
      }
    }
    if (record.settled) this.markReported(id);
    return this.toSnapshot(record);
  }

  /**
   * 请求取消。终态返回 already-finished；运行中先置 stopping/reported，再调用执行器 cancel。
   * 实际终态由执行器 done 结算，避免把“已下刀”谎报成“已退出”。
   */
  kill(
    id: JobId,
    sessionId: string,
    reason?: string,
  ): "requested" | "already-finished" {
    const record = this.getRecord(id, sessionId);
    if (record.settled) {
      this.markReported(id);
      return "already-finished";
    }

    record.status = "stopping";
    this.markReported(id);
    void this.emitSnapshot(record.spec.sessionId);
    this.armCancelWatchdog(record);

    try {
      const result = record.spec.cancel(reason);
      if (result && typeof (result as Promise<void>).then === "function") {
        void (result as Promise<void>).catch((error: unknown) => {
          this.logger.warn(
            `job ${id} cancel rejected: ${String(error)}`,
          );
          this.settle(id, {
            status: "failed",
            detail: `cancel failed: ${String(error)}`,
          });
        });
      }
    } catch (error) {
      this.logger.warn(`job ${id} cancel threw: ${String(error)}`);
      this.settle(id, {
        status: "failed",
        detail: `cancel failed: ${String(error)}`,
      });
    }

    return "requested";
  }

  /**
   * 向运行中的作业投递**原始输入**（字节流类写 stdin / 子 Agent 运行中注入步边界、
   * 空闲开新回合）。换行与控制字符由调用方自带：registry 不做任何协议层加工，保持通用。
   * 作业未声明 send 时明确报错，让模型换用对应的能力，而不是静默丢弃。
   * hook 返回 JobSendResult 时透传投递语义，返回 void 视为 delivered。
   */
  async send(id: JobId, sessionId: string, input: string): Promise<JobSendResult> {
    const record = this.getRecord(id, sessionId);
    if (!record.spec.send) {
      throw new Error(
        `job ${id} (kind: ${record.spec.kind}) does not support send`,
      );
    }
    const result = await record.spec.send(input);
    // hook 可能返回 void（字节流类）或 JobSendResult；归一化后者，缺省视为 delivered
    if (result && typeof result === "object" && "delivery" in result) {
      return result;
    }
    return { delivery: "delivered" };
  }

  list(sessionId: string): JobSnapshot[] {
    const ids = this.sessionJobs.get(sessionId);
    if (!ids || ids.size === 0) return [];
    return [...ids]
      .map((id) => this.jobs.get(id))
      .filter((record): record is JobRecord => !!record)
      .sort((a, b) => a.startedAt - b.startedAt)
      .map((record) => this.toSnapshot(record));
  }

  /** 前端 jobs 快照：全量元数据 + 实时 logSize（有 getLogSize 的执行器）。 */
  async snapshot(sessionId: string): Promise<JobListSnapshot> {
    const ids = this.sessionJobs.get(sessionId);
    if (!ids || ids.size === 0) {
      return { bootId: this.bootId, revision: this.revisions.get(sessionId) ?? 0, jobs: [] };
    }
    const records = [...ids]
      .map((id) => this.jobs.get(id))
      .filter((record): record is JobRecord => !!record)
      .sort((a, b) => a.startedAt - b.startedAt);

    const jobs = await Promise.all(
      records.map(async (record) => {
        let logSize = record.logSize;
        if (record.spec.getLogSize) {
          try {
            logSize = await record.spec.getLogSize();
          } catch {
            // 日志文件可能已被 GC：沿用最后已知大小
          }
        }
        // 进度采样放在 toSnapshot 里（job_list / job_read / 快照流共用同一处）
        return {
          ...this.toSnapshot(record),
          ...(logSize !== undefined ? { logSize } : {}),
        };
      }),
    );
    return {
      bootId: this.bootId,
      revision: this.revisions.get(sessionId) ?? 0,
      jobs,
    };
  }

  get(id: JobId, sessionId?: string): JobSnapshot | null {
    const record = this.jobs.get(id);
    if (!record) return null;
    if (sessionId && record.spec.sessionId !== sessionId) {
      throw new Error(`job ${id} belongs to another session`);
    }
    return this.toSnapshot(record);
  }

  has(id: JobId): boolean {
    return this.jobs.has(id);
  }

  markReported(id: JobId): void {
    const record = this.jobs.get(id);
    if (!record || record.reported) return;
    record.reported = true;
    this.invokeHook(record.spec.onReported, `onReported(${id})`);
    // reported 后按 kind 的正常 retention 重新计时（覆盖“未上报兜底 24h”的长定时器）。
    if (record.settled) this.scheduleCleanup(record);
  }

  /**
   * 完成通知挂起：settle 时会话不空闲（有活跃流）→ 不打断回合，等边界投递。
   * 之后的交付有两条路（所有 kind 一视同仁，不再有 shell 专属的进程层收割通道）：
   * ① 下一次 LLM 请求的工具边界（STEP_HANDOFF）由 JobNotifier 落库注入
   *    （takePendingNotices；正文来自 readIncremental，即"一次自动化的 job_read"）；
   * ② 回合正常收尾时 JobNotifier 批量投出（takePendingNotices）。
   * 回合以 user_cancel / error 收尾不投递：挂起通知保留，下一次边界/收尾机会送达
   * （不在回合开始时作废——通知不能丢；记录随 TTL 清理）。
   *
   * 注意：`reported` 只在消息落库/入队**成功之后**才置位，因此这里的守卫
   * `if (record.reported) return` 不会把"读到了但没送达"的通知挡在门外。
   */
  markNoticePending(id: JobId): void {
    const record = this.jobs.get(id);
    if (!record || record.reported || !record.settled) return;
    record.noticePending = true;
  }

  /**
   * 快照当前增量游标（字节 offset + 消息 cursor）。
   *
   * 通知构建会"先读正文、后落库"，读的时候游标已经推进；如果落库失败要挂回重投，
   * 必须把游标恢复原样，否则重投只会读到空内容——通知就永久丢了内容。
   */
  snapshotReadCursor(id: JobId): { offset?: number; cursor?: string } {
    const record = this.jobs.get(id);
    return {
      ...(record?.modelReadOffset !== undefined ? { offset: record.modelReadOffset } : {}),
      ...(record?.modelReadCursor !== undefined ? { cursor: record.modelReadCursor } : {}),
    };
  }

  /** 回滚到快照状态（配合 snapshotReadCursor，用于通知落库失败）。 */
  restoreReadCursor(id: JobId, snapshot: { offset?: number; cursor?: string }): void {
    const record = this.jobs.get(id);
    if (!record) return;
    record.modelReadOffset = snapshot.offset;
    record.modelReadCursor = snapshot.cursor;
  }

  /**
   * 把游标推进到"当前最新"（内容已通过别的途径交付给模型时用）。
   *
   * 目前只有 job_send 的空闲回执用它：那一次的回复已经写在回执正文里，
   * 若不同步游标，下一次 job_read 会把同一段再给一遍。
   * 读一次拿到的 `nextCursor` 就是最新——读失败则静默保持原游标（宁可重复，不可漏）。
   */
  advanceReadCursorToLatest(id: JobId, sessionId: string): Promise<void> {
    // 无状态恢复路径（job 记录已被 TTL 清掉）没有 record 可推进游标：
    // 那条路径每次读都返回"最新一条"，不存在重复消费问题，直接跳过。
    const record = this.jobs.get(id);
    if (!record) return Promise.resolve();
    if (record.spec.sessionId !== sessionId) return Promise.resolve();
    if (isByteLogJobKind(record.spec.kind)) {
      // 字节日志类走 offset 游标，由读取本身推进，这里无需干预
      return Promise.resolve();
    }
    return record.spec
      .read({
        maxBytes: JOB_NOTICE_MAX_BYTES,
        ...(record.modelReadCursor ? { cursor: record.modelReadCursor } : {}),
      })
      .then((output) => {
        if (output.nextCursor !== undefined) record.modelReadCursor = output.nextCursor;
      })
      .catch(() => {
        /* 读失败保持原游标：下次 job_read 顶多重复一次，不会漏 */
      });
  }

  /**
   * 取出并清除该会话的挂起通知（只返回已结算且未被读取的记录）。
   * 调用方负责投递；投递即 markReported。
   */
  takePendingNotices(sessionId: string): JobSnapshot[] {
    const out: JobSnapshot[] = [];
    for (const id of this.sessionJobs.get(sessionId) ?? []) {
      const record = this.jobs.get(id);
      if (!record || !record.noticePending) continue;
      record.noticePending = false;
      if (!record.settled || record.reported) continue;
      out.push(this.toSnapshot(record));
    }
    return out;
  }

  hasActiveJobs(): boolean {
    for (const record of this.jobs.values()) {
      if (record.status === "running" || record.status === "stopping") return true;
    }
    return false;
  }

  /**
   * 会话销毁时取消并移除该会话全部 job。返回移除数量。
   * 取消最多等待 2s；超时后只移除登记，执行器可能仍在收尾。
   */
  async disposeSession(sessionId: string): Promise<number> {
    const ids = [...(this.sessionJobs.get(sessionId) ?? [])];
    if (ids.length === 0) return 0;

    const records = ids
      .map((id) => this.jobs.get(id))
      .filter((record): record is JobRecord => !!record);

    for (const record of records) {
      if (!record.settled) this.kill(record.id, sessionId, "session disposed");
    }

    await this.raceWithTimeout(
      Promise.all(records.map((record) => record.settledPromise)),
      2_000,
    );

    for (const record of records) {
      this.removeRecord(record);
    }
    void this.emitSnapshot(sessionId);
    return records.length;
  }

  private getRecord(id: JobId, sessionId?: string): JobRecord {
    const record = this.jobs.get(id);
    if (!record) throw new Error(`unknown job ${id}`);
    if (sessionId && record.spec.sessionId !== sessionId) {
      throw new Error(`job ${id} belongs to another session`);
    }
    return record;
  }

  private activeCount(sessionId: string): number {
    const ids = this.sessionJobs.get(sessionId);
    if (!ids) return 0;
    let count = 0;
    for (const id of ids) {
      const record = this.jobs.get(id);
      if (record && (record.status === "running" || record.status === "stopping")) {
        count += 1;
      }
    }
    return count;
  }

  private waitForSettled(
    record: JobRecord,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let finished = false;
      const cleanup = (): void => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = (): void => {
        cleanup();
        reject(new Error("wait aborted"));
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve();
      }, timeoutMs);
      timer.unref?.();

      signal?.addEventListener("abort", onAbort, { once: true });
      void record.settledPromise.then(() => {
        cleanup();
        resolve();
      });
    });
  }

  /** 有界等待一个 promise；超时或完成后都清掉定时器，避免 Jest/退出被挂住。 */
  private raceWithTimeout(
    promise: Promise<unknown>,
    timeoutMs: number,
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      let finished = false;
      const finish = (): void => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      void promise.then(finish, finish);
    });
  }

  /**
   * 终态记录的清理计时。
   *
   * 旧实现无条件 10 分钟 removeRecord：父会话被长工具阻塞、完成通知一直 pending 时，
   * 记录会被静默删掉，pending 通知随记录消失，模型手里的 job id 也永久失效
   * （2026-11-27 session-ea8e339a 实测）。现在分三档：
   * - 未上报且需要通知：24h 兜底，等通知投递/读取后的 markReported 再重排；
   * - 字节日志类：10 分钟（输出在磁盘日志里，记录只是索引）；
   * - 内存文本类（subagent 等）：24h，实际以 disposeSession 为主。
   */
  private scheduleCleanup(record: JobRecord): void {
    if (record.cleanupTimer) clearTimeout(record.cleanupTimer);
    const needsNotice = record.spec.notify !== false && !record.reported;
    const ttl = needsNotice
      ? JOB_UNREPORTED_MAX_MS
      : terminalRetentionMs(record.spec.kind);
    record.cleanupTimer = setTimeout(() => {
      record.cleanupTimer = undefined;
      if (!record.settled) return;
      this.removeRecord(record);
      this.bumpRevision(record.spec.sessionId);
    }, ttl);
    record.cleanupTimer.unref?.();
  }

  /**
   * 显式 id 校验（仅内部调用方使用）。
   *
   * 字符集与长度限制是为了让 id 安全地进入 REST 路径段、前端 tab key 与日志：
   * 铸造的 `session-<uuid>` 天然满足，但显式/导入的 session id 可能含空格等字符。
   */
  private assertExplicitJobId(id: JobId, explicit: boolean): void {
    if (!explicit) return;
    if (
      !id.startsWith("job-") ||
      id.length > 128 ||
      /[\s\\/:*?"<>|]/.test(id)
    ) {
      throw new Error(`invalid explicit job id: ${JSON.stringify(id)}`);
    }
  }

  /**
   * 取消看门狗：kill() 只负责"下刀"，终态由执行器的 done 结算。
   * 执行器漏掉 done（cancel 成功但进程/流永不收尾）时记录会永久停在 stopping，
   * 既占每会话配额，又让 1s 快照 ticker 常驻。到期仍未结算则兜底按 killed 收尾，
   * detail 留证便于排查是哪个执行器没有兑现 done 契约。
   */
  private armCancelWatchdog(record: JobRecord): void {
    this.clearCancelTimer(record);
    record.cancelTimer = setTimeout(() => {
      record.cancelTimer = undefined;
      if (record.settled) return;
      this.logger.warn(
        `job ${record.id} (kind: ${record.spec.kind}) did not settle within ${JOB_CANCEL_WATCHDOG_MS}ms after cancel; forcing killed`,
      );
      this.settle(record.id, {
        status: "killed",
        detail: "cancel watchdog: executor did not settle",
      });
    }, JOB_CANCEL_WATCHDOG_MS);
    record.cancelTimer.unref?.();
  }

  private clearCancelTimer(record: JobRecord): void {
    if (!record.cancelTimer) return;
    clearTimeout(record.cancelTimer);
    record.cancelTimer = undefined;
  }

  private removeRecord(record: JobRecord): void {
    // TTL timer 与 disposeSession 可能同时移除同一个 record：只处理第一次。
    if (this.jobs.get(record.id) !== record) return;
    if (record.cleanupTimer) {
      clearTimeout(record.cleanupTimer);
      record.cleanupTimer = undefined;
    }
    this.clearCancelTimer(record);
    this.jobs.delete(record.id);
    const ids = this.sessionJobs.get(record.spec.sessionId);
    if (ids) {
      ids.delete(record.id);
      if (ids.size === 0) this.sessionJobs.delete(record.spec.sessionId);
    }
    this.invokeHook(record.spec.onDisposed, `onDisposed(${record.id})`);
    void this.emitSnapshot(record.spec.sessionId);
  }

  private invokeHook(hook: (() => void) | undefined, label: string): void {
    if (!hook) return;
    try {
      hook();
    } catch (error: unknown) {
      this.logger.warn(`job ${label} threw: ${String(error)}`);
    }
  }

  private bumpRevision(sessionId: string): number {
    const next = (this.revisions.get(sessionId) ?? 0) + 1;
    this.revisions.set(sessionId, next);
    return next;
  }

  /** 有 active job 的会话每 1s 推一次全量快照（含日志大小）。 */
  private ensureSnapshotTicker(sessionId: string): void {
    if (this.snapshotTimers.has(sessionId)) return;
    const timer = setInterval(() => {
      if (this.activeCount(sessionId) === 0) {
        clearInterval(timer);
        this.snapshotTimers.delete(sessionId);
        return;
      }
      void this.emitSnapshot(sessionId);
    }, 1_000);
    timer.unref?.();
    this.snapshotTimers.set(sessionId, timer);
  }

  private async emitSnapshot(sessionId: string): Promise<void> {
    let jobs: JobSnapshot[];
    try {
      jobs = (await this.snapshot(sessionId)).jobs;
    } catch (error) {
      this.logger.warn(
        `build jobs snapshot failed (${sessionId}): ${String(error)}`,
      );
      return;
    }
    const revision = this.bumpRevision(sessionId);
    this.eventBus.emit<JobsSnapshotEvent>("jobs.changed", {
      sessionId,
      bootId: this.bootId,
      revision,
      timestamp: new Date().toISOString(),
      jobs,
    });
  }

  private toSnapshot(record: JobRecord): JobSnapshot {
    // 运行中的作业实时采样进度；终态已在 settleRecord 冻结一份（不覆盖）。
    if (
      record.spec.getProgress &&
      (record.status === "running" || record.status === "stopping")
    ) {
      try {
        const progress = record.spec.getProgress();
        if (progress) record.progress = progress;
      } catch {
        // 采样失败沿用最后已知值，不影响快照
      }
    }
    return {
      id: record.id,
      kind: record.spec.kind,
      label: record.spec.label,
      sessionId: record.spec.sessionId,
      status: record.status,
      ...(record.detail !== undefined ? { detail: record.detail } : {}),
      ...(record.spec.handle !== undefined ? { handle: record.spec.handle } : {}),
      startedAt: record.startedAt,
      ...(record.finishedAt !== undefined
        ? { finishedAt: record.finishedAt }
        : {}),
      ...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}),
      ...(record.logFilePath !== undefined
        ? { logFilePath: record.logFilePath }
        : {}),
      ...(record.logSize !== undefined ? { logSize: record.logSize } : {}),
      ...(record.progress !== undefined ? { progress: record.progress } : {}),
      reported: record.reported,
    };
  }
}

/**
 * 夹取 offset/maxBytes，避免模型传入 0、负数或超大值。
 *
 * 注意必须透传 `cursor` 与 `observe`：它们不是数值，无需夹取，但一旦被丢弃，
 * 增量游标就传不到执行器（每次读都会变成"从头全量"），通知也会误认领终态。
 */
function normalizeReadOptions(options: JobReadOptions): JobReadOptions {
  const normalized: JobReadOptions = {};
  if (options.offset !== undefined) {
    if (!Number.isFinite(options.offset)) {
      throw new Error("offset must be a finite number");
    }
    normalized.offset = Math.max(0, Math.floor(options.offset));
  }
  if (options.maxBytes !== undefined) {
    if (!Number.isFinite(options.maxBytes)) {
      throw new Error("maxBytes must be a finite number");
    }
    normalized.maxBytes = Math.min(
      JOB_READ_MAX_MAX_BYTES,
      Math.max(JOB_READ_MIN_MAX_BYTES, Math.floor(options.maxBytes)),
    );
  } else {
    normalized.maxBytes = JOB_READ_DEFAULT_MAX_BYTES;
  }
  if (options.cursor !== undefined) normalized.cursor = options.cursor;
  if (options.observe !== undefined) normalized.observe = options.observe;
  if (options.incremental !== undefined) normalized.incremental = options.incremental;
  return normalized;
}
