import { Injectable, Logger } from '@nestjs/common';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { atomicWriteFile } from '../../../common/persistence/file-store-kit';
import type {
  AssistantProactiveDeliveryRow,
  AssistantProactiveStoreState,
  AssistantProactiveTriggerRecord,
} from './assistant-proactive.types';

const MAX_TRIGGERS = 200;
const MAX_DELIVERIES = 200;

export function resolveAssistantProactiveDir(): string {
  const configured = process.env.ASSISTANT_PROACTIVE_DIR;
  if (configured) return path.resolve(configured);
  const userData = process.env.USERDATA_DIR;
  if (userData) {
    return path.join(userData, 'personal-assistant', 'proactive');
  }
  return path.join(process.cwd(), 'data', 'personal-assistant', 'proactive');
}

function emptyState(): AssistantProactiveStoreState {
  return {
    version: 1,
    triggers: [],
    deliveries: [],
    lastReadAt: null,
    lastReadMessageId: null,
  };
}

function normalizeState(raw: unknown): AssistantProactiveStoreState {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Partial<AssistantProactiveStoreState>;
  return {
    version: 1,
    triggers: Array.isArray(value.triggers)
      ? value.triggers.filter((item): item is AssistantProactiveTriggerRecord =>
          !!item && typeof item === 'object' && typeof (item as any).id === 'string',
        )
      : [],
    deliveries: Array.isArray(value.deliveries)
      ? value.deliveries.filter((item): item is AssistantProactiveDeliveryRow =>
          !!item && typeof item === 'object' && typeof (item as any).id === 'string',
        )
      : [],
    lastReadAt:
      typeof value.lastReadAt === 'number' && Number.isFinite(value.lastReadAt)
        ? value.lastReadAt
        : null,
    lastReadMessageId:
      typeof value.lastReadMessageId === 'string' ? value.lastReadMessageId : null,
  };
}

/**
 * 本地个人助理主动消息持久化（<USERDATA_DIR>/personal-assistant/proactive/state.json）。
 *
 * 保存触发记录、已读游标与 IM 待投递 outbox；单文件原子写，串行写锁。
 * 本期不承诺离线运行：进程重启后只恢复 outbox/已读状态，不自动重跑遗留触发。
 */
@Injectable()
export class AssistantProactiveStore {
  private readonly logger = new Logger(AssistantProactiveStore.name);
  private readonly dir: string;
  private readonly stateFile: string;
  private state: AssistantProactiveStoreState = emptyState();
  private loaded = false;
  private chain: Promise<unknown> = Promise.resolve();

  constructor() {
    this.dir = resolveAssistantProactiveDir();
    this.stateFile = path.join(this.dir, 'state.json');
  }

  async init(): Promise<void> {
    await this.withLock(async () => {
      await this.ensureLoaded();
      let changed = false;
      for (const trigger of this.state.triggers) {
        if (trigger.status === 'queued' || trigger.status === 'running') {
          trigger.status = 'failed';
          trigger.error = trigger.error ?? 'process restarted before trigger completed';
          trigger.finishedAt = trigger.finishedAt ?? Date.now();
          changed = true;
        }
      }
      if (changed) await this.persist();
    });
  }

