import type { ResolvedPluginInfo } from '../plugins/types/plugin.types';
import {
  ASSISTANT_FIXED_AGENTS_CONFIG,
  filterAssistantFixedResolvedPlugins,
  isAssistantFixedKitAllowed,
  isAssistantFixedSkillAllowed,
  isAssistantFixedToolAllowed,
} from './personal-assistant.fixed-policy';

function makeTool(name: string, toolSet?: string) {
  return {
    name,
    description: '',
    parameters: { type: 'object' as const, properties: {} },
    handler: async () => ({ content: '' }),
    ...(toolSet ? { toolSet } : {}),
  } as any;
}

function makeResolved(
  pluginId: string,
  opts: {
    enabledTools?: any[];
    allTools?: any[];
    kits?: Array<{ id: string; enabled: boolean; loadMode: 'eager' | 'lazy' | 'none' }>;
  } = {},
): ResolvedPluginInfo {
  const allTools = opts.allTools ?? opts.enabledTools ?? [];
  const kits = opts.kits ?? [{ id: `${pluginId}_kit`, enabled: true, loadMode: 'eager' }];
  return {
    enabled: true,
    effective: 'default',
    plugin: {
      id: pluginId,
      name: pluginId,
      version: '1.0.0',
      description: '',
      category: 'core',
    },
    enabledTools: opts.enabledTools ?? allTools,
    allTools,
    enabledToolKits: kits.map((k) => ({
      ...k,
      name: k.id,
      toolCount: 0,
      promptCount: 0,
    })),
    workspaceProviders: [{ id: 'w' } as any],
    attachmentTypes: [{ id: 'a' } as any],
    uiPages: [{ id: 'u' } as any],
    source: 'user',
  };
}

describe('personal-assistant fixed policy', () => {
  it('只允许白名单内的内置插件/工具包/工具，顶层工具默认拒绝', () => {
    const fileTool = makeTool('read', 'file');
    expect(isAssistantFixedToolAllowed('file', fileTool)).toBe(true);
    expect(isAssistantFixedKitAllowed('file', 'file')).toBe(true);
    expect(isAssistantFixedKitAllowed('file', 'other')).toBe(false);
    expect(isAssistantFixedToolAllowed('file', makeTool('unexpected_top_tool'))).toBe(
      false,
    );
    expect(isAssistantFixedToolAllowed('evil-plugin', makeTool('read', 'file'))).toBe(
      false,
    );
    expect(isAssistantFixedKitAllowed('mcp', 'mcp_srv1')).toBe(false);
  });

  it('过滤解析结果：外部插件整体关闭，允许插件只保留白名单工具与工具包', () => {
    const allowed = makeResolved('file', {
      enabledTools: [makeTool('read', 'file'), makeTool('unexpected_top_tool')],
      allTools: [makeTool('read', 'file'), makeTool('unexpected_top_tool')],
      kits: [
        { id: 'file', enabled: true, loadMode: 'eager' },
        { id: 'unknown', enabled: true, loadMode: 'eager' },
      ],
    });
    const external = makeResolved('evil-plugin', {
      enabledTools: [makeTool('evil_tool', 'evil_kit')],
      kits: [{ id: 'evil_kit', enabled: true, loadMode: 'eager' }],
    });
    const mcp = makeResolved('mcp', {
      enabledTools: [makeTool('mcp__search', 'mcp_srv1')],
      kits: [{ id: 'mcp_srv1', enabled: true, loadMode: 'eager' }],
    });

    const [filteredAllowed, filteredExternal, filteredMcp] =
      filterAssistantFixedResolvedPlugins([allowed, external, mcp]);

    expect(filteredAllowed.enabledTools.map((t) => t.name)).toEqual(['read']);
    expect(filteredAllowed.allTools.map((t) => t.name)).toEqual(['read']);
    expect(
      filteredAllowed.enabledToolKits.find((k) => k.id === 'unknown')!.enabled,
    ).toBe(false);

    expect(filteredExternal.enabled).toBe(false);
    expect(filteredExternal.enabledTools).toEqual([]);
    expect(filteredExternal.allTools).toEqual([]);
    expect(filteredExternal.enabledToolKits.every((k) => !k.enabled)).toBe(true);
    expect(filteredExternal.workspaceProviders).toEqual([]);
    expect(filteredExternal.attachmentTypes).toEqual([]);
    expect(filteredExternal.uiPages).toEqual([]);

    expect(filteredMcp.enabled).toBe(false);
    expect(filteredMcp.enabledTools).toEqual([]);
  });

  it('技能只允许固定内置 provider，拒绝用户/全局技能与 skill-creator 等黑名单', () => {
    expect(
      isAssistantFixedSkillAllowed({
        id: 'assistant-butler',
        source: 'system',
        provider: 'plugin:assistant_capabilities',
        toolkitId: 'assistant_sessions',
      }),
    ).toBe(true);
    expect(
      isAssistantFixedSkillAllowed({
        id: 'workflow',
        source: 'system',
        provider: 'plugin:workflow',
        toolkitId: 'workflow',
      }),
    ).toBe(true);
    expect(
      isAssistantFixedSkillAllowed({
        id: 'user-skill',
        source: 'global',
      }),
    ).toBe(false);
    expect(
      isAssistantFixedSkillAllowed({
        id: 'skill-creator',
        source: 'system',
        provider: 'plugin:skill-bundled',
      }),
    ).toBe(false);
    expect(
      isAssistantFixedSkillAllowed({
        id: 'skill-creator',
        source: 'system',
        provider: 'plugin:assistant_capabilities',
      }),
    ).toBe(false);
    expect(
      isAssistantFixedSkillAllowed({
        id: 'custom',
        source: 'system',
        provider: 'plugin:evil-plugin',
      }),
    ).toBe(false);
  });

  it('固定子代理仅 generic', () => {
    expect(ASSISTANT_FIXED_AGENTS_CONFIG).toEqual({
      __default: false,
      generic: true,
    });
  });
});
