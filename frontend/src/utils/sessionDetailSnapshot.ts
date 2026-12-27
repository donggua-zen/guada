import type { Session } from "@/types/session";
import {
  applySessionSnapshotStreamState,
  type StreamReconcileStore,
} from "@/services/modules/streamReconcile";

/** 会话详情中会影响聊天页布局/状态的字段；全相同则跳过写入，避免回前台无变化刷新触发重排。 */
export const SESSION_DETAIL_FIELDS = [
  "title",
  "avatarUrl",
  "modelId",
  "modelSource",
  "agentId",
  "agent",
  "workspacePath",
  "groupId",
  "pinned",
  "archived",
  "isStreaming",
  "closeReason",
  "lastActiveAt",
  "updatedAt",
  "settings",
  "subSessions",
] as const;

export function sameSessionDetail(left: Session, right: Session): boolean {
  if ((left.data?.titleRevision ?? 0) !== (right.data?.titleRevision ?? 0)) return false;
  return SESSION_DETAIL_FIELDS.every(
    (field) =>
      JSON.stringify((left as unknown as Record<string, unknown>)[field]) ===
      JSON.stringify((right as unknown as Record<string, unknown>)[field]),
  );
}

export interface SessionDetailSnapshotStore extends StreamReconcileStore {
  getSession(sessionId: string): Session | undefined;
  mergeSession(session: Session): void;
}

/**
 * 应用一次会话详情快照。
 *
 * 详情字段未变时跳过 merge（避免无意义重排），但流状态校准仍必须执行：
 * 后台期间回合结束、本地仍标记 running 时，只有校准才会标记历史失效并触发补拉。
 */
export function applySessionDetailSnapshot(
  store: SessionDetailSnapshotStore,
  session: Session,
  epochsAtRequest?: Map<string, number>,
): void {
  const existing = store.getSession(session.id);
  if (!existing || !sameSessionDetail(existing, session)) {
    store.mergeSession(session);
  }
  applySessionSnapshotStreamState(
    store,
    session,
    epochsAtRequest?.get(session.id),
  );
  for (const child of session.subSessions || []) {
    const existingChild = store.getSession(child.id);
    if (!existingChild || !sameSessionDetail(existingChild, child)) {
      store.mergeSession(child);
    }
    applySessionSnapshotStreamState(
      store,
      child,
      epochsAtRequest?.get(child.id),
    );
  }
}
