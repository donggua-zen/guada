/**
 * 通用后台作业的类型契约。
 *
 * 执行器（shell / subagent / workflow / remote / pty）只负责真正的工作；
 * JobRegistry 负责稳定 id、状态、读取、取消、归属和完成通知。
 *
 * ── 作业完成后的结果交付：三条路径，靠 `reported` 收口互斥 ──
 * 不变量：**job 退出必须被 AI 知道，且恰好一次**。通知本质是"一次自动化的 job_read"——
 * 正文由 registry.readIncremental 产出（有游标只给增量），读取推进已读游标但**不**认领终态。
 *
 * 1. settle 时会话仍在跑 → markNoticePending；JobNotifier 在下一次 LLM 请求的
 *    工具边界（STEP_HANDOFF）落库为回合内消息（不结束当前回合）。
 *    所有 kind 一视同仁（含 shell / remote-shell）——过去它们由进程层 turn.stopping
 *    收割，那条通道已取消。
 * 2. 会话空闲 → JobNotifier 立即投递，以新回合送达。
 * 3. 回合正常收尾时仍未投出的挂起通知 → 批量投出（user_cancel / error 收尾不投递，
 *    挂起保留到下一次边界/收尾机会，不会在回合开始时作废）。
 * 4. 模型主动 job_read：**读到终态**才置 reported 并抑制上面的通知（内容已到手）；
 *    仍 running 时只推进已读增量，绝不抑制。
 *
 * 同一批次（同一边界或同一次收尾）的多个作业合并成**一条消息、多个 text block**，
 * 避免模型在一条消息里逐个处理 N 个独立请求（见 job-notice-batch.ts）。
 *
 * 注意：registry.takePendingNotices 在 STEP_HANDOFF 边界与回合收尾都会被调用；
 * 标记 reported 只在消息落库/入队**成功之后**，失败则挂回 pending 重投。
 */

export type JobId = `job-${string}`;

export type JobKind =
  | "shell"
  | "remote-shell"
  | "pty"
  | "subagent"
  | "workflow"
  | "scheduler"
  | "transfer";

export type JobStatus =
  | "running"
  | "stopping"
  | "completed"
  | "killed"
  | "failed"
  | "lost";

export type JobTerminalStatus = Exclude<JobStatus, "running" | "stopping">;

/**
 * 运行时判定（编译期靠 JobTerminalStatus 挡，但执行器返回的 outcome 来自异步通道）。
 * settle() 用它做守卫：非终态一律按 failed 结算，避免记录停在 running 却已 settled
 * （那样会永久占用每会话配额，且 1s 快照 ticker 永远停不下来）。
 */
export function isJobTerminalStatus(
  status: JobStatus,
): status is JobTerminalStatus {
  return (
    status === "completed" ||
    status === "killed" ||
    status === "failed" ||
    status === "lost"
  );
}

/** 默认静默的 kind：结果已由工具返回值或目标会话回合交付，不需要额外唤醒一回合。 */
const SILENT_NOTIFY_KINDS: ReadonlySet<JobKind> = new Set([
  "workflow",
  "scheduler",
]);

/**
 * notify 的唯一默认值来源（显式传入优先）。
 * JobRegistryService.start 用它归一化，投递侧（JobNotifier）只信归一化后的布尔值——
 * 避免"哪些 kind 不通知"在注册与投递两处各写一份。
 */
export function defaultJobNotify(kind: JobKind): boolean {
  return !SILENT_NOTIFY_KINDS.has(kind);
}

/**
 * 字节日志类 kind：输出有稳定字节空间（offset/nextOffset 可靠）。
 * shell / remote-shell / pty 追加写日志文件；subagent / workflow / scheduler / transfer
 * 是内存文本（每次读取整体重生成），没有稳定的字节偏移，也不产生 logSize。
 *
 * transfer 是"进度报告"类：read() 每次都返回当前最新进度，天然适合内存文本语义，
 * 不落日志文件（大文件写进度日志只会制造垃圾）。
 */
export function isByteLogJobKind(kind: JobKind): boolean {
  return kind === "shell" || kind === "remote-shell" || kind === "pty";
}

/** 单次读取的字节上限默认值与夹取范围（与 process read 保持一致） */
export const JOB_READ_DEFAULT_MAX_BYTES = 64 * 1024;
export const JOB_READ_MIN_MAX_BYTES = 1024;
export const JOB_READ_MAX_MAX_BYTES = 512 * 1024;

/**
 * 完成通知正文里携带的输出上限（尾部切片，关键信息在尾部）。
 * 与 JOB_READ_DEFAULT_MAX_BYTES 对齐；超出时正文带截断说明，模型用 job_read 追读。
 */
export const JOB_NOTICE_MAX_BYTES = 64 * 1024;

/** 每会话并发 running/stopping 作业上限 */
export const JOB_MAX_CONCURRENT_PER_SESSION = 10;

/** 终态 job 在内存中的保留时间（日志文件另有更长的磁盘保留） */
export const JOB_TERMINAL_TTL_MS = 10 * 60 * 1000;

