/**
 * StreamProjector:模块级流式事件投影器(接收链路独立的核心)
 *
 * 接收链路:全局 SSE → streamEventHub.route → streamEventHub.subscribeAll(常驻)
 *   → projectChunk(本模块):按 sessionId 路由
 *       - 有缓存会话 → 定位写 store(事件到达即改缓存)
 *       - 无缓存会话 → 暂存 finish 后事件(打开会话时应用)
 *
 * 独立于发送链路(handleSendMessage → apiService.chat),常驻接收(应用启动即建立)。
 *
 * 折叠模型:turn → messages(MessageBundle) → blocks 三层(对齐后端 Turn → Message → ContentBlock)。
 * 事件按消息束折叠:assistant 块事件按 (messageId, index) 寻址为 bundle.blocks 内独立块;
 * user_message 折叠为一个 user 消息束;compaction 占位为 role='event' 消息束。
 * 渲染直接消费 turn.messages(消息级字段单点挂载),按需引用收集块。
 *
 * 两种事件输入形态（折叠器同时支持）：
 * - WireStreamEvent：live SSE 块级增量协议（block_start/text_delta/block_end...）
 * - DomainEvent：事件页返回的 JSONL 领域事件（assistant/message 一条 = 全部块，终态）
 */

import { reactive, toRaw, isProxy } from "vue";
import { messageToTurnContent, extFromMediaType } from "@/services/modules/message.api";
import { clearTokenStats, updateTokenStatsFromSSE } from "@/composables/useSessionTokenStats";
import type { ContextStatsInput } from "@/composables/useSessionTokenStats";
import { perfStart, perfStartScoped } from "@/utils/perf";
import { isProactiveSilentText } from "@/utils/messageUtils";
import { planHistoryPrepend, type OlderEventPage } from "./historyPrepend";
import type { WireStreamEvent } from "@/types/stream";
import type { DomainEvent } from "@/types/stream/domain-event.types";
import type { ContentBlock } from "@/types/stream/content-block.types";
import type {
  CompactionErrorKind,
  CompactionErrorTier,
  CompactionErrorTrigger,
  SummaryDegradation,
  WireMessage,
} from "@/types/stream/event-chunk.types";
import type { PendingAsk, SessionProjectionPatch, SessionState } from "@/types/session";
import type { Turn, TurnContent, MessageBundle, ToolCallEntry, ToolCallResponseEntry } from "@/types/message";

/**
 * 投影器所需的最小会话 store 接口。
 *
 * 刻意不用 ReturnType<typeof useSessionStore>：轻量回放视图的本地适配器与单测 mock
 * 都是鸭子类型实现，最小接口让它们可 satisfies 而无需实现整个 store。
 * sessionIsStreaming 可选——本地回放适配器无此方法，缺省视为非流式。
 */
/** 投影器读取的会话状态切片（完整 SessionState 的最小子集，本地回放适配器只需提供这些字段） */
export interface ProjectorSessionState {
  loaded?: boolean;
  turns?: Turn[];
  eventLog?: Array<WireStreamEvent | DomainEvent>;
  pendingAsks?: SessionState["pendingAsks"];
  /** 工具调用 → 子会话关联（会话级，不随回合树重建） */
  subAgentLinks?: SessionState["subAgentLinks"];
  /** 压缩中标记（草稿初始化用：与旧路径的 sessionIsCompressing 起点保持一致） */
  isCompressing?: boolean;
  /** 计划模式投影（草稿初始化用） */
  planEnabled?: boolean;
  pageCursor?: number | null;
  turnsHasMore?: boolean;
  appliedSeq?: number;
  lastUpdated?: number;
}

export interface ProjectorSessionStore {
  getTurns(sessionId: string): Turn[] | undefined;
  setTurns(sessionId: string, turns: Turn[]): void;
  deleteTurnById(sessionId: string, turnId: string): void;
  getSessionState(sessionId: string): ProjectorSessionState;
  setSessionIsCompressing(sessionId: string, compressing: boolean): void;
  sessionIsCompressing(sessionId: string): boolean;
  /**
   * 压缩卡就地迁移后自增（仅实时帧）。宿主据此在 patch 后显式补一次底，
   * 避免"贴底只押在 ResizeObserver 回调上"。可选：轻量测试替身可省略。
   */
  bumpCompactionCardEpoch?(sessionId: string): void;
  /** 入队 / 覆盖同 requestId（幂等） */
  upsertSessionPendingAsk(sessionId: string, ask: PendingAsk): void;
  /** 出队：只摘对应那一个（ask_resolved 按 requestId） */
  removeSessionPendingAsk(sessionId: string, requestId: string): void;
  /** 清空该会话的待答队列（回合结束 / 流终止） */
  clearSessionPendingAsks(sessionId: string): void;
  /** 纯读待答队列（tool_calls_response 按 toolCallId 收卡用）；可选：测试替身可省略 */
  peekSessionPendingAskQueue?(sessionId: string): PendingAsk[];
  /** 写入工具调用 → 子会话关联（流帧与持久事件双写，幂等）；可选：测试替身可省略 */
  upsertSubAgentLink?(
    sessionId: string,
    toolCallId: string,
    link: { subSessionId: string; name?: string },
  ): void;
  /** 清空该会话的关联索引（整页重折前）；可选：测试替身可省略 */
  clearSubAgentLinks?(sessionId: string): void;
  /** 模型发起的计划模式变更（同时更新投影与会话设置）；可选：无此概念的实现可省略 */
  applyRemotePlanEnabled?(sessionId: string, enabled: boolean): void;
  /** 计划列表缓存刷新（plan_mode_changed / turn_end 触发）；可选：无此概念的实现可省略 */
  refreshPlans?(sessionId: string): void;
  sessionIsStreaming?(sessionId: string): boolean;
  /**
   * 批处理单次提交（真实 Pinia store 提供；轻量测试替身缺省时退回逐方法等价写入）。
   * 草稿折叠完成后只调用一次，把整批 turns/eventLog/links/水位等一次写回。
   */
  commitSessionProjection?(sessionId: string, patch: SessionProjectionPatch): void;
  /** 水位写入（max 语义）；真实 store / CatchUpStore 提供，缺省时直写 state.appliedSeq */
  setAppliedSeq?(sessionId: string, seq: number): void;
  /** 水位复位（可升可降；整页快照路径）；缺省时直写 state.appliedSeq */
  resetAppliedSeq?(sessionId: string, seq?: number): void;
}

/**
 * 投影器处理的事件类型 = live 块级事件 ∪ 领域事件（事件页）。
 */
export type ProjectorChunk = WireStreamEvent | DomainEvent;

/**
 * 折叠模式。live 与 replay 共用同一个折叠器（保证两条路径收敛到同一棵树），但**副作用不同**：
 * - `live`：实时流/暂存消费。带实时副作用——刷新计划列表缓存、维护会话级交互卡。
 * - `replay`：历史重放（foldEvents）。纯重建：不产生任何 IO，也不碰会话级交互卡。
 *
 * 为什么必须分开：历史重放是"把已落盘的事件重新折一遍"，它既不可能产生新计划，
 * 也无从判断某个 ask 当前是否仍在等待——重放时执行这些副作用只会造成
 * ① 每个历史 turn/finish 打一次 GET /plans（首屏 30 回合即数十次，load-more 重折还会累加），
 * ② 把实时补发回来的待批卡片清掉（与"刷新后待批状态不丢"的 SSE 补发设计直接矛盾）。
 */
type FoldMode = "live" | "replay";

/**
 * 折叠上下文：把「实时直写」与「草稿批量」两种执行环境统一到同一套折叠器
 * （applyChunkToStore / applyDomainEvent 仍是唯一折叠实现）。
 *
 * - 实时（LIVE_CONTEXT）：游标写 module 全局 currentTurnBySession、ensureBundle 创建 reactive、
 *   token 统计直接写 module store —— 与旧行为逐帧等价、仍保持响应式。
 * - 草稿（batch）：游标保存在局部对象、ensureBundle 产出普通对象（不调 reactive()、也不用
 *   markRaw 提交）、token 统计/计划刷新等副作用记录进有序延迟队列；折叠中途任一 getter
 *   抛错都只弄脏草稿，真实 store / module 游标 / 副作用一概不动。
 */
interface FoldContext {
  readonly draft: boolean;
  getCurrentTurn(sessionId: string): string | undefined;
  setCurrentTurn(sessionId: string, turnId: string | undefined): void;
  /** 响应式工厂：live = reactive()，草稿 = 原样返回普通对象 */
  wrap<T extends object>(value: T): T;
  /** 上下文统计副作用：live 直写 module store，草稿记录为延迟 op */
  updateTokenStats(sessionId: string, stats: ContextStatsInput): void;
  clearTokenStats(sessionId: string): void;
}

const LIVE_CONTEXT: FoldContext = {
  draft: false,
  getCurrentTurn: (sessionId) => getCurrentTurn(sessionId),
  setCurrentTurn: (sessionId, turnId) => setCurrentTurn(sessionId, turnId),
  wrap: <T extends object>(value: T): T => reactive(value) as T,
  updateTokenStats: (sessionId, stats) => updateTokenStatsFromSSE(sessionId, stats),
  clearTokenStats: (sessionId) => clearTokenStats(sessionId),
};

/** 领域事件判别（type 含 '/'，如 turn/start；live 事件为 turn_start 等无斜杠） */
function isDomainEvent(chunk: ProjectorChunk): chunk is DomainEvent {
  return typeof chunk.type === "string" && chunk.type.includes("/");
}

/**
 * 折叠期当前回合游标（sessionId → 当前回合 id）。
 * turn_start 设置、turn_end/turn_delete 清除；compaction_summary 据此判定 in-turn（回合内占位）
 * vs out-of-turn（独立 event 回合）——与后端 replayer 的 currentTurnId 语义一致。
 */
const currentTurnBySession = new Map<string, string | undefined>();

function setCurrentTurn(sessionId: string, turnId: string | undefined): void {
  currentTurnBySession.set(sessionId, turnId);
}

function getCurrentTurn(sessionId: string): string | undefined {
  return currentTurnBySession.get(sessionId);
}

/**
 * 本地仍未闭合（进行中）的回合 id：与 streamIncremental.openTurns 同口径（state.isWorking）。
 *
 * 增量补拉（catchUpIncrementally / 重连 resync）的批次可能停在回合中段——
 * 批次内没有 turn/finish，回合仍然开放；此时后续 live 帧（压缩结果卡等）要靠游标
 * 归属回宿主回合，而进行中的回合不会再有 turn_start 重建游标，所以必须以这份
 * 「数据现状」把游标补回去，而不是清空。
 */
function lastOpenTurnId(
  sessionStore: ProjectorSessionStore,
  sessionId: string,
): string | undefined {
  return (sessionStore.getTurns(sessionId) ?? [])
    .filter((t) => t.state?.isWorking === true)
    .slice(-1)[0]?.id;
}

/** 一次批处理投影的统计（trace / 上层日志用） */
export interface ProjectionStats {
  /** 输入事件数（fold：chunks.length；snapshot：snapshot.events.length；incremental：批大小） */
  events: number;
  /** 实际应用到树的事件数（snapshot = 事件 + 过滤后 tail 实际应用数） */
  applied: number;
  /** applyChunkToStore 调用次数 */
  iterations: number;
  turnsBefore: number;
  turnsAfter: number;
}

/**
 * 逐层剥离响应式代理并克隆 plain 对象/数组。
 * 非 plain 引用（File / Blob / Date / 类实例 / Map / Set 等）原样保留引用——
 * 它们要么无法克隆，要么必须保持身份（如 File 用于编辑重发）。
 */
function clonePlainValue<T>(value: T): T {
  const raw: unknown = isProxy(value) ? toRaw(value) : value;
  if (Array.isArray(raw)) {
    return raw.map((item) => clonePlainValue(item)) as unknown as T;
  }
  if (raw !== null && typeof raw === "object") {
    const proto = Object.getPrototypeOf(raw);
    if (proto === Object.prototype || proto === null) {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(raw)) {
        out[key] = clonePlainValue((raw as Record<string, unknown>)[key]);
      }
      return out as T;
    }
    return raw as T;
  }
  return raw as T;
}

/** 事件是 JSON 载荷：剥掉顶层代理即可（raw 图内不再含代理） */
function toRawChunk(chunk: ProjectorChunk): ProjectorChunk {
  return isProxy(chunk) ? (toRaw(chunk) as ProjectorChunk) : chunk;
}

/**
 * 增量路径「未改动 Turn 复用原对象」的结构等值比较。
 *
 * 纯生成型时间字段（createdAt / updatedAt / thinkingStartedAt）不参与比较：
 * 重放同一批事件时它们可能被 `new Date()` / `Date.now()` 重新生成（随机性），
 * 拿来比较会把"内容完全相同"的回合误判成已改动，破坏对象身份复用。
 */
const VOLATILE_TIME_KEYS = new Set(["createdAt", "updatedAt", "thinkingStartedAt"]);

function deepEqualPlain(a: unknown, b: unknown): boolean {
  const rawA: unknown = isProxy(a) ? toRaw(a) : a;
  const rawB: unknown = isProxy(b) ? toRaw(b) : b;
  if (Object.is(rawA, rawB)) return true;
  if (
    rawA === null ||
    rawB === null ||
    typeof rawA !== "object" ||
    typeof rawB !== "object"
  ) {
    return false;
  }
  const arrA = Array.isArray(rawA);
  const arrB = Array.isArray(rawB);
  if (arrA !== arrB) return false;
  if (arrA && arrB) {
    if (rawA.length !== rawB.length) return false;
    for (let i = 0; i < rawA.length; i += 1) {
      if (!deepEqualPlain(rawA[i], rawB[i])) return false;
    }
    return true;
  }
  const protoA = Object.getPrototypeOf(rawA);
  const protoB = Object.getPrototypeOf(rawB);
  if (
    (protoA !== Object.prototype && protoA !== null) ||
    (protoB !== Object.prototype && protoB !== null)
  ) {
    // 非 plain 对象只按引用相等（上面 Object.is 已判）
    return false;
  }
  const objA = rawA as Record<string, unknown>;
  const objB = rawB as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, key)) return false;
    if (VOLATILE_TIME_KEYS.has(key)) continue;
    if (!deepEqualPlain(objA[key], objB[key])) return false;
  }
  return true;
}

/** 延迟副作用（记录发生顺序，commit 成功后按原顺序落地） */
type DeferredOp =
  | { kind: "tokenStats"; stats: ContextStatsInput }
  | { kind: "clearTokenStats" }
  | { kind: "refreshPlans" }
  | { kind: "planEnabled"; enabled: boolean };

interface ProjectionDraftState {
  loaded: boolean;
  turns: Turn[];
  eventLog: ProjectorChunk[];
  pendingAsks: SessionState["pendingAsks"];
  subAgentLinks: SessionState["subAgentLinks"];
  isCompressing: boolean;
  planEnabled: boolean | undefined;
  currentTurnId: string | undefined;
  pendingAsksTouched: boolean;
  subAgentLinksTouched: boolean;
  isCompressingTouched: boolean;
  planEnabledTouched: boolean;
}

interface ProjectionDraft {
  state: ProjectionDraftState;
  /** 普通对象草稿 store：实现 ProjectorSessionStore，不创建任何响应式对象 */
  store: ProjectorSessionStore;
  context: FoldContext;
  ops: DeferredOp[];
}

interface ProjectionDraftInit {
  turns?: Turn[];
  eventLog?: ProjectorChunk[];
  pendingAsks?: SessionState["pendingAsks"];
  subAgentLinks?: SessionState["subAgentLinks"];
  isCompressing?: boolean;
  planEnabled?: boolean;
  loaded?: boolean;
  currentTurnId?: string;
  pendingAsksTouched?: boolean;
  subAgentLinksTouched?: boolean;
  isCompressingTouched?: boolean;
  planEnabledTouched?: boolean;
}

