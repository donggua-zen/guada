import {
  ASSISTANT_AGENT_SKILL_ID,
  ASSISTANT_CAPABILITY_KIT_ID,
  ASSISTANT_CAPABILITY_PLUGIN_ID,
  ASSISTANT_CAPABILITY_SKILL_ID,
  ASSISTANT_CAPABILITY_VERSION,
  ASSISTANT_MCP_SKILL_ID,
} from './personal-assistant.constants';
import { applyAssistantCapabilityDefaults } from './personal-assistant.capability-defaults';

describe('applyAssistantCapabilityDefaults', () => {
  it('无配置：写入版本并显式启用技能，其余字段保持不变', () => {
    const { settings, changed } = applyAssistantCapabilityDefaults({
      hidden: true,
      memory: { summaryMode: 'memory_sync' },
    });

    expect(changed).toBe(true);
    expect(settings.assistantCapabilityVersion).toBe(
      ASSISTANT_CAPABILITY_VERSION,
    );
    expect(settings.skills[ASSISTANT_CAPABILITY_SKILL_ID]).toBe(true);
    expect(settings.skills[ASSISTANT_MCP_SKILL_ID]).toBe(true);
    expect(settings.skills[ASSISTANT_AGENT_SKILL_ID]).toBe(true);
    expect(settings.hidden).toBe(true);
    expect(settings.memory).toEqual({ summaryMode: 'memory_sync' });
  });

  it('黑名单模式：仅从 toolkits_deny 移除管家 kit，保留其他 deny', () => {
    const { settings } = applyAssistantCapabilityDefaults({
      plugins: {
        [ASSISTANT_CAPABILITY_PLUGIN_ID]: {
          toolkits_deny: [ASSISTANT_CAPABILITY_KIT_ID, 'other_kit'],
        },
      },
    });

    expect(
      settings.plugins[ASSISTANT_CAPABILITY_PLUGIN_ID].toolkits_deny,
    ).toEqual(['other_kit']);
  });

  it('插件白名单：已有 allow 项时追加 kit', () => {
    const { settings } = applyAssistantCapabilityDefaults({
      plugins: {
        [ASSISTANT_CAPABILITY_PLUGIN_ID]: {
          toolkits_filter: 'allow',
          toolkits_allow: ['existing_kit'],
        },
      },
    });

    expect(
      settings.plugins[ASSISTANT_CAPABILITY_PLUGIN_ID].toolkits_allow,
    ).toEqual(['existing_kit', ASSISTANT_CAPABILITY_KIT_ID]);
  });

  it('全局插件白名单（__default:false）：为管家插件建立 allow 条目', () => {
    const { settings } = applyAssistantCapabilityDefaults({
      plugins: { __default: false },
    });

    expect(settings.plugins[ASSISTANT_CAPABILITY_PLUGIN_ID]).toEqual({
      toolkits_filter: 'allow',
      toolkits_allow: [ASSISTANT_CAPABILITY_KIT_ID],
    });
  });

  it('管家插件 deny_all：尊重显式关闭，不创建 allow', () => {
    const { settings } = applyAssistantCapabilityDefaults({
      plugins: {
        [ASSISTANT_CAPABILITY_PLUGIN_ID]: { toolkits_filter: 'deny_all' },
      },
    });

    expect(
      settings.plugins[ASSISTANT_CAPABILITY_PLUGIN_ID].toolkits_allow,
    ).toBeUndefined();
    expect(
      settings.plugins[ASSISTANT_CAPABILITY_PLUGIN_ID].toolkits_filter,
    ).toBe('deny_all');
    expect(settings.assistantCapabilityVersion).toBe(
      ASSISTANT_CAPABILITY_VERSION,
    );
  });

  it('deny_nonsystem：不改动插件配置', () => {
    const plugins = { __strategy: 'deny_nonsystem' };
    const { settings } = applyAssistantCapabilityDefaults({ plugins });

    expect(settings.plugins).toEqual(plugins);
    expect(settings.assistantCapabilityVersion).toBe(
      ASSISTANT_CAPABILITY_VERSION,
    );
  });

  it('skills === false：不强行添加技能', () => {
    const { settings } = applyAssistantCapabilityDefaults({ skills: false });

    expect(settings.skills).toBe(false);
    expect(settings.assistantCapabilityVersion).toBe(
      ASSISTANT_CAPABILITY_VERSION,
    );
  });

  it('skills 白名单：显式启用管家技能', () => {
    const { settings } = applyAssistantCapabilityDefaults({
      skills: { __default: false, existing: true },
    });

    expect(settings.skills).toEqual({
      __default: false,
      existing: true,
      [ASSISTANT_CAPABILITY_SKILL_ID]: true,
      [ASSISTANT_MCP_SKILL_ID]: true,
      [ASSISTANT_AGENT_SKILL_ID]: true,
    });
  });

  it('skills 显式 false：保持关闭', () => {
    const { settings } = applyAssistantCapabilityDefaults({
      skills: {
        [ASSISTANT_CAPABILITY_SKILL_ID]: false,
        [ASSISTANT_MCP_SKILL_ID]: false,
        [ASSISTANT_AGENT_SKILL_ID]: false,
      },
    });

    expect(settings.skills[ASSISTANT_CAPABILITY_SKILL_ID]).toBe(false);
    expect(settings.skills[ASSISTANT_MCP_SKILL_ID]).toBe(false);
    expect(settings.skills[ASSISTANT_AGENT_SKILL_ID]).toBe(false);
  });

  it('v1 → v2：保留用户关闭的管家 kit，只补 MCP 管理技能', () => {
    const { settings } = applyAssistantCapabilityDefaults({
      assistantCapabilityVersion: 1,
      plugins: {
        [ASSISTANT_CAPABILITY_PLUGIN_ID]: {
          toolkits_filter: 'deny',
          toolkits_deny: [ASSISTANT_CAPABILITY_KIT_ID],
        },
      },
      skills: { [ASSISTANT_CAPABILITY_SKILL_ID]: false },
    });

    expect(
      settings.plugins[ASSISTANT_CAPABILITY_PLUGIN_ID].toolkits_deny,
    ).toEqual([ASSISTANT_CAPABILITY_KIT_ID]);
    expect(settings.skills[ASSISTANT_CAPABILITY_SKILL_ID]).toBe(false);
    expect(settings.skills[ASSISTANT_MCP_SKILL_ID]).toBe(true);
    expect(settings.skills[ASSISTANT_AGENT_SKILL_ID]).toBe(true);
    expect(settings.assistantCapabilityVersion).toBe(
      ASSISTANT_CAPABILITY_VERSION,
    );
  });

  it('v1 技能白名单：只补 MCP 管理技能，不重新添加管家技能', () => {
    const { settings } = applyAssistantCapabilityDefaults({
      assistantCapabilityVersion: 1,
      skills: { __default: false, existing: true },
    });

    expect(settings.skills).toEqual({
      __default: false,
      existing: true,
      [ASSISTANT_MCP_SKILL_ID]: true,
      [ASSISTANT_AGENT_SKILL_ID]: true,
    });
  });

  it('版本已是最新：原样返回且 changed=false', () => {
    const input = {
      assistantCapabilityVersion: ASSISTANT_CAPABILITY_VERSION,
      skills: { [ASSISTANT_CAPABILITY_SKILL_ID]: false },
    };
    const { settings, changed } = applyAssistantCapabilityDefaults(input);

    expect(changed).toBe(false);
    expect(settings).toBe(input);
  });
});
