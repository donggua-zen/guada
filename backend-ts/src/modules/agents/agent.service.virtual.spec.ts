import { BadRequestException } from '@nestjs/common';
import { AgentService } from './agent.service';
import { DEFAULT_AGENT_ID } from './agent-file.mapper';
import { PluginAgentRegistry } from '../plugins/registry/plugin-agent.registry';

describe('AgentService 虚拟默认助手', () => {
  beforeEach(() => {
    PluginAgentRegistry.clear();
    PluginAgentRegistry.commit(
      'default-assistant',
      DEFAULT_AGENT_ID,
      {
        id: DEFAULT_AGENT_ID,
        name: '智能助手',
        systemPrompt: '固定提示词',
      },
      { system: true },
    );
  });

  afterEach(() => {
    PluginAgentRegistry.clear();
  });

  function setup() {
    const virtualAgent = {
      id: DEFAULT_AGENT_ID,
      name: '智能助手',
      description: null,
      avatarUrl: null,
      modelId: null,
      settings: { systemPrompt: '固定提示词' },
      pluginId: 'default-assistant',
      pluginCapabilitiesLocked: false,
    };
    const store = {
      findById: jest.fn().mockResolvedValue(virtualAgent),
      updateOverride: jest.fn().mockResolvedValue(undefined),
      create: jest.fn(),
      saveAvatar: jest.fn().mockResolvedValue('agents/x/avatar.png'),
      update: jest.fn(),
      delete: jest.fn(),
    };
    const url = { toResourceAbsoluteUrl: jest.fn((v: string) => v) };
    const service = new AgentService(
      store as any,
      url as any,
      {} as any,
      { findModel: () => ({}) } as any,
    );
    return { store, service };
  }

  it('默认助手 update 走 override，丢弃提示词但保留其他配置', async () => {
    const { store, service } = setup();
    await service.updateAgent(DEFAULT_AGENT_ID, {
      name: '我的助手',
      modelId: 'p:m',
      settings: {
        systemPrompt: 'hacked',
        __pluginAgent: 'forged',
        memory: { summaryMode: 'custom' },
        plugins: { web: { toolkits_filter: 'deny_all' } },
        skills: { __default: false, s1: true },
      },
    });

    expect(store.updateOverride).toHaveBeenCalledWith(DEFAULT_AGENT_ID, {
      name: '我的助手',
      description: undefined,
      modelId: 'p:m',
      settings: {
        memory: { summaryMode: 'custom' },
        plugins: { web: { toolkits_filter: 'deny_all' } },
        skills: { __default: false, s1: true },
      },
    });
    expect(store.update).not.toHaveBeenCalled();
  });

  it('创建默认助手 ID 被 400 拒绝；删除默认助手被拒绝', async () => {
    const { store, service } = setup();
    await expect(
      service.createAgent({ id: DEFAULT_AGENT_ID, name: '冒名' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.deleteAgent(DEFAULT_AGENT_ID)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(store.create).not.toHaveBeenCalled();
  });
});