/**
 * 构造普通对象草稿 store（复用整个折叠器，但不创建任何 reactive 代理）。
 *
 * 草稿 store 把原本直写真实 store 的副作用（pendingAsks / isCompressing / subAgentLinks /
 * planEnabled / refreshPlans）全部收进草稿状态与有序 op 队列；commit 时由
 * commitProjectionDraft 一次性提交，再按记录顺序落地延迟副作用。
 */
function createProjectionDraft(init: ProjectionDraftInit = {}): ProjectionDraft {
  const ops: DeferredOp[] = [];
  const state: ProjectionDraftState = {
    loaded: init.loaded ?? false,
    turns: init.turns ?? [],
    eventLog: init.eventLog ?? [],
    pendingAsks: init.pendingAsks,
    subAgentLinks: init.subAgentLinks,
    isCompressing: init.isCompressing ?? false,
    planEnabled: init.planEnabled,
    currentTurnId: init.currentTurnId,
    pendingAsksTouched: init.pendingAsksTouched ?? false,
    subAgentLinksTouched: init.subAgentLinksTouched ?? false,
    isCompressingTouched: init.isCompressingTouched ?? false,
    planEnabledTouched: init.planEnabledTouched ?? false,
  };
  const stateView = (): ProjectorSessionState => ({
    loaded: state.loaded,
    turns: state.turns,
    eventLog: state.eventLog,
    pendingAsks: state.pendingAsks,
    subAgentLinks: state.subAgentLinks,
    isCompressing: state.isCompressing,
    planEnabled: state.planEnabled,
  });
  const store: ProjectorSessionStore = {
    getTurns: () => state.turns,
    setTurns: (_sessionId, turns) => {
      state.turns = turns;
    },
    deleteTurnById: (_sessionId, turnId) => {
      const index = state.turns.findIndex((t) => t.id === turnId);
      if (index !== -1) state.turns.splice(index, 1);
    },
    getSessionState: () => stateView(),
    setSessionIsCompressing: (_sessionId, compressing) => {
      state.isCompressing = compressing;
      state.isCompressingTouched = true;
    },
    sessionIsCompressing: () => state.isCompressing,
    upsertSessionPendingAsk: (_sessionId, ask) => {
      if (!state.pendingAsks) state.pendingAsks = {};
      state.pendingAsks[ask.requestId] = ask;
      state.pendingAsksTouched = true;
    },
    removeSessionPendingAsk: (_sessionId, requestId) => {
      if (!state.pendingAsks) return;
      delete state.pendingAsks[requestId];
      if (Object.keys(state.pendingAsks).length === 0) state.pendingAsks = undefined;
      state.pendingAsksTouched = true;
    },
    clearSessionPendingAsks: () => {
      if (state.pendingAsks) {
        state.pendingAsks = undefined;
        state.pendingAsksTouched = true;
      }
    },
    peekSessionPendingAskQueue: () => Object.values(state.pendingAsks ?? {}),
    upsertSubAgentLink: (_sessionId, toolCallId, link) => {
      if (!toolCallId || !link?.subSessionId) return;
      if (!state.subAgentLinks) state.subAgentLinks = {};
      state.subAgentLinks[toolCallId] = { ...link };
      state.subAgentLinksTouched = true;
    },
    clearSubAgentLinks: () => {
      if (state.subAgentLinks) {
        state.subAgentLinks = undefined;
        state.subAgentLinksTouched = true;
      }
    },
    applyRemotePlanEnabled: (_sessionId, enabled) => {
      state.planEnabled = enabled;
      state.planEnabledTouched = true;
      ops.push({ kind: "planEnabled", enabled });
    },
    refreshPlans: () => {
      ops.push({ kind: "refreshPlans" });
    },
  };
  const context: FoldContext = {
    draft: true,
    getCurrentTurn: () => state.currentTurnId,
    setCurrentTurn: (_sessionId, turnId) => {
      state.currentTurnId = turnId;
    },
    wrap: (value) => value,
    updateTokenStats: (_sessionId, stats) => {
      ops.push({ kind: "tokenStats", stats });
    },
    clearTokenStats: () => {
      ops.push({ kind: "clearTokenStats" });
    },
  };
  return { state, store, context, ops };
}

/** 本地预览复用真实折叠器，但游标、统计和计划等副作用留在草稿中，永不提交到应用 store。 */
export function createIsolatedStreamProjection(history: Iterable<WireStreamEvent>) {
  const { state, store, context, ops } = createProjectionDraft({ loaded: true });
  const id = 'local-stream-preview';
  for (const event of history) applyChunkToStore(store, id, event, 'replay', context);
  // 历史先用普通对象快速构建，只有播放阶段才像真实 live 一样逐帧更新响应式树。
  const turns = reactive(state.turns);
  state.turns = turns;
  const live = { ...context, draft: false, wrap: LIVE_CONTEXT.wrap };
  return {
    turns,
    push(event: WireStreamEvent) {
      applyChunkToStore(store, id, event, 'live', live);
      ops.length = 0;
    },
  };
}

/** 草稿初始 compression 标记：优先读真实 state 切片，缺省回退 store 谓词（与旧路径同口径） */
function readIsCompressing(
  state: ProjectorSessionState,
  sessionStore: ProjectorSessionStore,
  sessionId: string,
): boolean {
  if (typeof state.isCompressing === "boolean") return state.isCompressing;
  return sessionStore.sessionIsCompressing(sessionId) === true;
}

/**
 * 测试替身（无 commitSessionProjection）的等价写入：按字段用旧方法落地，
 * 让轻量 mock 与真实 Pinia store 都能承接同一份 patch。
 */
function applyPatchFallback(
  sessionStore: ProjectorSessionStore,
  sessionId: string,
  patch: SessionProjectionPatch,
): void {
  const state = sessionStore.getSessionState(sessionId);
  if ("turns" in patch && patch.turns !== undefined) {
    sessionStore.setTurns(sessionId, patch.turns);
  }
  if ("eventLog" in patch) {
    state.eventLog = patch.eventLog;
  }
  if ("subAgentLinks" in patch) {
    sessionStore.clearSubAgentLinks?.(sessionId);
    for (const [toolCallId, link] of Object.entries(patch.subAgentLinks ?? {})) {
      sessionStore.upsertSubAgentLink?.(sessionId, toolCallId, link);
    }
  }
  if ("pendingAsks" in patch) {
    sessionStore.clearSessionPendingAsks(sessionId);
    for (const ask of Object.values(patch.pendingAsks ?? {})) {
      sessionStore.upsertSessionPendingAsk(sessionId, ask);
    }
  }
  if ("isCompressing" in patch && patch.isCompressing !== undefined) {
    sessionStore.setSessionIsCompressing(sessionId, patch.isCompressing);
  }
  if ("planEnabled" in patch && patch.planEnabled !== undefined) {
    sessionStore.applyRemotePlanEnabled?.(sessionId, patch.planEnabled);
  }
  if (patch.appliedSeq) {
    const { mode, value } = patch.appliedSeq;
    const valid = typeof value === "number" && Number.isFinite(value) && value >= 0;
    if (mode === "reset") {
      if (typeof sessionStore.resetAppliedSeq === "function") {
        sessionStore.resetAppliedSeq(sessionId, value);
      } else {
        state.appliedSeq = valid ? value : undefined;
      }
    } else if (valid) {
      if (typeof sessionStore.setAppliedSeq === "function") {
        sessionStore.setAppliedSeq(sessionId, value);
      } else {
        state.appliedSeq = Math.max(state.appliedSeq ?? -1, value);
      }
    }
  }
  if ("loaded" in patch && patch.loaded !== undefined) {
    state.loaded = patch.loaded;
  }
  if ("turnsHasMore" in patch && patch.turnsHasMore !== undefined) {
    state.turnsHasMore = patch.turnsHasMore;
  }
  if ("pageCursor" in patch) {
    state.pageCursor = patch.pageCursor;
  }
  if ("lastUpdated" in patch) {
    state.lastUpdated = patch.lastUpdated ?? Date.now();
  }
}

/** 按记录顺序落地延迟副作用（仅 commit 成功后调用） */
function flushDeferredOps(
  sessionStore: ProjectorSessionStore,
  sessionId: string,
  ops: DeferredOp[],
  skipPlanEnabled: boolean,
): void {
  for (const op of ops) {
    if (op.kind === "tokenStats") {
      updateTokenStatsFromSSE(sessionId, op.stats);
    } else if (op.kind === "clearTokenStats") {
      clearTokenStats(sessionId);
    } else if (op.kind === "refreshPlans") {
      sessionStore.refreshPlans?.(sessionId);
    } else if (op.kind === "planEnabled" && !skipPlanEnabled) {
      sessionStore.applyRemotePlanEnabled?.(sessionId, op.enabled);
    }
  }
}

/**
 * 一次性提交草稿：真实 store 走 commitSessionProjection（单次赋值），测试替身退回
 * 逐方法等价写入；随后按发生顺序落地延迟副作用。异常直接向外抛（调用方未 commit 则
 * 真实 store 零改动）。
 */
function commitProjectionDraft(
  sessionStore: ProjectorSessionStore,
  sessionId: string,
  draft: ProjectionDraft,
  patch: SessionProjectionPatch,
): void {
  const span = perfStart("replay.commit");
  try {
    const hasPlanEnabledOp = draft.ops.some((op) => op.kind === "planEnabled");
    if (typeof sessionStore.commitSessionProjection === "function") {
      sessionStore.commitSessionProjection(sessionId, patch);
      // planEnabled 已随 patch 一次提交（同时同步会话设置），不再重复调用
      flushDeferredOps(sessionStore, sessionId, draft.ops, true);
    } else {
      let fallbackPatch = patch;
      if (hasPlanEnabledOp && "planEnabled" in patch) {
        // 让 planEnabled 留在延迟队列按原顺序落地（fallback 无单次 commit 语义）
        fallbackPatch = { ...patch };
        delete fallbackPatch.planEnabled;
      }
      applyPatchFallback(sessionStore, sessionId, fallbackPatch);
      flushDeferredOps(sessionStore, sessionId, draft.ops, false);
    }
  } finally {
    span?.end(
      patch.turns !== undefined ? { turns: patch.turns.length } : undefined,
    );
  }
}

/**
 * 按 toolCallId 定位包含该调用的 tool-call 块（跨回合扫描）。
 * 关联键是 provider 发出的 callId（一次调用唯一），不依赖 messageId——工具结果是独立消息。
 * 展示折叠：结果按 callId 挂回调用块，而非按消息 id。
 */
function isDiscardedBundle(bundle: {
  metadata?: Record<string, unknown>;
}): boolean {
  const streamRecovery = bundle.metadata?.streamRecovery as
    | { discarded?: boolean }
    | undefined;
  return (
    bundle.metadata?.excludedFromContext === true ||
    streamRecovery?.discarded === true ||
    bundle.metadata?.streamRecoveryDiscarded === true
  );
}

function findBlockByToolCallId(turns: Turn[], toolCallId: string): TurnContent | undefined {
  for (const t of turns) {
    if (!Array.isArray(t.messages)) continue;
    for (const m of t.messages) {
      // 被流恢复丢弃的 attempt 不再承接工具结果：结果要挂到新提交的
      // tool_settlement 消息束上，否则 UI 结果会挂回已隐藏的旧块。
      if (isDiscardedBundle(m)) continue;
      if (!Array.isArray(m.blocks)) continue;
      for (const b of m.blocks) {
        const entries = (b.metadata?.toolCalls || []) as ToolCallEntry[];
        if (entries.some((tc) => tc.id === toolCallId)) {
          return b;
        }
      }
    }
  }
  return undefined;
}

/**
 * 按 toolCallId 幂等 upsert 一条工具结果，并同步 tool-call 条目的 outcome。
 *
 * 三条输入路径共用同一合并语义，保证 live 与回放收敛到同一棵树：
 * - `tool_call_result`（单工具实时结算，先到、无 images/messageId）
 * - `tool_calls_response`（整批最终结果，后到、补齐 images/messageId/完整 meta）
 * - `tool/result`（JSONL 回放，逐条）
 *
 * 合并规则：content 以非空为准；images 仅非空时覆盖（单工具事件不带图，不能清空批量补的图）；
 * outcome 仅在有值时覆盖（缺省保留已落定的终态）；meta 浅合并；messageId 补齐。
 */
function upsertToolResponse(
  target: TurnContent,
  entry: ToolCallResponseEntry,
): void {
  const meta = target.metadata ?? {};
  const existing = (Array.isArray(meta.toolCallsResponse)
    ? meta.toolCallsResponse
    : []) as ToolCallResponseEntry[];
  const existingIndex = existing.findIndex(
    (e) => e.toolCallId === entry.toolCallId,
  );
  if (existingIndex === -1) {
    meta.toolCallsResponse = [...existing, entry];
  } else {
    const prev = existing[existingIndex];
    const messageId = entry.messageId ?? prev.messageId;
    const images = entry.images?.length ? entry.images : prev.images;
    const mergedMeta =
      prev.meta || entry.meta
        ? { ...(prev.meta ?? {}), ...(entry.meta ?? {}) }
        : undefined;
    const merged: ToolCallResponseEntry = {
      ...prev,
      ...entry,
      ...(messageId ? { messageId } : {}),
      content: entry.content ? entry.content : prev.content,
      ...(entry.outcome ? { outcome: entry.outcome } : {}),
      ...(images ? { images } : {}),
      ...(mergedMeta ? { meta: mergedMeta } : {}),
    };
    meta.toolCallsResponse = [
      ...existing.slice(0, existingIndex),
      merged,
      ...existing.slice(existingIndex + 1),
    ];
  }
  target.metadata = meta;
  const tc = ((meta.toolCalls || []) as ToolCallEntry[]).find(
    (c) => c.id === entry.toolCallId,
  );
  if (tc && entry.outcome) tc.outcome = entry.outcome;
}

/**
 * 回合内定位/创建消息束（MessageBundle）：按 messageId 寻址（协议块级事件带 messageId；
 * 无宿主消息的孤儿块场景也会创建 bundle 承接）。消息级字段（role/metadata）在此单点挂载，
 * 块在 bundle.blocks 内按 index 寻址（对齐后端三层模型：Turn → Message → ContentBlock）。
 */
function ensureBundle(
  turn: Turn,
  messageId: string,
  role: TurnContent["role"],
  ctx: FoldContext = LIVE_CONTEXT,
): MessageBundle {
  if (!Array.isArray(turn.messages)) turn.messages = [];
  let bundle = turn.messages.find((m) => m.messageId === messageId);
  if (!bundle) {
    // 草稿模式下 ctx.wrap 是恒等函数：产出普通对象（不调 reactive，也不 markRaw 提交）
    bundle = ctx.wrap<MessageBundle>({
      messageId,
      role,
      metadata: {},
      blocks: [],
    });
    turn.messages.push(bundle);
  }
  if (!Array.isArray(bundle.blocks)) bundle.blocks = [];
  return bundle;
}

/**
 * 事件落盘时间（JSONL `BaseEvent.time`，Unix 毫秒）→ ISO 串。
 * 缺失/非法一律 undefined：不伪造时间（旧事件确实没有这一刻的真相）。
 */
function eventTimeIso(time: number | undefined): string | undefined {
  if (typeof time !== "number" || !Number.isFinite(time) || time <= 0) {
    return undefined;
  }
  return new Date(time).toISOString();
}

/**
 * bundle 内定位/创建块：按 blockIndex 寻址（无 index → 该消息最后一块）。
 * block.id 为块级 contentId（block_end 回填）；messageId/role 为创建时一次性写入的
 * 不可变戳记（引用收集/展示过滤用，不参与流式更新；消息级可变元数据一律读 bundle）。
 *
 * createdAt 必须是**消息真实产生时间**：回放路径由调用方传事件的落盘时间
 * （`BaseEvent.time`），live 路径缺省即本地收包时钟（此刻就是真实时间）。
 * 若在此处一律用 `Date.now()`，load-more/重开整树重建会把所有历史消息的时间
 * 刷成"拉取时刻"（用户看到的就是这个 bug）。
 */
