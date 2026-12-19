/**
 * 后台 Work 控制面的类型契约。
 *
 * ── 术语 ──
 * Work   = 控制面伞概念：模型可寻址的一切后台工作。
 * Job    = 执行类 Work：shell / remote-shell / transfer，地址 job-<uuid>。
 * Link   = 可寻址的工作身份：执行类 link 与 run 一一对应；会话类 link 的地址
 *          直接是 sessionId（子代理子会话 / 助手委派 web 会话）。
 *
 * ── 读取模型 ──
 * byte-log   ：有稳定字节空间，游标是 run 级 offset。
 * transcript ：输出按轮次重生成，游标是 link 级 turnId。
 * snapshot   ：每次整体重生成（transfer 进度 / 插件快照），无游标。
 *
 * ── 通知不变量 ──
 * 1. job/work 退出必须被 AI 知道，且恰好一次；
 * 2. 通知正文 = 一次自动化的 work_read（有游标只给增量）；
 * 3. 拉取/推送谁先交付谁提交游标并置 observed；已取消的 pending 通知不会复活；
 * 4. 同一投递批次的正文与 noticeSources 对齐；enqueue 由 ChatRunner 合并同来源消息。
 *
 * 本文件不持久化：WorkRegistry 是进程内控制面；会话类 link 的持久事实在
 * session store + transcript 里，执行类 work 随进程退出消失。
 */

export type WorkAddress = string;

export type WorkAddressKind = "job" | "session";

export type WorkStatus =
  | "running"
  | "stopping"
  | "completed"
  | "killed"
  | "failed"
  | "lost";

export type WorkTerminalStatus = Exclude<WorkStatus, "running" | "stopping">;

export type ReadModel = "byte-log" | "transcript" | "snapshot";

/** 内置 source：核心生产者注册；插件 source 走 `plugin:<pluginId>:<name>`。 */
export type CoreWorkSource =
  | "shell"
  | "remote-shell"
  | "transfer"
  | "subagent"
  | "session";

export type WorkSource = CoreWorkSource | `plugin:${string}`;

export type WorkUiGroup = "process" | "subagent" | "session" | "plugin";

/**
 * source 描述符：决定默认 readModel/notify/UI 分组/保留策略/地址类型。
 *
 * 新增内置 source 时必须注册 descriptor；插件只能注册 `plugin:` 命名空间，
 * 且 v1 固定 job 地址、只允许 byte-log / snapshot。
 */
export interface WorkSourceDescriptor {
  id: WorkSource;
  label: string;
  readModel: ReadModel;
  defaultNotify: boolean;
  uiGroup: WorkUiGroup;
  retention: "byte-log" | "transcript" | "link";
  addressKind: WorkAddressKind;
  capabilities: {
    send?: boolean;
    cancel?: boolean;
  };
  /** 该 source 的单次读取上限（字节）；缺省 WORK_READ_DEFAULT_MAX_BYTES，受框架硬上限夹取 */
  readMaxBytes?: number;
  owner: "core" | `plugin:${string}`;
}

export function isWorkTerminalStatus(
  status: WorkStatus,
): status is WorkTerminalStatus {
  return (
    status === "completed" ||
    status === "killed" ||
    status === "failed" ||
    status === "lost"
  );
}

/** 终态在内存中的保留时间：字节类跟日志文件走短 TTL；其余保留到会话销毁/24h。 */
export function readModelRetentionMs(readModel: ReadModel): number {
  return readModel === "byte-log"
    ? WORK_TERMINAL_TTL_MS
    : WORK_LONG_RETENTION_MS;
}

/** 单次读取的字节上限默认值与夹取范围（与 process read 保持一致） */
export const WORK_READ_DEFAULT_MAX_BYTES = 64 * 1024;
export const WORK_READ_MIN_MAX_BYTES = 1024;
/** 框架硬上限：任何 source 声明的 readMaxBytes 都不能超过它 */
export const WORK_READ_HARD_MAX_BYTES = 512 * 1024;
/** 兼容旧名：等同于框架硬上限 */
export const WORK_READ_MAX_MAX_BYTES = WORK_READ_HARD_MAX_BYTES;

