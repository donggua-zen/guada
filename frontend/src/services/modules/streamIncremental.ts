/**
 * 增量补拉（断点续传）：恢复时只取缺失尾部，就地应用到现有树。
 *
 * 背景：P1 之后恢复能正确触发，但修复手段是"整页重拉 + 全量 fold"——重拉最近 N 轮、
 * 重建整棵树、滚动深度塌回 N 轮。P2 让恢复优先走增量：
 *
 *   已应用水位 appliedSeq ──(seq > appliedSeq)──▶ 后端增量批 ──▶ 并入现有树
 *
 * 何时回退整页重拉（任一成立即放弃增量）：
 * - 本地没有水位（从未成功加载过内容）；
 * - 本地有多个未闭合回合（说明状态可疑，无法确定批次该从哪个回合接续）；
 * - 缺口超过单批上限（`hasMoreAfter`）——多轮追补的收益不值得，行为也更难预测；
 * - 日志回绕/换代：`tailSeq < appliedSeq`（日志比本地水位短）或批尾越过日志尾
 *   （torn 尾截断后 seq 复用、清空记录后重建，都会让 seq 重新从 0/1 开始）；
 * - 接缝不连续：批首不是 `appliedSeq + 1`，或批内 seq 跳号——说明读路径漏了事件
 *   （陈旧锚点索引会静默跳过/截断），继续应用会得到与整页重拉不一致的树；
 * - 水位停在当前未闭合回合之前：批首事件可能属于更早回合。领域消息事件
 *   （assistant/message、user/message）不带 turnId，归属只由 turn 括号界定；
 *   用当前回合播种会把上一回合的尾部消息挂进当前回合（串台）；
 * - 拉取期间回合集合变化（live turn_end/turn_start 先于 HTTP 返回）：播种所依赖的
 *   "唯一未闭合回合"已过期，且批次会晚于 live 帧进入 eventLog，re-fold 顺序失真；
 * - 应用过程抛错（投影异常）。
 *
 * 空批语义（seq 是日志位置，必须区分三种"空"）：
 * - `tailSeq === appliedSeq`：确实追平；
 * - `tailSeq > appliedSeq`：readTail 与 tailSeq 读取之间有并发追加（或索引读不完整），
 *   重试一次；仍空则不推进水位（不能把未返回的事件当成已应用），回退整页重拉；
 * - `tailSeq < appliedSeq`：日志回绕，按上面的回绕处理。
 *
 * 水位推进规则：
 * - 批次应用后推进到 `endSeq`；若已追平日志尾（`endSeq >= tailSeq`）则推进到 `tailSeq`。
 * - 只增不减（store.setAppliedSeq 内部取 max）；回绕恢复后由整页重拉路径
 *   `resetAppliedSeq` 显式复位。
 */
import { applyEventsIncremental } from "./streamProjector";
import type {
  ProjectionStats,
  ProjectorChunk,
  ProjectorSessionStore,
} from "./streamProjector";
import type { SessionProjectionPatch } from "@/types/session";
import type { Turn } from "@/types/message";

/** 后端增量批（GET /sessions/:id/events/tail 响应） */
export interface EventsTailBatch {
  events: ProjectorChunk[];
  endSeq: number;
  tailSeq: number;
  hasMoreAfter: boolean;
}

export interface CatchUpStore extends ProjectorSessionStore {
  getAppliedSeq(sessionId: string): number | undefined;
  setAppliedSeq(sessionId: string, seq: number): void;
}

export interface CatchUpResult {
  status: "applied" | "needs-full-reload" | "cancelled";
  /** status === "applied" 时本批应用的事件（供调用方刷上下文统计等） */
  events?: ProjectorChunk[];
  /** 回退原因（日志/诊断用） */
  reason?: string;
  /** 已拿到 batch 时的事件数（含回退分支；未拿到 batch 时缺省） */
  fetchedEvents?: number;
  /** 批处理统计：applied 分支为投影结果；回退分支尽量带 turnsBefore 供上层日志 */
  stats?: ProjectionStats;
}