function ensureBlockInBundle(
  bundle: MessageBundle,
  index?: number,
  createdAtIso?: string,
  ctx: FoldContext = LIVE_CONTEXT,
): TurnContent {
  const seq = bundle.blocks;
  if (index !== undefined) {
    const found = seq.find((b) => b.blockIndex === index);
    if (found) return found;
  } else if (seq.length > 0) {
    return seq[seq.length - 1];
  }
  const createdAt = createdAtIso ?? new Date().toISOString();
  // 草稿模式下 ctx.wrap 是恒等函数：产出普通对象（不调 reactive，也不 markRaw 提交）
  const block = ctx.wrap<TurnContent>({
    id:
      index !== undefined
        ? `__blk_${bundle.messageId}_${index}`
        : `__blk_${bundle.messageId}_${Date.now()}`,
    role: bundle.role,
    messageId: bundle.messageId,
    ...(index !== undefined ? { blockIndex: index } : {}),
    content: null,
    reasoningContent: null,
    additionalKwargs: [],
    metadata: {},
    createdAt,
    updatedAt: createdAt,
    thinkingStartedAt: null,
    thinkingDurationMs: null,
    state: { isStreaming: true, isThinking: false },
  });
  bundle.blocks.push(block);
  return block;
}

/**
 * 完整 ContentBlock → TurnContent（live block_end 与领域事件 assistant/message 共用同一转换）。
 * 块 id 由流式占位（__blk_<messageId>_<index>）或 messageToTurnContent（messageId-index）承担，
 * 不再依赖块级 contentId。
 */
function applyCompleteBlock(content: TurnContent, block: ContentBlock): void {
  if (block.type === "text" && typeof block.text === "string") {
    const silent = isProactiveSilentText(block.text);
    // 个人助理后台触发的默认安静标记只给主动管线消费，不作为对话正文展示
    content.content = silent ? "" : block.text;
    // 块级注入标记透传（'system' = 系统注入，渲染层跳过不重建）
    if (!silent && block.origin) content.origin = block.origin;
  } else if (block.type === "kb-ref") {
    // KB 引用块：结构化明细挂载（chips 渲染数据源；正文不渲染序列化文本）
    content.kbRefs = block.kbRefs;
  } else if (block.type === "reasoning" && typeof block.summary === "string") {
    content.reasoningContent = block.summary;
    content.state.isThinking = false;
    // 思考时长由块级 timing 派生（后端权威打点）；多段思考累加
    if (block.timing?.startedAt != null) {
      const segmentMs =
        block.timing.finishedAt != null
          ? block.timing.finishedAt - block.timing.startedAt
          : 0;
      content.thinkingDurationMs =
        (content.thinkingDurationMs ?? 0) + Math.max(0, segmentMs);
    }
  } else if (block.type === "tool-call") {
    // 完整 tool-call 块 → toolCalls 条目
    if (!content.metadata) content.metadata = {};
    if (!Array.isArray(content.metadata.toolCalls)) content.metadata.toolCalls = [];
    const list = content.metadata.toolCalls;
    let entry = block.toolCallId
      ? (list as ToolCallEntry[]).find((tc) => tc.id === block.toolCallId)
      : undefined;
    if (!entry && list.length > 0 && !block.toolCallId) entry = list[list.length - 1];
    if (!entry) {
      entry = { id: block.toolCallId || "", index: list.length, type: "function", name: "", arguments: "", metadata: {} };
      list.push(entry);
    }
    if (block.name) entry.name = block.name;
    if (typeof block.arguments === "string" && block.arguments) entry.arguments = block.arguments;
  } else if (block.type === "image" || block.type === "file") {
    // 图片/文件块 → files（对齐 blockToContent）
    const att = block.attachment;
    content.files = [
      {
        id: att?.attachmentId || att?.url || att?.name || "",
        name: att?.name || "附件",
        url: att?.url,
        type: att?.mediaType,
        ext: att?.fileExtension || extFromMediaType(att?.mediaType),
        size: att?.bytes,
        previewUrl: att?.previewUrl,
        // refType 必须带下去：编辑重发要按它决定 url 是存储引用、工作目录相对引用还是本机路径
        refType: att?.refType,
        // 原始本机路径同样要带下去：它只是模型可见的路径提示，丢了编辑重发就会退回会话副本路径
        originalPath: att?.originalPath,
      },
    ];
  } else if (block.type === "tool-result") {
    content.metadata = {
      ...(content.metadata || {}),
      toolCallId: block.toolCallId,
      name: block.name,
    };
  }
}

/**
 * 复位消息束内所有仍处于思考中的块。
 *
 * OpenAI 兼容系 adapter（DeepSeek/Gemini 等）的 block_end[reasoning] 曾延迟到
 * 流收尾才补发；text/tool 通道首见即代表思考已让位，此处跨块复位保证 UI 在
 * 正文输出开始时立即切换为"已思考"。不写近似时长——权威值由 block_end
 * 的 timing 派生，避免与其累加逻辑冲突。
 */
function resetThinkingInBundle(bundle: MessageBundle): void {
  for (const b of bundle.blocks) {
    if (b.state?.isThinking) b.state.isThinking = false;
  }
}

/**
 * 从"后端三层 Message 形态"组装 MessageBundle（user 消息入口：live user_message 与
 * domain user/message 共用）。消息级字段（role/kind/source/metadata）单点挂载于 bundle，
 * 块由 messageToTurnContent 产出（role/messageId 不可变戳记随块写入）。
 */
function messageToBundle(msg: WireMessage): MessageBundle {
  const blocks = messageToTurnContent(msg);
  // 消息级时间下放到 bundle（用户气泡时间/ChatOutline 读这里，块级由
  // messageToTurnContent 下放到各块）：后端 Unix ms → ISO，缺失不伪造。
  const createdAt = eventTimeIso(msg.createdAt);
  return {
    messageId: msg.id,
    role: msg.role || "user",
    ...(msg.kind ? { kind: msg.kind } : {}),
    ...(msg.source ? { source: msg.source } : {}),
    metadata: msg.metadata ?? {},
    ...(createdAt ? { createdAt } : {}),
    blocks,
  };
}

/**
 * 重放路径的秒表锚点校正：把 turn_start 期间置的本地时钟锚点（Date.now()）
 * 覆写成事件落盘时间（JSONL `BaseEvent.time`，前端镜像为 `turn/start.time`）。
 *
 * 起因：历史重放（切会话、刷新或投影更早一页）会对每个
 * turn/start 重新置 `startedAt = Date.now()`，于是"流式中切走再切回"秒表归零。
 * 事件自带落盘时间，用它即得真实起点，秒表接着原值走。
 *
 * 已收尾回合不覆写：结束时显示以 `metadata.totalDurationMs` 为准，锚点不再参与，
 * 写它只会制造无人读取的状态。
 */
function anchorTurnStartFromEvent(
  sessionStore: ProjectorSessionStore,
  sessionId: string,
  turnId: string,
  time: number | undefined,
): void {
  if (time == null || !Number.isFinite(time)) return;
  const turn = (sessionStore.getTurns(sessionId) || []).find(
    (t) => t.id === turnId,
  );
  if (!turn) return;
  if (turn.metadata?.finishReason != null) return;
  if (!turn.state) turn.state = {};
  turn.state.startedAt = time;
}

/**
 * 领域事件折叠（事件页：JSONL 领域事件原样到达，前端自行折叠——零后端转码）。
 * - turn/start|resume、turn/finish、turn/delete、compaction/summary → 复用对应 live 语义
 * - user/message → 构造 user 消息束（text + 附件块，消息级字段挂 bundle）
 * - assistant/message → 一条 = 一个 assistant 消息束（content 数组逐块转为 bundle.blocks，终态）
 * - tool/result → 挂 toolCallsResponse 到对应 tool-call 块
 * - command/*、message/prune、message/meta、approval/*、compaction/start|end、session/*、envelope → 暂不处理（忽略）
 */
/**
 * 工具调用 ↔ 子会话关联（流帧与持久事件共用一处写入）。
 *
 * 为什么写会话级索引而不是挂工具条目：`subagent_link` 只在子会话创建瞬间发生一次，
 * 工具结果的 meta.link 要等子代理跑完；而重放 `assistant/message` 会把块对象整体重建，
 * 挂在上面的字段没有任何重建来源。会话级索引不随回合树重建，且 replay 时可从
 * `sub_agent/link` 事件重新折出来。
 */
function applySubAgentLink(
  sessionStore: ProjectorSessionStore,
  sessionId: string,
  toolCallId: string,
  subSessionId: string,
  name?: string,
): void {
  if (!toolCallId || !subSessionId) return;
  sessionStore.upsertSubAgentLink?.(sessionId, toolCallId, {
    subSessionId,
    ...(name ? { name } : {}),
  });
}

function applyDomainEvent(
  sessionStore: ProjectorSessionStore,
  sessionId: string,
  ev: DomainEvent,
  mode: FoldMode,
  ctx: FoldContext = LIVE_CONTEXT,
): void {
  switch (ev.type) {
    case "turn/start": {
      // 开括号：建回合（幂等）+ 游标；modelName 优先取事件自带字段（turn/start 已随库
      // 自包含），旧事件缺失时由 turn/finish 随后补写
      applyChunkToStore(sessionStore, sessionId, {
        type: "turn_start",
        turnId: ev.data.turnId,
        modelName: ev.data.modelName,
      }, mode, ctx);
      // 秒表锚点校正：用落盘时间替代 applyChunkToStore 里的 Date.now()
      anchorTurnStartFromEvent(
        sessionStore,
        sessionId,
        ev.data.turnId,
        ev.time,
      );
      return;
    }
    case "turn/resume":
      // 续接在途回合：语义同 turn/start（该事件不带 modelName）
      applyChunkToStore(sessionStore, sessionId, {
        type: "turn_start",
        turnId: ev.data.turnId,
      }, mode, ctx);
      anchorTurnStartFromEvent(
        sessionStore,
        sessionId,
        ev.data.turnId,
        ev.time,
      );
      return;
    case "turn/finish": {
      // 回合收尾：finishReason/modelName/error/整轮耗时 直接来自事件数据（后端零预扫）。
      // Token 收敛：turn/finish 不再携带 usage——读侧从 assistant 消息 metadata.usage 聚合
      // （TurnItem 已是此实现）；旧日志事件仍可能带 usage 字段，此处刻意不透传，
      // 避免为废弃字段保留双读路径。
      const data = ev.data;
      applyChunkToStore(sessionStore, sessionId, {
        type: "turn_end",
        turnId: data.turnId,
        modelName: data.modelName,
        finishReason: data.finishReason,
        error: data.errorDetail,
        totalDurationMs: data.totalDurationMs,
      }, mode, ctx);
      return;
    }
    case "turn/delete":
      applyChunkToStore(sessionStore, sessionId, {
        type: "turn_delete",
        turnId: ev.data.turnId,
      }, mode, ctx);
      return;
    case "compaction/summary": {
      const data = ev.data;
      applyChunkToStore(sessionStore, sessionId, {
        type: "compaction_summary",
        shadowedEndId: data.shadowedEndId,
        shadowedCount: data.shadowedCount,
        shadowedMessageIds: data.shadowedMessageIds,
        summary: data.summary ?? "",
        messageId: data.summaryMessageId,
        degraded: data.degraded,
      }, mode, ctx);
      return;
    }
    case "compaction/error": {
      applyCompactionErrorCard(sessionStore, sessionId, {
        seq: ev.seq,
        ...ev.data,
      }, mode === "live", ctx);
      return;
    }
    case "compaction/result": {
      // 压缩运行结果（一次运行一条）：按 seq 在原位重建/收口那张卡（与实时同一套身份规则）。
      applyCompactionResultCard(sessionStore, sessionId, {
        seq: ev.seq,
        reason: ev.data.reason,
        tier: ev.data.tier,
        pruneEvents: ev.data.pruneEvents,
        thinkingStrippedCount: ev.data.thinkingStrippedCount,
        compacted: ev.data.compacted,
        skipReason: ev.data.skipReason,
        degraded: ev.data.degraded,
      }, mode === "live", ctx);
      return;
    }
    case "tool_image/prune": {
      upsertToolImagePruneCard(sessionStore, sessionId, {
        seq: ev.seq,
        ...ev.data,
      }, ctx);
      return;
    }
    case "user/message": {
      // 构造 user 消息束（复用 messageToBundle：text 块 + 附件块；消息级字段挂 bundle）
      const data = ev.data;
      const turns = sessionStore.getTurns(sessionId) || [];
      let turn = turns.find((t) => t.id === ctx.getCurrentTurn(sessionId));
      if (!turn) {
        turn = { id: data.messageId, kind: "turn", metadata: {}, visible: true, messages: [] };
        turns.push(turn);
      }
      if (!Array.isArray(turn.messages)) turn.messages = [];
      if (turn.messages.some((m) => m.messageId === data.messageId)) return; // 幂等
      const bundle = messageToBundle({
        id: data.messageId,
        role: "user",
        // 来源透传：后端 user_message 事件携带完整 userMessage（含 source），
        // source.kind 是"是否人类输入"的单一真相（事件顶层无 metadata 字段）
        source: data.userMessage?.source ?? data.source,
        kind: data.kind ?? "user",
        metadata: data.userMessage?.metadata ?? data.metadata ?? {},
        // 真实写入时间 = 事件落盘时间（不是本次拉取时刻；load-more 重折不改变它）
        createdAt: ev.time,
        content: [
          // P6：事件格式统一为 blocks（后端已废弃 content/files 平铺；旧事件经 rebuild 重建）
          ...(data.blocks ?? []),
        ],
      });
      turn.messages.push(bundle);
      return;
    }
    case "assistant/message": {
      // 一条 = 一个 assistant 消息束（终态，流式态复位；usage/finishReason 归 bundle.metadata）
      const data = ev.data;
      const turns = sessionStore.getTurns(sessionId) || [];
      const turn = turns.find((t) => t.id === ctx.getCurrentTurn(sessionId));
      if (!turn) return;
      if (!Array.isArray(turn.messages)) turn.messages = [];
      const msgId = data.messageId;
      const existing = turn.messages.find((m) => m.messageId === msgId);
      // 增量补拉的关键：live 期间已建出（可能被截断的）bundle 时，落盘事件必须能**修复**它，
      // 而不是整条跳过（旧实现直接 return，截断内容永远补不回来）。
      // 修复策略：事件覆盖到的每个 blockIndex 先摘掉旧块再按完整块重建——避免
      // reasoning 时长这类"累加型"字段在重复应用时翻倍；metadata 合并而非整体替换。
      const bundle = existing ?? ensureBundle(turn, msgId, "assistant", ctx);
      bundle.metadata = { ...(bundle.metadata || {}), ...(data.metadata ?? {}) };
      // 消息真实产生时间 = 本条事件的落盘时间（回放重折不改写已落盘时间）
      const blockCreatedAt = eventTimeIso(ev.time);
      if (blockCreatedAt && !bundle.createdAt) bundle.createdAt = blockCreatedAt;
      (data.content ?? []).forEach((block: ContentBlock, index: number) => {
        if (existing && Array.isArray(bundle.blocks)) {
          const dupIdx = bundle.blocks.findIndex((b) => b.blockIndex === index);
          if (dupIdx !== -1) bundle.blocks.splice(dupIdx, 1);
        }
        const content = ensureBlockInBundle(bundle, index, blockCreatedAt, ctx);
        applyCompleteBlock(content, block);
        content.state.isStreaming = false;
        content.state.isThinking = false;
      });
      return;
    }
    case "turn/retry": {
      // 持久化的重试信号：复用 live 的应用逻辑（含 alreadyFinished 守卫）
      const data = ev.data;
      applyChunkToStore(
        sessionStore,
        sessionId,
        {
          type: "retry",
          turnId: data.turnId,
          messageId: data.messageId,
          retrySource: data.retrySource,
          retryReason: data.retryReason,
          retryAttempt: data.retryAttempt,
          retryMaxAttempts: data.retryMaxAttempts,
          retryDelayMs: data.retryDelayMs,
          anchorId: data.anchorId,
          failedRequestId: data.failedRequestId,
          message: data.message,
        } as unknown as ProjectorChunk,
        mode,
        ctx,
      );
      return;
    }
    case "context/window_changed": {
      // 持久化的窗口变化提示：与 live 同一个 upsert（先摘旧卡再插，重放天然去重）
      upsertContextNotice(sessionStore, sessionId, {
        type: "context_window_changed",
        ...ev.data,
      } as never, ctx);
      return;
    }
    case "sub_agent/link": {
      // 工具调用 ↔ 子会话关联（一次性状态的事实地基）：写会话级索引，不写消息树。
      // 与实时帧 subagent_link 双写；本事件在**切会话/刷新/整页重拉**时负责重建。
      applySubAgentLink(
        sessionStore,
        sessionId,
        ev.data.toolCallId,
        ev.data.subSessionId,
        ev.data.name,
      );
      return;
    }
    case "tool/result": {
      // 工具结果 → 挂 toolCallsResponse 到对应 tool-call 块。
      // 关联键是 toolCallId（provider 发出、唯一标识一次调用；结果按 callId 聚类）。
      // 工具结果是独立消息（独立 messageId），messageId 语义是"消息唯一 id"，不做关联键——
      // 回放/重建数据的 tool/result.messageId ≠ 含调用的 assistant 消息 id，按 messageId 必然丢结果。
      const data = ev.data;
      const turns = sessionStore.getTurns(sessionId) || [];
      const target = findBlockByToolCallId(turns, data.toolCallId);
      if (!target) return;
      // 同一 assistant 消息可含多个调用，结果逐个到达 → 按 toolCallId 幂等合并。
      // 走统一 upsert：live 单工具事件先到、回放后到时，图片/messageId 仍能补齐。
      upsertToolResponse(target, {
        name: data.name ?? "",
        content: data.content ?? "",
        toolCallId: data.toolCallId,
        outcome: data.isError ? "error" : "success",
        // 工具产出图片引用（与 name/toolCallId 同条事件）：工具结果区渲染
        ...(data.images?.length ? { images: data.images } : {}),
        // UI 渲染元数据（终端卡片等），随事件透传
        ...(data.meta ? { meta: data.meta } : {}),
      });
      return;
    }
    case "workflow/event":
      // Workflow 编排进度不落 JSONL（方案 B）——回放流中忽略历史事件；
      // 现行渲染位置：workflow_run 工具行原地（数据源 stores/workflowRuns.ts）
      return;
    case "context/stats":
      // 小轮次占用锚点：只供冷启动扫描（useSessionTokenStats），不影响回合树
      return;
    case "assistant/segment": {
      // 个人助理「新对话」：模型上下文重置，但 UI 时间线完整保留。
      // 只追加一条分隔事件（幂等），并清掉当前 token 统计——后续 context/stats
      // 会重新填充新段占用。
      const turns = sessionStore.getTurns(sessionId) || [];
      const segmentId = ev.data.segmentId;
      const markerId = `__assistant_segment_${segmentId}`;
      if (!turns.some((t) => t.id === markerId)) {
        turns.push({
          id: markerId,
          kind: "event",
          metadata: {
            eventType: "assistant-segment",
            segmentId,
            createdAt: ev.data.createdAt,
          },
          visible: true,
          messages: [],
        });
      }
      ctx.clearTokenStats(sessionId);
      return;
    }
    default:
      // command/*、message/prune、thinking/prune、message/meta、approval/*、
      // compaction/start|end、session/*、envelope → 暂不处理
      // （thinking/prune 只影响模型视图；展示链路保留思考原文）
      return;
  }
}