/** 解析某个 work source 的生效读取上限：缺省默认值，并夹取在 [MIN, HARD_MAX] 内。 */
export function resolveWorkReadMaxBytes(
  descriptor?: Pick<WorkSourceDescriptor, "readMaxBytes">,
): number {
  const declared = descriptor?.readMaxBytes;
  const base =
    typeof declared === "number" && Number.isFinite(declared) && declared > 0
      ? Math.floor(declared)
      : WORK_READ_DEFAULT_MAX_BYTES;
  return Math.min(
    WORK_READ_HARD_MAX_BYTES,
    Math.max(WORK_READ_MIN_MAX_BYTES, base),
  );
}

/** 完成通知正文里携带的输出上限（尾部切片，关键信息在尾部）。 */
export const WORK_NOTICE_MAX_BYTES = 64 * 1024;

/** 完成通知内联正文上限：超过则不再携带正文，只给日志文件指针 */
export const WORK_NOTICE_INLINE_MAX_BYTES = 16 * 1024;
/** 完成通知内联正文行数上限 */
export const WORK_NOTICE_INLINE_MAX_LINES = 600;

/** 每个 owner 会话并发 running/stopping run 上限 */
export const WORK_MAX_CONCURRENT_PER_OWNER = 10;

/** 字节类终态 run 的保留时间（日志文件另有更长的磁盘保留） */
export const WORK_TERMINAL_TTL_MS = 10 * 60 * 1000;

/** transcript/snapshot 终态 run 的保留时间，也是未上报记录的硬上限 */
export const WORK_LONG_RETENTION_MS = 24 * 60 * 60 * 1000;

/** 未投递通知的兜底上限（与长保留一致） */
export const WORK_UNREPORTED_MAX_MS = WORK_LONG_RETENTION_MS;

/** 取消看门狗：kill 只置 stopping，执行器漏掉 done 时兜底 killed */
export const WORK_CANCEL_WATCHDOG_MS = 20_000;

/** 通知行 claim 租约：超时未交付视为失败，可被后续 flush 重新认领 */
export const WORK_NOTICE_LEASE_MS = 30_000;

export interface WorkReadOptions {
  /** 绝对字节偏移（byte-log）；缺省读尾部 */
  offset?: number;
  /** 单次最多返回字节数 */
  maxBytes?: number;
  /**
   * 本次读取是否代表"观察者已看到终态"（缺省 true）。
   * 通知预览 / UI viewer 传 false，不置 observed。
   */
  observe?: boolean;
  /**
   * 增量游标（transcript）。byte-log 用 offset，不用 cursor。
   */
  cursor?: string;
  /**
   * 本次是增量读取（work_read / 通知），不是"取当前结果"。
   * transcript 非增量返回"最后一条 assistant"，增量返回游标之后的内容。
   */
  incremental?: boolean;
  /**
   * 调用方中止信号。读取执行器应在开始读盘前检查；长读过程中可分段复查，
   * 让用户停止回合后不必等整次读取完成。
   */
  signal?: AbortSignal;
}

export interface WorkOutputRead {
  text: string;
  /** 本次实际读取起点 */
  offset: number;
  /** 下次增量读取起点（byte-log） */
  nextOffset: number;
  /** 读取时日志总大小 */
  size: number;
  truncated: boolean;
  /** 本次因超过单次读取上限而被丢弃的字节数（丢的是最早的部分） */
  droppedBytes?: number;
  logFilePath?: string;
  /** 下次增量读取的消息/轮次游标（transcript） */
  nextCursor?: string;
}

export interface WorkOutcome {
  status: WorkTerminalStatus;
  detail?: string;
  /** 终态兜底输出；读取器不可用时 work_read 用它 */
  output?: string;
  exitCode?: number | null;
}

export interface WorkProgress {
  done: number;
  total?: number;
  note?: string;
}

export interface WorkSendOptions {
  /**
   * 调用方中止信号。执行器必须在真正写入前检查；写入本身是同步系统调用时
   * 至少保证"已中止就不再开始写"，避免用户停止后还继续阻塞。
   */
  signal?: AbortSignal;
}

