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
  WORK_READ_DEFAULT_MAX_BYTES,
  WORK_READ_HARD_MAX_BYTES,
  WORK_READ_MIN_MAX_BYTES,
  WORK_TERMINAL_TTL_MS,
  WORK_UNREPORTED_MAX_MS,
  isWorkTerminalStatus,
  resolveWorkReadMaxBytes,
  type ReadModel,
  type WorkAddress,
  type WorkAddressKind,
  type WorkCursor,
  type WorkLink,
  type WorkListSnapshot,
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
 * - 只做控制面：地址、状态机、归属校验、每 owner 配额、TTL、observed/快照事件。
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

  private readonly revisions = new Map<string, number>();
  private readonly snapshotTimers = new Map<string, NodeJS.Timeout>();
  /** runId -> 消费式读取链：同一 run 的并发 work_read 串行，避免重复返回同一段 */
  private readonly readChains = new Map<string, Promise<unknown>>();
  /** runId -> 正在向模型交付终态的拉取路径（work_read / wait/read） */
  private readonly readClaims = new Set<string>();
  /** runId -> work_read 工具调用正在进行（覆盖 wait 到 readIncremental 的窗口） */
  private readonly readIntents = new Set<string>();
  /** runId -> 终态正文已经被某条交付路径取走（通知/read/wait） */
  private readonly contentDelivered = new Set<string>();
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
    }
  }

  getSourceRegistry(): WorkSourceRegistry {
    return this.sources;
  }

  /** 某个 work source 的生效读取上限（缺省 64KB，按 descriptor 声明并受硬上限夹取）。 */
  private readMaxBytesForSource(source: WorkSource): number {
    const descriptor = this.sources.has(source)
      ? this.sources.resolve(source)
      : undefined;
    return resolveWorkReadMaxBytes(descriptor);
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
   * `observe: false` 表示只读不认领（通知预览 / UI 看日志）。
   */
  async read(
    ref: WorkRef,
    ownerSessionId: string,
    options: WorkReadOptions = {},
  ): Promise<{ output: WorkOutputRead; work: WorkSnapshot }> {
    const record = this.getRecord(ref, ownerSessionId);
    const normalized = normalizeReadOptions(
      options,
      this.readMaxBytesForSource(record.link.source),
    );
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
    if (record.settled && normalized.observe !== false) {
      this.observeRecord(record);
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
      observe?: boolean;
      signal?: AbortSignal;
      /** false = preview，不推进 run/link 游标（通知 outbox 预构建用） */
      consume?: boolean;
    } = {},
  ): Promise<{ output: WorkOutputRead; work: WorkSnapshot; incremental: boolean }> {
    if (readOptions.signal?.aborted) {
      throw createAbortError("work read aborted");
    }
    const record = this.getRecord(ref, ownerSessionId);
    if (readOptions.consume === false) {
      return this.doReadIncremental(record, ownerSessionId, readOptions);
    }
    const claimRead =
      record.settled && readOptions.observe !== false;
    // 同一 run 的消费式读取串行：两个并发 work_read 不能都从同一游标
    // 返回同一段正文；第二个会看到第一个提交后的游标。
    return this.runOnRun(record.run.runId, async () => {
      let claimed = claimRead;
      if (
        claimRead &&
        !this.tryClaimReadDelivery(record.run.runId, ownerSessionId)
      ) {
        // 另一个拉取路径已经在交付终态：本次不得再返回同一段正文。
        return this.emptyIncrementalResult(record);
      }
      try {
        const result = await this.doReadIncremental(
          record,
          ownerSessionId,
          readOptions,
        );
        if (
          readOptions.observe !== false &&
          record.settled
        ) {
          if (!claimed) {
            claimed = this.tryClaimReadDelivery(
              record.run.runId,
              ownerSessionId,
            );
            if (!claimed) {
              // 读取期间通知通道已经接管正文：本次返回不得再暴露同一段。
              return this.emptyIncrementalResult(record);
            }
          }
          this.observeRecord(record);
          this.contentDelivered.add(record.run.runId);
          return { ...result, work: this.toSnapshot(record) };
        }
        return result;
      } finally {
        if (claimed) this.readClaims.delete(record.run.runId);
      }
    });
  }

  private emptyIncrementalResult(record: WorkRecord): {
    output: WorkOutputRead;
    work: WorkSnapshot;
    incremental: boolean;
  } {
    const size =
      record.link.readModel === "byte-log"
        ? (record.run.logSize ?? record.run.cursor.offset ?? 0)
        : 0;
    return {
      output: {
        text: "",
        offset: size,
        nextOffset: size,
        size,
        truncated: false,
      },
      work: this.toSnapshot(record),
      incremental: true,
    };
  }

  private async doReadIncremental(
    record: WorkRecord,
    ownerSessionId: string,
    readOptions: {
      observe?: boolean;
      signal?: AbortSignal;
      consume?: boolean;
    },
  ): Promise<{ output: WorkOutputRead; work: WorkSnapshot; incremental: boolean }> {
    if (readOptions.signal?.aborted) {
      throw createAbortError("work read aborted");
    }
    const consume = readOptions.consume !== false;
    // observed 由 readIncremental 在完整成功之后统一提交；执行器读取永远
    // 只读不认领，避免 abort/两次探测读提前把终态标成已观察。
    const specOptions = {
      observe: false,
      ...(readOptions.signal ? { signal: readOptions.signal } : {}),
    };
    const readModel = record.link.readModel;
    const ref: WorkRef = record.run.runId;
    const maxBytes = this.readMaxBytesForSource(record.link.source);

    if (readModel !== "byte-log") {
      const hadCursor =
        readModel === "transcript" && record.link.cursor?.cursor !== undefined;
      const result = await this.read(
        ref,
        ownerSessionId,
        {
          maxBytes,
          incremental: true,
          ...(hadCursor ? { cursor: record.link.cursor!.cursor } : {}),
          ...specOptions,
        },
      );
      if (consume && result.output.nextCursor !== undefined) {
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

    const incremental = record.run.cursor.offset !== undefined;
    const cursor = record.run.cursor.offset ?? 0;

    let result = await this.read(
      ref,
      ownerSessionId,
      { offset: cursor, maxBytes, ...specOptions },
    );
    let droppedBytes = 0;

    if (result.output.nextOffset < result.output.size) {
      const start = Math.max(cursor, result.output.size - maxBytes);
      droppedBytes = start - cursor;
      result = await this.read(
        ref,
        ownerSessionId,
        { offset: start, maxBytes, ...specOptions },
      );
    }
    if (consume) record.run.cursor.offset = result.output.nextOffset;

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

  /**
   * 非消费式增量预览（通知 outbox 预构建专用）：返回本次读取的 start/end 游标，
   * 但不推进 registry 游标。投递成功后再由 commitReadCursor 以 CAS 提交。
   */
  async previewIncremental(
    ref: WorkRef,
    ownerSessionId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{
    output: WorkOutputRead;
    work: WorkSnapshot;
    start: WorkCursor;
    end: WorkCursor;
  }> {
    const start = this.snapshotReadCursor(ref);
    const result = await this.readIncremental(ref, ownerSessionId, {
      consume: false,
      observe: false,
      signal: options.signal,
    });
    return {
      output: result.output,
      work: result.work,
      start,
      end: {
        ...(result.output.nextOffset !== undefined
          ? { offset: result.output.nextOffset }
          : {}),
        ...(result.output.nextCursor !== undefined
          ? { cursor: result.output.nextCursor }
          : {}),
      },
    };
  }

  /**
   * 通知投递成功后提交读取游标。
   *
   * CAS：只有当前游标仍等于预览起点时才提交；模型并发 work_read 或新 run
   * 已推进游标时直接跳过，绝不倒退。record 已 TTL/删除则 no-op。
   */
  commitReadCursor(
    ref: WorkRef,
    ownerSessionId: string,
    commit: { runId: string; start: WorkCursor; end: WorkCursor },
  ): void {
    const record = this.tryResolveRecord(ref);
    if (!record || record.link.ownerSessionId !== ownerSessionId) return;
    if (record.run.runId !== commit.runId) return;

    if (record.link.readModel === "byte-log") {
      const current = record.run.cursor.offset ?? 0;
      const start = commit.start.offset ?? 0;
      if (current !== start) return;
      if (commit.end.offset !== undefined) {
        record.run.cursor.offset = commit.end.offset;
      }
      return;
    }

    if (record.link.readModel !== "transcript") return;
    if (record.link.lastRunId !== commit.runId) return;
    const current = record.link.cursor?.cursor;
    if (current !== commit.start.cursor) return;
    if (commit.end.cursor !== undefined) {
      record.link.cursor = {
        ...(record.link.cursor ?? {}),
        cursor: commit.end.cursor,
      };
    }
  }

  /**
   * 有界等待。超时返回当前快照（不杀 work）。
   *
   * 这里不置 observed：等待只返回终态状态，不交付正文。真正的交付由随后的
   * work_read（读成功并提交游标）或 outbox 通知负责，谁先交付谁 claim。
   */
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
      this.observeRecord(record);
      return "already-finished";
    }

    record.run.status = "stopping";
    record.link.status = "stopping";
    this.observeRecord(record);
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

  /** 模型已看到终态（work_read / wait / 投递成功）。重复调用无副作用。 */
  markObserved(ref: WorkRef): void {
    const record = this.tryResolveRecord(ref);
    if (!record) return;
    this.observeRecord(record);
  }

  /**
   * 标记 work_read 工具调用开始/结束。
   *
   * 覆盖 wait_ms 等待到 readIncremental 真正 claim 之间的窗口：settle 通知看到
   * 这个 intent 就不再入队，把正文留给正在进行的读取。
   */
  beginReadIntent(ref: WorkRef, ownerSessionId: string): void {
    const record = this.tryResolveRecord(ref);
    if (!record || record.link.ownerSessionId !== ownerSessionId) return;
    this.readIntents.add(record.run.runId);
  }

  endReadIntent(ref: WorkRef): void {
    const record = this.tryResolveRecord(ref);
    if (record) this.readIntents.delete(record.run.runId);
  }

  /** settle 时判断是否已有模型读取路径在等待/读取；有则由 read 交付正文。 */
  hasActiveReadConsumer(ref: WorkRef, ownerSessionId: string): boolean {
    const record = this.tryResolveRecord(ref);
    if (!record || record.link.ownerSessionId !== ownerSessionId) return false;
    return (
      record.waiters > 0 ||
      this.readClaims.has(record.run.runId) ||
      this.readIntents.has(record.run.runId)
    );
  }

  /**
   * 拉取路径交付终态前的 claim：同一 run 只允许一个拉取路径（work_read /
   * wait_for_complete 等）把正文交给模型；失败方必须返回空内容。
   *
   * 这是同步 CAS，调用方必须在产生任何模型可见输出之前调用，并在读取/交付
   * 完成后 release。
   *
   * 与 outbox inject 的关系：inject 只在 STEP_HANDOFF（工具批次已结束）执行，
   * 同一 owner 不可能同时有 work_read，因此 inject append 不需要在这里 claim；
   * append 开始后按 delivery-wins 处理。未来任何新的并发读取入口都必须走本方法。
   */
  /** 标记该 run 的终态正文已经被一条交付路径取走。 */
  markContentDelivered(ref: WorkRef): void {
    const record = this.tryResolveRecord(ref);
    if (record) this.contentDelivered.add(record.run.runId);
  }

  isContentDelivered(ref: WorkRef): boolean {
    const record = this.tryResolveRecord(ref);
    return record ? this.contentDelivered.has(record.run.runId) : false;
  }

  tryClaimReadDelivery(ref: WorkRef, ownerSessionId: string): boolean {
    const record = this.tryResolveRecord(ref);
    if (!record || record.link.ownerSessionId !== ownerSessionId) return false;
    if (this.contentDelivered.has(record.run.runId)) return false;
    if (this.readClaims.has(record.run.runId)) return false;
    this.readClaims.add(record.run.runId);
    return true;
  }

  releaseReadDelivery(ref: WorkRef): void {
    const record = this.tryResolveRecord(ref);
    if (record) this.readClaims.delete(record.run.runId);
  }

  /**
   * 把 transcript 的读游标推进到当前最新（等待类路径已把最后一条结果交给模型）。
   * byte-log/snapshot 不适用：等待只交付最后一段，不能吞掉未读字节。
   */
  async advanceReadCursorToLatest(
    ref: WorkRef,
    ownerSessionId: string,
  ): Promise<void> {
    const record = this.tryResolveRecord(ref);
    if (!record || record.link.ownerSessionId !== ownerSessionId) return;
    if (record.link.readModel !== "transcript") return;
    const preview = await this.previewIncremental(ref, ownerSessionId);
    this.commitReadCursor(ref, ownerSessionId, {
      runId: record.run.runId,
      start: preview.start,
      end: preview.end,
    });
  }

  /** 快照某条记录的读游标（通知预览/提交用）。 */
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

  /** 快照当前游标（通知预览起点）。 */
  snapshotReadCursor(ref: WorkRef): WorkCursor {
    const record = this.tryResolveRecord(ref);
    return record ? this.cursorOf(record) : {};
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
   * 标记模型已看到终态：抑制通知（outbox 订阅 work.observed 取消 pending 行）、
   * 触发 onReported、重排 TTL。
   */
  private observeRecord(record: WorkRecord): void {
    if (record.run.observed) return;
    record.run.observed = true;
    this.fireReportedHook(record);
    this.eventBus.emit("work.observed", {
      ownerSessionId: record.link.ownerSessionId,
      address: record.run.address,
      runId: record.run.runId,
    });
    if (record.settled) this.scheduleCleanup(record);
  }

  private fireReportedHook(record: WorkRecord): void {
    if (record.reportedHookFired) return;
    record.reportedHookFired = true;
    this.invokeHook(record.spec.onReported, `onReported(${record.run.runId})`);
  }

  private runOnRun<T>(runId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.readChains.get(runId);
    const next = (previous ?? Promise.resolve())
      .catch(() => undefined)
      .then(task);
    this.readChains.set(runId, next);
    return next.finally(() => {
      if (this.readChains.get(runId) === next) {
        this.readChains.delete(runId);
      }
    });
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
    // 未 observed 的终态需要给 outbox 留出投递窗口；已 observed 的按 readModel TTL 回收。
    const needsNotice = record.notify && !record.run.observed;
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
    this.readClaims.delete(record.run.runId);
    this.readIntents.delete(record.run.runId);
    this.contentDelivered.delete(record.run.runId);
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
      recovered: record.link.recovered,
    };
  }
}

/**
 * 夹取 offset/maxBytes，避免模型传入 0、负数或超大值。
 * cursor / observe / incremental 不是数值，必须透传。
 *
 * maxReadBytes 是当前 source 的生效上限（默认 64KB，已夹取在 [MIN, HARD_MAX]）。
 */
function normalizeReadOptions(
  options: WorkReadOptions,
  maxReadBytes: number = WORK_READ_DEFAULT_MAX_BYTES,
): WorkReadOptions {
  const upper = Math.min(
    WORK_READ_HARD_MAX_BYTES,
    Math.max(WORK_READ_MIN_MAX_BYTES, Math.floor(maxReadBytes)),
  );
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
      upper,
      Math.max(WORK_READ_MIN_MAX_BYTES, Math.floor(options.maxBytes)),
    );
  } else {
    normalized.maxBytes = upper;
  }
  if (options.cursor !== undefined) normalized.cursor = options.cursor;
  if (options.observe !== undefined) normalized.observe = options.observe;
  if (options.incremental !== undefined) normalized.incremental = options.incremental;
  if (options.signal !== undefined) normalized.signal = options.signal;
  return normalized;
}