/**
 * 压缩占位判定（三者共用 eventType='compaction'）：
 * - 'compressing'：压缩中占位（compaction_summary / compression_end 收口）
 * - 'result'：压缩结果卡（纯裁剪/空跑路径：compression_end 就地替换"压缩中"占位）
 * - 'all'：全部压缩事件占位 + 旧摘要卡（新摘要原位替换前清场）
 *
 * metadata 取 wire 的动态 JSON 包（形状见 types/message.ts 的 metadata 字段声明），
 * 但本函数只做等值/真值判断、不消费内部结构，故收窄为 unknown 值类型：
 * 保留"任意来源可传入"的兼容性，同时不引入显式 any。
 */
function matchesCompactionPlaceholder(
  metadata: Record<string, unknown> | undefined,
): boolean {
  return metadata?.eventType === "compaction" && !!metadata.compressing;
}

/**
 * 移除「压缩中」占位（压缩结束/失败时收口）。
 *
 * 只清临时占位：结果卡与摘要卡都是"每次运行留一条"的时间线记录，任何路径都不删
 * （旧实现按 mode 还能删 result/summary，已随"每次留一张"的语义取消）。
 * 独立 kind:'event' 回合外壳整体移除（避免空壳残留）；回合内束逐条摘除，真实消息块保留仅标记。
 */
function removeCompactionPlaceholders(
  sessionStore: ProjectorSessionStore,
  sessionId: string,
): void {
  const turns = sessionStore.getTurns(sessionId) || [];
  for (let ti = turns.length - 1; ti >= 0; ti--) {
    const t = turns[ti];
    if (t.kind === "event" && t.metadata?.eventType === "compaction") {
      if (
        matchesCompactionPlaceholder(t.metadata) ||
        matchesCompactionPlaceholder(t.messages?.[0]?.metadata)
      ) {
        turns.splice(ti, 1);
      }
      continue;
    }
    if (!Array.isArray(t.messages)) continue;
    for (let i = t.messages.length - 1; i >= 0; i--) {
      const m = t.messages[i];
      if (m.role !== "event") continue;
      if (!matchesCompactionPlaceholder(m.metadata)) continue;
      t.messages.splice(i, 1);
    }
  }
}

/**
 * 压缩卡：**一次运行一张卡**，状态就地迁移（压缩中 → 已压缩 / 裁剪结果 / 失败）。
 *
 * 为什么必须就地改而不是"摘掉旧卡、插一张新卡"：后者会让尾部内容先变矮、再变高，
 * 贴底状态机（useScrollAnchor）在每次高度变化后都会重设 scrollTop，消息区就被带着
 * 抖两次——表现为"每次压缩完毕页面往上滚一点"。就地改 metadata 时 bundle 与块 id
 * 都不变，Vue 原地 patch 同一个 DOM 节点；占位 chip 与结果 chip 同构同高，
 * 成功路径的高度变化因此是 0。
 *
 * 同一张卡怎么认（身份优先级）：
 * - `metadata.compactionRunKey`：本次运行的稳定键（summaryMessageId / `error:<seq>` / `result:<seq>`），
 *   实时帧与落库事件回放共用它去重；
 * - `metadata.compactInfo.summaryMessageId`：摘要卡自带的运行键（历史卡兼容）；
 * - `compressing === true`：还在跑的那张卡；
 * - `compactInfo.awaitingSummary === true`：compression_end 已收口、摘要帧还没到的卡。
 */
interface CompactionCardPatch {
  /** 运行键（精确匹配同一张卡） */
  runKey?: string;
  /** 额外按 messageId 精确命中（落库 seq 键 / 历史卡 id） */
  matchIds?: string[];
  /** 目标 metadata 顶层字段；值为 undefined 表示删除该字段（如清掉 compressing） */
  metadata: Record<string, unknown>;
  /** 新建卡时使用的 messageId（实时与回放共用同一个幂等键） */
  newMessageId?: string;
  /** 新建卡的块正文（摘要卡用） */
  content?: string;
  /** 允许复用"压缩中"占位卡（实时收尾的常态） */
  reuseRunning?: boolean;
  /** 允许复用"已收口、等摘要富化"的卡 */
  reuseAwaitingSummary?: boolean;
  /** 实时帧才通知宿主补底；回放（foldEvents）不产生滚动副作用 */
  live?: boolean;
}

interface CompactionCardHit {
  turn: Turn;
  bundle: MessageBundle;
}

/** 找本次运行的那张卡：精确身份优先，其次复用运行中/等摘要的卡（取最后一处）。 */
function findCompactionCard(
  turns: Turn[],
  patch: CompactionCardPatch,
): CompactionCardHit | null {
  const keys = [
    ...(patch.runKey === undefined ? [] : [patch.runKey]),
    ...(patch.matchIds ?? []),
  ];
  let loose: CompactionCardHit | null = null;
  for (const turn of turns) {
    if (!Array.isArray(turn.messages)) continue;
    for (const bundle of turn.messages) {
      if (!bundle || bundle.role !== "event") continue;
      const metadata = (bundle.metadata ?? {}) as Record<string, unknown>;
      const runKey = metadata.compactionRunKey;
      const summaryId = (metadata.compactInfo as { summaryMessageId?: string } | undefined)
        ?.summaryMessageId;
      const exact =
        (typeof runKey === "string" && keys.includes(runKey)) ||
        (typeof summaryId === "string" && keys.includes(summaryId)) ||
        keys.includes(bundle.messageId);
      if (exact) return { turn, bundle };
      const running = metadata.eventType === "compaction" && metadata.compressing === true;
      const awaiting =
        metadata.eventType === "compaction" &&
        (metadata.compactInfo as { awaitingSummary?: boolean } | undefined)?.awaitingSummary === true;
      if ((running && patch.reuseRunning) || (awaiting && patch.reuseAwaitingSummary)) {
        loose = { turn, bundle };
      }
    }
  }
  return loose;
}

/** 就地合并卡的三处 metadata：束、束内首块、独立事件回合外壳（三处都有渲染方在读）。 */
function applyCompactionCardMetadata(
  turn: Turn,
  bundle: MessageBundle,
  patch: Record<string, unknown>,
): void {
  const next: Record<string, unknown> = { ...(bundle.metadata ?? {}) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  bundle.metadata = next;
  // 回合内的卡由 TurnItem → messageUtils.toEventBundle(块) 组装，读的是块 metadata
  const block = Array.isArray(bundle.blocks) ? bundle.blocks[0] : undefined;
  if (block) block.metadata = { ...next };
  // 独立 event 回合由 ChatPanel 直接把 turn 喂给 EventCard，外壳 metadata 同步
  if (turn.kind === "event") turn.metadata = { ...next };
}

/**
 * 新建卡。落位规则：有宿主回合（in-turn，自动压缩）→ 嵌入宿主回合尾部；
 * 否则（手动压缩维护流）→ 列表末尾独立事件回合。
 */
function insertCompactionCard(
  sessionStore: ProjectorSessionStore,
  sessionId: string,
  patch: CompactionCardPatch,
  ctx: FoldContext,
): void {
  const turns = sessionStore.getTurns(sessionId) || [];
  const messageId = patch.newMessageId ?? `__compacting_${Date.now()}`;
  const metadata: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch.metadata)) {
    if (value !== undefined) metadata[key] = value;
  }
  const now = new Date().toISOString();
  const eventBundle: MessageBundle = {
    messageId,
    role: "event",
    metadata,
    blocks: [
      {
        id: messageId,
        role: "event",
        messageId,
        content: patch.content ?? "",
        reasoningContent: null,
        additionalKwargs: [],
        metadata,
        createdAt: now,
        updatedAt: now,
        thinkingStartedAt: null,
        thinkingDurationMs: null,
        state: { isStreaming: false, isThinking: false },
      },
    ],
  };
  const currentTurnId = ctx.getCurrentTurn(sessionId);
  const hostTurn = currentTurnId ? turns.find((t) => t.id === currentTurnId) : undefined;
  if (hostTurn) {
    if (!Array.isArray(hostTurn.messages)) hostTurn.messages = [];
    hostTurn.messages.push(eventBundle);
    return;
  }
  turns.push({
    id: eventBundle.messageId,
    kind: "event",
    metadata,
    visible: true,
    messages: [eventBundle],
  });
}

/** 统一入口：命中就地迁移，未命中才新建；实时帧额外通知宿主重新贴底。 */
function updateCompactionCard(
  sessionStore: ProjectorSessionStore,
  sessionId: string,
  patch: CompactionCardPatch,
  ctx: FoldContext = LIVE_CONTEXT,
): void {
  const turns = sessionStore.getTurns(sessionId) || [];
  const hit = findCompactionCard(turns, patch);
  if (hit) applyCompactionCardMetadata(hit.turn, hit.bundle, patch.metadata);
  else insertCompactionCard(sessionStore, sessionId, patch, ctx);
  if (patch.live) sessionStore.bumpCompactionCardEpoch?.(sessionId);
}

/** 压缩开始：插入"压缩中"占位卡（已存在运行中的卡则复用，防重连重放重复插入）。 */
function applyCompactionStartCard(
  sessionStore: ProjectorSessionStore,
  sessionId: string,
  live: boolean,
  ctx: FoldContext = LIVE_CONTEXT,
): void {
  updateCompactionCard(sessionStore, sessionId, {
    metadata: { eventType: "compaction", compressing: true },
    newMessageId: `__compressing_${Date.now()}`,
    reuseRunning: true,
    live,
  }, ctx);
}

/** 只保留最近一张失败卡：摘掉更早的那些（同一帧一次提交，高度只变一次）。 */
function removeEarlierCompactionErrorCards(
  sessionStore: ProjectorSessionStore,
  sessionId: string,
  keepMessageId: string,
): void {
  const turns = sessionStore.getTurns(sessionId) || [];
  for (let ti = turns.length - 1; ti >= 0; ti--) {
    const turn = turns[ti];
    if (turn.kind === "event" && turn.metadata?.eventType === "compaction-error") {
      if (turn.messages?.[0]?.messageId !== keepMessageId) turns.splice(ti, 1);
      continue;
    }
    if (!Array.isArray(turn.messages)) continue;
    for (let i = turn.messages.length - 1; i >= 0; i--) {
      const m = turn.messages[i];
      if (m.messageId === keepMessageId) continue;
      if (m.metadata?.eventType === "compaction-error") turn.messages.splice(i, 1);
    }
  }
}

interface CompactionErrorPayload {
  seq: number;
  errorKind: CompactionErrorKind;
  error: string;
  trigger: CompactionErrorTrigger;
  tier: CompactionErrorTier;
  status?: number;
  retryAfterMs?: number;
}

/** 压缩失败：把运行中的那张卡就地迁移成失败卡（没有就新建），只留最近一张。 */
function applyCompactionErrorCard(
  sessionStore: ProjectorSessionStore,
  sessionId: string,
  payload: CompactionErrorPayload,
  live: boolean,
  ctx: FoldContext = LIVE_CONTEXT,
): void {
  const messageId = `__compaction_error_${payload.seq}`;
  removeEarlierCompactionErrorCards(sessionStore, sessionId, messageId);
  updateCompactionCard(sessionStore, sessionId, {
    runKey: `error:${payload.seq}`,
    matchIds: [messageId],
    metadata: {
      eventType: "compaction-error",
      compactionRunKey: `error:${payload.seq}`,
      compressing: undefined,
      compactInfo: undefined,
      compressResult: undefined,
      compactionError: {
        seq: payload.seq,
        errorKind: payload.errorKind,
        error: payload.error,
        trigger: payload.trigger,
        tier: payload.tier,
        ...(payload.status !== undefined ? { status: payload.status } : {}),
        ...(payload.retryAfterMs !== undefined
          ? { retryAfterMs: payload.retryAfterMs }
          : {}),
      },
    },
    newMessageId: messageId,
    content: payload.error,
    reuseRunning: true,
    live,
  }, ctx);
}

