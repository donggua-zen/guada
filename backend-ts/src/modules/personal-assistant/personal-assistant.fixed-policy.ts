import type {
  ResolvedPluginInfo,
  RolePluginConfig,
  ToolHandlerDef,
} from '../plugins/types/plugin.types';
import {
  ASSISTANT_AGENT_KIT_ID,
  ASSISTANT_AGENT_SKILL_ID,
  ASSISTANT_CAPABILITY_KIT_ID,
  ASSISTANT_CAPABILITY_PLUGIN_ID,
  ASSISTANT_CAPABILITY_SKILL_ID,
  ASSISTANT_MCP_KIT_ID,
  ASSISTANT_MCP_SKILL_ID,
  ASSISTANT_MEMORY_KIT_ID,
  ASSISTANT_MEMORY_SKILL_ID,
} from './personal-assistant.constants';

/**
 * 豆豆（个人助理）的固定能力白名单。
 *
 * 这里按宿主代码内的 pluginId + toolkitId 显式声明豆豆可用的内置能力：
 * - 不信任插件 manifest 的 category / essential / source；
 * - 用户自装插件、外部插件、MCP 动态工具包、skill-bundled 均不在白名单内；
 * - 修改豆豆能力只能改这份代码，不能通过 settings / AGENT.md / 全局插件开关改变。
 */
export const ASSISTANT_FIXED_KITS_BY_PLUGIN: Record<
  string,
  readonly string[]
> = Object.freeze({
  file: ['file'],
  shell: ['shell'],
  image_recognition: ['image_recognition', 'image_view'],
  memory: ['memory'],
  time: ['time'],
  todo: ['todo'],
  'web-search': ['web_search'],
  'plan-mode': ['plan-mode'],
  'ask-user': ['ask-user'],
  'browser-script': ['browser-script'],
  computer: ['computer'],
  knowledge_base: ['knowledge_base'],
  document: ['document'],
  'remote-workspace': ['ssh-tools'],
  scheduler: ['scheduler'],
  work: ['work'],
  workflow: ['workflow'],
  universal_tools: ['lazy_tools'],
  sub_agent: ['subagent'],
  skill: ['skill'],
  goal: [],
  [ASSISTANT_CAPABILITY_PLUGIN_ID]: [
    ASSISTANT_CAPABILITY_KIT_ID,
    ASSISTANT_MCP_KIT_ID,
    ASSISTANT_AGENT_KIT_ID,
    ASSISTANT_MEMORY_KIT_ID,
  ],
});

/** 允许的顶层工具（pluginId:toolName）；当前内置插件没有顶层工具，保留显式入口。 */
const ASSISTANT_FIXED_TOP_LEVEL_TOOL_REFS = new Set<string>();

/** 固定允许的内置技能 id（同时通过 provider=plugin:<allowedPluginId> 校验来源）。 */
export const ASSISTANT_FIXED_SKILL_IDS = Object.freeze([
  ASSISTANT_CAPABILITY_SKILL_ID,
  ASSISTANT_MCP_SKILL_ID,
  ASSISTANT_AGENT_SKILL_ID,
  ASSISTANT_MEMORY_SKILL_ID,
  'workflow',
  'computer-use',
  'browser-script',
]);

/** 即使被内置插件注册，也不允许出现在豆豆技能空间里的技能。 */
const ASSISTANT_FIXED_SKILL_BLOCKLIST = new Set([
  'skill-creator',
  'skill-installer',
]);

/** 豆豆固定的子代理白名单：仅通用子代理。 */
export const ASSISTANT_FIXED_AGENTS_CONFIG = Object.freeze({
  __default: false,
  generic: true,
});

export function isAssistantFixedPluginAllowed(pluginId: string): boolean {
  return Object.prototype.hasOwnProperty.call(
    ASSISTANT_FIXED_KITS_BY_PLUGIN,
    pluginId,
  );
}

export function isAssistantFixedKitAllowed(
  pluginId: string,
  kitId: string,
): boolean {
  const kits = ASSISTANT_FIXED_KITS_BY_PLUGIN[pluginId];
  return !!kits && kits.includes(kitId);
}

