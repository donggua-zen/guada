import { AssistantChannelService } from './assistant-channel.service';

function makeService(store: any) {
  const service = new AssistantChannelService(
    {} as any,
    store,
    {} as any,
    { enqueueMessage: jest.fn() } as any,
    {} as any,
  );
  const wechat = { sendText: jest.fn(async () => undefined) };
  const feishu = { sendText: jest.fn(async () => undefined) };
  (service as any).wechat = wechat;
  (service as any).feishu = feishu;
  return { service, wechat, feishu };
}

describe('AssistantChannelService proactive outbound', () => {
  it('sends only to enabled, bound channels with delivery target', async () => {
    const store = {
      getChannel: jest.fn(async (channel: string) => {
        if (channel === 'wechat') {
          return {
            enabled: true,
            owner: { id: 'u1', boundAt: 't' },
            deliveryTarget: { conversationId: 'conv-wx', sourceType: 'private', updatedAt: 't' },
          };
        }
        return { enabled: true, owner: undefined };
      }),
    };
    const { service, wechat, feishu } = makeService(store);
    const results = await service.sendProactive('hello', ['wechat', 'feishu']);
    expect(wechat.sendText).toHaveBeenCalledWith('conv-wx', 'hello', 'private');
    expect(feishu.sendText).not.toHaveBeenCalled();
    expect(results).toEqual([
      { channel: 'wechat', ok: true },
      { channel: 'feishu', ok: false, skipped: true, reason: 'unbound' },
    ]);
  });

  it('skips disabled and missing target channels and reports adapter errors', async () => {
    const store = {
      getChannel: jest.fn(async (channel: string) => {
        if (channel === 'wechat') return { enabled: false };
        return {
          enabled: true,
          owner: { id: 'u1', boundAt: 't' },
          deliveryTarget: { conversationId: 'conv-fs', sourceType: 'private', updatedAt: 't' },
        };
      }),
    };
    const { service, feishu } = makeService(store);
    feishu.sendText.mockRejectedValueOnce(new Error('offline'));
    const results = await service.sendProactive('hello', ['wechat', 'feishu']);
    expect(results).toEqual([
      { channel: 'wechat', ok: false, skipped: true, reason: 'disabled' },
      { channel: 'feishu', ok: false, error: 'offline' },
    ]);
  });

  it('rejects empty content', async () => {
    const store = { getChannel: jest.fn() };
    const { service } = makeService(store);
    expect(await service.sendProactive('   ', ['wechat'])).toEqual([]);
    expect(store.getChannel).not.toHaveBeenCalled();
  });
});
