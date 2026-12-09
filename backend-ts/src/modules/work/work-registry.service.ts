import {
  Injectable,
  Logger,
  OnApplicationShutdown,
  OnModuleDestroy,
} from "@nestjs/common";
import { EventBusService } from "../../common/events/event-bus.service";
import { APP_BOOT_ID } from "../../common/utils/boot-id.util";
import { mintId } from "../../common/utils/id.util";
import { createAbortError } from "../llm-core/utils/abort-error.util";
import {
  WORK_CANCEL_WATCHDOG_MS,
  WORK_LONG_RETENTION_MS,
  WORK_MAX_CONCURRENT_PER_OWNER,
  WORK_NOTICE_CLAIM_WATCHDOG_MS,
  WORK_NOTICE_MAX_BYTES,
  WORK_READ_DEFAULT_MAX_BYTES,
  WORK_READ_MAX_MAX_BYTES,
  WORK_READ_MIN_MAX_BYTES,
  WORK_TERMINAL_TTL_MS,
  WORK_UNREPORTED_MAX_MS,
  isWorkTerminalStatus,
  type ReadModel,
  type WorkAddress,
  type WorkAddressKind,
  type WorkCursor,
  type WorkLink,
  type WorkListSnapshot,
  type WorkNoticeState,
  type WorkOutcome,
  type WorkOutputRead,
  type WorkProgress,
  type WorkReadOptions,
  type WorkSendResult,
  type WorkSettledEvent,
  type WorkSnapshot,
  type WorkSnapshotEvent,
  type WorkSource,
  type WorkSourceDescriptor,
  type WorkStartSpec,
  type WorkStatus,
} from "./work.types";
import {
  WorkSourceRegistry,
} from "./work-source.registry";

export interface WorkNoticeClaim {
  claimId: string;
  ownerSessionId: string;
  address: WorkAddress;
  runId: string;
  snapshot: WorkSnapshot;
  cursor: WorkCursor;
}

export type WorkRef =
  | string
  | {
      address?: string;
      runId?: string;
    };

interface WorkRecord {
  run: {
    runId: string;
    address: WorkAddress;
    seq: number;
    status: WorkStatus;
    detail?: string;
    exitCode?: number | null;
    output?: string;
    startedAt: number;
    finishedAt?: number;
    logFilePath?: string;
    logSize?: number;
    progress?: WorkProgress;
    observed: boolean;
    notice: WorkNoticeState;
    cursor: WorkCursor;
  };
  link: WorkLink;
  spec: WorkStartSpec;
  notify: boolean;
  settled: boolean;
  reportedHookFired: boolean;
  waiters: number;
  settledPromise: Promise<void>;
  settledResolve: () => void;
  cleanupTimer?: NodeJS.Timeout;
  cancelTimer?: NodeJS.Timeout;
  claimTimer?: NodeJS.Timeout;
}

interface PendingClaim {
  claim: WorkNoticeClaim;
  record: WorkRecord;
}

/** start() 校验阶段的产物；提交阶段只读它做赋值，不再抛错。 */
interface PreparedStart {
  descriptor: WorkSourceDescriptor;
  addressKind: WorkAddressKind;
  readModel: ReadModel;
  address: WorkAddress;
  existingLink?: WorkLink;
  current?: WorkRecord;
}

/**
 * 后台 Work 控制面（进程内）。
 *
 * 设计边界：
 * - 不执行实际工作，不持有输出；read/cancel/send 都由生产者通过 start 传入的钩子提供。
 * - 不做存活探测：进程存活由执行器自己负责。
 * - 只做控制面：地址、状态机、归属校验、每 owner 配额、TTL、通知 claim/ack、快照事件。
 * - 不持久化：执行类 work 随进程退出消失；会话类 link 的持久事实在 session store +
 *   transcript 里（M2 的 resolver 负责懒恢复）。
 * - `source` 是描述符命名空间，不参与 if/switch；行为由 readModel / descriptor 决定。
 */