export function isAssistantFixedToolAllowed(
  pluginId: string,
  tool: Pick<ToolHandlerDef, 'name' | 'toolSet'>,
): boolean {
  if (!isAssistantFixedPluginAllowed(pluginId)) return false;
  if (tool.toolSet) {
    return isAssistantFixedKitAllowed(pluginId, tool.toolSet);
  }
  return ASSISTANT_FIXED_TOP_LEVEL_TOOL_REFS.has(`${pluginId}:${tool.name}`);
}

/** 构造豆豆运行时的固定 role 配置（供 PluginManager 内部 handler 使用）。 */
export function buildAssistantFixedRoleConfig(): RolePluginConfig {
  const cfg: RolePluginConfig = { __default: false };
  for (const [pluginId, kits] of Object.entries(
    ASSISTANT_FIXED_KITS_BY_PLUGIN,
  )) {
    cfg[pluginId] = {
      toolkits_filter: 'allow',
      toolkits_allow: [...kits],
    };
  }
  return cfg;
}

/** 构造豆豆固定技能配置（真实技能过滤还会叠加来源/provider 校验）。 */
export function buildAssistantFixedSkillsConfig(): Record<string, boolean> {
  const out: Record<string, boolean> = { __default: false };
  for (const id of ASSISTANT_FIXED_SKILL_IDS) out[id] = true;
  return out;
}

export interface AssistantFixedSkillLike {
  id?: string;
  source?: string;
  provider?: string;
  toolkitId?: string;
}

/** 豆豆只允许内置插件注册、且不在技能黑名单里的固定技能。 */
export function isAssistantFixedSkillAllowed(
  skill: AssistantFixedSkillLike | null | undefined,
): boolean {
  if (!skill) return false;
  const provider = String(skill.provider || '');
  if (!provider.startsWith('plugin:')) return false;
  const pluginId = provider.slice('plugin:'.length);
  if (!isAssistantFixedPluginAllowed(pluginId)) return false;
  if (skill.source && skill.source !== 'system') return false;
  const id = String(skill.id || '').toLowerCase();
  if (ASSISTANT_FIXED_SKILL_BLOCKLIST.has(id)) return false;
  if (skill.toolkitId && !isAssistantFixedKitAllowed(pluginId, skill.toolkitId)) {
    return false;
  }
  return true;
}

/**
 * 在 PluginManager.resolvePlugins 结果上应用豆豆固定策略：
 * 未在白名单中的插件整体关闭（提示词/transform/附件/工作区 provider 一并退出），
 * 白名单插件只保留允许的顶层工具、工具包及其工具，覆盖 self/essential 豁免。
 */
export function filterAssistantFixedResolvedPlugins(
  resolved: ResolvedPluginInfo[],
): ResolvedPluginInfo[] {
  return resolved.map((rp) => {
    const pluginId = rp.plugin.id;
    if (!isAssistantFixedPluginAllowed(pluginId)) {
      return {
        ...rp,
        enabled: false,
        enabledTools: [],
        allTools: [],
        enabledToolKits: rp.enabledToolKits.map((kit) => ({
          ...kit,
          enabled: false,
          loadMode: 'none' as const,
        })),
        workspaceProviders: [],
        attachmentTypes: [],
        uiPages: [],
      };
    }

    const allTools = rp.allTools.filter((tool) =>
      isAssistantFixedToolAllowed(pluginId, tool),
    );
    const allowedToolNames = new Set(allTools.map((tool) => tool.name));
    const enabledTools = rp.enabledTools.filter(
      (tool) =>
        isAssistantFixedToolAllowed(pluginId, tool) &&
        allowedToolNames.has(tool.name),
    );
    const enabledToolKits = rp.enabledToolKits.map((kit) => {
      if (!isAssistantFixedKitAllowed(pluginId, kit.id)) {
        return { ...kit, enabled: false, loadMode: 'none' as const };
      }
      return kit;
    });

    return {
      ...rp,
      enabledTools,
      allTools,
      enabledToolKits,
    };
  });
}