  private withLock<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    try {
      const raw = await fs.readFile(this.stateFile, 'utf8');
      this.state = normalizeState(JSON.parse(raw));
    } catch {
      this.state = emptyState();
    }
    this.loaded = true;
  }

  private async persist(): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true });
    await atomicWriteFile(
      this.stateFile,
      `${JSON.stringify(this.state, null, 2)}\n`,
    );
  }

  private trim(): void {
    if (this.state.triggers.length > MAX_TRIGGERS) {
      this.state.triggers = [...this.state.triggers]
        .sort((a, b) => a.createdAt - b.createdAt)
        .slice(-MAX_TRIGGERS);
    }
    if (this.state.deliveries.length > MAX_DELIVERIES) {
      this.state.deliveries = [...this.state.deliveries]
        .sort((a, b) => a.createdAt - b.createdAt)
        .slice(-MAX_DELIVERIES);
    }
  }

  async insertTrigger(
    record: AssistantProactiveTriggerRecord,
  ): Promise<{ created: boolean; existing?: AssistantProactiveTriggerRecord }> {
    return this.withLock(async () => {
      await this.ensureLoaded();
      if (record.dedupeKey) {
        const existing = this.state.triggers.find(
          (item) =>
            item.dedupeKey === record.dedupeKey && item.status !== 'failed',
        );
        if (existing) return { created: false, existing };
      }
      this.state.triggers.push(record);
      this.trim();
      await this.persist();
      return { created: true };
    });
  }

  async updateTrigger(
    id: string,
    patch: Partial<AssistantProactiveTriggerRecord>,
  ): Promise<AssistantProactiveTriggerRecord | null> {
    return this.withLock(async () => {
      await this.ensureLoaded();
      const index = this.state.triggers.findIndex((item) => item.id === id);
      if (index < 0) return null;
      this.state.triggers[index] = {
        ...this.state.triggers[index],
        ...patch,
        id,
      };
      await this.persist();
      return this.state.triggers[index];
    });
  }

  async getTrigger(id: string): Promise<AssistantProactiveTriggerRecord | null> {
    return this.withLock(async () => {
      await this.ensureLoaded();
      return this.state.triggers.find((item) => item.id === id) ?? null;
    });
  }

  async listTriggers(limit = 50): Promise<AssistantProactiveTriggerRecord[]> {
    return this.withLock(async () => {
      await this.ensureLoaded();
      const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
      return [...this.state.triggers]
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, safeLimit);
    });
  }

  async markAllRead(
    at: number = Date.now(),
    messageId?: string | null,
  ): Promise<{ marked: number }> {
    return this.withLock(async () => {
      await this.ensureLoaded();
      let marked = 0;
      for (const trigger of this.state.triggers) {
        if (
          trigger.notifiedAt != null &&
          trigger.decision === 'notify' &&
          (trigger.readAt == null || trigger.readAt === 0)
        ) {
          trigger.readAt = at;
          marked += 1;
        }
      }
      this.state.lastReadAt = at;
      if (messageId) this.state.lastReadMessageId = messageId;
      await this.persist();
      return { marked };
    });
  }

  async getUnreadCount(): Promise<number> {
    return this.withLock(async () => {
      await this.ensureLoaded();
      return this.state.triggers.filter(
        (item) =>
          item.notifiedAt != null &&
          item.decision === 'notify' &&
          item.readAt == null,
      ).length;
    });
  }

  async getReadState(): Promise<{
    lastReadAt: number | null;
    lastReadMessageId: string | null;
  }> {
    return this.withLock(async () => {
      await this.ensureLoaded();
      return {
        lastReadAt: this.state.lastReadAt,
        lastReadMessageId: this.state.lastReadMessageId,
      };
    });
  }

  async enqueueDelivery(row: AssistantProactiveDeliveryRow): Promise<boolean> {
    return this.withLock(async () => {
      await this.ensureLoaded();
      if (this.state.deliveries.some((item) => item.id === row.id)) {
        return false;
      }
      this.state.deliveries.push(row);
      this.trim();
      await this.persist();
      return true;
    });
  }

  async updateDelivery(
    id: string,
    patch: Partial<AssistantProactiveDeliveryRow>,
  ): Promise<AssistantProactiveDeliveryRow | null> {
    return this.withLock(async () => {
      await this.ensureLoaded();
      const index = this.state.deliveries.findIndex((item) => item.id === id);
      if (index < 0) return null;
      this.state.deliveries[index] = {
        ...this.state.deliveries[index],
        ...patch,
        id,
      };
      await this.persist();
      return this.state.deliveries[index];
    });
  }

  async listDueDeliveries(
    now: number = Date.now(),
  ): Promise<AssistantProactiveDeliveryRow[]> {
    return this.withLock(async () => {
      await this.ensureLoaded();
      return this.state.deliveries
        .filter(
          (item) =>
            item.status === 'pending' &&
            (item.nextRetryAt == null || item.nextRetryAt <= now),
        )
        .sort((a, b) => a.createdAt - b.createdAt);
    });
  }

  async listDeliveries(triggerId?: string): Promise<AssistantProactiveDeliveryRow[]> {
    return this.withLock(async () => {
      await this.ensureLoaded();
      return this.state.deliveries.filter(
        (item) => triggerId == null || item.triggerId === triggerId,
      );
    });
  }
}
