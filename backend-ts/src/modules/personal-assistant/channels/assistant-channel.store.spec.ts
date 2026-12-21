import { AssistantChannelStore } from './assistant-channel.store';

class FakeSettingsStorage {
  data: Record<string, any> = {};

  async getSettings(group: string) {
    return { ...(this.data[group] ?? {}) };
  }

  async updateSettings(group: string, patch: Record<string, any>) {
    this.data[group] = { ...(this.data[group] ?? {}), ...patch };
  }
}

describe('AssistantChannelStore', () => {
  let store: AssistantChannelStore;

  beforeEach(() => {
    store = new AssistantChannelStore(new FakeSettingsStorage() as any);
  });

  it('生成 6 位绑定码并可校验，绑定 owner 后失效', async () => {
    const code = await store.ensureBindCode('wechat');
    expect(code).toMatch(/^\d{6}$/);
    expect(await store.verifyBindCode('wechat', code)).toBe(true);
    expect(await store.verifyBindCode('wechat', '000000')).toBe(false);

    await store.setOwner('wechat', { id: 'wxid-owner', name: '我' });
    const config = await store.getChannel('wechat');
    expect(config.owner?.id).toBe('wxid-owner');
    expect(config.bindCode).toBeUndefined();
    expect(await store.verifyBindCode('wechat', code)).toBe(false);
  });

  it('解除 owner 时重新签发绑定码，通道仍保持启用', async () => {
    await store.setOwner('feishu', { id: 'ou-owner' });
    await store.updateChannel('feishu', { enabled: true });

    const code = await store.clearOwnerAndIssueBindCode('feishu');
    const config = await store.getChannel('feishu');
    expect(config.owner).toBeUndefined();
    expect(config.enabled).toBe(true);
    expect(config.bindCode).toBe(code);
    expect(await store.verifyBindCode('feishu', code)).toBe(true);
  });

  it('过期绑定码失效', async () => {
    const code = await store.ensureBindCode('wechat');
    await store.updateChannel('wechat', {
      bindCodeExpiresAt: Date.now() - 1,
    });
    expect(await store.verifyBindCode('wechat', code)).toBe(false);
  });

  it('绑定与入站保存 deliveryTarget，解除 owner 时清理', async () => {
    await store.setOwner('feishu', {
      id: 'ou-owner',
      name: '我',
      conversationId: 'oc_chat_1',
    });
    let config = await store.getChannel('feishu');
    expect(config.deliveryTarget?.conversationId).toBe('oc_chat_1');

    await store.setDeliveryTarget('feishu', 'oc_chat_2');
    config = await store.getChannel('feishu');
    expect(config.deliveryTarget?.conversationId).toBe('oc_chat_2');

    await store.clearOwnerAndIssueBindCode('feishu');
    config = await store.getChannel('feishu');
    expect(config.deliveryTarget).toBeUndefined();
  });

  it('读取/更新主动消息设置，默认桌面开启且 IM 关闭', async () => {
    const initial = await store.getProactiveSettings();
    expect(initial).toEqual({
      enabled: true,
      desktopNotifications: true,
      channels: { wechat: false, feishu: false },
    });

    const updated = await store.updateProactiveSettings({
      channels: { wechat: true },
    });
    expect(updated.channels).toEqual({ wechat: true, feishu: false });
    expect((await store.getProactiveSettings()).channels.wechat).toBe(true);
  });
});
