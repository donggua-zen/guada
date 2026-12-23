import { DEFAULT_AGENT_ID } from '../../agents/agent-file.mapper';

/** 列表最多展示的智能体数 */
export const AGENT_ADMIN_LIST_MAX = 200;
/** 详情里提示词最大展示字符数 */
export const AGENT_ADMIN_PROMPT_MAX_CHARS = 4000;
/** 列表描述截断长度 */
export const AGENT_ADMIN_DESCRIPTION_MAX_CHARS = 200;
/** 错误消息截断长度 */
export const AGENT_ADMIN_ERROR_MAX_CHARS = 1200;

export interface AgentAdminView {
  id: string;
  name: string;
  description?: string | null;
  modelId?: string | null;
  settings?: Record<string, any> | null;
  pluginId?: string | null;
  lockedToolkits?: string[];
  lockedSkills?: string[];
  pluginPromptLocked?: boolean;
  pluginCapabilitiesLocked?: boolean;
  pluginAvatarEditable?: boolean;
  createdAt?: Date | string;
  updatedAt?: Date | string;
}

function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1))}…`;
}

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value) return value;
  return '-';
}

function countTrue(value: unknown): number {
  if (!value || typeof value !== 'object') return 0;
  return Object.values(value as Record<string, unknown>).filter(
    (item) => item === true,
  ).length;
}

/**
 * 只输出能力配置摘要，不展开 settings。
 *
 * 摘要足够让模型判断“这个智能体大致开了什么”，需要精确配置时由用户到
 * 智能体设置页查看；Phase 1 不提供能力配置修改。
 */
function settingsSummary(settings?: Record<string, any> | null): string {
  if (!settings) return 'default';

  const skills =
    settings.skills === false
      ? 'disabled'
      : settings.skills && typeof settings.skills === 'object'
        ? settings.skills.__default === false
          ? `allowlist(${countTrue(settings.skills)})`
          : `custom(${countTrue(settings.skills)})`
        : 'default';

  const subAgents =
    settings.agents === false
      ? 'disabled'
      : settings.agents && typeof settings.agents === 'object'
        ? settings.agents.__default === false
          ? `allowlist(${countTrue(settings.agents)})`
          : `custom(${countTrue(settings.agents)})`
        : 'default';

  const pluginEntries =
    settings.plugins && typeof settings.plugins === 'object'
      ? Object.keys(settings.plugins).filter(
          (key) => key !== '__strategy' && key !== '__default',
        ).length
      : 0;
  const toolkits =
    settings.plugins?.__strategy === 'deny_nonsystem'
      ? 'all-disabled'
      : pluginEntries > 0
        ? settings.plugins?.__default === false
          ? `allowlist(${pluginEntries})`
          : `custom(${pluginEntries})`
        : 'default';

  const memory =
    settings.memory?.compressionTier ?? settings.memoryType ?? '-';

  return `skills=${skills} subAgents=${subAgents} toolkits=${toolkits} memory=${memory}`;
}

function agentFlags(agent: AgentAdminView): string {
  const flags: string[] = [];
  const isDefault = agent.id === DEFAULT_AGENT_ID;
  if (isDefault) flags.push('default');
  if (agent.pluginId && !isDefault) flags.push(`plugin=${agent.pluginId}`);
  if ((agent.lockedToolkits?.length ?? 0) > 0) flags.push('locked-toolkits');
  if ((agent.lockedSkills?.length ?? 0) > 0) flags.push('locked-skills');
  return flags.length > 0 ? flags.join(',') : '-';
}

export function formatAgentList(
  items: AgentAdminView[],
  total: number,
): string {
  const lines = [
    `total=${total} shown=${items.length}`,
    'id | name | model | flags | description',
  ];

  if (items.length === 0) {
    lines.push('(no agents)');
  } else {
    for (const agent of items) {
      lines.push(
        `${agent.id} | ${agent.name} | ${agent.modelId || '-'} | ${agentFlags(agent)} | ${
          agent.description
            ? truncate(agent.description, AGENT_ADMIN_DESCRIPTION_MAX_CHARS)
            : '-'
        }`,
      );
    }
  }

  if (total > items.length) {
    lines.push(`... ${total - items.length} more; refine the request or use get_agent`);
  }

  return lines.join('\n');
}

export function formatAgentDetail(agent: AgentAdminView): string {
  const settings = agent.settings ?? null;
  const prompt =
    typeof settings?.systemPrompt === 'string' ? settings.systemPrompt : '';
  const promptText = prompt
    ? truncate(prompt, AGENT_ADMIN_PROMPT_MAX_CHARS)
    : '(empty)';
  const promptSuffix =
    prompt.length > AGENT_ADMIN_PROMPT_MAX_CHARS
      ? `\n... [truncated: ${prompt.length} chars total]`
      : '';

  const lines = [
    `id=${agent.id}`,
    `name=${agent.name}`,
    `description=${agent.description || '-'}`,
    `modelId=${agent.modelId || '-'}`,
    `default=${agent.id === DEFAULT_AGENT_ID}`,
    `pluginId=${agent.id === DEFAULT_AGENT_ID ? '-' : agent.pluginId || '-'}`,
    `lockedToolkits=${agent.lockedToolkits?.join(', ') || '-'}`,
    `lockedSkills=${agent.lockedSkills?.join(', ') || '-'}`,
    `createdAt=${iso(agent.createdAt)}`,
    `updatedAt=${iso(agent.updatedAt)}`,
    `settings=${settingsSummary(settings)}`,
    'systemPrompt:',
    promptText,
  ];

  return lines.join('\n') + promptSuffix;
}

export interface AgentCapabilityTarget {
  id: string;
  name: string;
  enabled: boolean;
}

export interface AgentCapabilityTargets {
  mcp: AgentCapabilityTarget[];
  skills: AgentCapabilityTarget[];
  subAgents: AgentCapabilityTarget[];
  toolkits: AgentCapabilityTarget[];
}

function formatTargetSection(
  title: string,
  items: AgentCapabilityTarget[],
): string[] {
  const lines = [`${title}:`];
  if (items.length === 0) {
    lines.push('(none)');
    return lines;
  }
  for (const item of items.slice(0, AGENT_ADMIN_LIST_MAX)) {
    lines.push(`- ${item.id} | ${item.name} | ${item.enabled ? 'on' : 'off'}`);
  }
  if (items.length > AGENT_ADMIN_LIST_MAX) {
    lines.push(`... ${items.length - AGENT_ADMIN_LIST_MAX} more`);
  }
  return lines;
}

export function formatCapabilityTargets(
  agentId: string,
  targets: AgentCapabilityTargets,
): string {
  return [
    `agent=${agentId}`,
    ...formatTargetSection('mcp', targets.mcp),
    ...formatTargetSection('skills', targets.skills),
    ...formatTargetSection('subAgents', targets.subAgents),
    ...formatTargetSection('toolkits', targets.toolkits),
  ].join('\n');
}

export function formatCapabilityUpdated(
  agent: AgentAdminView,
  fields: string[],
): string {
  return [
    `OK updated capabilities id=${agent.id} fields=${fields.join(',')}`,
    'changes apply to new turns; existing sessions keep their current settings snapshot where applicable',
  ].join('\n');
}

export function formatAgentMutation(
  action: 'created' | 'updated' | 'cloned',
  agent: AgentAdminView,
  options: { fields?: string[]; sourceId?: string } = {},
): string {
  const base =
    action === 'cloned'
      ? `OK cloned source=${options.sourceId ?? '-'} id=${agent.id} name=${agent.name}`
      : `OK ${action} id=${agent.id} name=${agent.name} model=${agent.modelId || '-'}`;

  const lines = [base];
  if (action === 'updated' && options.fields?.length) {
    lines.push(`fields=${options.fields.join(',')}`);
  }
  if (action === 'cloned') {
    lines.push('config copied; avatar not copied');
  }
  return lines.join('\n');
}
