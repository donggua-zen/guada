import type { WorkNoticeRow } from "./work-notice.types";

export const WORK_NOTICE_STORE = Symbol("WORK_NOTICE_STORE");

/**
 * pending outbox 存储接口。
 *
 * 当前进程内实现；将来可替换 SQLite/JSONL 而不改 outbox/notifier。
 * claim 只负责 lease，不代表 accepted；accepted 后由 markDelivered 落定。
 *
 * TODO(persistence): 暂不实现持久化。pending 行只存在于当前进程，重启即丢；
 * 这与执行类 work 本身不持久化的边界一致。需要跨重启补投时新增
 * SqliteWorkNoticeStore：insert 保持按 runId 幂等，claim 需回收 leaseUntil
 * 过期的 claimed 行，flush 的预览/提交游标语义不变。
 */
export interface WorkNoticeStore {
  /** 返回 false 表示同 id 行已存在（幂等，未写入）。 */
  insert(row: WorkNoticeRow): Promise<boolean>;
  list(ownerSessionId: string): Promise<WorkNoticeRow[]>;
  claim(
    ownerSessionId: string,
    limit: number,
    leaseUntil: number,
  ): Promise<WorkNoticeRow[]>;
  /** 仅 claimed → delivered；返回真正迁移成功的行 id。 */
  markDelivered(ids: readonly string[]): Promise<string[]>;
  /** 仅 claimed → pending；返回真正退回的行 id。 */
  release(ids: readonly string[], error: string): Promise<string[]>;
  /** pending/claimed → cancelled；delivered 行不动；返回真正取消的行 id。 */
  cancel(ids: readonly string[], reason: string): Promise<string[]>;
  purgeExpired(now: number): Promise<void>;
}

export class InMemoryWorkNoticeStore implements WorkNoticeStore {
  private readonly rows = new Map<string, WorkNoticeRow>();

  async insert(row: WorkNoticeRow): Promise<boolean> {
    if (this.rows.has(row.id)) return false;
    this.rows.set(row.id, row);
    return true;
  }

  async list(ownerSessionId: string): Promise<WorkNoticeRow[]> {
    return [...this.rows.values()]
      .filter((row) => row.ownerSessionId === ownerSessionId)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  async claim(
    ownerSessionId: string,
    limit: number,
    leaseUntil: number,
  ): Promise<WorkNoticeRow[]> {
    const now = Date.now();
    const claimed: WorkNoticeRow[] = [];
    for (const row of [...this.rows.values()]
      .filter(
        (candidate) =>
          candidate.ownerSessionId === ownerSessionId &&
          candidate.status === "pending" &&
          candidate.expiresAt > now,
      )
      .sort((a, b) => a.createdAt - b.createdAt)) {
      if (claimed.length >= limit) break;
      row.status = "claimed";
      row.leaseUntil = leaseUntil;
      row.attempts += 1;
      claimed.push(row);
    }
    return claimed;
  }

  async markDelivered(ids: readonly string[]): Promise<string[]> {
    const now = Date.now();
    const applied: string[] = [];
    for (const id of ids) {
      const row = this.rows.get(id);
      if (!row || row.status !== "claimed") continue;
      row.status = "delivered";
      row.deliveredAt = now;
      row.leaseUntil = undefined;
      applied.push(id);
    }
    return applied;
  }

  async release(ids: readonly string[], error: string): Promise<string[]> {
    const applied: string[] = [];
    for (const id of ids) {
      const row = this.rows.get(id);
      if (!row || row.status !== "claimed") continue;
      row.status = "pending";
      row.leaseUntil = undefined;
      row.reason = error;
      applied.push(id);
    }
    return applied;
  }

  async cancel(ids: readonly string[], reason: string): Promise<string[]> {
    const applied: string[] = [];
    for (const id of ids) {
      const row = this.rows.get(id);
      if (!row || row.status === "delivered" || row.status === "cancelled") {
        continue;
      }
      row.status = "cancelled";
      row.reason = reason;
      row.leaseUntil = undefined;
      applied.push(id);
    }
    return applied;
  }

  async purgeExpired(now: number): Promise<void> {
    for (const [id, row] of this.rows) {
      if (row.expiresAt > now) continue;
      if (row.status === "claimed") continue;
      this.rows.delete(id);
    }
  }
}
