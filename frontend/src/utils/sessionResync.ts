/**
 * 会话历史重同步（事件 + 跨组件共享的"待重拉"标记）。
 *
 * 使用场景：SSE 重连 / 回前台 / 服务端权威判定回合已结束后，本地历史可能缺尾部
 * （终态帧只在完成那一刻对在线连接广播一次，stopStream 随即删除缓冲）。
 * 标记会话历史失效并派发事件，让已挂载的 ChatPanel 立即按服务端最新事件页强制重拉；
 * 未挂载时 loaded=false 也会让下次打开绕过缓存门禁。
 */
export const SESSION_RESYNC_EVENT = "guada:session-resync";
/** ChatPanel 一轮重同步收尾后广播，供回前台探针延后校准（避免与增量批次互相打断）。 */
export const SESSION_RESYNC_SETTLED_EVENT = "guada:session-resync-settled";

export interface SessionResyncMeta {
  /** 触发来源说明（如 visible / reconnect / watchdog / replayed-terminal）。 */
  reason?: string;
  source?: string;
  /** 触发时刻（performance.now），用于统计“切换到显示”总耗时。 */
  startedAt?: number;
  hiddenMs?: number;
}

export interface SessionResyncDetail extends SessionResyncMeta {
  sessionId: string;
}

export interface SessionResyncSettledDetail {
  sessionId: string;
  outcome: "applied" | "failed" | "cancelled" | "noop";
}

/** 历史已失效、等待/正在重拉的会话（ChatPage/useSessionEvents 写入，ChatPanel 加载成功后清除） */
const staleSessionHistory = new Set<string>();

/** 最小 store 依赖（避免 utils 反向依赖 pinia store；真实 store 结构兼容） */
interface StaleHistoryStore {
  getSessionState(sessionId: string): { loaded?: boolean };
}

export function emitSessionResync(
  sessionId: string,
  meta: SessionResyncMeta = {},
): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<SessionResyncDetail>(SESSION_RESYNC_EVENT, {
      detail: { sessionId, ...meta },
    }),
  );
}

export function emitSessionResyncSettled(
  sessionId: string,
  outcome: SessionResyncSettledDetail["outcome"],
): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<SessionResyncSettledDetail>(SESSION_RESYNC_SETTLED_EVENT, {
      detail: { sessionId, outcome },
    }),
  );
}

/** 停止订阅后仅使缓存失效，切换/卸载过程中不触发旧面板立即重拉。 */
export function invalidateSessionHistory(
  store: StaleHistoryStore,
  sessionId: string,
): void {
  staleSessionHistory.add(sessionId);
  store.getSessionState(sessionId).loaded = false;
}

/**
 * 标记失效并立即派发重拉；失败后可重复触发，去重由调用方按场景决定。
 */
export function markSessionHistoryStale(
  store: StaleHistoryStore,
  sessionId: string,
  meta?: SessionResyncMeta,
): void {
  invalidateSessionHistory(store, sessionId);
  emitSessionResync(sessionId, meta);
}

export function isSessionHistoryStale(sessionId: string): boolean {
  return staleSessionHistory.has(sessionId);
}

export function clearSessionHistoryStale(sessionId: string): void {
  staleSessionHistory.delete(sessionId);
}