/**
 * 内存文本类 kind（subagent/workflow/scheduler/transfer）的终态保留时间。
 *
 * 这类 job 的“输出”是每次读取重新生成的（subagent 读子会话 JSONL，workflow/scheduler
 * 读各自存储），记录本身只占一份元数据，没有字节日志 —— 10 分钟 TTL 会让模型手里的
 * job id 在长回合里迅速失效。保留 24 小时作为硬上限，实际清理仍以会话销毁为主。
 */
export const JOB_MEMORY_TEXT_RETENTION_MS = 24 * 60 * 60 * 1000;

/**
 * 未上报（reported=false）且需要通知的终态 job 的兜底上限。
 *
 * 正常路径：完成通知投递成功 → markReported → 按 kind 的 retention 计时。
 * 兜底路径：父会话长时间没有 step 边界/正常收尾（长工具阻塞），通知一直 pending。
 * 这类记录不能按 10 分钟删（会连通知带结果一起丢），但也不能无限留 —— 24 小时后
 * 硬删，此时确定性 id / 子会话 transcript 仍可恢复结果。
 */
export const JOB_UNREPORTED_MAX_MS = 24 * 60 * 60 * 1000;

/** 终态保留时长：字节日志类跟日志文件走短 TTL；内存文本类保留到会话销毁（硬上限 24h）。 */
export function terminalRetentionMs(kind: JobKind): number {
  return isByteLogJobKind(kind)
    ? JOB_TERMINAL_TTL_MS
    : JOB_MEMORY_TEXT_RETENTION_MS;
}

/**
 * 取消看门狗：kill() 只把状态置 stopping，终态由执行器的 done 结算。
 * 执行器若漏掉 done（cancel 成功但进程/流永不收尾），记录会永久停在 stopping，
 * 既占每会话配额，又让 1s 快照 ticker 常驻。到期仍未结算则兜底按 killed 收尾。
 * 20s 的取值覆盖：shell 的 SIGTERM→2s→SIGKILL 升级、workflow 的 5s 宽限 + terminate、
 * subagent 的流 abort 收尾。
 */
export const JOB_CANCEL_WATCHDOG_MS = 20_000;

export interface JobReadOptions {
  /** 绝对字节偏移；缺省读尾部 */
  offset?: number;
  /** 单次最多返回字节数 */
  maxBytes?: number;
  /**
   * 本次读取是否代表"观察者已看到终态"（缺省 true）。
   *
   * 执行器据此决定要不要把 job 标成已通告（reported），从而抑制完成通知。
   * - 模型主动 job_read：true —— 内容已到手，不必再通知；
   * - 通知构建：false —— 正文还没落库，此时标记会让失败后的重投被 rejected。
   */
  observe?: boolean;
  /**
   * 增量游标（内存文本类 job）：只返回该游标**之后**的内容。
   *
   * 与 offset 的分工：offset 是字节空间（字节日志类），cursor 是消息空间
   * （子代理每轮一条 assistant 消息）。两者互斥，执行器按自己的 kind 选其一。
   */
  cursor?: string;
  /**
   * 本次是**增量**读取（job_read / 通知），不是"取当前结果"。
   *
   * 区别只在内存文本类（subagent）上有意义：
   * - 非增量（`read`）：给"这个 job 的结果"（最后一条 assistant 正文），
   *   供 settle 校验与外部读取使用；
   * - 增量（`readIncremental`）：给"游标之后的全部未读"，即使游标尚未建立。
   */
  incremental?: boolean;
}

export interface JobOutputRead {
  text: string;
  /** 本次实际读取起点 */
  offset: number;
  /** 下次增量读取起点 */
  nextOffset: number;
  /** 读取时日志总大小 */
  size: number;
  truncated: boolean;
  /**
   * 本次因超过单次读取上限而被丢弃的字节数（丢的是最早的部分）。
   * 0/缺省表示没有丢弃。job_read 据此告诉模型「跳过了多少，完整内容在日志文件里」。
   */
  droppedBytes?: number;
  logFilePath?: string;
  /**
   * 下次增量读取的**消息级**游标（内存文本类 job 专用，目前只有 subagent）。
   *
   * 内存文本每次整体重生成，没有稳定的字节空间可推进，所以增量按"读到哪条消息"记。
   * 执行器填本次交付到的最后一条消息 id，registry 存进 record.modelReadCursor；
   * 字节日志类不填（继续用 offset/nextOffset）。
   */
  nextCursor?: string;
}

export interface JobOutcome {
  status: JobTerminalStatus;
  detail?: string;
  /** 终态兜底输出；读取器不可用时 job_read 用它 */
  output?: string;
  exitCode?: number | null;
}

/**
 * 作业进度快照（可选；目前只有 transfer 提供）。
 *
 * 与 logSize 的分工：logSize 是"已产出字节"（日志类语义），progress 是"任务进度"
 * （done/total + 一句人读摘要），用于前端进度条与百分比。note 由执行器拼好
 * （如 "17.3 MB/s · ETA 00:01:42"），前端不再重复算速率/本地化。
 */
