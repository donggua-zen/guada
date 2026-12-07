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
});