/** 单批上限：与后端 MAX_TAIL_EVENTS_DEFAULT 对齐 */
export const INCREMENTAL_TAIL_LIMIT = 500;

/**
 * 空批但日志尾超前时的最大请求次数。
 * 允许一次重试以吸收"readTail 返回后、tailSeq 读取前"的并发追加；
 * 仍空则说明读路径没覆盖缺口（如陈旧索引静默截断），整页重拉兜底。
 */
const TAIL_FETCH_ATTEMPTS = 2;

/** 本地未闭合回合（turn/start 已到但 turn/finish 未到） */
function openTurns(turns: Turn[]): Turn[] {
  return turns.filter((t) => t.state?.isWorking === true);
}

/** 回合括号事件（turn/start | turn/resume | turn/finish）：播种窗口的唯一合法边界 */
function isTurnBoundaryEvent(ev: ProjectorChunk): boolean {
  return (
    ev.type === "turn/start" ||
    ev.type === "turn/resume" ||
    ev.type === "turn/finish"
  );
}

/** 回合边界事件携带的 turnId（领域事件 data.turnId） */
function eventTurnId(ev: ProjectorChunk): string | undefined {
  const data = (ev as { data?: { turnId?: unknown } }).data;
  return typeof data?.turnId === "string" ? data.turnId : undefined;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** tail 批 = 已落库领域事件，必须逐条带有限 seq（缺 seq 说明响应形状异常） */
function hasEventSeqs(events: ProjectorChunk[]): boolean {
  return events.every((e) => isFiniteNumber((e as { seq?: unknown }).seq));
}

/** 空批已追平时只写 loaded（无投影可提交）；真实 store 走单次 commit，测试替身直写字段 */
function markSessionLoaded(store: CatchUpStore, sessionId: string): void {
  const patch: SessionProjectionPatch = { loaded: true };
  if (typeof store.commitSessionProjection === "function") {
    store.commitSessionProjection(sessionId, patch);
    return;
  }
  store.getSessionState(sessionId).loaded = true;
}

/**
 * 尝试增量补拉。
 *
 * @param fetchTail 由调用方注入（真实实现走 message.api.fetchSessionEventsTail）
 */
export async function catchUpIncrementally(args: {
  store: CatchUpStore;
  sessionId: string;
  fetchTail: (opts: { afterSeq: number; limit: number }) => Promise<EventsTailBatch>;
  limit?: number;
  /** 连接补发是否覆盖本地游标（hub 缺口标记）；缺省视为无缺口 */
  hasStreamGap?: (sessionId: string) => boolean;
  /** 请求所属加载作用域是否仍有效；缺省视为有效，过期时不应用或回退 */
  isCurrent?: () => boolean;
  /** 真正应用非空批前同步调用（commit 之前；供调用方盖占位）；取消/空批/回退不调用 */
  beforeApply?: () => void;
  /** true 时 loaded:true 与投影同一次 commit（空批已追平则单独提交 loaded） */
  markLoaded?: boolean;
}): Promise<CatchUpResult> {
  const {
    store,
    sessionId,
    fetchTail,
    hasStreamGap,
    isCurrent = () => true,
    beforeApply,
    markLoaded,
  } = args;
  const limit = args.limit ?? INCREMENTAL_TAIL_LIMIT;

  /** 已拿到 batch 时的事件数（events 不是数组时无法计数 → undefined） */
  const fetchedOf = (b: EventsTailBatch | undefined): number | undefined =>
    b && Array.isArray(b.events) ? b.events.length : undefined;
  /** 回退整页重拉：尽量带上 fetchedEvents / turnsBefore 供上层日志诊断 */
  const fullReload = (reason: string, fetched?: number): CatchUpResult => {
    const before = store.getTurns(sessionId)?.length ?? 0;
    return {
      status: "needs-full-reload",
      reason,
      ...(fetched !== undefined ? { fetchedEvents: fetched } : {}),
      stats: {
        events: fetched ?? 0,
        applied: 0,
        iterations: 0,
        turnsBefore: before,
        turnsAfter: before,
      },
    };
  };

  if (!isCurrent()) return { status: "cancelled" };

  // 补发起点越过了本地游标 → 水位不可信，只能整页重拉
  if (hasStreamGap?.(sessionId)) {
    return fullReload("stream-gap");
  }

  const appliedSeq = store.getAppliedSeq(sessionId);
  if (appliedSeq === undefined) {
    return fullReload("no-watermark");
  }

  const turns = store.getTurns(sessionId) ?? [];
  const open = openTurns(turns);
  if (open.length > 1) {
    return fullReload("multiple-open-turns");
  }
  // 拉取前快照未闭合回合集合：拉取期间 live 帧可能把当前回合收尾并开启新回合，
  // 批次归因（"唯一未闭合回合"）随即过期（见下方守卫）。
  const openTurnIdsBeforeFetch = open.map((t) => t.id).join("\u0000");

  // 取批 + 结构校验。空批但日志尾超前时重试一次（并发追加/索引读不完整）。
  let batch: EventsTailBatch | undefined;
  for (let attempt = 0; attempt < TAIL_FETCH_ATTEMPTS; attempt += 1) {
    // 首次请求与空批重试都必须仍属于当前加载作用域。
    if (!isCurrent()) return { status: "cancelled" };
    try {
      batch = await fetchTail({ afterSeq: appliedSeq, limit });
    } catch {
      // 切换会话会中止在途请求；取消不是需要全量回退的网络失败。
      if (!isCurrent()) return { status: "cancelled" };
      return fullReload("fetch-failed");
    }
    if (!isCurrent()) return { status: "cancelled" };

    // 拉取期间 connected 帧才把缺口标记立起来（onopen 先于补发首帧到达）→ 再查一次
    if (hasStreamGap?.(sessionId)) {
      return fullReload("stream-gap", fetchedOf(batch));
    }

    if (!Array.isArray(batch?.events)) {
      return fullReload("bad-response");
    }
    if (!isFiniteNumber(batch.endSeq) || !isFiniteNumber(batch.tailSeq)) {
      return fullReload("bad-response", batch.events.length);
    }
    if (!hasEventSeqs(batch.events)) {
      return fullReload("bad-response", batch.events.length);
    }

    // 日志回绕/换代：日志尾退到本地水位之前（截断修复后 seq 复用、清空后重建），
    // 或批尾越过日志尾（索引读到旧代次内容）。继续增量会永久盲区/重复错配。
    if (
      batch.tailSeq < appliedSeq ||
      (batch.events.length > 0 && batch.endSeq > batch.tailSeq)
    ) {
      return fullReload("log-rewound", batch.events.length);
    }

    if (batch.hasMoreAfter) {
      // 缺口超过单批：整页重拉更可预测（也避免多轮追补期间的并发写入交错）
      return fullReload("gap-too-large", batch.events.length);
    }

    if (batch.events.length > 0) break;

    // 空批：tailSeq === appliedSeq 才是真追平。tail 超前说明本次没读到缺口，
    // 先重试；仍空则说明读路径覆盖不到（如陈旧索引静默截断）→ 整页重拉。
    if (batch.tailSeq === appliedSeq) {
      if (markLoaded) markSessionLoaded(store, sessionId);
      const before = store.getTurns(sessionId)?.length ?? 0;
      return {
        status: "applied",
        events: [],
        fetchedEvents: 0,
        stats: {
          events: 0,
          applied: 0,
          iterations: 0,
          turnsBefore: before,
          turnsAfter: before,
        },
      };
    }
  }

  if (!batch || batch.events.length === 0) {
    return fullReload("read-gap", batch ? batch.events.length : undefined);
  }

  // 拉取期间回合集合变化（live turn_end/turn_start 先于 HTTP 返回）：批次的归因前提
  // 已过期——播种用的"唯一未闭合回合"可能已经收尾，且批次会晚于这些 live 帧进入
  // eventLog，下一次 load-more re-fold 会按错误顺序折叠。只能整页重拉。
  const openAfterFetch = openTurns(store.getTurns(sessionId) ?? []);
  if (openAfterFetch.map((t) => t.id).join("\u0000") !== openTurnIdsBeforeFetch) {
    return fullReload("turn-changed-during-fetch", batch.events.length);
  }

  const firstSeq = (batch.events[0] as { seq: number }).seq;
  // 接缝：批首必须紧接本地水位，否则中间有本地从未应用的事件
  if (firstSeq !== appliedSeq + 1) {
    return fullReload("seq-gap", batch.events.length);
  }
  // 批内连续：持久层 seq 按日志位置连续（缺口在冷加载时即抛损坏），跳号说明读残缺
  for (let i = 1; i < batch.events.length; i += 1) {
    const prev = (batch.events[i - 1] as { seq: number }).seq;
    const curr = (batch.events[i] as { seq: number }).seq;
    if (curr !== prev + 1) {
      return fullReload("seq-gap-in-batch", batch.events.length);
    }
  }

  // 批次从回合中间开始（缺 turn/start / turn/resume）时，必须有唯一的未闭合回合来
  // 播种游标；否则 assistant/message 会被投影器丢弃（找不到当前回合）却仍报 applied
  // —— 静默丢内容。批次首事件自己会设置游标时无需播种。
  const firstSetsCursor =
    batch.events[0]?.type === "turn/start" || batch.events[0]?.type === "turn/resume";
  let startTurnId: string | undefined;
  if (!firstSetsCursor) {
    if (open.length !== 1) {
      return fullReload("cant-seed-turn-cursor", batch.events.length);
    }
    const openTurnId = open[0].id;
    // 播种的前提是批首事件确实属于这个未闭合回合。领域消息事件不带 turnId，
    // 归属只由 turn 括号界定：批内第一个回合边界若不是本回合的 turn/finish
    // （而是更早回合的 finish，或任何 turn/start），说明水位停在更早回合内部，
    // 播种会把上一回合的 assistant/user 消息挂进当前回合 → 只能整页重拉。
    // 无边界时整批都在该回合内（若其后有别的回合，必然先出现边界）。
    const firstBoundary = batch.events.find(isTurnBoundaryEvent);
    const startsInOpenTurn =
      firstBoundary === undefined ||
      (firstBoundary.type === "turn/finish" &&
        eventTurnId(firstBoundary) === openTurnId);
    if (!startsInOpenTurn) {
      return fullReload("batch-starts-before-open-turn", batch.events.length);
    }
    startTurnId = openTurnId;
  }

  if (!isCurrent()) return { status: "cancelled" };

  // 水位目标（endSeq/tailSeq 的 min 规则）与投影一起进同一次 commit，不再单独 setAppliedSeq
  const targetAppliedSeq =
    batch.endSeq >= batch.tailSeq ? batch.tailSeq : batch.endSeq;
  const patch: SessionProjectionPatch | undefined = markLoaded
    ? { loaded: true }
    : undefined;
  try {
    beforeApply?.();
    const stats = applyEventsIncremental(store, sessionId, batch.events, {
      startTurnId,
      appliedSeq: { mode: "max", value: targetAppliedSeq },
      ...(patch ? { patch } : {}),
    });
    return {
      status: "applied",
      events: batch.events,
      fetchedEvents: batch.events.length,
      stats,
    };
  } catch {
    return fullReload("apply-failed", batch.events.length);
  }
}