@Injectable()
export class WorkRegistryService
  implements OnModuleDestroy, OnApplicationShutdown
{
  private readonly logger = new Logger(WorkRegistryService.name);
  private readonly bootId = APP_BOOT_ID;

  private readonly records = new Map<string, WorkRecord>();
  private readonly links = new Map<WorkAddress, WorkLink>();
  /** address -> runId[]，按启动顺序 */
  private readonly addressRuns = new Map<WorkAddress, string[]>();
  /** address -> 当前 runId（list/get/read 默认目标） */
  private readonly currentRun = new Map<WorkAddress, string>();
  /** ownerSessionId -> address 集合 */
  private readonly ownerLinks = new Map<string, Set<WorkAddress>>();
  private readonly claims = new Map<string, PendingClaim>();

  private readonly revisions = new Map<string, number>();
  private readonly snapshotTimers = new Map<string, NodeJS.Timeout>();
  private shuttingDown = false;

  constructor(
    private readonly eventBus: EventBusService,
    private readonly sources: WorkSourceRegistry,
  ) {}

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
    for (const record of this.records.values()) {
      if (record.cleanupTimer) clearTimeout(record.cleanupTimer);
      if (record.cancelTimer) clearTimeout(record.cancelTimer);
      if (record.claimTimer) clearTimeout(record.claimTimer);
    }
  }

  getSourceRegistry(): WorkSourceRegistry {
    return this.sources;
  }

  /**
   * 注册一次后台运行。调用方必须在工作真正开始后、返回地址前调用。
   *
   * source 必须已注册；notify/readModel/addressKind 缺省取 descriptor。
   * 同 address 有 running/stopping run 时拒绝；全部终态后可在同一会话 link 上追加 run。
   */
  start(input: WorkStartSpec): WorkSnapshot {
    const prepared = this.validateStart(input);
    return this.commitStart(input, prepared);
  }

  /**
   * 校验阶段：只读，不得改动任何既有 link/run 状态。
   *
   * 曾经的实现把"旧 run 通知 supersede"放在配额检查之前，配额满被拒后旧通知
   * 就永久消失了。所有可能抛错的判断都必须留在本方法内。
   */
  private validateStart(input: WorkStartSpec): PreparedStart {
    if (!input.ownerSessionId) {
      throw new Error("work ownerSessionId is required");
    }
    if (!input.source) {
      throw new Error("work source is required");
    }
    if (!input.label) {
      throw new Error("work label is required");
    }

    const descriptor = this.sources.resolve(input.source);
    const addressKind = input.addressKind ?? descriptor.addressKind;
    const readModel = input.readModel ?? descriptor.readModel;
    this.assertReadModelAllowed(input.source, readModel);
    const address =
      input.address ??
      (addressKind === "job"
        ? (mintId("job-") as WorkAddress)
        : (() => {
            throw new Error(
              `work address is required for source "${input.source}" (addressKind: session)`,
            );
          })());
    this.assertAddress(address, addressKind, input.address !== undefined);

    const existingLink = this.links.get(address);
    if (existingLink && existingLink.ownerSessionId !== input.ownerSessionId) {
      throw new Error(`job ${address} belongs to another session`);
    }
    // 同一地址不能跨 source / 地址类型复用：readModel、UI 分组与通知语义都随
    // source 变化，静默改写会让旧 link 的读取方式与通知归属悄悄变掉。
    if (
      existingLink &&
      (existingLink.source !== input.source ||
        existingLink.addressKind !== addressKind)
    ) {
      throw new Error(
        `work address ${address} is already used by source "${existingLink.source}" (${existingLink.addressKind}); cannot reuse it for "${input.source}" (${addressKind})`,
      );
    }
    const current = this.currentRecord(address);
    if (current && (current.run.status === "running" || current.run.status === "stopping")) {
      throw new Error(`job ${address} is still running`);
    }
    if (this.activeCount(input.ownerSessionId) >= WORK_MAX_CONCURRENT_PER_OWNER) {
      throw new Error(
        `background job limit reached for this session (limit: ${WORK_MAX_CONCURRENT_PER_OWNER}); use work_stop to stop an unneeded job first`,
      );
    }

    return { descriptor, addressKind, readModel, address, existingLink, current };
  }

  /** 提交阶段：只做赋值，不抛错（supersede 旧通知也在这里，失败不会留下半套状态）。 */
  private commitStart(
    input: WorkStartSpec,
    prepared: PreparedStart,
  ): WorkSnapshot {
    const { descriptor, addressKind, readModel, address, existingLink, current } =
      prepared;

    // 同一 link 的新 run 启动：旧 run 尚未投出的通知不再单独投递。
    if (
      current &&
      current.settled &&
      current.run.notice.status === "pending"
    ) {
      current.run.notice = { ...current.run.notice, status: "superseded" };
    }

    const link: WorkLink =
      existingLink ??
      ({
        address,
        addressKind,
        ownerSessionId: input.ownerSessionId,
        subjectSessionId: input.subjectSessionId,
        source: input.source,
        sourceLabel: descriptor.label,
        uiGroup: descriptor.uiGroup,
        readModel,
        label: input.label,
        handle: input.handle,
        createdAt: Date.now(),
        status: "running",
        cursor: {},
        recovered: false,
      } satisfies WorkLink);

    link.source = input.source;
    link.sourceLabel = descriptor.label;
    link.uiGroup = descriptor.uiGroup;
    link.readModel = readModel;
    link.label = input.label;
    link.handle = input.handle;
    link.status = "running";

    const runId = mintId("run-");
    const seq = (this.addressRuns.get(address)?.length ?? 0) + 1;
    let settledResolve!: () => void;
    const settledPromise = new Promise<void>((resolve) => {
      settledResolve = resolve;
    });
    const notify = input.notify ?? descriptor.defaultNotify;

    const record: WorkRecord = {
      run: {
        runId,
        address,
        seq,
        status: "running",
        startedAt: Date.now(),
        observed: false,
        notice: { status: "none", attempts: 0 },
        cursor: {},
        logFilePath: input.logFilePath,
      },
      link,
      spec: { ...input, address, addressKind, readModel, notify },
      notify,
      settled: false,
      reportedHookFired: false,
      waiters: 0,
      settledPromise,
      settledResolve,
    };

    this.records.set(runId, record);
    this.links.set(address, link);
    const runIds = this.addressRuns.get(address) ?? [];
    runIds.push(runId);
    this.addressRuns.set(address, runIds);
    this.currentRun.set(address, runId);
    link.lastRunId = runId;
    let ownerSet = this.ownerLinks.get(input.ownerSessionId);
    if (!ownerSet) {
      ownerSet = new Set();
      this.ownerLinks.set(input.ownerSessionId, ownerSet);
    }
    ownerSet.add(address);

    void record.spec.done.then(
      (outcome) => this.settleRecord(record, outcome),
      (error: unknown) =>
        this.settleRecord(record, {
          status: "failed",
          detail: String(error instanceof Error ? error.message : error),
        }),
    );

    this.ensureSnapshotTicker(input.ownerSessionId);
    void this.emitSnapshot(input.ownerSessionId);
    return this.toSnapshot(record);
  }

  /** 执行器结算入口；first-wins，重复调用无副作用。 */
  settle(ref: WorkRef, outcome: WorkOutcome): void {
    const record = this.tryResolveRecord(ref);
    if (!record) return;
    this.settleRecord(record, outcome);
  }

  private settleRecord(record: WorkRecord, outcome: WorkOutcome): void {
    if (this.records.get(record.run.runId) !== record || record.settled) return;

    let status = outcome.status;
    let detail = outcome.detail;
    if (!isWorkTerminalStatus(status)) {
      const invalid = String(status);
      this.logger.warn(
        `work ${record.run.runId} settled with non-terminal status "${invalid}"; coerced to failed`,
      );
      status = "failed";
      detail = detail
        ? `${detail} (invalid terminal status: ${invalid})`
        : `invalid terminal status: ${invalid}`;
    }

    record.settled = true;
    record.run.status = status;
    record.run.detail = detail;
    record.run.exitCode = outcome.exitCode;
    record.run.output = outcome.output;
    record.run.finishedAt = Date.now();
    if (this.currentRun.get(record.run.address) === record.run.runId) {
      record.link.status = status;
    }

    if (record.spec.getProgress) {
      try {
        const progress = record.spec.getProgress();
        if (progress) record.run.progress = progress;
      } catch {
        // 进度采样失败不影响结算
      }
    }
    this.clearCancelTimer(record);
    if (record.waiters > 0) this.markObserved(record);
    record.settledResolve();

    this.scheduleCleanup(record);
    void this.emitSnapshot(record.link.ownerSessionId);
    this.eventBus.emit<WorkSettledEvent>("work.settled", {
      ownerSessionId: record.link.ownerSessionId,
      work: this.toSnapshot(record),
      notify: record.notify,
    });
  }

  /**
   * 非破坏性读取。终态读取会置 observed（抑制完成通知）；running 读取不置。
   */
  async read(
    ref: WorkRef,
    ownerSessionId: string,
    options: WorkReadOptions = {},
    readOptions: { markReported?: boolean } = {},
  ): Promise<{ output: WorkOutputRead; work: WorkSnapshot }> {
    const record = this.getRecord(ref, ownerSessionId);
    const normalized = normalizeReadOptions(options);
    if (normalized.signal?.aborted) {
      throw createAbortError("work read aborted");
    }

    let output: WorkOutputRead;
    try {
      output = await record.spec.read(normalized);
    } catch (error) {
      if ((error as { name?: string })?.name === "AbortError") throw error;
      if (record.settled && record.run.output !== undefined) {
        const text = record.run.output;
        output = {
          text,
          offset: 0,
          nextOffset: Buffer.byteLength(text, "utf8"),
          size: Buffer.byteLength(text, "utf8"),
          truncated: false,
          logFilePath: record.run.logFilePath,
        };
      } else {
        throw error;
      }
    }

    if (normalized.signal?.aborted) {
      // 读盘期间用户停止：不记录观察态、不推进游标，也不把输出交给模型。
      throw createAbortError("work read aborted");
    }

    if (output.logFilePath) record.run.logFilePath = output.logFilePath;
    if (record.link.readModel === "byte-log") record.run.logSize = output.size;
    if (record.settled && readOptions.markReported !== false) {
      this.markObserved(record);
    }

    return { output, work: this.toSnapshot(record) };
  }

  /**
   * 模型侧自动增量读取（work_read 专用）。
   *
   * - byte-log：从 run.cursor.offset 读未读部分；超上限只留末尾。
   * - transcript：从 link.cursor.cursor 读未读部分；执行器返回 nextCursor。
   * - snapshot：每次整体重生成，无游标。
   */
  async readIncremental(
    ref: WorkRef,
    ownerSessionId: string,
    readOptions: {
      markReported?: boolean;
      observe?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ output: WorkOutputRead; work: WorkSnapshot; incremental: boolean }> {
    if (readOptions.signal?.aborted) {
      throw createAbortError("work read aborted");
    }
    const record = this.getRecord(ref, ownerSessionId);
    const specOptions = {
      ...(readOptions.observe === false ? { observe: false } : {}),
      ...(readOptions.signal ? { signal: readOptions.signal } : {}),
    };
    const readModel = record.link.readModel;

    if (readModel !== "byte-log") {
      const hadCursor =
        readModel === "transcript" && record.link.cursor?.cursor !== undefined;
      const result = await this.read(
        ref,
        ownerSessionId,
        {
          maxBytes: WORK_NOTICE_MAX_BYTES,
          incremental: true,
          ...(hadCursor ? { cursor: record.link.cursor!.cursor } : {}),
          ...specOptions,
        },
        readOptions,
      );
      if (result.output.nextCursor !== undefined) {
        record.link.cursor = {
          ...(record.link.cursor ?? {}),
          cursor: result.output.nextCursor,
        };
      }
      return {
        ...result,
        incremental: hadCursor || result.output.nextCursor !== undefined,
      };
    }

    const maxBytes = WORK_READ_DEFAULT_MAX_BYTES;
    const incremental = record.run.cursor.offset !== undefined;
    const cursor = record.run.cursor.offset ?? 0;

    let result = await this.read(
      ref,
      ownerSessionId,
      { offset: cursor, maxBytes, ...specOptions },
      readOptions,
    );
    let droppedBytes = 0;

    if (result.output.nextOffset < result.output.size) {
      const start = Math.max(cursor, result.output.size - maxBytes);
      droppedBytes = start - cursor;
      result = await this.read(
        ref,
        ownerSessionId,
        { offset: start, maxBytes, ...specOptions },
        readOptions,
      );
    }
    record.run.cursor.offset = result.output.nextOffset;

    return {
      output: {
        ...result.output,
        droppedBytes,
        truncated:
          droppedBytes > 0 || result.output.nextOffset < result.output.size,
      },
      work: result.work,
      incremental,
    };
  }

  /** 有界等待。超时返回当前快照（不杀 work）；等待到终态会置 observed。 */
  async wait(
    ref: WorkRef,
    ownerSessionId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<WorkSnapshot> {
    const record = this.getRecord(ref, ownerSessionId);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error(
        `invalid wait timeout: expected a positive number, got ${JSON.stringify(timeoutMs)}`,
      );
    }

    if (!record.settled) {
      if (signal?.aborted) {
        throw createAbortError("work wait aborted");
      }
      record.waiters += 1;
      try {
        await this.waitForSettled(record, timeoutMs, signal);
      } finally {
        record.waiters = Math.max(0, record.waiters - 1);
      }
    }
    if (signal?.aborted) throw createAbortError("work wait aborted");
    if (record.settled) this.markObserved(record);
    return this.toSnapshot(record);
  }

  /**
   * 请求取消。终态返回 already-finished；运行中先置 stopping/observed，再调用执行器 cancel。
   * 实际终态由执行器 done 结算，避免把“已下刀”谎报成“已退出”。
   */
  kill(
    ref: WorkRef,
    ownerSessionId: string,
    reason?: string,
  ): "requested" | "already-finished" {
    const record = this.getRecord(ref, ownerSessionId);
    if (record.settled) {
      this.markObserved(record);
      return "already-finished";
    }

    record.run.status = "stopping";
    record.link.status = "stopping";
    this.markObserved(record);
    void this.emitSnapshot(record.link.ownerSessionId);
    this.armCancelWatchdog(record);

    try {
      const result = record.spec.cancel?.(reason);
      if (result && typeof (result as Promise<void>).then === "function") {
        void (result as Promise<void>).catch((error: unknown) => {
          this.logger.warn(`work ${record.run.runId} cancel rejected: ${String(error)}`);
          this.settleRecord(record, {
            status: "failed",
            detail: `cancel failed: ${String(error)}`,
          });
        });
      }
    } catch (error) {
      this.logger.warn(`work ${record.run.runId} cancel threw: ${String(error)}`);
      this.settleRecord(record, {
        status: "failed",
        detail: `cancel failed: ${String(error)}`,
      });
    }

    return "requested";
  }

  /**
   * 向运行中的 work 投递原始输入。无 send 钩子明确报错，而不是静默丢弃。
   * 终态 link 仍允许 send（session/subagent 续聊依赖此行为）。
   */
  async send(
    ref: WorkRef,
    ownerSessionId: string,
    input: string,
    signal?: AbortSignal,
  ): Promise<WorkSendResult> {
    if (signal?.aborted) {
      throw createAbortError("work send aborted");
    }
    const record = this.getRecord(ref, ownerSessionId);
    if (!record.spec.send) {
      throw new Error(
        `job ${record.run.address} (source: ${record.link.source}) does not support send`,
      );
    }
    const result = await record.spec.send(input, { signal });
    if (result && typeof result === "object" && "delivery" in result) {
      return result;
    }
    return { delivery: "delivered" };
  }

  list(ownerSessionId: string): WorkSnapshot[] {
    const addresses = this.ownerLinks.get(ownerSessionId);
    if (!addresses || addresses.size === 0) return [];
    const out: WorkSnapshot[] = [];
    for (const address of addresses) {
      const record = this.currentRecord(address);
      if (record) out.push(this.toSnapshot(record));
    }
    out.sort((a, b) => a.startedAt - b.startedAt);
    return out;
  }

  async snapshot(ownerSessionId: string): Promise<WorkListSnapshot> {
    const addresses = this.ownerLinks.get(ownerSessionId);
    if (!addresses || addresses.size === 0) {
      return {
        bootId: this.bootId,
        revision: this.revisions.get(ownerSessionId) ?? 0,
        works: [],
      };
    }

    const works = await Promise.all(
      [...addresses]
        .map((address) => this.currentRecord(address))
        .filter((record): record is WorkRecord => !!record)
        .map(async (record) => {
          let logSize = record.run.logSize;
          if (record.spec.getLogSize) {
            try {
              logSize = await record.spec.getLogSize();
            } catch {
              // 日志文件可能已被 GC：沿用最后已知大小
            }
          }
          return {
            ...this.toSnapshot(record),
            ...(logSize !== undefined ? { logSize } : {}),
          };
        }),
    );
    works.sort((a, b) => a.startedAt - b.startedAt);
    return {
      bootId: this.bootId,
      revision: this.revisions.get(ownerSessionId) ?? 0,
      works,
    };
  }

  get(ref: WorkRef, ownerSessionId?: string): WorkSnapshot | null {
    const record = this.tryResolveRecord(ref);
    if (!record) return null;
    if (ownerSessionId && record.link.ownerSessionId !== ownerSessionId) {
      throw new Error(`job ${record.run.address} belongs to another session`);
    }
    return this.toSnapshot(record);
  }

  has(ref: WorkRef): boolean {
    return this.tryResolveRecord(ref) !== undefined;
  }

  /** 兼容投影：observed + 通知 delivered/suppressed。 */
  markReported(ref: WorkRef): void {
    const record = this.tryResolveRecord(ref);
    if (!record) return;
    this.markObserved(record);
  }

  markNoticePending(ref: WorkRef): void {
    const record = this.tryResolveRecord(ref);
    if (!record || record.run.observed || !record.settled) return;
    if (record.run.notice.status === "none") {
      record.run.notice = { ...record.run.notice, status: "pending" };
    }
  }

  /**
   * 原子 claim 一批待投递通知。
   *
   * 与旧 takePendingNotices 的区别：claim 时保留记录、捕获游标、启动 claim watchdog；
   * 投递成功 ack(delivered)，失败 ack(retry) 恢复 pending + 游标。
   *
   * 【`record.run.observed` 过滤 === "已读即不投"，这是唯一的去重闸门】
   *
   * 模型用 work_read 读到终态时 markObserved 会置 observed=true，这里直接跳过，
   * 所以"同一批工具里先读、批次结束再投递"不会重复通知。**不需要再加锁或读取
   * 租约**：claim 与"正在进行中的 work_read"在真实时序下互斥（三个投递时机都要求
   * 回合空闲/工具批次结束/回合收尾，而 work_read 只存在于同一回合的进行中），
   * 详见 markObserved 上的说明。审计时若在 API 层构造出 claim 与 read 的并发，
   * 那只是"接口可组合"，不是系统里可达的时序。
   */
  claimPendingNotices(
    ownerSessionId: string,
    consumerId: string,
  ): WorkNoticeClaim[] {
    this.expireStaleClaims();
    const addresses = this.ownerLinks.get(ownerSessionId);
    if (!addresses || addresses.size === 0) return [];
    const out: WorkNoticeClaim[] = [];
    for (const address of addresses) {
      const record = this.currentRecord(address);
      if (!record) continue;
      if (!record.settled || record.run.observed) continue;
      if (record.run.notice.status !== "pending") continue;

      record.run.notice.status = "claimed";
      record.run.notice.claimedAt = Date.now();
      record.run.notice.claimedBy = consumerId;
      record.run.notice.attempts += 1;
      const cursor = this.cursorOf(record);
      record.run.notice.cursorAtClaim = cursor;

      const claim: WorkNoticeClaim = {
        claimId: mintId("claim-"),
        ownerSessionId,
        address,
        runId: record.run.runId,
        snapshot: this.toSnapshot(record),
        cursor,
      };
      this.claims.set(claim.claimId, { claim, record });
      this.armNoticeClaimWatchdog(claim.claimId, record);
      out.push(claim);
    }
    return out;
  }

  ackNotice(
    claimId: string,
    result: { delivered: boolean; retry?: boolean; error?: string },
  ): void {
    const pending = this.claims.get(claimId);
    if (!pending) return;
    this.claims.delete(claimId);
    const { record, claim } = pending;
    if (record.claimTimer) {
      clearTimeout(record.claimTimer);
      record.claimTimer = undefined;
    }

    if (result.delivered) {
      record.run.notice = {
        ...record.run.notice,
        status: "delivered",
      };
      record.run.observed = true;
      this.fireReportedHook(record);
      this.scheduleCleanup(record);
    } else {
      record.run.notice = {
        ...record.run.notice,
        status: (result.retry ?? true) ? "pending" : "none",
      };
      // 按认领时的 record 回滚，不按 address 解析——同一地址可能已开新 run。
      this.restoreClaimCursor(record, claim.cursor);
    }
    void this.emitSnapshot(record.link.ownerSessionId);
  }

  hasPendingNotices(ownerSessionId: string): boolean {
    const addresses = this.ownerLinks.get(ownerSessionId);
    if (!addresses) return false;
    for (const address of addresses) {
      const record = this.currentRecord(address);
      if (!record || record.run.observed || !record.settled) continue;
      if (record.run.notice.status === "pending") return true;
    }
    return false;
  }

  /** 快照某条记录的读游标（通知认领/回滚用）。 */
  private cursorOf(record: WorkRecord): WorkCursor {
    return {
      ...(record.run.cursor.offset !== undefined
        ? { offset: record.run.cursor.offset }
        : {}),
      ...(record.link.cursor?.cursor !== undefined
        ? { cursor: record.link.cursor.cursor }
        : {}),
    };
  }

  /** 快照当前游标（通知落库失败时回滚用）。 */
  snapshotReadCursor(ref: WorkRef): WorkCursor {
    const record = this.tryResolveRecord(ref);
    return record ? this.cursorOf(record) : {};
  }

  /**
   * 按认领时捕获的 record 回滚游标。
   *
   * - offset 是 run 级：只回写认领的那条 run，天然不会串到新 run；
   * - cursor（transcript）是 link 级：只有 link 仍指向这条 run 时才回滚。
   *   否则旧 claim 迟到的 retry / watchdog 会把旧游标写进新 run，造成重复读取
   *   或把已交付内容重新投递。宁可少回滚一次（最多重复少量内容），不回退新 run。
   */
  private restoreClaimCursor(record: WorkRecord, cursor: WorkCursor): void {
    if (cursor.offset !== undefined) record.run.cursor.offset = cursor.offset;
    else delete record.run.cursor.offset;

    if (record.link.lastRunId !== record.run.runId) return;
    if (cursor.cursor !== undefined) {
      record.link.cursor = {
        ...(record.link.cursor ?? {}),
        cursor: cursor.cursor,
      };
    } else if (record.link.cursor) {
      delete record.link.cursor.cursor;
    }
  }

  /** 兼容入口：按当前 run 解析后回滚；旧 claim 请走 restoreClaimCursor。 */
  restoreReadCursor(ref: WorkRef, cursor: WorkCursor): void {
    const record = this.tryResolveRecord(ref);
    if (!record) return;
    this.restoreClaimCursor(record, cursor);
  }

  /**
   * 把游标推进到"当前最新"（内容已通过别的途径交付给模型时用）。
   * 只对 transcript 生效；byte-log 由读取本身推进。
   */
  async advanceReadCursorToLatest(ref: WorkRef, ownerSessionId: string): Promise<void> {
    const record = this.tryResolveRecord(ref);
    if (!record) return;
    if (record.link.ownerSessionId !== ownerSessionId) return;
    if (record.link.readModel === "byte-log") return;
    try {
      const output = await record.spec.read({
        maxBytes: WORK_NOTICE_MAX_BYTES,
        // transcript 读取器只有增量模式才返回 nextCursor；缺了它游标永远不前进。
        incremental: true,
        ...(record.link.cursor?.cursor !== undefined
          ? { cursor: record.link.cursor.cursor }
          : {}),
      });
      if (output.nextCursor !== undefined) {
        record.link.cursor = {
          ...(record.link.cursor ?? {}),
          cursor: output.nextCursor,
        };
      }
    } catch {
      // 读失败保持原游标：下次 work_read 顶多重复一次，不会漏
    }
  }

  hasActiveJobs(): boolean {
    for (const record of this.records.values()) {
      if (
        record.run.status === "running" ||
        record.run.status === "stopping"
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * 会话销毁：取消并移除该会话 owner 或 subject 的全部 work link。
   * 取消最多等待 2s；超时后只移除登记，执行器可能仍在收尾。
   */
  async disposeSession(sessionId: string): Promise<number> {
    const addresses = new Set<WorkAddress>();
    for (const [address, link] of this.links) {
      if (link.ownerSessionId === sessionId || link.subjectSessionId === sessionId) {
        addresses.add(address);
      }
    }
    if (addresses.size === 0) return 0;

    const records: WorkRecord[] = [];
    for (const address of addresses) {
      for (const runId of this.addressRuns.get(address) ?? []) {
        const record = this.records.get(runId);
        if (record) records.push(record);
      }
    }
    for (const record of records) {
      if (!record.settled) this.kill(record.run.address, record.link.ownerSessionId, "session disposed");
    }
    await this.raceWithTimeout(
      Promise.all(records.map((record) => record.settledPromise)),
      2_000,
    );
    for (const record of records) this.removeRecord(record);
    return addresses.size;
  }

  private getRecord(ref: WorkRef, ownerSessionId?: string): WorkRecord {
    const record = this.tryResolveRecord(ref);
    if (!record) {
      const address = typeof ref === "string" ? ref : ref.address ?? ref.runId ?? "";
      throw new Error(`unknown job ${address}`);
    }
    if (ownerSessionId && record.link.ownerSessionId !== ownerSessionId) {
      throw new Error(`job ${record.run.address} belongs to another session`);
    }
    return record;
  }

  private tryResolveRecord(ref: WorkRef): WorkRecord | undefined {
    if (typeof ref === "string") {
      const byRun = this.records.get(ref);
      if (byRun) return byRun;
      const runId = this.currentRun.get(ref);
      return runId ? this.records.get(runId) : undefined;
    }
    if (ref.runId) return this.records.get(ref.runId);
    if (ref.address) {
      const runId = this.currentRun.get(ref.address);
      return runId ? this.records.get(runId) : undefined;
    }
    return undefined;
  }

  private currentRecord(address: string): WorkRecord | undefined {
    const runId = this.currentRun.get(address);
    return runId ? this.records.get(runId) : undefined;
  }

  private activeCount(ownerSessionId: string): number {
    const addresses = this.ownerLinks.get(ownerSessionId);
    if (!addresses) return 0;
    let count = 0;
    for (const address of addresses) {
      const record = this.currentRecord(address);
      if (
        record &&
        (record.run.status === "running" || record.run.status === "stopping")
      ) {
        count += 1;
      }
    }
    return count;
  }

  /**
   * 标记模型已看到终态：抑制通知、触发 onReported、重排 TTL。
   *
   * 【为什么 claimed 时不改成 suppressed —— 这不是缺陷，请勿"修复"】
   *
   * 看起来像漏洞：这里观察到 `claimed` 就不覆盖状态，于是"模型已经读到了，
   * 但通知仍在投递中"会同时成立，好像会产生"读后重复通知"。**在真实调用时序
   * 下这个组合不可达**，原因见 claimPendingNotices 的注释：
   *
   * - 通知的三个投递时机（work.settled 且会话空闲 / STEP_HANDOFF 且工具批次
   *   全部结束 / chat.turn_finished 且回合收尾）都与"同一回合内的 work_read
   *   仍在 await"互斥；
   * - work_read 又受 ownerSessionId 校验，只能读本会话的 work。
   *
   * 因此 claim 之后不可能再出现"读取成功"，也就没有"读到之后还要撤销投递"的
   * 时序。真正会发生的正向场景是：模型在同一批工具里读完终态 → 批次结束 →
   * 下次 claim 时该记录 `observed=true`，被 claimPendingNotices 的过滤直接跳过。
   *
   * 如果未来出现跨回合/跨会话的旁路读取（例如 bot 直读、外部管理面），上面的
   * 互斥前提会被打破；到那时**不要**用"读取租约 + TTL"这类新状态兜底，应显式
   * 指定线性化点（谁先提交算数），并为此写可达性测试。
   */
  private markObserved(record: WorkRecord): void {
    if (record.run.observed) return;
    record.run.observed = true;
    if (
      record.run.notice.status !== "delivered" &&
      record.run.notice.status !== "claimed"
    ) {
      record.run.notice = { ...record.run.notice, status: "suppressed" };
    }
    this.fireReportedHook(record);
    if (record.settled) this.scheduleCleanup(record);
  }

  private fireReportedHook(record: WorkRecord): void {
    if (record.reportedHookFired) return;
    record.reportedHookFired = true;
    this.invokeHook(record.spec.onReported, `onReported(${record.run.runId})`);
  }

  private waitForSettled(
    record: WorkRecord,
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
        reject(createAbortError("work wait aborted"));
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

  private scheduleCleanup(record: WorkRecord): void {
    if (record.cleanupTimer) clearTimeout(record.cleanupTimer);
    const needsNotice =
      record.notify &&
      !record.run.observed &&
      (record.run.notice.status === "pending" ||
        record.run.notice.status === "claimed" ||
        record.run.notice.status === "none");
    const ttl = needsNotice
      ? WORK_UNREPORTED_MAX_MS
      : record.link.readModel === "byte-log"
        ? WORK_TERMINAL_TTL_MS
        : WORK_LONG_RETENTION_MS;
    record.cleanupTimer = setTimeout(() => {
      record.cleanupTimer = undefined;
      if (!record.settled) return;
      this.removeRecord(record);
    }, ttl);
    record.cleanupTimer.unref?.();
  }

  private removeRecord(record: WorkRecord): void {
    if (this.records.get(record.run.runId) !== record) return;
    if (record.cleanupTimer) {
      clearTimeout(record.cleanupTimer);
      record.cleanupTimer = undefined;
    }
    this.clearCancelTimer(record);
    if (record.claimTimer) {
      clearTimeout(record.claimTimer);
      record.claimTimer = undefined;
    }
    this.records.delete(record.run.runId);

    const address = record.run.address;
    const runIds = this.addressRuns.get(address);
    if (runIds) {
      const index = runIds.indexOf(record.run.runId);
      if (index >= 0) runIds.splice(index, 1);
      if (runIds.length === 0) this.addressRuns.delete(address);
    }
    if (this.currentRun.get(address) === record.run.runId) {
      const remaining = this.addressRuns.get(address);
      const next = remaining?.[remaining.length - 1];
      if (next) this.currentRun.set(address, next);
      else this.currentRun.delete(address);
    }

    const link = this.links.get(address);
    if (!this.addressRuns.has(address)) {
      this.links.delete(address);
      const ownerSet = link ? this.ownerLinks.get(link.ownerSessionId) : undefined;
      ownerSet?.delete(address);
      if (ownerSet && ownerSet.size === 0) {
        this.ownerLinks.delete(link!.ownerSessionId);
      }
    }

    this.invokeHook(record.spec.onDisposed, `onDisposed(${record.run.runId})`);
    void this.emitSnapshot(link?.ownerSessionId ?? record.link.ownerSessionId);
  }

  private invokeHook(hook: (() => void) | undefined, label: string): void {
    if (!hook) return;
    try {
      hook();
    } catch (error: unknown) {
      this.logger.warn(`work ${label} threw: ${String(error)}`);
    }
  }

  private armCancelWatchdog(record: WorkRecord): void {
    this.clearCancelTimer(record);
    record.cancelTimer = setTimeout(() => {
      record.cancelTimer = undefined;
      if (record.settled) return;
      this.logger.warn(
        `work ${record.run.runId} (source: ${record.link.source}) did not settle within ${WORK_CANCEL_WATCHDOG_MS}ms after cancel; forcing killed`,
      );
      this.settleRecord(record, {
        status: "killed",
        detail: "cancel watchdog: executor did not settle",
      });
    }, WORK_CANCEL_WATCHDOG_MS);
    record.cancelTimer.unref?.();
  }

  private clearCancelTimer(record: WorkRecord): void {
    if (!record.cancelTimer) return;
    clearTimeout(record.cancelTimer);
    record.cancelTimer = undefined;
  }

  private armNoticeClaimWatchdog(claimId: string, record: WorkRecord): void {
    if (record.claimTimer) clearTimeout(record.claimTimer);
    record.claimTimer = setTimeout(() => {
      record.claimTimer = undefined;
      const pending = this.claims.get(claimId);
      if (!pending) return;
      this.claims.delete(claimId);
      if (record.run.notice.status === "claimed") {
        record.run.notice = { ...record.run.notice, status: "pending" };
        this.restoreClaimCursor(record, pending.claim.cursor);
      }
    }, WORK_NOTICE_CLAIM_WATCHDOG_MS);
    record.claimTimer.unref?.();
  }

  private expireStaleClaims(): void {
    const now = Date.now();
    for (const [claimId, pending] of this.claims) {
      const claimedAt = pending.record.run.notice.claimedAt ?? 0;
      if (now - claimedAt < WORK_NOTICE_CLAIM_WATCHDOG_MS) continue;
      this.claims.delete(claimId);
      if (pending.record.run.notice.status === "claimed") {
        pending.record.run.notice = {
          ...pending.record.run.notice,
          status: "pending",
        };
        this.restoreClaimCursor(pending.record, pending.claim.cursor);
      }
    }
  }

  private assertReadModelAllowed(source: WorkSource, readModel: ReadModel): void {
    const descriptor = this.sources.resolve(source);
    if (descriptor.owner !== "core" && readModel !== "byte-log" && readModel !== "snapshot") {
      throw new Error(
        `plugin work source ${source} cannot use readModel "${readModel}" in v1`,
      );
    }
  }

  private assertAddress(
    address: string,
    addressKind: WorkAddressKind,
    explicit: boolean,
  ): void {
    if (!explicit) return;
    if (addressKind === "job") {
      if (
        !address.startsWith("job-") ||
        address.length > 128 ||
        /[\s\\/:*?"<>|]/.test(address)
      ) {
        throw new Error(`invalid explicit work address: ${JSON.stringify(address)}`);
      }
      return;
    }
    if (!address.trim() || address.length > 256 || /[\s/\\]/.test(address)) {
      throw new Error(`invalid session work address: ${JSON.stringify(address)}`);
    }
  }

  private bumpRevision(ownerSessionId: string): number {
    const next = (this.revisions.get(ownerSessionId) ?? 0) + 1;
    this.revisions.set(ownerSessionId, next);
    return next;
  }

  private ensureSnapshotTicker(ownerSessionId: string): void {
    if (this.snapshotTimers.has(ownerSessionId)) return;
    const timer = setInterval(() => {
      if (this.activeCount(ownerSessionId) === 0) {
        clearInterval(timer);
        this.snapshotTimers.delete(ownerSessionId);
        return;
      }
      void this.emitSnapshot(ownerSessionId);
    }, 1_000);
    timer.unref?.();
    this.snapshotTimers.set(ownerSessionId, timer);
  }

  private async emitSnapshot(ownerSessionId: string): Promise<void> {
    // 先分配 revision 再异步组装：否则两个并发 emit 里，先开始但后完成的旧列表
    // 会拿到更大的 revision，前端按 revision 比较时反而接受旧状态（例如把
    // running 的子代理覆盖成 completed）。先 bump 可保证旧快照的 revision 更小。
    const revision = this.bumpRevision(ownerSessionId);
    let works: WorkSnapshot[];
    try {
      works = (await this.snapshot(ownerSessionId)).works;
    } catch (error) {
      this.logger.warn(
        `build work snapshot failed (${ownerSessionId}): ${String(error)}`,
      );
      return;
    }
    this.eventBus.emit<WorkSnapshotEvent>("work.changed", {
      ownerSessionId,
      bootId: this.bootId,
      revision,
      timestamp: new Date().toISOString(),
      works,
    });
  }

  private toSnapshot(record: WorkRecord): WorkSnapshot {
    if (
      record.spec.getProgress &&
      (record.run.status === "running" || record.run.status === "stopping")
    ) {
      try {
        const progress = record.spec.getProgress();
        if (progress) record.run.progress = progress;
      } catch {
        // 采样失败沿用最后已知值
      }
    }
    const reported =
      record.run.observed ||
      record.run.notice.status === "delivered" ||
      record.run.notice.status === "suppressed";
    return {
      sessionId: record.link.ownerSessionId,
      address: record.run.address,
      addressKind: record.link.addressKind,
      runId: record.run.runId,
      source: record.link.source,
      sourceLabel: record.link.sourceLabel,
      uiGroup: record.link.uiGroup,
      readModel: record.link.readModel,
      ownerSessionId: record.link.ownerSessionId,
      ...(record.link.subjectSessionId !== undefined
        ? { subjectSessionId: record.link.subjectSessionId }
        : {}),
      label: record.link.label,
      status: record.run.status,
      ...(record.run.detail !== undefined ? { detail: record.run.detail } : {}),
      ...(record.link.handle !== undefined ? { handle: record.link.handle } : {}),
      startedAt: record.run.startedAt,
      ...(record.run.finishedAt !== undefined
        ? { finishedAt: record.run.finishedAt }
        : {}),
      ...(record.run.exitCode !== undefined
        ? { exitCode: record.run.exitCode }
        : {}),
      ...(record.run.logFilePath !== undefined
        ? { logFilePath: record.run.logFilePath }
        : {}),
      ...(record.run.logSize !== undefined ? { logSize: record.run.logSize } : {}),
      ...(record.run.progress !== undefined ? { progress: record.run.progress } : {}),
      observed: record.run.observed,
      noticeStatus: record.run.notice.status,
      reported,
      recovered: record.link.recovered,
    };
  }
}

/**
 * 夹取 offset/maxBytes，避免模型传入 0、负数或超大值。
 * cursor / observe / incremental 不是数值，必须透传。
 */
function normalizeReadOptions(options: WorkReadOptions): WorkReadOptions {
  const normalized: WorkReadOptions = {};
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
      WORK_READ_MAX_MAX_BYTES,
      Math.max(WORK_READ_MIN_MAX_BYTES, Math.floor(options.maxBytes)),
    );
  } else {
    normalized.maxBytes = WORK_READ_DEFAULT_MAX_BYTES;
  }
  if (options.cursor !== undefined) normalized.cursor = options.cursor;
  if (options.observe !== undefined) normalized.observe = options.observe;
  if (options.incremental !== undefined) normalized.incremental = options.incremental;
  if (options.signal !== undefined) normalized.signal = options.signal;
  return normalized;
}