interface CompactionResultPayload {
  seq?: number;
  reason?: string;
  tier?: string;
  pruneEvents?: number;
  thinkingStrippedCount?: number;
  compacted?: boolean;
  skipReason?: string;
  /** 事件页的落库负载是宽松字典（`Record<string, unknown>`），实时帧是 SummaryDegradation */
  degraded?: SummaryDegradation | Record<string, unknown>;
}

/** 纯裁剪/空跑结果：把运行中的那张卡就地迁移成结果卡（不再摘卡再插卡）。 */
function applyCompactionResultCard(
  sessionStore: ProjectorSessionStore,
  sessionId: string,
  payload: CompactionResultPayload,
  live: boolean,
  ctx: FoldContext = LIVE_CONTEXT,
): void {
  const messageId =
    payload.seq === undefined
      ? `__compress_result_${Date.now()}`
      : `__compress_result_${payload.seq}`;
  updateCompactionCard(sessionStore, sessionId, {
    runKey: payload.seq === undefined ? undefined : `result:${payload.seq}`,
    matchIds: [messageId],
    metadata: {
      eventType: "compaction",
      compactionRunKey: payload.seq === undefined ? undefined : `result:${payload.seq}`,
      compressing: undefined,
      compactInfo: undefined,
      compressResult: {
        reason: payload.reason ?? "auto",
        tier: payload.tier ?? "llm",
        pruneEvents: payload.pruneEvents ?? 0,
        thinkingStrippedCount: payload.thinkingStrippedCount ?? 0,
        compacted: payload.compacted === true,
        skipReason: payload.skipReason,
        degraded: payload.degraded,
      },
    },
    newMessageId: messageId,
    reuseRunning: true,
    live,
  }, ctx);
}

interface CompactionSummaryPayload {
  messageId?: string;
  shadowedEndId?: string;
  shadowedCount?: number;
  shadowedMessageIds?: string[];
  summary?: string;
  degraded?: SummaryDegradation;
}

/**
 * 摘要卡（收尾的主路径）：先就地收口运行中的卡（或等摘要的卡）成"已压缩"，
 * 再补全摘要字段。占位 chip 与结果 chip 同构同高 → 成功路径零高度变化。
 */
function applyCompactionSummaryCard(
  sessionStore: ProjectorSessionStore,
  sessionId: string,
  payload: CompactionSummaryPayload,
  live: boolean,
  ctx: FoldContext = LIVE_CONTEXT,
): void {
  const runKey = payload.messageId;
  // 没有 summaryMessageId 的调用来自 compression_end：卡先收口成"已压缩"，摘要帧会随后
  // 富化同一张卡，用 awaitingSummary 标记它（重放永远走不到这里——该状态不落库）。
  const awaitingSummary = runKey === undefined ? true : undefined;
  updateCompactionCard(sessionStore, sessionId, {
    runKey,
    matchIds: runKey === undefined ? undefined : [runKey],
    metadata: {
      eventType: "compaction",
      compactionRunKey: runKey,
      compressing: undefined,
      compactInfo: {
        shadowedEndId: payload.shadowedEndId,
        shadowedCount: payload.shadowedCount,
        shadowedMessageIds: payload.shadowedMessageIds,
        summary: payload.summary ?? "",
        summaryMessageId: runKey,
        degraded: payload.degraded,
        awaitingSummary,
      },
    },
    newMessageId: runKey ?? `__compact_${Date.now()}`,
    content: payload.summary ?? "",
    reuseRunning: true,
    reuseAwaitingSummary: true,
    live,
  }, ctx);
}

/**
 * 工具截图裁剪完成 → 时间线事件卡。
 *
 * persisted domain event（tool_image/prune）与 live wire event（tool_image_prune）
 * 共用本 helper；messageId 用落库 seq，保证刷新重放与实时帧只留一张卡。
 */
function upsertToolImagePruneCard(
  sessionStore: ProjectorSessionStore,
  sessionId: string,
  payload: {
    seq: number;
    keepTurns: number;
    keepFromSeq: number;
    boundaryMessageId?: string;
    imageCount: number;
    prunedBytes: number;
    prunedTokens: number;
  },
  ctx: FoldContext = LIVE_CONTEXT,
): void {
  const turns = sessionStore.getTurns(sessionId) || [];
  const messageId = `__tool_image_prune_${payload.seq}`;
  for (const turn of turns) {
    if (Array.isArray(turn.messages) && turn.messages.some((m) => m.messageId === messageId)) {
      return;
    }
  }

  const now = new Date().toISOString();
  const metadata = {
    eventType: "tool-image-prune",
    toolImagePrune: {
      keepTurns: payload.keepTurns,
      keepFromSeq: payload.keepFromSeq,
      boundaryMessageId: payload.boundaryMessageId,
      imageCount: payload.imageCount,
      prunedBytes: payload.prunedBytes,
      prunedTokens: payload.prunedTokens,
      pruneSeq: payload.seq,
    },
  };
  const eventBundle: MessageBundle = {
    messageId,
    role: "event",
    metadata,
    blocks: [
      {
        id: messageId,
        role: "event",
        messageId,
        content: "",
        reasoningContent: null,
        additionalKwargs: [],
        metadata,
        createdAt: now,
        updatedAt: now,
        thinkingStartedAt: null,
        thinkingDurationMs: null,
        state: { isStreaming: false, isThinking: false },
      },
    ],
  };
  const currentTurnId = ctx.getCurrentTurn(sessionId);
  const hostTurn = currentTurnId
    ? turns.find((t) => t.id === currentTurnId)
    : undefined;
  if (hostTurn) {
    if (!Array.isArray(hostTurn.messages)) hostTurn.messages = [];
    hostTurn.messages.push(eventBundle);
  } else {
    turns.push({
      id: eventBundle.messageId,
      kind: "event",
      metadata,
      visible: true,
      messages: [eventBundle],
    });
  }
}

/**
 * 上下文窗口变化提示（模型切换 / 会话 token 上限调整）。
 *
 * 纯 UI 事件、不落库：对话流内只保留最近一条，刷新后消失；
 * 压缩降级结果由摘要卡（compaction_summary.degraded）持久呈现。
 * 落位规则与压缩占位一致：有宿主回合 → 回合内 event 束；否则列表末尾独立事件回合。
 */
function upsertContextNotice(
  sessionStore: ProjectorSessionStore,
  sessionId: string,
  chunk: Extract<ProjectorChunk, { type: "context_window_changed" }>,
  ctx: FoldContext = LIVE_CONTEXT,
): void {
  const turns = sessionStore.getTurns(sessionId) || [];
  // 清旧提示（独立 event 回合整体移除；回合内 event 束逐条摘除）
  for (let ti = turns.length - 1; ti >= 0; ti--) {
    const turn = turns[ti];
    if (turn.kind === "event" && turn.metadata?.eventType === "context-notice") {
      turns.splice(ti, 1);
      continue;
    }
    if (!Array.isArray(turn.messages)) continue;
    for (let i = turn.messages.length - 1; i >= 0; i--) {
      const m = turn.messages[i];
      if (m.role === "event" && m.metadata?.eventType === "context-notice") {
        turn.messages.splice(i, 1);
      }
    }
  }

  const now = new Date().toISOString();
  const messageId = `__context_notice_${Date.now()}`;
  const metadata = {
    eventType: "context-notice",
    contextNotice: {
      reason: chunk.reason,
      previousModelName: chunk.previousModelName,
      modelName: chunk.modelName,
      previousEffectiveContextWindow: chunk.previousEffectiveContextWindow,
      effectiveContextWindow: chunk.effectiveContextWindow,
      usedTokens: chunk.usedTokens,
      triggerRatio: chunk.triggerRatio,
      willAutoCompact: chunk.willAutoCompact,
      overWindow: chunk.overWindow,
    },
  };
  const eventBundle: MessageBundle = {
    messageId,
    role: "event",
    metadata,
    blocks: [
      {
        id: messageId,
        role: "event",
        messageId,
        content: "",
        reasoningContent: null,
        additionalKwargs: [],
        metadata,
        createdAt: now,
        updatedAt: now,
        thinkingStartedAt: null,
        thinkingDurationMs: null,
        state: { isStreaming: false, isThinking: false },
      },
    ],
  };
  const currentTurnId = ctx.getCurrentTurn(sessionId);
  const hostTurn = currentTurnId
    ? turns.find((t) => t.id === currentTurnId)
    : undefined;
  if (hostTurn) {
    if (!Array.isArray(hostTurn.messages)) hostTurn.messages = [];
    hostTurn.messages.push(eventBundle);
  } else {
    turns.push({
      id: eventBundle.messageId,
      kind: "event",
      metadata,
      visible: true,
      messages: [eventBundle],
    });
  }
}

/**
 * ask_requested 帧 → 会话级交互卡状态（projectChunk 门控前直写与 live 分支共用，防字段漂移）。
 */
function toPendingAsk(
  chunk: Extract<ProjectorChunk, { type: "ask_requested" }>,
): PendingAsk {
  return {
    requestId: chunk.requestId,
    kind: chunk.kind,
    cardKind: chunk.cardKind,
    title: chunk.title,
    toolCallId: chunk.toolCallId,
    toolName: chunk.toolName,
    questions: chunk.questions || [],
  };
}

/** 按事件类型定位更新 store(无闭包,直接改响应式 store)。
 *  `mode` 必填：两个入口（applyLiveChunk / foldEvents）都必须显式声明自己是实时还是重放，
 *  漏改会在编译期暴露，不会静默保留重放期的实时副作用。 */
/**
 * 绝对态帧 → 完整块（复用 applyCompleteBlock 的转换，不另造一套应用逻辑）。
 *
 * tool 的 `arguments` 已是绝对参数（后端拼接完成），不是 delta。
 */
function blockStateToBlock(
  chunk: Extract<ProjectorChunk, { type: "block_state" }>,
): ContentBlock {
  if (chunk.blockType === "tool") {
    return {
      type: "tool-call",
      toolCallId: chunk.toolCallId ?? "",
      name: chunk.name ?? "",
      arguments: chunk.arguments ?? "",
    } as ContentBlock;
  }
  if (chunk.blockType === "reasoning") {
    return { type: "reasoning", summary: chunk.text ?? "" } as ContentBlock;
  }
  return { type: "text", text: chunk.text ?? "" } as ContentBlock;
}

