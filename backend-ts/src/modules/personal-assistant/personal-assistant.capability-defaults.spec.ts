import { ASSISTANT_AGENT_ID } from '../personal-assistant/personal-assistant.constants';
import {
  ASSISTANT_FIXED_AGENTS_CONFIG,
  ASSISTANT_FIXED_KITS_BY_PLUGIN,
  buildAssistantFixedRoleConfig,
  buildAssistantFixedSkillsConfig,
} from '../personal-assistant/personal-assistant.fixed-policy';
import { applyAssistantCapabilityDefaults } from './personal-assistant.capability-defaults';
import { ASSISTANT_CAPABILITY_VERSION } from './personal-assistant.constants';

describe('applyAssistantCapabilityDefaults', () => {
  it('固定写入豆豆能力，保留非能力字段', () => {
    const { settings, changed } = applyAssistantCapabilityDefaults({
      hidden: true,
      memory: { summaryMode: 'memory_sync', compressionTier: 'aggressive' },
      assistantName: 'custom-name',
    });

    expect(changed).toBe(true);
    expect(settings.plugins).toEqual(buildAssistantFixedRoleConfig());
    expect(settings.skills).toEqual(buildAssistantFixedSkillsConfig());
    expect(settings.agents).toEqual(ASSISTANT_FIXED_AGENTS_CONFIG);
    expect(settings.assistantCapabilityVersion).toBe(
      ASSISTANT_CAPABILITY_VERSION,
    );
    expect(settings.memory).toEqual({
      summaryMode: 'memory_sync',
      compressionTier: 'aggressive',
    });
    expect(settings.assistantName).toBe('custom-name');
  });

  it('用户写入的工具/技能/子代理配置被固定策略覆盖', () => {
    const { settings, changed } = applyAssistantCapabilityDefaults({
      assistantCapabilityVersion: ASSISTANT_CAPABILITY_VERSION,
      plugins: {
        __strategy: 'deny_nonsystem',
        [ASSISTANT_AGENT_ID]: { toolkits_filter: 'deny_all' },
        assistant_capabilities: { toolkits_filter: 'deny_all' },
        mcp: { toolkits_filter: 'allow', toolkits_allow: ['mcp_x'] },
      },
      skills: false,
      agents: { __default: false, 'custom-agent': true },
    });

    expect(changed).toBe(true);
    expect(settings.plugins).toEqual(buildAssistantFixedRoleConfig());
    expect(settings.plugins.__strategy).toBeUndefined();
    expect(settings.plugins.mcp).toBeUndefined();
    expect(settings.skills).toEqual(buildAssistantFixedSkillsConfig());
    expect(settings.agents).toEqual(ASSISTANT_FIXED_AGENTS_CONFIG);
  });

  it('固定策略不包含 mcp 动态工具包、skill-bundled 与外部插件', () => {
    const fixed = buildAssistantFixedRoleConfig();
    expect(fixed.mcp).toBeUndefined();
    expect(fixed['skill-bundled']).toBeUndefined();
    const assistantCaps = fixed.assistant_capabilities as any;
    expect(assistantCaps?.toolkits_allow).toEqual(
      expect.arrayContaining([
        'assistant_sessions',
        'assistant_mcp',
        'assistant_agents',
        'assistant_memory',
      ]),
    );
    expect(Object.keys(ASSISTANT_FIXED_KITS_BY_PLUGIN)).not.toContain('mcp');
  });

  it('已是固定值时 changed=false 且不改变对象内容', () => {
    const fixed = applyAssistantCapabilityDefaults({ memory: {} }).settings;
    const { settings, changed } = applyAssistantCapabilityDefaults(fixed);

    expect(changed).toBe(false);
    expect(settings).toEqual(fixed);
  });
});