export interface JobProgress {
  /** 已完成量（字节 / 条目数，由执行器定义） */
  done: number;
  /** 总量；未知时不传（前端显示不确定态进度条） */
  total?: number;
  /** 简短摘要，供 UI 直接展示 */
  note?: string;
}

/**
 * send 的投递回执词汇
 *
 * - delivered：已原样投递（字节流类写 stdin；hook 未返回结构化结果时的缺省）
 * - queued：目标正运行（子代理），消息入其会话队列，当前工具批次结束后
 *   以**新回合**送达（不注入当前请求）
 * - started：目标空闲，已开启新回合并等待其完成
 */
export type JobSendDelivery = "delivered" | "queued" | "started";

export interface JobSendResult {
  delivery: JobSendDelivery;
  /** 附加说明（队列深度等），供工具回执拼装 */
  detail?: string;
  /** started 路径的回合回复正文（job_send 直接回给模型，免去二次 job_read） */
  output?: string;
}

export interface JobStartSpec {
  kind: JobKind;
  label: string;
  sessionId: string;
  /**
   * 显式作业 id（可选）。缺省由 registry 随机铸造（`job-<uuid>`）。
   *
   * 目前只有 subagent 使用确定性地址 `job-<subSessionId>`：子会话 id 全局唯一且持久，
   * 记录被 TTL/重启清掉后仍可从 id 解析回子会话，读回结果与续聊（无状态恢复）。
   * 其他 kind 不要传——shell/remote 的进程已死、workflow 的快照在内存，确定性 id
   * 只会增加陈旧 id 误命中的风险。
   */
  id?: JobId;
  /** 执行器句柄：本地 processId / 远程 r:conn:pid / 子会话 id / runId */
  handle?: string;
  /** 日志文件路径（可选；远程为远端路径） */
  logFilePath?: string;
  /**
   * 是否投递完成通知。缺省按 kind 决定（见 defaultJobNotify：workflow / scheduler 默认
   * 静默，其余默认通知）；前台工具结果已交付时可显式设 false 抑制。
   */
  notify?: boolean;
  read: (opts: JobReadOptions) => Promise<JobOutputRead>;
  cancel: (reason?: string) => void | Promise<void>;
  /**
   * 可选：向运行中的作业投递**原始输入**。字节流类（shell / remote-shell / pty）直接写
   * stdin——换行与控制字符由调用方自带，执行器不做协议层加工；子代理类运行中注入
   * 步边界、空闲开新回合。可返回 JobSendResult 描述投递语义（缺省视为 delivered）。
   * 缺省表示该类作业不支持 send（registry 会明确报错，而不是静默丢弃）。
   */
  send?: (input: string) => Promise<JobSendResult | void>;
  /** 结果已被 read/wait/consume 交付，或 kill 主动抑制通知；只调用一次 */
  onReported?: () => void;
  /** 终态 job 被 TTL 清理或 disposeSession 移除；只调用一次 */
  onDisposed?: () => void;
  /** 可选：实时日志大小（shell 用 fs.stat；remote 返回最后已知值） */
  getLogSize?: () => Promise<number | undefined>;
  /**
   * 可选：实时进度（同步、只读内存字段）。与 getLogSize 同一采样点（前端 1s 快照 ticker），
   * 供 UI 画百分比/速率/ETA。缺省表示该执行器不提供进度。
   */
  getProgress?: () => JobProgress | undefined;
  /** 执行器结算时 resolve；reject 视为 failed */
  done: Promise<JobOutcome>;
}

export interface JobSnapshot {
  id: JobId;
  kind: JobKind;
  label: string;
  sessionId: string;
  status: JobStatus;
  detail?: string;
  handle?: string;
  startedAt: number;
  finishedAt?: number;
  exitCode?: number | null;
  logFilePath?: string;
  logSize?: number;
  /** 实时进度（仅提供 getProgress 的执行器；running 时由 1s 快照刷新） */
  progress?: JobProgress;
  reported: boolean;
}

export interface JobListSnapshot {
  /**
   * 进程启动标识（全局 APP_BOOT_ID）。revision 只在同一 bootId 内单调，进程重启后归零；
   * 前端靠它识别"该重置"，否则会把新进程的低 revision 快照当成过期快照永久丢弃
   * （UI 卡在不存在的 running 作业上）。与会话流事件的 streamBootId 同一真相。
   */
  bootId: string;
  revision: number;
  jobs: JobSnapshot[];
}

export interface JobSettledEvent {
  sessionId: string;
  job: JobSnapshot;
  /** 是否投递完成通知；缺省值已在 JobRegistryService.start 按 kind 归一化 */
  notify: boolean;
}

/** 前端 jobs 快照流：一次带全量元数据，revision 在同一 bootId 内单调递增。 */
export interface JobsSnapshotEvent {
  sessionId: string;
  /** 见 JobListSnapshot.bootId：变化即后端重启，前端忽略 revision 直接采用 */
  bootId: string;
  revision: number;
  timestamp: string;
  jobs: JobSnapshot[];
}
