import { AgentService } from './agent.service';
import {
  ASSISTANT_AGENT_ID,
  ASSISTANT_CAPABILITY_KIT_ID,
} from '../personal-assistant/personal-assistant.constants';

/**
 * 个人助理设置页保存时，表单不会携带系统管理的迁移版本号；
 * 这里锁定后端合并逻辑，避免版本丢失后迁移重跑、把用户关闭的能力包重新打开。
 */
describe('AgentService.updateAgent（个人助理）', () => {
  const existing = {
    id: ASSISTANT_AGENT_ID,
    name: '个人助理',
    description: null,
    avatarUrl: null,
    modelId: null,
    settings: {
      hidden: true,
      __personalAssistant: true,
      systemPrompt: 'fixed prompt',
      assistantPromptVersion: 2,
      assistantCapabilityVersion: 1,
      memory: { summaryMode: 'memory_sync' },
      plugins: {
        assistant_capabilities: {
          toolkits_filter: 'deny',
          toolkits_deny: [ASSISTANT_CAPABILITY_KIT_ID],
        },
      },
      skills: { 'assistant-butler': false },
    },
  };

  function setup() {
    const store = {
      findById: jest.fn().mockResolvedValue(existing),
      update: jest.fn(async (_id: string, patch: any) => ({
        ...existing,
        ...patch,
        settings: patch.settings,
      })),
    };
    const url = { toResourceAbsoluteUrl: jest.fn((v: string) => v) };
    const service = new AgentService(
      store as any,
      url as any,
      {} as any,
      {} as any,
    );
    return { store, service };
  }

  it('保留迁移版本号、固定提示词与隐藏标记，同时接受用户关闭配置', async () => {
    const { store, service } = setup();

    await service.updateAgent(ASSISTANT_AGENT_ID, {
      settings: {
        plugins: {
          assistant_capabilities: {
            toolkits_filter: 'deny',
            toolkits_deny: [ASSISTANT_CAPABILITY_KIT_ID],
          },
        },
        skills: { 'assistant-butler': false },
      },
    });

    const settings = store.update.mock.calls[0][1].settings;
    expect(settings.assistantPromptVersion).toBe(2);
    expect(settings.assistantCapabilityVersion).toBe(1);
    expect(settings.systemPrompt).toBe('fixed prompt');
    expect(settings.hidden).toBe(true);
    expect(settings.__personalAssistant).toBe(true);
    expect(settings.plugins.assistant_capabilities.toolkits_deny).toEqual([
      ASSISTANT_CAPABILITY_KIT_ID,
    ]);
    expect(settings.skills['assistant-butler']).toBe(false);
  });
});
