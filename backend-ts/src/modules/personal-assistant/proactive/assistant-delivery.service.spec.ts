import { AssistantDeliveryService } from './assistant-delivery.service';
import type { AssistantProactiveTriggerRecord } from './assistant-proactive.types';

function trigger(overrides: Partial<AssistantProactiveTriggerRecord> = {}): AssistantProactiveTriggerRecord {
  return {
    id: 'apt_1',
    kind: 'manual',
    status: 'notified',
    decision: 'notify',
    message: 'hello',
    createdAt: 1,
    notifiedAt: 100,
    readAt: null,
    ...overrides,
  };
}

describe('AssistantDeliveryService', () => {
  let store: any;
  let channelStore: any;
  let channelService: any;
  let eventBus: any;
  let service: AssistantDeliveryService;
  const settings = {
    enabled: true,
    desktopNotifications: true,
    channels: { wechat: false, feishu: false },
  };

  beforeEach(() => {
    store = {
      enqueueDelivery: jest.fn(async () => true),
      updateDelivery: jest.fn(async (id: string, patch: any) => ({ id, ...patch })),
      listDueDeliveries: jest.fn(async () => []),
    };
    channelStore = {
      getProactiveSettings: jest.fn(async () => settings),
    };
    channelService = {
      sendProactive: jest.fn(async () => [{ channel: 'wechat', ok: true }]),
    };
    eventBus = { emit: jest.fn() };
    service = new AssistantDeliveryService(
      store,
      channelStore,
      channelService,
      eventBus,
    );
  });

  it('always emits desktop message event, respects desktopNotification flag', async () => {
    await service.deliverProactive(trigger(), 'Important', {
      ...settings,
      desktopNotifications: false,
    });
    expect(eventBus.emit).toHaveBeenCalledWith(
      'assistant.proactive_message',
      expect.objectContaining({
        triggerId: 'apt_1',
        message: 'Important',
        sessionId: 'assistant',
        desktopNotification: false,
      }),
    );
    expect(store.enqueueDelivery).not.toHaveBeenCalled();
  });

  it('enqueues and sends enabled IM channels', async () => {
    store.enqueueDelivery.mockResolvedValueOnce(true);
    channelService.sendProactive.mockResolvedValueOnce([
      { channel: 'wechat', ok: true },
    ]);
    const result = await service.deliverProactive(trigger(), 'Hello', {
      ...settings,
      channels: { wechat: true, feishu: false },
    });
    expect(result.channels).toEqual(['wechat']);
    expect(store.enqueueDelivery).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'apt_1:wechat',
        channel: 'wechat',
        message: 'Hello',
        status: 'pending',
      }),
    );
    expect(channelService.sendProactive).toHaveBeenCalledWith('Hello', ['wechat']);
    expect(store.updateDelivery).toHaveBeenCalledWith(
      'apt_1:wechat',
      expect.objectContaining({ status: 'sent', attempts: 1 }),
    );
  });

  it('schedules retry on send error and fails when skipped disabled', async () => {
    channelService.sendProactive.mockResolvedValueOnce([
      { channel: 'wechat', ok: false, error: 'disconnected' },
    ]);
    await service.deliverProactive(trigger(), 'Hello', {
      ...settings,
      channels: { wechat: true, feishu: false },
    });
    expect(store.updateDelivery).toHaveBeenLastCalledWith(
      'apt_1:wechat',
      expect.objectContaining({
        status: 'pending',
        attempts: 1,
        lastError: 'disconnected',
      }),
    );

    store.enqueueDelivery.mockResolvedValueOnce(true);
    channelService.sendProactive.mockResolvedValueOnce([
      { channel: 'feishu', ok: false, skipped: true, reason: 'disabled' },
    ]);
    await service.deliverProactive(
      trigger({ id: 'apt_2' }),
      'Hello',
      settings,
      ['feishu'],
    );
    expect(store.updateDelivery).toHaveBeenLastCalledWith(
      'apt_2:feishu',
      expect.objectContaining({
        status: 'failed',
        lastError: 'disabled',
      }),
    );
  });

  it('retries no-delivery-target with backoff', async () => {
    channelService.sendProactive.mockResolvedValueOnce([
      { channel: 'feishu', ok: false, skipped: true, reason: 'no-delivery-target' },
    ]);
    await service.deliverProactive(trigger(), 'Hello', settings, ['feishu']);
    expect(store.updateDelivery).toHaveBeenLastCalledWith(
      'apt_1:feishu',
      expect.objectContaining({
        status: 'pending',
        attempts: 1,
        nextRetryAt: expect.any(Number),
      }),
    );
  });

  it('flushes due pending deliveries', async () => {
    store.listDueDeliveries.mockResolvedValueOnce([
      {
        id: 'apt_1:wechat',
        triggerId: 'apt_1',
        channel: 'wechat',
        message: 'retry me',
        status: 'pending',
        attempts: 1,
        createdAt: 1,
      },
    ]);
    await service.flushPendingDeliveries();
    expect(channelService.sendProactive).toHaveBeenCalledWith('retry me', ['wechat']);
  });
});