function applyChunkToStore(
  sessionStore: ProjectorSessionStore,
  sessionId: string,
  chunk: ProjectorChunk,
  mode: FoldMode,
  ctx: FoldContext = LIVE_CONTEXT,
): void {
  // 领域事件（事件页：assistant/message 一条 = 全部块等）→ 独立折叠分支
  if (isDomainEvent(chunk)) {
    applyDomainEvent(sessionStore, sessionId, chunk, mode, ctx);
    return;
  }
  // 引擎级附属（上下文压缩）
  // 工具截图裁剪完成：维护操作事件卡（live 与 replay 共用 helper，按 seq 去重）
  if (chunk.type === "tool_image_prune") {
    upsertToolImagePruneCard(sessionStore, sessionId, chunk, ctx);
    return;
  }
  // 上下文窗口变化提示（模型切换/会话上限调整）：对话流内只保留最近一条
  if (chunk.type === "context_window_changed") {
    upsertContextNotice(sessionStore, sessionId, chunk, ctx);
    // 提示帧自带「当前占用 × 新窗口」→ 环形指示器同步换分母。否则调小上限后
    // 圆环仍按旧窗口显示，要等压缩结束或下一次请求的统计事件才刷新。
    ctx.updateTokenStats(sessionId, {
      usedTokens: chunk.usedTokens,
      effectiveContextWindow: chunk.effectiveContextWindow,
      totalContextWindow: chunk.totalContextWindow,
      outputReserveTokens: chunk.outputReserveTokens,
    });
    return;
  }
  if (chunk.type === "compression_start") {
    // 压缩开始（auto 回合内 / manual 维护流）：置位 + "压缩中"占位卡（幂等）。
    // 不再清历史"压缩结果"卡：结果卡是"每次运行一条"的时间线记录，清掉就等于
    // 让历史压缩痕迹消失（旧实现"只保留最近一次"会把它一路搬到回合末尾）。
    sessionStore.setSessionIsCompressing(sessionId, true);
    applyCompactionStartCard(sessionStore, sessionId, mode === "live", ctx);
    return;
  }
  if (chunk.type === "compression_error") {
    sessionStore.setSessionIsCompressing(sessionId, false);
    // 真实失败带已落库 seq → 把运行中的那张卡就地迁移成失败卡（没有就新建）；
    // 取消/旧后端无 seq → 本次运行不成立，整卡摘除（只剩瞬态 toast）。
    if (typeof chunk.seq === "number") {
      applyCompactionErrorCard(sessionStore, sessionId, {
        seq: chunk.seq,
        errorKind: chunk.errorKind ?? "unknown",
        error: chunk.error || chunk.message || "",
        trigger: chunk.trigger ?? "auto",
        tier: chunk.tier ?? "llm",
        ...(chunk.status !== undefined ? { status: chunk.status } : {}),
        ...(chunk.retryAfterMs !== undefined
          ? { retryAfterMs: chunk.retryAfterMs }
          : {}),
      }, mode === "live", ctx);
    } else {
      removeCompactionPlaceholders(sessionStore, sessionId);
    }
    return;
  }
  if (chunk.type === "compression_end") {
    // 压缩运行结束（compacted 与纯裁剪都发）：复位 + 压缩后占用 → 环形指示器即时更新。
    // 卡片的收口原则：**就地换状态，绝不"摘旧卡 + 插新卡"**（那会让尾部高度先减后增，
    // 贴底视图跟着抖两次）。摘要路径在这里先收口成"已压缩 · 折叠 N 条"，
    // 随后的 compaction_summary 只补全摘要字段（同一个 DOM 节点，高度不变）。
    sessionStore.setSessionIsCompressing(sessionId, false);
    if (chunk.contextStats) {
      ctx.updateTokenStats(sessionId, chunk.contextStats);
    }
    if (chunk.compacted === true) {
      applyCompactionSummaryCard(sessionStore, sessionId, {
        shadowedCount: chunk.shadowedCount,
        degraded: chunk.degraded,
      }, mode === "live", ctx);
    } else if (
      chunk.pruneEvents !== undefined ||
      chunk.skipReason !== undefined
    ) {
      applyCompactionResultCard(sessionStore, sessionId, {
        seq: chunk.seq,
        reason: chunk.reason,
        tier: chunk.tier,
        pruneEvents: chunk.pruneEvents,
        thinkingStrippedCount: chunk.thinkingStrippedCount,
        compacted: chunk.compacted,
        skipReason: chunk.skipReason,
        degraded: chunk.degraded,
      }, mode === "live", ctx);
    } else {
      // 旧后端（无结果字段）：维持原行为，只摘占位
      removeCompactionPlaceholders(sessionStore, sessionId);
    }
    return;
  }
  if (chunk.type === "compaction_summary") {
    // 遮蔽只影响后端模型上下文。展示层只更新本次运行的卡片和用量，不回写历史消息。
    // 卡片身份由 summaryMessageId 决定：运行中的占位卡 / 已收口等摘要的卡 / 回放建的同 id 卡
    // 都命中同一张，edit-in-place → 成功路径零高度变化。
    sessionStore.setSessionIsCompressing(sessionId, false);
    // 压缩事件自身携带压缩后占用 → 环形指示器即时更新（无需 REST）
    if (chunk.contextStats) {
      ctx.updateTokenStats(sessionId, chunk.contextStats);
    }
    // 每次运行各留一张摘要卡，重复事件只富化原卡。
    applyCompactionSummaryCard(sessionStore, sessionId, {
      messageId: chunk.messageId,
      shadowedEndId: chunk.shadowedEndId,
      shadowedCount: chunk.shadowedCount,
      shadowedMessageIds: chunk.shadowedMessageIds,
      summary: chunk.summary,
      degraded: chunk.degraded,
    }, mode === "live", ctx);
    return;
  }
  // 删除可能是用户在压缩期间独立发起的操作，不代表当前流的压缩已经结束。
  if (chunk.type === "turn_delete") {
    if (chunk.turnId) sessionStore.deleteTurnById(sessionId, chunk.turnId);
    if (ctx.getCurrentTurn(sessionId) === chunk.turnId) {
      ctx.setCurrentTurn(sessionId, undefined);
    }
    return;
  }
  // 其余任何事件到达 → 压缩已结束（压缩为同步阻塞，其后首个流事件即完成信号）
  if (sessionStore.sessionIsCompressing(sessionId)) {
    sessionStore.setSessionIsCompressing(sessionId, false);
  }

  // workflow_event 流块由 stores/workflowRuns.ts 常驻消费（方案 B/C）——投影器不再处理

  // 小轮次占用快照：每次 LLM 请求落库 assistant 消息后推送，环形指示器无需等到 turn_end
  if (chunk.type === "context_stats") {
    if (chunk.contextStats) {
      ctx.updateTokenStats(sessionId, chunk.contextStats);
    }
    return;
  }

  // 回合级
  if (chunk.type === "turn_start") {
    const turns = sessionStore.getTurns(sessionId) || [];
    let turn = turns.find((t) => t.id === chunk.turnId);
    if (!turn) {
      turn = {
        id: chunk.turnId,
        kind: "turn",
        metadata: {},
        visible: true,
        messages: [],
      };
      turns.push(turn);
    }
    // 回合级工作态：turn_start 开括号 → 进入"工作中"（纯前端瞬态，不落库）。
    // 增量补拉会把历史 turn/start 再应用一遍：已收尾（有 finishReason）的回合
    // 不得被重新标成工作中，否则已完成回合会永久转圈。
    const alreadyFinished = turn.metadata?.finishReason != null;
    if (!turn.state) turn.state = {};
    if (!alreadyFinished) {
      turn.state.isWorking = true;
      // 工作时长秒表锚点（前端瞬态，与 isWorking 同层）：流式期间由该锚点跳动显示已耗时；
      // 回合结束以服务端 totalDurationMs 为准覆盖（本地时钟仅用于期间的实时展示）。
      if (turn.state.startedAt == null) turn.state.startedAt = Date.now();
    }
    // 回合级 modelName（与历史 turn/finish 合并的 modelName 同字段，assistantMetadata 统一读 turn.metadata）
    if (chunk.modelName) {
      if (!turn.metadata) turn.metadata = {};
      turn.metadata.modelName = chunk.modelName;
    }
    ctx.setCurrentTurn(sessionId, chunk.turnId);
    return;
  }
  if (chunk.type === "turn_end") {
    // 回合收尾：按 turnId 复位工作态 + 写回合级收尾元数据；同时清除会话级交互卡
    // 清卡与刷计划缓存都是实时语义：重放历史时既不该清掉当前待批的卡，
    // 也不该为每个历史回合打一次计划列表接口（见 FoldMode 注释）
    if (mode === "live") {
      sessionStore.clearSessionPendingAsks(sessionId);
      // 计划列表缓存兜底刷新：批准/拒绝/修订各路径的新计划都在回合收尾后进入缓存
      sessionStore.refreshPlans?.(sessionId);
    }
    const turns = sessionStore.getTurns(sessionId) || [];
    const turn = turns.find((t) => t.id === chunk.turnId);
    if (turn) {
      // 瞬态统一复位（isWorking/retry + 块级 isStreaming/isThinking）：
      // 错误路径可能没有 finish chunk，块级状态不能只指望 finish 复位
      resetTurnTransientState(turn);
      // 业务错误归拢回合级：finishReason/errorDetail/usage/耗时 只写 turn.metadata + 最后一条 assistant 块 usage
      turn.metadata = {
        ...(turn.metadata || {}),
        // 领域事件 turn/finish 自带 modelName（live turn_end 无此字段 → undefined 不写）
        ...(chunk.modelName ? { modelName: chunk.modelName } : {}),
        ...(chunk.finishReason ? { finishReason: chunk.finishReason } : {}),
        ...(chunk.error ? { errorDetail: chunk.error } : {}),
        ...(chunk.usage ? { usage: chunk.usage } : {}),
        // 整轮耗时：SSE 与历史事件页同源（服务端落库真值），刷新后仍可展示
        ...(chunk.totalDurationMs != null
          ? { totalDurationMs: chunk.totalDurationMs }
          : {}),
      };
      if (!Array.isArray(turn.messages)) turn.messages = [];
      const lastAssistantBundle = [...turn.messages]
        .reverse()
        .find((m) => m.role === "assistant");
      if (lastAssistantBundle && chunk.usage) {
        lastAssistantBundle.metadata = {
          ...(lastAssistantBundle.metadata || {}),
          usage: chunk.usage,
        };
      }
    }
    ctx.setCurrentTurn(sessionId, undefined);
    // 上下文统计 → 环形指示器（合并自 useStreamResponse.handleTurnEnd；按会话切片防互染）
    if (chunk.contextStats) {
      ctx.updateTokenStats(sessionId, chunk.contextStats);
    }
    return;
  }
  if (chunk.type === "retry") {
    // LLM 流重试信号（回合级，与 isWorking 同层）。
    // 持久化后会被重放：**已收尾回合不得被重新置成工作中**（否则刷新后已完成回合永久转圈），
    // 与 turn_start 的 alreadyFinished 守卫同一口径。
    const turns = sessionStore.getTurns(sessionId) || [];
    const turn = turns.find((t) => t.id === chunk.turnId);
    if (turn) {
      if (turn.metadata?.finishReason != null) return;
      if (!turn.state) turn.state = {};
      turn.state.isWorking = true;
      turn.state.retry = {
        retrySource: chunk.retrySource,
        retryReason: chunk.retryReason,
        retryAttempt: chunk.retryAttempt,
        retryMaxAttempts: chunk.retryMaxAttempts,
        retryDelayMs: chunk.retryDelayMs,
        anchorId: chunk.anchorId,
        failedRequestId: chunk.failedRequestId,
        message: chunk.message,
      };
    }
    return;
  }
  if (chunk.type === "user_message") {
    const userMsg = chunk.userMessage;
    if (userMsg) {
      const turns = sessionStore.getTurns(sessionId) || [];
      let turn = turns.find((t) => t.id === chunk.turnId);
      if (!turn) {
        turn = {
          id: chunk.turnId || userMsg.id,
          kind: "turn",
          metadata: {},
          visible: true,
          messages: [],
        };
        turns.push(turn);
      }
      if (!Array.isArray(turn.messages)) turn.messages = [];
      // 幂等：同 messageId 已折叠则跳过（防御重复广播/重放）
      if (!turn.messages.some((m) => m.messageId === userMsg.id)) {
        turn.messages.push(messageToBundle(userMsg));
      }
    }
    return;
  }
  if (chunk.type === "ask_requested") {
    // 统一交互请求（审批/询问共用）：执行内原地阻塞（无 turn_end、流保持 running）。
    // 会话级交互卡**队列**（sessionId 唯一锚点，不挂回合），输入区上方展示队首。
    // 只在实时路径写：卡片的权威来源是 live 流（含 SSE 建连时对活跃流 eventBuffer 的补发，
    // ask_requested 正在其中）；历史重放无从判断该 ask 是否仍在等待，写它只会覆盖实时真相。
    // 并发工具调用会连发多个（各自 requestId）→ 入队而不是覆盖。
    if (mode === "live") {
      sessionStore.upsertSessionPendingAsk(sessionId, toPendingAsk(chunk));
    }
    return;
  }
  if (chunk.type === "ask_resolved") {
    // 交互终结（answered/cancelled）：**只摘这一个**（多窗口同步收卡由此保证）。
    // 不能清空整个队列：同会话可能还有别的工具在等审批。
    if (mode === "live") {
      sessionStore.removeSessionPendingAsk(sessionId, chunk.requestId);
    }
    return;
  }
  if (chunk.type === "plan_mode_changed") {
    // 计划模式变更（协作状态）。用户从界面开关时前端已乐观写入，此处幂等覆盖；
    // 模型经 submit_plan 审批通过后关闭时，本帧是前端的唯一知情渠道——必须同时更新
    // 会话设置（事实源），否则刷新后指示器按旧设置回退。
    // 这条是纯状态写（无 IO），重放时同样要执行：刷新后指示器正是靠它从转录恢复。
    sessionStore.applyRemotePlanEnabled?.(sessionId, chunk.planEnabled);
    if (mode === "live") {
      // 开关变化的同一时刻也是新计划可能刚刚提交/被修订的信号，顺手刷新列表缓存
      // （重放不刷：历史事件不可能产生新计划，面板打开时会自行拉取）
      sessionStore.refreshPlans?.(sessionId);
    }
    return;
  }
  if (chunk.type === "subagent_link") {
    // 子代理创建 → 写"工具调用 ↔ 子会话"会话级索引（渲染层据此提供"打开面板"入口）。
    // 不写消息树：重放 assistant/message 会换掉块对象，挂在上面必丢。持久重建见
    // applyDomainEvent 的 sub_agent/link 分支。
    applySubAgentLink(
      sessionStore,
      sessionId,
      chunk.toolCallId,
      chunk.subSessionId,
      chunk.name,
    );
    return;
  }
  if (chunk.type === "block_state") {
    // 在飞块的绝对态（补发/快照尾部）：覆盖该块内容，**不是增量追加**。
    // 幂等 → 不需要位置戳，也不受"页已含"过滤影响；重复应用结果不变。
    const turns = sessionStore.getTurns(sessionId) || [];
    const turn =
      turns.find((t) => t.id === chunk.turnId) ??
      turns.find((t) =>
        (t.messages ?? []).some((m) => m.messageId === chunk.messageId),
      );
    if (!turn) return;
    const bundle = ensureBundle(turn, chunk.messageId, "assistant", ctx);
    const content = ensureBlockInBundle(bundle, chunk.index, undefined, ctx);
    if (!content) return;
    applyCompleteBlock(content, blockStateToBlock(chunk));
    // 绝对态描述的是"仍在输出的块"：保持流式视觉，终态由 block_end / assistant/message 收口
    content.state.isStreaming = true;
    // 思考态复原：applyCompleteBlock 走的是"完整块"语义，会把思考态清掉，
    // 但补发的绝对态里同样有尚未收 block_end 的思考块。
    if (chunk.blockType === "reasoning") {
      content.state.isThinking = !chunk.completed;
      if (content.state.isThinking) {
        // 秒表锚点：帧带已耗时 → 回推到真实起点。整页重建后本地起点已丢，尾部重放的
        // block_start 记下的也只是重放时刻，所以帧值优先于已有锚点。
        // 未带（旧后端）→ 沿用缓存树上的锚点，缺失才从当前时间起跳。
        content.thinkingStartedAt =
          typeof chunk.elapsedMs === "number"
            ? Date.now() - Math.max(0, chunk.elapsedMs)
            : (content.thinkingStartedAt ?? Date.now());
      }
    } else {
      // 与实时路径同规则：正文/工具通道已有产出，即代表思考已让位
      resetThinkingInBundle(bundle);
    }
    return;
  }
  if (chunk.type === "tool_call_result") {
    // 单工具结算：并发批次里先完成的工具立即落终态，同批其余工具继续跑。
    // 过程组标题与行动画由 outcome 驱动，会自动逐个收敛；正文/图片随后由批量事件补齐。
    const turns = sessionStore.getTurns(sessionId) || [];
    const target = findBlockByToolCallId(turns, chunk.toolCallId);
    if (!target) return;
    upsertToolResponse(target, {
      name: chunk.name,
      content: chunk.content,
      toolCallId: chunk.toolCallId,
      outcome: chunk.outcome,
      ...(chunk.meta ? { meta: chunk.meta } : {}),
    });
    return;
  }
  if (chunk.type === "tool_calls_response") {
    // 工具执行结果下发 → 对应交互已消费，关闭**它的**卡（与 ask_resolved 幂等双保险）。
    // 注意按 toolCallId 逐个摘：同会话可能还有别的工具在等审批，不能整队清空。
    const turns = sessionStore.getTurns(sessionId) || [];
    const responseIds = new Set(
      (chunk.toolCallsResponse || []).map((r) => r.toolCallId),
    );
    if (mode === "live" && responseIds.size > 0) {
      for (const ask of sessionStore.peekSessionPendingAskQueue?.(sessionId) ?? []) {
        if (ask.toolCallId && responseIds.has(ask.toolCallId)) {
          sessionStore.removeSessionPendingAsk(sessionId, ask.requestId);
        }
      }
    }
    // 逐条按 toolCallId 分发到各自的块：并行调用各占一个块（后端按 wire index 分通道），
    // 一条事件里的多个条目属于不同块。若只取首个 id 定位块、把整批结果挂上去，其余工具
    // 永远拿不到 outcome（行内恒显"执行中"）与结果正文，只能刷新才恢复（刷新走 tool/result
    // 逐条回放）。规则与 tool/result 分支一致：统一 upsert——批量事件负责补齐
    // messageId/images/完整 meta，不能因单工具事件先到就跳过合并。
    for (const r of chunk.toolCallsResponse || []) {
      const target = findBlockByToolCallId(turns, r.toolCallId);
      if (!target) continue;
      upsertToolResponse(target, r);
    }
    return;
  }

  // 消息级块事件（MessageChunkEvent：messageId 必带、turnId 可选）
  // 按 turnId 定位回合处理块（turnId 可选，缺失时仅跳过块处理）
  const turnId = "turnId" in chunk ? chunk.turnId : undefined;
  const messageId = "messageId" in chunk ? chunk.messageId : undefined;
  if (!turnId || !messageId) return;
  const turns = sessionStore.getTurns(sessionId) || [];
  const turn = turns.find((t) => t.id === turnId);
  if (!turn) return;
  const bundle = ensureBundle(turn, messageId, "assistant", ctx);
  // 清除回合级重试瞬态（重试成功输出）
  if (turn.state) {
    delete turn.state.retry;
  }
  const index = "index" in chunk ? chunk.index : undefined;
  const content = ensureBlockInBundle(bundle, index, undefined, ctx);
  if (!content) return;

  switch (chunk.type) {
    case "block_start":
      if (chunk.blockType === "reasoning") {
        content.state.isThinking = true;
        content.thinkingStartedAt = Date.now();
      } else {
        // 正文/工具通道开块即代表思考通道已让位
        resetThinkingInBundle(bundle);
      }
      break;
    case "reasoning_delta":
      content.reasoningContent =
        (content.reasoningContent || "") + (chunk.text || "");
      break;
    case "text_delta":
      resetThinkingInBundle(bundle);
      content.state.isThinking = false;
      content.content = (content.content || "") + (chunk.text || "");
      break;
    case "tool_call_delta": {
      resetThinkingInBundle(bundle);
      if (!content.metadata) content.metadata = {};
      if (!Array.isArray(content.metadata.toolCalls)) content.metadata.toolCalls = [];
      const list = content.metadata.toolCalls;
      let entry: ToolCallEntry | undefined;
      if (chunk.toolCallId) entry = (list as ToolCallEntry[]).find((tc) => tc.id === chunk.toolCallId);
      else if (list.length > 0) entry = list[list.length - 1];
      if (!entry) {
        entry = {
          id: chunk.toolCallId || "",
          index: list.length,
          type: "function",
          name: chunk.name || "",
          arguments: "",
          metadata: {},
        };
        list.push(entry);
      }
      if (chunk.name && !entry.name) entry.name = chunk.name;
      if (chunk.argumentsDelta) entry.arguments += chunk.argumentsDelta;
      break;
    }
    case "block_end":
      // 完整块应用（与领域事件 assistant/message 的整包块共用同一转换）
      if (chunk.block) {
        applyCompleteBlock(content, chunk.block);
      }
      break;
    case "usage":
      // usage 为消息级：挂 bundle.metadata（tokenUsage 按消息束求和，不落块、不重复计数）
      bundle.metadata = { ...(bundle.metadata || {}), usage: chunk.usage };
      break;
    case "finish":
      // (usage 为协议独立事件，由 case "usage" 承载，finish 不带 usage)
      bundle.metadata = {
        ...bundle.metadata,
        ...(chunk.finishReason ? { finishReason: chunk.finishReason } : {}),
        // 流恢复丢弃标记：实时路径没有 assistant/message 领域事件，
        // 靠 finish 标记让 TurnItem 立即把该 attempt 从展示流中摘掉。
        ...(chunk.finishReason === "stream_recovery_discarded"
          ? { streamRecoveryDiscarded: true }
          : {}),
      };
      content.state.isStreaming = false;
      content.state.isThinking = false;
      // 同一消息束的其余块也复位流式态（块级 isStreaming 仅展示瞬态）
      for (const b of bundle.blocks) {
        b.state.isStreaming = false;
        b.state.isThinking = false;
      }
      break;
    default:
      break;
  }
}

