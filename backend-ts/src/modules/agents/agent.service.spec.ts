import { AgentService } from './agent.service';
import {
  ASSISTANT_AGENT_ID,
  ASSISTANT_CAPABILITY_KIT_ID,
} from '../personal-assistant/personal-assistant.constants';
import {
  ASSISTANT_FIXED_AGENTS_CONFIG,
  buildAssistantFixedRoleConfig,
  buildAssistantFixedSkillsConfig,
} from '../personal-assistant/personal-assistant.fixed-policy';

/**
 * 豆豆的插件/技能/子代理能力由后端固定策略决定，通用 updateAgent API 不能修改。
 */
describe('AgentService.updateAgent（个人助理）', () => {
  const existing = {
    id: ASSISTANT_AGENT_ID,
    name: '豆豆',
    description: null,
    avatarUrl: null,
    modelId: null,
    settings: {
      hidden: true,
      __personalAssistant: true,
      systemPrompt: 'fixed prompt',
      assistantPromptVersion: 12,
      assistantCapabilityVersion: 2,
      memory: { summaryMode: 'memory_sync' },
      plugins: {
        assistant_capabilities: {
          toolkits_filter: 'deny',
          toolkits_deny: [ASSISTANT_CAPABILITY_KIT_ID],
        },
      },
      skills: { 'assistant-butler': false },
      agents: { __default: false, 'custom-agent': true },
    },
  };

  function setup(target: any = existing) {
    const store = {
      findById: jest.fn().mockResolvedValue(target),
      update: jest.fn(async (_id: string, patch: any) => ({
        ...target,
        ...patch,
        settings: patch.settings ?? target.settings,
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

  it('忽略能力字段写入，保留固定提示词与固定能力配置', async () => {
    const { store, service } = setup();

    await service.updateAgent(ASSISTANT_AGENT_ID, {
      description: '新的描述',
      settings: {
        plugins: {
          __strategy: 'deny_nonsystem',
          assistant_capabilities: {
            toolkits_filter: 'deny_all',
          },
          mcp: { toolkits_filter: 'allow', toolkits_allow: ['mcp_evil'] },
        },
        skills: false,
        agents: { __default: false, 'custom-agent': true },
        memory: { compressionTier: 'conservative' },
      },
    });

    const patch = store.update.mock.calls[0][1];
    const settings = patch.settings;
    expect(patch.description).toBe('新的描述');
    expect(settings.assistantPromptVersion).toBe(12);
    expect(settings.systemPrompt).toBe('fixed prompt');
    expect(settings.hidden).toBe(true);
    expect(settings.__personalAssistant).toBe(true);
    expect(settings.plugins).toEqual(buildAssistantFixedRoleConfig());
    expect(settings.skills).toEqual(buildAssistantFixedSkillsConfig());
    expect(settings.agents).toEqual(ASSISTANT_FIXED_AGENTS_CONFIG);
    expect(settings.memory.compressionTier).toBe('conservative');
  });

  it('普通智能体的 settings 仍可正常更新', async () => {
    const normal = {
      ...existing,
      id: 'normal-agent',
      name: '普通智能体',
      settings: { systemPrompt: 'prompt', memory: {} },
    };
    const { store, service } = setup(normal);

    await service.updateAgent('normal-agent', {
      settings: {
        systemPrompt: 'new prompt',
        plugins: { __strategy: 'deny_nonsystem' },
      },
    });

    const settings = store.update.mock.calls[0][1].settings;
    expect(settings).toEqual({
      systemPrompt: 'new prompt',
      plugins: { __strategy: 'deny_nonsystem' },
    });
  });
});
