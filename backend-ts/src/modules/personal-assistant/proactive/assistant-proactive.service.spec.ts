import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AssistantProactiveService } from './assistant-proactive.service';
import { AssistantProactiveStore } from './assistant-proactive.store';
import type { AssistantProactiveTriggerRecord } from './assistant-proactive.types';

const OLD_DIR = process.env.ASSISTANT_PROACTIVE_DIR;

async function waitFor(check: () => Promise<boolean> | boolean, timeout = 1000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('waitFor timeout');
}

describe('AssistantProactiveService', () => {
  let tmpDir: string;
  let store: AssistantProactiveStore;
  let chatRunner: any;
  let channelStore: any;
  let delivery: any;
  let service: AssistantProactiveService;
  let lastEnqueue: any;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-proactive-svc-'));
    process.env.ASSISTANT_PROACTIVE_DIR = tmpDir;
    store = new AssistantProactiveStore();
    chatRunner = {
      enqueueMessage: jest.fn(async (params: any) => {
        lastEnqueue = params;
      }),
    };
    channelStore = {
      getProactiveSettings: jest.fn(async () => ({
        enabled: true,
        desktopNotifications: true,
        channels: { wechat: false, feishu: false },
      })),
      updateProactiveSettings: jest.fn(async (patch: any) => ({
        enabled: true,
        desktopNotifications: true,
        channels: { wechat: false, feishu: false },
        ...patch,
      })),
    };
    delivery = {
      deliverProactive: jest.fn(async () => ({
        channels: [],
        desktopEvent: true,
      })),
    };
    service = new AssistantProactiveService(
      chatRunner,
      channelStore,
      store,
      delivery,
    );
    await service.onModuleInit();
    lastEnqueue = null;
  });

  afterEach(() => {
    if (OLD_DIR === undefined) delete process.env.ASSISTANT_PROACTIVE_DIR;
    else process.env.ASSISTANT_PROACTIVE_DIR = OLD_DIR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rejects when disabled and does not enqueue', async () => {
    channelStore.getProactiveSettings.mockResolvedValue({
      enabled: false,
      desktopNotifications: true,
      channels: { wechat: false, feishu: false },
    });
    const result = await service.trigger({
      kind: 'manual',
      content: 'check',
    });
    expect(result).toMatchObject({
      accepted: false,
      handled: false,
      reason: 'disabled',
    });
    expect(chatRunner.enqueueMessage).not.toHaveBeenCalled();
  });

  it('enqueues hidden trigger turn and delivers only on notify response', async () => {
    const result = await service.trigger({
      kind: 'manual',
      content: 'Check the build',
      title: 'Build check',
    });
    expect(result.accepted).toBe(true);
    expect(chatRunner.enqueueMessage).toHaveBeenCalledTimes(1);
    const params = lastEnqueue;
    expect(params.sessionId).toBe('assistant');
    expect(params.source.kind).toMatch(/^assistant_proactive:/);
    expect(params.source.hidden).toBe(true);
    expect(params.metadata.hidden).toBe(true);
    expect(params.blocks[0].text).toContain('<assistant_proactive_trigger>');
    expect(params.blocks[0].text).toContain('Check the build');

    params.callbacks.onEvent({ type: 'text_delta', text: 'Build ' });
    params.callbacks.onEvent({ type: 'text_delta', text: 'passed.' });
    params.callbacks.onComplete('completed');

    await waitFor(async () => delivery.deliverProactive.mock.calls.length === 1);
    expect(delivery.deliverProactive).toHaveBeenCalledWith(
      expect.objectContaining({
        id: result.triggerId,
        status: 'notified',
        decision: 'notify',
        message: 'Build passed.',
      }),
      'Build passed.',
      expect.any(Object),
      undefined,
    );
    const status = await service.getStatus();
    expect(status.unreadCount).toBe(1);
    await service.markRead();
    expect((await service.getStatus()).unreadCount).toBe(0);
  });

  it('marks silent response without delivery/unread', async () => {
    const result = await service.trigger({
      kind: 'manual',
      content: 'Routine poll',
    });
    lastEnqueue.callbacks.onEvent({
      type: 'text_delta',
      text: ' <assistant_proactive decision="silent" /> ',
    });
    lastEnqueue.callbacks.onComplete('completed');
    await waitFor(async () => {
      const rec = await store.getTrigger(result.triggerId!);
      return rec?.status === 'silent';
    });
    expect(delivery.deliverProactive).not.toHaveBeenCalled();
    expect((await service.getStatus()).unreadCount).toBe(0);
  });

  it('marks failed when turn ends with non-completed reason', async () => {
    const result = await service.trigger({
      kind: 'manual',
      content: 'Check',
    });
    lastEnqueue.callbacks.onComplete('error');
    await waitFor(async () => {
      const rec = await store.getTrigger(result.triggerId!);
      return rec?.status === 'failed';
    });
    expect(delivery.deliverProactive).not.toHaveBeenCalled();
  });

  it('dedupes duplicate trigger and does not enqueue twice', async () => {
    const first = await service.trigger({
      kind: 'work',
      sourceId: 'run-1',
      dedupeKey: 'work:assistant:run-1',
      content: 'Work done',
    });
    expect(first.accepted).toBe(true);
    const second = await service.trigger({
      kind: 'work',
      sourceId: 'run-1',
      dedupeKey: 'work:assistant:run-1',
      content: 'Work done',
    });
    expect(second).toMatchObject({
      accepted: true,
      handled: true,
      duplicate: true,
      triggerId: first.triggerId,
    });
    expect(chatRunner.enqueueMessage).toHaveBeenCalledTimes(1);
  });

  it('intercept hook only handles assistant session and respects disabled', async () => {
    expect(
      await service.handleIntercept({
        sessionId: 'other',
        trigger: { kind: 'work', content: 'x' },
      }),
    ).toBeUndefined();
    expect(
      await service.handleIntercept({
        sessionId: 'assistant',
        trigger: { kind: 'work', content: 'x' },
      }),
    ).toEqual({ handled: true });
    expect(chatRunner.enqueueMessage).toHaveBeenCalledTimes(1);

    channelStore.getProactiveSettings.mockResolvedValue({
      enabled: false,
      desktopNotifications: true,
      channels: { wechat: false, feishu: false },
    });
    expect(
      await service.handleIntercept({
        sessionId: 'assistant',
        trigger: { kind: 'work', content: 'y' },
      }),
    ).toBeUndefined();
    expect(chatRunner.enqueueMessage).toHaveBeenCalledTimes(1);
  });

  it('manual trigger uses manual kind', async () => {
    const result = await service.triggerManual({ content: 'Ping' });
    expect(result.accepted).toBe(true);
    expect(lastEnqueue.source.triggerKind).toBe('manual');
  });
});