/** 终态事件（事件数组记录）；delta 类瞬态不记录（block_end 携带完整块可重建） */
function isTerminalEvent(type: string): boolean {
  return !(
    type === "block_start" ||
    type === "text_delta" ||
    type === "reasoning_delta" ||
    type === "tool_call_delta" ||
    // 绝对态是"在飞快照"，与 delta 同类：不记 eventLog。
    // 记进去会在 load-more re-fold 时用它覆盖已落库的 assistant/message（旧态覆盖新态）。
    type === "block_state"
  );
}

/**
 * live 事件应用（记录终态事件到事件数组后定位写 store）。
 * 供常驻接收与暂存消费共用。eventLog 只记录终态，未闭合块由当前回合树持有。
 * 恒为 live 模式：暂存消费的也是"实时到达但当时无缓存"的事件，副作用（刷计划缓存、维护交互卡）
 * 必须照常执行——刷新后待批卡能恢复正是靠这条路径消费 SSE 补发的 ask_requested。
 *
 * 默认 LIVE_CONTEXT：逐帧写响应式 store（实时路径不变）；批处理路径（snapshot tail）经
 * 内部 applyLiveChunkWithContext 传入草稿上下文覆盖写入目标。
 */
export function applyLiveChunk(
  sessionStore: ProjectorSessionStore,
  sessionId: string,
  chunk: ProjectorChunk,
): void {
  applyLiveChunkWithContext(sessionStore, sessionId, chunk, LIVE_CONTEXT);
}

function applyLiveChunkWithContext(
  sessionStore: ProjectorSessionStore,
  sessionId: string,
  chunk: ProjectorChunk,
  ctx: FoldContext,
): void {
  const sessionState = sessionStore.getSessionState(sessionId);
  // 事件数组：live 终态事件追加（delta 由 block_end 重建，不记录）
  if (isTerminalEvent(chunk.type)) {
    if (!sessionState.eventLog) sessionState.eventLog = [];
    sessionState.eventLog.push(chunk);
  }
  applyChunkToStore(sessionStore, sessionId, chunk, "live", ctx);
}

/**
 * 会话是否已有可用的缓存树（单点谓词）。
 *
 * 语义：`loaded` 是"历史已成功拉过"的标记；`turns.length > 0` 兜住"树已建但 loaded 被
 * 标脏/未置位"的过渡态（markSessionHistoryStale 会把 loaded 置 false 而树还在）。
 * 三个消费方（live 投影路由、强制重拉的 hadCache 判定、重拉前置门槛）必须同口径，
 * 否则会出现"live 直写树但重拉以为是首次加载、不重放快照尾部"这类不一致。
 */
export function hasCachedTurns(
  sessionStore: ProjectorSessionStore,
  sessionId: string,
): boolean {
  const state = sessionStore.getSessionState(sessionId);
  return state.loaded === true || (state.turns?.length ?? 0) > 0;
}

/**
 * 判断一条在飞帧是否"已包含在事件页内"（重拉后是否该跳过）。
 *
 * 判定依据是**发布时刻的落库游标**，不是帧自身的 seq（delta 根本不入库）：
 * - 优先 `logSeq`（未钳制的真实落库 seq）：`logSeq < pageEndSeq` ⇒ 发布时页尾已覆盖它 ⇒ 跳过。
 * - 旧后端/裸运行时帧无 `logSeq` 时回退 `baseSeq`（钳制后只会偏大，回退是保守选择：
 *   偏大意味着"更可能应用"，靠投影器按 messageId/turnId 幂等吸收）。
 * - 两者都缺失 ⇒ fail-open 应用（与 hub 去重口径一致）。
 *
 * 为什么必须跳过：页内已有该消息的最终内容，重复应用 delta 会让文本翻倍——
 * 这正是整页快照路径用 tail + 该过滤做到"等价刷新"的原因。
 */
export function isChunkCoveredByPage(
  chunk: ProjectorChunk,
  pageEndSeq: number,
): boolean {
  if (typeof pageEndSeq !== "number" || !Number.isFinite(pageEndSeq)) return false;
  const wire = chunk as { logSeq?: number; baseSeq?: number };
  const cursor =
    typeof wire.logSeq === "number" && Number.isFinite(wire.logSeq)
      ? wire.logSeq
      : typeof wire.baseSeq === "number" && Number.isFinite(wire.baseSeq)
        ? wire.baseSeq
        : undefined;
  if (cursor === undefined) return false;
  return cursor < pageEndSeq;
}

/**
 * 应用一批"在飞帧"（未落盘的 delta / 页尾之后的事件），跳过事件页已覆盖的部分。
 *
 * 数据来源是服务端带内快照的 `tail`（`POST /events/open` 的 `session_snapshot`）：
 * 快照的 `events` 只含已落盘内容，打开前已输出但未落盘的增量必须随快照一起重放，
 * 否则 fold 之后正在输出的块会消失到 `block_end` 才恢复。
 *
 * @returns 实际应用的帧数
 */
export function applyInFlightChunks(
  sessionStore: ProjectorSessionStore,
  sessionId: string,
  chunks: readonly ProjectorChunk[],
  pageEndSeq: number,
): number {
  return applyInFlightChunksWithContext(
    sessionStore,
    sessionId,
    chunks,
    pageEndSeq,
    LIVE_CONTEXT,
  );
}

/** 草稿批处理复用的 tail 重放（与 applyInFlightChunks 同过滤规则，写入目标由 ctx 决定） */
function applyInFlightChunksWithContext(
  sessionStore: ProjectorSessionStore,
  sessionId: string,
  chunks: readonly ProjectorChunk[],
  pageEndSeq: number,
  ctx: FoldContext,
): number {
  let applied = 0;
  for (const chunk of chunks) {
    if (isChunkCoveredByPage(chunk, pageEndSeq)) continue;
    applyLiveChunkWithContext(sessionStore, sessionId, chunk, ctx);
    applied += 1;
  }
  return applied;
}

/**
 * 事件到达投影(接收链路常驻入口):有缓存 → applyLiveChunk;无缓存 → 忽略。
 *
 * 无缓存时不能建树（会得到只有尾部的残缺树，且缓存门禁会因此跳过历史加载）；
 * 这段时间的在飞帧由服务端快照通道在打开时补发，客户端不再暂存。
 */
export function projectChunk(
  sessionStore: ProjectorSessionStore,
  sessionId: string,
  chunk: ProjectorChunk,
): void {
  const span = perfStartScoped("live.chunk", chunk.type);
  try {
    // 会话级交互卡以 sessionId 唯一锚点、与回合缓存无关：先于 hasCache 门控直写，
    // 否则「未打开过内容的会话」（刷新后的非当前会话、另一窗口正在跑的会话）在 store 里
    // 看不到 pendingAsk，侧边栏等会话级消费者失明。与 applyLiveChunk 的 live 分支同值幂等双写。
    if (chunk.type === "ask_requested") {
      sessionStore.upsertSessionPendingAsk(sessionId, toPendingAsk(chunk));
    } else if (chunk.type === "ask_resolved") {
      sessionStore.removeSessionPendingAsk(sessionId, chunk.requestId);
    }

    // 未打开过内容的会话不建树：折叠必须从事件页开始（否则会得到只有尾部的残缺树，
    // 且 hasCachedTurns 变真、缓存门禁会跳过历史加载）。读页期间的在飞帧由服务端
    // 在 snapshot 通道里按序补发，客户端不再暂存。
    if (!hasCachedTurns(sessionStore, sessionId)) {
      return;
    }
    applyLiveChunk(sessionStore, sessionId, chunk);
  } finally {
    span?.end();
  }
}

/**
 * 事件数组全量折叠（显式重建与对拍基准）。历史前插走 prependHistoryPage。
 * 与实时路径共用同一折叠器（applyChunkToStore），保证 replay 页 + live 增量收敛到同一棵树。
 * 调用方需把"已加载事件页 + live 追加事件"合并传入（live 事件已在数组里，re-fold 天然保留）。
 *
 * 批处理语义：
 * - 整批在草稿 store（普通对象，不创建 reactive）上折叠；循环中不写真实 store / module 游标 /
 *   副作用；任一步抛错 → 草稿丢弃，真实 store 与全局游标零污染。
 * - 折叠 + transient 复位完成后**单次 commit**（commitSessionProjection）：turns/eventLog/
 *   子代理关联/isCompressing/planEnabled/附加 patch 字段一次写回，随后按原顺序落地延迟副作用。
 * - `opts.eventLog` 存在时一并提交；缺省不改真实 eventLog（兼容旧调用）。
 * - `opts.patch` 用于同一次 commit 附带分页游标/水位等字段（如 pageCursor/turnsHasMore）。
 */
export function foldEvents(
  sessionStore: ProjectorSessionStore,
  sessionId: string,
  chunks: ProjectorChunk[],
  reason: string = "unknown",
  opts: {
    eventLog?: ProjectorChunk[];
    patch?: SessionProjectionPatch;
  } = {},
): ProjectionStats {
  const span = perfStart("replay.foldEvents");
  const existingState = sessionStore.getSessionState(sessionId);
  const turnsBefore = existingState.turns?.length ?? 0;
  let applied = 0;
  let iterations = 0;
  let turnsAfter = turnsBefore;
  try {
    const draft = createProjectionDraft({
      turns: [],
      // 关联索引由 sub_agent/link 事件重建：整页重折总是重建，避免"上一页有、本页没有"的
      // 旧条目残留（与旧 clearSubAgentLinks 无条件清空等价）。
      subAgentLinks: undefined,
      subAgentLinksTouched: true,
      isCompressing: readIsCompressing(existingState, sessionStore, sessionId),
      planEnabled: existingState.planEnabled,
      loaded: existingState.loaded ?? false,
      currentTurnId: undefined,
    });
    const rawChunks = chunks.map((chunk) => toRawChunk(chunk));
    for (const chunk of rawChunks) {
      applyChunkToStore(draft.store, sessionId, chunk, "replay", draft.context);
      applied += 1;
      iterations += 1;
    }
    // 历史重放不复活工作态：JSONL 里 turn/start 无 turn/finish（后端重启/断连时终态未落盘）时，
    // 折叠会置 isWorking + startedAt → 重开会话永久卡"正在流式中"。会话当前不在流式中
    // （Bot 本地适配器无此方法，可选调用为 undefined，同样视为非流式）→ 折叠产物一律视为已终止。
    // 重建进行中会话时不主动复位，live 事件照常接管。
    if (!sessionStore.sessionIsStreaming?.(sessionId)) {
      resetSessionTurnsTransientState(draft.store, sessionId);
    }
    turnsAfter = draft.state.turns.length;
    const eventLog =
      opts.eventLog !== undefined
        ? opts.eventLog.map((chunk) => toRawChunk(chunk))
        : undefined;
    const patch: SessionProjectionPatch = {
      ...(opts.patch ?? {}),
      turns: draft.state.turns,
      ...(eventLog !== undefined ? { eventLog } : {}),
      subAgentLinks: draft.state.subAgentLinks,
      ...(draft.state.isCompressingTouched
        ? { isCompressing: draft.state.isCompressing }
        : {}),
      ...(draft.state.planEnabledTouched
        ? { planEnabled: draft.state.planEnabled === true }
        : {}),
      lastUpdated: Date.now(),
    };
    commitProjectionDraft(sessionStore, sessionId, draft, patch);
    // 游标终态与旧 fold 一致（事件折到哪算哪；成功后落地 module 游标）
    currentTurnBySession.set(sessionId, draft.state.currentTurnId);
    return {
      events: chunks.length,
      applied,
      iterations,
      turnsBefore,
      turnsAfter,
    };
  } finally {
    span?.end({
      reason,
      events: chunks.length,
      applied,
      iterations,
      turns: turnsAfter,
    });
  }
}

/**
 * 向前分页只重放新页。完整事件日志仍按时间顺序保留，供快照校准/统计及异常接缝重放。
 * 数组浅拼接使用 raw 引用：旧 Turn、消息和在飞块的响应式身份不变。
 * 返回 null = 该页已经过期（例如同一会话的另一面板已经提交）。
 */
export function prependHistoryPage(
  store: ProjectorSessionStore,
  sessionId: string,
  beforeSeq: number,
  page: OlderEventPage,
): (ProjectionStats & { fallback?: string }) | null {
  const state = store.getSessionState(sessionId);
  if (state.pageCursor !== beforeSeq) return null;
  const span = perfStart("replay.prepend");
  const cached = toRaw(state.turns ?? store.getTurns(sessionId) ?? []);
  const newer = toRaw(state.eventLog ?? []);
  const older = page.events.map(event => toRaw(event));
  const next = page.nextBeforeSeq;
  // 0 也是合法游标。不要用事件数推导 seq 连续性：服务端可能过滤继承信封。
  if (page.hasMore && (next == null || !Number.isSafeInteger(next) || next < 0 || next >= beforeSeq ||
      (older.length > 0 && next >= older[0].seq))) {
    throw new Error("历史分页游标未向前推进");
  }
  let previous = -1;
  for (const event of older) {
    if (!Number.isSafeInteger(event.seq) || event.seq <= previous || event.seq > beforeSeq) {
      throw new Error("历史分页事件越界或乱序");
    }
    previous = event.seq;
  }
  if (older.length && newer.length && isDomainEvent(newer[0]) && previous >= newer[0].seq) {
    throw new Error("历史分页与已加载区间重叠");
  }

  const plan = planHistoryPrepend(older, newer);
  const log = [...older, ...newer];
  const draft = createProjectionDraft();
  let iterations = 0;
  for (const event of plan.fallback ? log : older) {
    // 这些卡在全时间线上只留最新一张；不能让前插的旧提示重新出现。
    if (!plan.fallback && ((plan.hasNotice && event.type === "context/window_changed") ||
        (plan.hasError && event.type === "compaction/error"))) continue;
    applyChunkToStore(draft.store, sessionId, event, "replay", draft.context);
    iterations++;
  }
  // 历史中的未闭合回合不能复活为正在生成。仅清草稿，不触碰真实流式尾部。
  resetSessionTurnsTransientState(draft.store, sessionId);
  const prefix = draft.state.turns;
  const turns = plan.fallback
    ? reconcilePrependReplay(prefix, cached, plan.turns)
    : prefix.filter(turn => !plan.deleted.has(turn.id)).concat(cached);

  // 历史翻页无权更新实时状态、token 圆环、待答队列、计划、水位或 currentTurnBySession。
  // 新日志的子代理关联优先，旧页只能补缺；即使回退重放也不重放延迟副作用。
  draft.ops.length = 0;
  const patch: SessionProjectionPatch = {
    pageCursor: next,
    turnsHasMore: page.hasMore,
    lastUpdated: Date.now(),
  };
  if (older.length) patch.eventLog = log;
  if (turns.length !== cached.length || plan.fallback) patch.turns = turns;
  if (draft.state.subAgentLinksTouched) {
    patch.subAgentLinks = { ...draft.state.subAgentLinks, ...toRaw(state.subAgentLinks) };
  }
  commitProjectionDraft(store, sessionId, draft, patch);
  const stats = { events: older.length, applied: iterations, iterations, turnsBefore: cached.length, turnsAfter: turns.length };
  span?.end({ ...stats, fallback: plan.fallback ?? "none" });
  return { ...stats, fallback: plan.fallback };
}