/**
 * work_send 的投递回执（accept-only）：
 * - delivered：字节流已写入（shell/remote stdin），不等待程序输出；
 * - queued：目标忙，消息已入队，等当前回合结束后的新回合；
 * - started：目标空闲，新回合已被接受——不代表回合完成，也不携带回复正文。
 * 回复统一通过 work.settled 通知或 work_read 获取。
 */
export type WorkSendDelivery = "delivered" | "queued" | "started";

export interface WorkSendResult {
  delivery: WorkSendDelivery;
  detail?: string;
  /** @deprecated accept-only 不再同步返回回复；保留字段仅为兼容旧执行器 */
  output?: string;
}

export interface WorkCursor {
  offset?: number;
  cursor?: string;
}

export interface WorkLink {
  address: WorkAddress;
  addressKind: WorkAddressKind;
  ownerSessionId: string;
  subjectSessionId?: string;
  source: WorkSource;
  sourceLabel: string;
  uiGroup: WorkUiGroup;
  readModel: ReadModel;
  label: string;
  handle?: string;
  createdAt: number;
  lastRunId?: string;
  status: WorkStatus;
  /** transcript 游标是 link 级：同一会话的多次 run 连续读取。 */
  cursor?: WorkCursor;
  /** 仅子代理：来自 parentId 投影，不是 live registry */
  recovered: boolean;
}

export interface WorkRun {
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
  /** 模型已读到终态 */
  observed: boolean;
  cursor: WorkCursor;
}

export interface WorkStartSpec {
  /** 缺省由 registry mint job-<uuid> */
  address?: WorkAddress;
  /** 缺省取 descriptor.addressKind */
  addressKind?: WorkAddressKind;
  ownerSessionId: string;
  /** subagent 子会话 / 助手目标 web 会话 */
  subjectSessionId?: string;
  source: WorkSource;
  label: string;
  /** 缺省取 descriptor.readModel */
  readModel?: ReadModel;
  /** 缺省取 descriptor.defaultNotify */
  notify?: boolean;
  /** 执行器句柄：processId / 子会话 id / runId / connection */
  handle?: string;
  logFilePath?: string;
  read: (opts: WorkReadOptions) => Promise<WorkOutputRead>;
  cancel?: (reason?: string) => void | Promise<void>;
  send?: (
    input: string,
    options?: WorkSendOptions,
  ) => Promise<WorkSendResult | void>;
  /** 结果已被 read/wait/consume 交付，或 kill 主动抑制通知；只调用一次 */
  onReported?: () => void;
  /** 终态 run 被 TTL 清理或 disposeSession 移除；只调用一次 */
  onDisposed?: () => void;
  getLogSize?: () => Promise<number | undefined>;
  getProgress?: () => WorkProgress | undefined;
  /** 执行器结算时 resolve；reject 视为 failed */
  done: Promise<WorkOutcome>;
}

export interface WorkSnapshot {
  /** 兼容字段：等于 ownerSessionId */
  sessionId: string;
  address: WorkAddress;
  addressKind: WorkAddressKind;
  runId: string;
  source: WorkSource;
  sourceLabel: string;
  uiGroup: WorkUiGroup;
  readModel: ReadModel;
  ownerSessionId: string;
  subjectSessionId?: string;
  label: string;
  status: WorkStatus;
  detail?: string;
  handle?: string;
  startedAt: number;
  finishedAt?: number;
  exitCode?: number | null;
  logFilePath?: string;
  logSize?: number;
  progress?: WorkProgress;
  observed: boolean;
  /** 仅子代理：来自 parentId 投影 */
  recovered: boolean;
}

export interface WorkListSnapshot {
  /** 进程启动标识；revision 只在同一 bootId 内单调 */
  bootId: string;
  revision: number;
  works: WorkSnapshot[];
}

export interface WorkSettledEvent {
  ownerSessionId: string;
  work: WorkSnapshot;
  /** 是否投递完成通知；已由 start 按 descriptor/显式值归一化 */
  notify: boolean;
}

/** 前端 work 快照流：一次带全量元数据，revision 在同一 bootId 内单调递增。 */
export interface WorkSnapshotEvent {
  ownerSessionId: string;
  bootId: string;
  revision: number;
  timestamp: string;
  works: WorkSnapshot[];
}
