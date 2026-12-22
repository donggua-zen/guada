/**
 * 个人助理能力固定策略的 settings 归一化。
 *
 * 豆豆的插件/技能/子代理能力由代码固定，不读取用户可编辑的开关；
 * 该函数只负责把存储在 AGENT.md 中的能力字段写回固定值，保留 memory 等非能力配置。
 */
import { ASSISTANT_CAPABILITY_VERSION } from './personal-assistant.constants';
import {
  ASSISTANT_FIXED_AGENTS_CONFIG,
  buildAssistantFixedRoleConfig,
  buildAssistantFixedSkillsConfig,
} from './personal-assistant.fixed-policy';

function isRecord(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export interface AssistantCapabilityDefaultsResult {
  settings: Record<string, any>;
  changed: boolean;
}

export function applyAssistantCapabilityDefaults(
  settings: Record<string, any> | null | undefined,
): AssistantCapabilityDefaultsResult {
  const current = isRecord(settings) ? settings : {};
  const plugins = buildAssistantFixedRoleConfig();
  const skills = buildAssistantFixedSkillsConfig();
  const agents = { ...ASSISTANT_FIXED_AGENTS_CONFIG };

  const changed =
    current.assistantCapabilityVersion !== ASSISTANT_CAPABILITY_VERSION ||
    !sameJson(current.plugins, plugins) ||
    !sameJson(current.skills, skills) ||
    !sameJson(current.agents, agents);

  return {
    settings: {
      ...current,
      plugins,
      skills,
      agents,
      assistantCapabilityVersion: ASSISTANT_CAPABILITY_VERSION,
    },
    changed,
  };
}