/**
 * 罕见的跨页 resume / 工具结果等才需要完整重放。eventLog 刻意不含 delta、block_state，
 * 不可用回放产物覆盖在飞回合；若同一轮从旧页续接，只在其前补齐原先缺失的历史消息。
 */
function reconcilePrependReplay(rebuilt: Turn[], cached: Turn[], olderIds: Set<string>): Turn[] {
  const current = new Map(cached.map(turn => [turn.id, turn]));
  return rebuilt.map(turn => {
    const original = current.get(turn.id);
    if (!original) return turn;
    // 快照可能先重置了回合工作态，再收到 block_state；块仍在飞也必须保留。
    const active = original.state?.isWorking || original.messages.some(message =>
      message.blocks.some(block => block.state?.isStreaming || block.state?.isThinking));
    if (active) {
      if (!olderIds.has(turn.id)) return original;
      const seen = new Set(original.messages.map(message => message.messageId));
      const missing = turn.messages.filter(message => !seen.has(message.messageId));
      return missing.length ? { ...original, messages: missing.concat(original.messages) } : original;
    }
    return deepEqualPlain(original, turn) ? original : turn;
  });
}

/** applyEventsIncremental 的可选参数（全部与投影一起单次 commit） */
export interface IncrementalApplyOptions {
  /** 游标播种：批次从回合中间开始时显式给出宿主回合 id */
  startTurnId?: string;
  /** 水位推进（max 语义，与 setAppliedSeq 一致）；与 turns/eventLog 同一次 commit */
  appliedSeq?: { mode: "max"; value: number };
  /** 附加字段（如 loaded:true）随投影同一次 commit */
  patch?: SessionProjectionPatch;
}

/**
 * 增量应用一批持久化领域事件（断点续传）：**不清树、不 fold**，直接并入现有树。
 *
 * 与 foldEvents 的区别：
 * - foldEvents 是清空后全量重建；prependHistoryPage 向前翻页；本函数只补缺失尾部。
 * - 走 `replay` 模式：不触发 turn_end 的 `clearSessionPendingAsks` / `refreshPlans`
 *   这类实时副作用（否则会把在线待答卡清掉、为每个历史回合打一次计划接口）。
 *
 * 批处理语义：
 * - 把当前 turns/eventLog/subAgentLinks 深拷贝进普通草稿（逐层剥 proxy，File 等非 plain
 *   引用原样保留），在草稿上重放事件；循环中不写真实 store / module 游标 / 副作用。
 * - 未改动 Turn 复用原 raw 对象身份（草稿与原 turn 结构等值 → 提交原对象），其余为新对象；
 *   turns 整数组单次赋值提交。
 * - 全部字段（turns/eventLog/subAgentLinks/水位/附加 patch）一次 commit；异常不 commit、
 *   不污染全局游标。
 *
 * 游标播种：批次可能从回合中间开始（缺 turn/start），此时 `assistant/message`
 * 会因找不到当前回合被丢弃。调用方通过 `startTurnId` 显式给出该回合，避免丢内容
 * 或让 `user/message` 造出假回合。
 *
 * 幂等：领域事件按 messageId/blockIndex/turnId 幂等（见 applyDomainEvent），
 * 因此重复应用同一批不会产生重复内容（reasoning 时长按块重建，不再累加）。
 */
export function applyEventsIncremental(
  sessionStore: ProjectorSessionStore,
  sessionId: string,
  events: readonly ProjectorChunk[],
  opts: IncrementalApplyOptions = {},
): ProjectionStats {
  const span = perfStart("replay.incrementalApply");
  const state = sessionStore.getSessionState(sessionId);
  const existingTurns = state.turns ?? [];
  const turnsBefore = existingTurns.length;
  let appended = 0;
  let applied = 0;
  let iterations = 0;
  let turnsAfter = turnsBefore;
  try {
    const rawEvents = events.map((ev) => toRawChunk(ev));
    // 游标播种优先级：调用方显式给出 > 本地唯一的未闭合回合（批次从回合中间开始）。
    // 不播种时 `assistant/message` 会因找不到当前回合被丢弃。
    const startTurnId = opts.startTurnId ?? lastOpenTurnId(sessionStore, sessionId);
    const draft = createProjectionDraft({
      turns: clonePlainValue<Turn[]>(existingTurns),
      eventLog: clonePlainValue<ProjectorChunk[]>(state.eventLog ?? []),
      subAgentLinks: clonePlainValue<SessionState["subAgentLinks"]>(state.subAgentLinks),
      isCompressing: readIsCompressing(state, sessionStore, sessionId),
      planEnabled: state.planEnabled,
      loaded: state.loaded ?? false,
      currentTurnId: startTurnId,
    });
    // 增量事件也要记账，后续前插时据此处理跨页删除和续接。
    // 按 seq 去重（水位保证本批 seq 均 > 已应用，但并发路径可能已追加过同一条）；
    // 重复 seq 仅跳过记账，下面仍按原语义重放树（幂等修复）。
    const knownSeqs = new Set<number>();
    for (const e of draft.state.eventLog) {
      const seq = (e as { seq?: unknown }).seq;
      if (typeof seq === "number") knownSeqs.add(seq);
    }
    for (const ev of rawEvents) {
      const seq = (ev as { seq?: unknown }).seq;
      if (typeof seq === "number") {
        if (knownSeqs.has(seq)) continue;
        knownSeqs.add(seq);
      }
      draft.state.eventLog.push(ev);
      appended += 1;
    }
    for (const ev of rawEvents) {
      applyChunkToStore(draft.store, sessionId, ev, "replay", draft.context);
      applied += 1;
      iterations += 1;
    }
    // 未改动 Turn 复用原 raw 对象身份（草稿结构等值 → 原对象；值变化的才是新对象）
    const rawOriginalArray = isProxy(existingTurns)
      ? (toRaw(existingTurns) as Turn[])
      : existingTurns;
    const rawOriginalTurns = rawOriginalArray.map((turn) =>
      isProxy(turn) ? (toRaw(turn) as Turn) : turn,
    );
    const originalById = new Map(rawOriginalTurns.map((turn) => [turn.id, turn]));
    const nextTurns = draft.state.turns.map((turn) => {
      const original = originalById.get(turn.id);
      return original && deepEqualPlain(turn, original) ? original : turn;
    });
    // 整批无实际变化时复用原数组（同引用 → 不触发无意义的响应式更新）
    let turnsToCommit: Turn[] = nextTurns;
    if (nextTurns.length === rawOriginalTurns.length) {
      let same = true;
      for (let i = 0; i < nextTurns.length; i += 1) {
        if (nextTurns[i] !== rawOriginalTurns[i]) {
          same = false;
          break;
        }
      }
      if (same) turnsToCommit = rawOriginalArray;
    }
    turnsAfter = turnsToCommit.length;
    const shouldCommitEventLog =
      appended > 0 || state.eventLog === undefined;
    const patch: SessionProjectionPatch = {
      ...(opts.patch ?? {}),
      turns: turnsToCommit,
      ...(shouldCommitEventLog ? { eventLog: draft.state.eventLog } : {}),
      ...(draft.state.subAgentLinksTouched
        ? { subAgentLinks: draft.state.subAgentLinks }
        : {}),
      ...(draft.state.isCompressingTouched
        ? { isCompressing: draft.state.isCompressing }
        : {}),
      ...(draft.state.planEnabledTouched
        ? { planEnabled: draft.state.planEnabled === true }
        : {}),
      ...(opts.appliedSeq ? { appliedSeq: opts.appliedSeq } : {}),
    };
    commitProjectionDraft(sessionStore, sessionId, draft, patch);
    // 批次结束：游标只落到「仍未闭合的回合」。
    // 批次可能停在回合中段（批内无 turn/finish）→ 回合仍开放，游标必须保留：
    // 随后的 live 帧（compression_end 等事件卡）靠它归属回宿主回合；而进行中的回合
    // 不会再收到 turn_start，无条件清空会让卡片退化成排在会话末尾的独立事件回合。
    // 回合已收尾（turn_end 已复位 isWorking）或没有开放回合时，落回 undefined。
    // 仅 commit 成功后才写 module 游标（异常路径不污染）。
    const openTurn = draft.state.turns
      .filter((turn) => turn.state?.isWorking === true)
      .slice(-1)[0];
    currentTurnBySession.set(sessionId, openTurn?.id);
    return {
      events: events.length,
      applied,
      iterations,
      turnsBefore,
      turnsAfter,
    };
  } finally {
    span?.end({
      events: events.length,
      applied,
      iterations,
      turns: turnsAfter,
    });
  }
}

/** 带内历史快照批处理输入（与 sessionSnapshot.SessionSnapshotPayload 结构兼容） */
export interface SessionSnapshotBatchInput {
  events: readonly ProjectorChunk[];
  /** 页尾 seq；-1 表示读页失败（复位为无水位） */
  endSeq: number;
  nextBeforeSeq: number | null;
  hasMore: boolean;
  /** 请求时刻截取的在飞尾部（过滤页内已覆盖后按 live 语义重放） */
  tail: readonly ProjectorChunk[];
}

export interface SessionSnapshotBatchResult {
  appliedTail: number;
  stats: ProjectionStats;
}

/**
 * 带内历史快照的统一批处理：事件页 fold + transient 复位 + 过滤后的 tail（live 语义）
 * 全部在普通草稿上完成，最后一次 commit 全部字段。
 *
 * 顺序与原 applySessionSnapshot 完全一致：
 * 1. eventLog 替换为 snapshot.events（raw 副本），按序 replay 折叠；
 * 2. 非流式时复位 transient（历史重放不复活工作态）——在 replay 之后、tail 之前；
 * 3. tail 按 logSeq 过滤（isChunkCoveredByPage），未覆盖的帧以 live 模式重放并记录终态事件；
 * 4. 单次 commit：turns / eventLog（事件 + 终态 tail）/ subAgentLinks / pendingAsks（若被
 *    live 副作用改动）/ isCompressing / planEnabled / pageCursor / turnsHasMore / loaded /
 *    appliedSeq（reset，可降；空快照 endSeq=-1 → 无水位）/ lastUpdated；
 * 5. commit 成功后按发生顺序落地延迟副作用（token 统计、refreshPlans 等），再写全局游标。
 */
export function applySessionSnapshotBatch(
  sessionStore: ProjectorSessionStore,
  sessionId: string,
  snapshot: SessionSnapshotBatchInput,
): SessionSnapshotBatchResult {
  const span = perfStart("replay.foldEvents");
  const existingState = sessionStore.getSessionState(sessionId);
  const turnsBefore = existingState.turns?.length ?? 0;
  let appliedTail = 0;
  let applied = 0;
  let iterations = 0;
  let turnsAfter = turnsBefore;
  try {
    const rawEvents = snapshot.events.map((ev) => toRawChunk(ev));
    const draft = createProjectionDraft({
      turns: [],
      // 事件页整页替换：先装 snapshot.events，tail 的终态事件随后追加进同一数组
      eventLog: rawEvents.slice(),
      // 快照 fold 是 replay（不碰待答卡）；tail 是 live 语义（可能清卡/入卡/按 toolCallId 摘卡）
      pendingAsks: existingState.pendingAsks
        ? clonePlainValue(existingState.pendingAsks)
        : undefined,
      // 关联索引由 sub_agent/link 事件重建（整页重折总是重建）
      subAgentLinks: undefined,
      subAgentLinksTouched: true,
      isCompressing: readIsCompressing(existingState, sessionStore, sessionId),
      planEnabled: existingState.planEnabled,
      loaded: existingState.loaded ?? false,
      currentTurnId: undefined,
    });
    for (const ev of rawEvents) {
      applyChunkToStore(draft.store, sessionId, ev, "replay", draft.context);
      applied += 1;
      iterations += 1;
    }
    // 与旧 foldEvents 同序：replay 事件后、tail 前复位（非 streaming 时）
    if (!sessionStore.sessionIsStreaming?.(sessionId)) {
      resetSessionTurnsTransientState(draft.store, sessionId);
    }
    // tail：页内已覆盖的帧跳过；其余按 live 语义重放（副作用进草稿/延迟队列）
    const rawTail = snapshot.tail.map((chunk) => toRawChunk(chunk));
    appliedTail = applyInFlightChunksWithContext(
      draft.store,
      sessionId,
      rawTail,
      snapshot.endSeq,
      draft.context,
    );
    applied += appliedTail;
    iterations += appliedTail;
    turnsAfter = draft.state.turns.length;
    const patch: SessionProjectionPatch = {
      turns: draft.state.turns,
      eventLog: draft.state.eventLog,
      subAgentLinks: draft.state.subAgentLinks,
      ...(draft.state.pendingAsksTouched
        ? { pendingAsks: draft.state.pendingAsks }
        : {}),
      ...(draft.state.isCompressingTouched
        ? { isCompressing: draft.state.isCompressing }
        : {}),
      ...(draft.state.planEnabledTouched
        ? { planEnabled: draft.state.planEnabled === true }
        : {}),
      pageCursor: snapshot.nextBeforeSeq,
      turnsHasMore: snapshot.hasMore,
      loaded: true,
      // 整页重建是唯一有资格下调水位的路径（日志回绕后旧高水位必须能复位）
      appliedSeq: { mode: "reset", value: snapshot.endSeq },
      lastUpdated: Date.now(),
    };
    commitProjectionDraft(sessionStore, sessionId, draft, patch);
    // 游标终态与旧路径一致：fold 游标 + tail live 帧推进后的结果；仅成功后落地
    currentTurnBySession.set(sessionId, draft.state.currentTurnId);
    return {
      appliedTail,
      stats: {
        events: snapshot.events.length,
        applied,
        iterations,
        turnsBefore,
        turnsAfter,
      },
    };
  } finally {
    span?.end({
      reason: "snapshot",
      events: snapshot.events.length,
      applied,
      iterations,
      turns: turnsAfter,
    });
  }
}

/**
 * 复位单个回合的全部瞬态视图态（流终止的统一出口）。
 * 此前瞬态复位散在多处且互不兜底：isWorking/retry 由 turn_end 复位；块级
 * isStreaming/isThinking 只由 finish chunk 复位——错误路径 finish 永不到达、
 * turn_end 分支不碰块级 state、stream_status_changed 兜底又只复位 isWorking，
 * 任一环丢失即残留"正在流式/思考中"动画。统一在此一次清干净。
 * 注意：展示层读取的是块级 state（TurnItem 经 item.source.state），束级
 * bundle.state 仅类型兜底，两者一并复位。
 */
export function resetTurnTransientState(turn: Turn): void {
  if (turn.state) {
    turn.state.isWorking = false;
    delete turn.state.retry;
  }
  for (const bundle of turn.messages ?? []) {
    if (bundle.state?.isStreaming) bundle.state.isStreaming = false;
    if (bundle.state?.isThinking) bundle.state.isThinking = false;
    for (const block of bundle.blocks ?? []) {
      if (block.state?.isStreaming) block.state.isStreaming = false;
      if (block.state?.isThinking) block.state.isThinking = false;
    }
  }
}

/**
 * 会话级流终止兜底：复位该会话所有回合的瞬态视图态。
 * 由 stream_status_changed 非 running 时调用（与输入区 isStreaming 复位同源同批），
 * 调用方须保证在子会话提前 return 之前执行——否则子代理/bot 回合会永久卡流式中。
 */
export function resetSessionTurnsTransientState(
  sessionStore: ProjectorSessionStore,
  sessionId: string,
): void {
  const turns = sessionStore.getTurns(sessionId) || [];
  for (const turn of turns) {
    resetTurnTransientState(turn);
  }
}
