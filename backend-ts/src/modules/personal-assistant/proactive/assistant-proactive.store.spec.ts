import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  AssistantProactiveStore,
  resolveAssistantProactiveDir,
} from './assistant-proactive.store';
import type {
  AssistantProactiveDeliveryRow,
  AssistantProactiveTriggerRecord,
} from './assistant-proactive.types';

const OLD_DIR = process.env.ASSISTANT_PROACTIVE_DIR;

describe('AssistantProactiveStore', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-proactive-'));
    process.env.ASSISTANT_PROACTIVE_DIR = tmpDir;
  });

  afterEach(() => {
    if (OLD_DIR === undefined) delete process.env.ASSISTANT_PROACTIVE_DIR;
    else process.env.ASSISTANT_PROACTIVE_DIR = OLD_DIR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function trigger(
    overrides: Partial<AssistantProactiveTriggerRecord> = {},
  ): AssistantProactiveTriggerRecord {
    return {
      id: 'apt_1',
      kind: 'manual',
      status: 'notified',
      decision: 'notify',
      message: 'hello',
      createdAt: 100,
      notifiedAt: 200,
      readAt: null,
      ...overrides,
    };
  }

  it('resolves env override directory', () => {
    expect(resolveAssistantProactiveDir()).toBe(tmpDir);
  });

  it('dedupes by dedupeKey until previous trigger fails', async () => {
    const store = new AssistantProactiveStore();
    await store.init();
    const first = await store.insertTrigger(
      trigger({ dedupeKey: 'scheduler:t1:log1' }),
    );
    expect(first.created).toBe(true);
    const second = await store.insertTrigger(
      trigger({ id: 'apt_2', dedupeKey: 'scheduler:t1:log1' }),
    );
    expect(second.created).toBe(false);
    expect(second.existing?.id).toBe('apt_1');

    await store.updateTrigger('apt_1', { status: 'failed' });
    const third = await store.insertTrigger(
      trigger({ id: 'apt_3', dedupeKey: 'scheduler:t1:log1' }),
    );
    expect(third.created).toBe(true);
  });

  it('persists triggers and read marker, restores unread count', async () => {
    const store = new AssistantProactiveStore();
    await store.init();
    await store.insertTrigger(trigger({ id: 'a1' }));
    await store.insertTrigger(
      trigger({ id: 'a2', decision: 'silent', status: 'silent', notifiedAt: undefined, readAt: undefined }),
    );
    await store.insertTrigger(
      trigger({ id: 'a3', createdAt: 300, notifiedAt: 300 }),
    );
    expect(await store.getUnreadCount()).toBe(2);

    const result = await store.markAllRead(500, 'm1');
    expect(result.marked).toBe(2);
    expect(await store.getUnreadCount()).toBe(0);
    expect(await store.getReadState()).toEqual({
      lastReadAt: 500,
      lastReadMessageId: 'm1',
    });

    const reloaded = new AssistantProactiveStore();
    await reloaded.init();
    expect(await reloaded.getUnreadCount()).toBe(0);
    expect((await reloaded.listTriggers()).length).toBe(3);
    expect((await reloaded.listTriggers())[0].id).toBe('a3');
  });

  it('marks stale queued/running triggers failed on startup but keeps outbox', async () => {
    const store = new AssistantProactiveStore();
    await store.init();
    await store.insertTrigger(
      trigger({ id: 'running', status: 'running', decision: undefined, notifiedAt: undefined, readAt: undefined }),
    );
    const row: AssistantProactiveDeliveryRow = {
      id: 'running:wechat',
      triggerId: 'running',
      channel: 'wechat',
      message: 'hi',
      status: 'pending',
      attempts: 0,
      createdAt: 1,
    };
    await store.enqueueDelivery(row);

    const reloaded = new AssistantProactiveStore();
    await reloaded.init();
    const rec = await reloaded.getTrigger('running');
    expect(rec?.status).toBe('failed');
    expect(rec?.error).toContain('restarted');
    expect(await reloaded.listDueDeliveries(10)).toEqual([row]);
  });

  it('enqueues idempotent deliveries and updates retry state', async () => {
    const store = new AssistantProactiveStore();
    await store.init();
    const row: AssistantProactiveDeliveryRow = {
      id: 'apt_1:wechat',
      triggerId: 'apt_1',
      channel: 'wechat',
      message: 'hi',
      status: 'pending',
      attempts: 0,
      createdAt: 1,
      nextRetryAt: 50,
    };
    expect(await store.enqueueDelivery(row)).toBe(true);
    expect(await store.enqueueDelivery(row)).toBe(false);
    expect(await store.listDueDeliveries(10)).toEqual([]);
    expect(await store.listDueDeliveries(50)).toEqual([row]);
    await store.updateDelivery(row.id, {
      status: 'pending',
      attempts: 1,
      nextRetryAt: 1000,
      lastError: 'down',
    });
    expect(await store.listDueDeliveries(999)).toEqual([]);
    expect((await store.listDeliveries('apt_1'))[0]).toMatchObject({
      attempts: 1,
      lastError: 'down',
    });
  });
});
