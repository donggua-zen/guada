import type { Agent } from '@/types/agent'

/** 内置默认智能体 id：后端恒排第一且禁止删除 */
export const DEFAULT_AGENT_ID = 'assistant-agent'

type AgentPolicyView = Partial<
    Pick<
        Agent,
        | 'id'
        | 'pluginId'
        | 'pluginPromptLocked'
        | 'pluginCapabilitiesLocked'
        | 'pluginAvatarEditable'
    >
>

export function isPluginAgent(agent?: AgentPolicyView | null): boolean {
    return Boolean(agent?.pluginId)
}

/** 普通插件智能体能力锁定；系统插件智能体（默认助手）为 false */
export function isPluginCapabilitiesLocked(
    agent?: AgentPolicyView | null,
): boolean {
    return isPluginAgent(agent) && agent?.pluginCapabilitiesLocked !== false
}

/** 普通插件智能体只读；系统插件智能体按普通智能体编辑 */
export function isPluginReadOnly(agent?: AgentPolicyView | null): boolean {
    return isPluginCapabilitiesLocked(agent)
}

export function showPluginBadge(agent?: AgentPolicyView | null): boolean {
    return isPluginCapabilitiesLocked(agent)
}

export function isPromptLocked(agent?: AgentPolicyView | null): boolean {
    return agent?.pluginPromptLocked === true || isPluginAgent(agent)
}

export function isAvatarEditable(agent?: AgentPolicyView | null): boolean {
    return !isPluginAgent(agent) || agent?.pluginAvatarEditable === true
}

export function canDeleteAgent(agent?: AgentPolicyView | null): boolean {
    return agent?.id !== DEFAULT_AGENT_ID && !agent?.pluginId
}
