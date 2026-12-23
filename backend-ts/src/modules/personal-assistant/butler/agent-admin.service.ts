import { BadRequestException, Injectable } from '@nestjs/common';
import {
  DEFAULT_AGENT_ID,
  isValidAgentId,
} from '../../agents/agent-file.mapper';
import { isPluginAgentId } from '../../plugins/registry/plugin-agent.registry';
import { AgentService } from '../../agents/agent.service';
import { McpFileStore } from '../../mcp-servers/mcp-file.store';
import { SkillOrchestrator } from '../../skills/core/skill-orchestrator.service';
import { PluginRegistry } from '../../plugins/registry/plugin-registry';
import { isVisibleToAgent } from '../../plugins/utils/agent-visibility';
import {
  isKitAllowedByRoleConfig,
  isToolkitAllowedByRoleConfig,
} from '../../plugins/utils/role-toolkit-filter';
import { ASSISTANT_AGENT_ID } from '../personal-assistant.constants';
import {
  AGENT_ADMIN_ERROR_MAX_CHARS,
  AGENT_ADMIN_LIST_MAX,
  AgentAdminView,
  formatAgentDetail,
  formatAgentList,
  formatAgentMutation,
  formatCapabilityTargets,
  formatCapabilityUpdated,
} from './agent-admin.format';

export interface AgentCreateParams {
  name: string;
  id?: string;
  description?: string | null;
  modelId?: string | null;
  systemPrompt?: string;
}

export interface AgentUpdateParams {
  id: string;
  name?: string;
  description?: string | null;
  modelId?: string | null;
  systemPrompt?: string;
}

export interface AgentCloneParams {
  sourceId: string;
  name?: string;
  id?: string;
}

export type AgentCapabilityMode = 'all' | 'none' | 'allow' | 'deny';

export interface AgentCapabilityToggle {
  mode: AgentCapabilityMode;
  allow?: string[];
  deny?: string[];
}

export interface AgentSubAgentToggle {
  mode: 'none' | 'allow';
  allow?: string[];
}

export interface AgentCapabilitiesParams {
  id: string;
  toolkits?: AgentCapabilityToggle;
  skills?: AgentCapabilityToggle;
  mcp?: AgentCapabilityToggle;
  subAgents?: AgentSubAgentToggle;
}

/** 不参与通用工具包网格的插件（与前端 agentPluginConfig 保持一致） */
const DEDICATED_PLUGIN_IDS = ['mcp', 'skill', 'sub_agent', 'work'];

/** 工具层错误：插件统一转成 `ERROR <code>: message` 文本 */
export class AgentAdminError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AgentAdminError';
  }
}

const INTERNAL_SETTINGS_KEYS = [
  'hidden',
  '__personalAssistant',
  'assistantPromptVersion',
  'assistantCapabilityVersion',
  '__pluginAgent',
  'assistantName',
  'assistantIdentity',
];

function errorMessage(error: unknown): string {
  const message =
    error instanceof Error ? error.message : String(error ?? 'unknown error');
  return message.length <= AGENT_ADMIN_ERROR_MAX_CHARS
    ? message
    : `${message.slice(0, AGENT_ADMIN_ERROR_MAX_CHARS - 1)}…`;
}

function asAdminError(code: string, error: unknown): AgentAdminError {
  if (error instanceof AgentAdminError) return error;
  if (error instanceof BadRequestException) {
    const response = error.getResponse();
    const message =
      typeof response === 'string'
        ? response
        : (response as { message?: unknown })?.message;
    return new AgentAdminError(
      'INVALID_ARGS',
      errorMessage(
        Array.isArray(message) ? message.join('; ') : (message ?? error),
      ),
    );
  }
  const message = errorMessage(error);
  if (/not found/i.test(message)) {
    return new AgentAdminError('NOT_FOUND', message);
  }
  return new AgentAdminError(code, message);
}

function defaultCloneName(name: string): string {
  const base = (name || '智能体').trim() || '智能体';
  const suffix = ' 副本';
  if (base.length + suffix.length <= 20) return `${base}${suffix}`;
  return `${base.slice(0, 20 - suffix.length)}${suffix}`;
}

function isRecord(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function uniqueStrings(values: string[] | undefined): string[] {
  return Array.from(
    new Set(
      (values ?? [])
        .map((value) => String(value ?? '').trim())
        .filter(Boolean),
    ),
  );
}

function normalizeToggle(
  toggle: AgentCapabilityToggle,
  label: string,
): { mode: AgentCapabilityMode; allow: string[]; deny: string[] } {
  const allow = uniqueStrings(toggle.allow);
  const deny = uniqueStrings(toggle.deny);

  if (toggle.mode === 'all' || toggle.mode === 'none') {
    if (allow.length || deny.length) {
      throw new AgentAdminError(
        'INVALID_ARGS',
        `${label} 在 ${toggle.mode} 模式下不要传 allow/deny`,
      );
    }
    return { mode: toggle.mode, allow: [], deny: [] };
  }

  if (toggle.mode === 'allow') {
    if (deny.length) {
      throw new AgentAdminError(
        'INVALID_ARGS',
        `${label} 在 allow 模式下不要传 deny`,
      );
    }
    if (!allow.length) {
      throw new AgentAdminError(
        'INVALID_ARGS',
        `${label} 在 allow 模式下必须提供非空 allow 列表`,
      );
    }
    return { mode: 'allow', allow, deny: [] };
  }

  if (allow.length) {
    throw new AgentAdminError(
      'INVALID_ARGS',
      `${label} 在 deny 模式下不要传 allow`,
    );
  }
  if (!deny.length) {
    throw new AgentAdminError(
      'INVALID_ARGS',
      `${label} 在 deny 模式下必须提供非空 deny 列表`,
    );
  }
  return { mode: 'deny', allow: [], deny };
}

function normalizeSubAgentToggle(toggle: AgentSubAgentToggle): {
  mode: 'none' | 'allow';
  allow: string[];
} {
  const allow = uniqueStrings(toggle.allow);
  if (toggle.mode === 'none') {
    if (allow.length) {
      throw new AgentAdminError(
        'INVALID_ARGS',
        'subAgents 在 none 模式下不要传 allow',
      );
    }
    return { mode: 'none', allow: [] };
  }
  if (!allow.length) {
    throw new AgentAdminError(
      'INVALID_ARGS',
      'subAgents 在 allow 模式下必须提供非空 allow 列表',
    );
  }
  return { mode: 'allow', allow };
}

function toTrueMap(ids: string[]): Record<string, true> {
  return Object.fromEntries(ids.map((id) => [id, true] as const));
}

function toFalseMap(ids: string[]): Record<string, false> {
  return Object.fromEntries(ids.map((id) => [id, false] as const));
}

function isSkillEnabled(settings: Record<string, any>, id: string): boolean {
  const config = settings.skills;
  if (config === false) return false;
  if (config && typeof config === 'object') {
    if (config.__default === false) return config[id] === true;
    return config[id] !== false;
  }
  return true;
}

function isSubAgentEnabled(
  settings: Record<string, any>,
  id: string,
): boolean {
  const config = settings.agents;
  if (config === false) return false;
  if (config && typeof config === 'object') return config[id] === true;
  // 无配置时子代理工具不会注入任何可用角色
  return false;
}

function applySkills(
  settings: Record<string, any>,
  plugins: Record<string, any>,
  toggle: { mode: AgentCapabilityMode; allow: string[]; deny: string[] },
  allowIds: string[],
): void {
  if (toggle.mode === 'all') {
    delete settings.skills;
  } else if (toggle.mode === 'none') {
    settings.skills = { __default: false };
  } else if (toggle.mode === 'allow') {
    settings.skills = {
      __default: false,
      ...toTrueMap(allowIds),
    };
  } else {
    settings.skills = toFalseMap(toggle.deny);
  }

  plugins.skill =
    toggle.mode === 'none'
      ? { toolkits_filter: 'allow' }
      : { toolkits_filter: 'allow', toolkits_allow: ['skill'] };
}

function applyMcp(
  plugins: Record<string, any>,
  toggle: { mode: AgentCapabilityMode; allow: string[]; deny: string[] },
  allowIds: string[],
): void {
  const prefix = (id: string) => `mcp_${id.replace(/^mcp_/, '')}`;

  if (toggle.mode === 'all') {
    delete plugins.mcp;
  } else if (toggle.mode === 'none') {
    plugins.mcp = {
      ...(isRecord(plugins.mcp) ? plugins.mcp : {}),
      toolkits_filter: 'deny_all',
    };
  } else if (toggle.mode === 'allow') {
    plugins.mcp = {
      toolkits_filter: 'allow',
      toolkits_allow: allowIds.map(prefix),
    };
  } else {
    plugins.mcp = { toolkits_deny: toggle.deny.map(prefix) };
  }
}

function applySubAgents(
  settings: Record<string, any>,
  plugins: Record<string, any>,
  toggle: { mode: 'none' | 'allow'; allow: string[] },
  allowIds: string[],
): void {
  if (toggle.mode === 'none') {
    settings.agents = { __default: false };
    plugins.sub_agent = { toolkits_filter: 'allow' };
    return;
  }

  settings.agents = {
    __default: false,
    ...toTrueMap(allowIds),
  };
  plugins.sub_agent = {
    toolkits_filter: 'allow',
    toolkits_allow: ['subagent'],
  };
}

function applyToolkits(
  plugins: Record<string, any>,
  toggle: { mode: AgentCapabilityMode; allow: string[]; deny: string[] },
  refs: Array<{ pluginId: string; kitId: string }>,
): void {
  plugins.__strategy = toggle.mode === 'none' ? 'deny_nonsystem' : 'custom';
  if (toggle.mode === 'allow') {
    plugins.__default = false;
  } else {
    delete plugins.__default;
  }

  // deny_nonsystem 压过所有通用工具包，条目原样保留供后续恢复。
  if (toggle.mode === 'none') return;

  for (const key of Object.keys(plugins)) {
    if (key.startsWith('__') || DEDICATED_PLUGIN_IDS.includes(key)) continue;
    delete plugins[key];
  }

  if (toggle.mode === 'all') return;

  const grouped = new Map<string, string[]>();
  for (const ref of refs) {
    const list = grouped.get(ref.pluginId) ?? [];
    list.push(ref.kitId);
    grouped.set(ref.pluginId, list);
  }

  for (const [pluginId, kitIds] of grouped) {
    plugins[pluginId] =
      toggle.mode === 'allow'
        ? { toolkits_filter: 'allow', toolkits_allow: kitIds }
        : { toolkits_deny: kitIds };
  }
}

/**
 * 个人助理「智能体管理」工具的服务层。
 *
 * Phase 1 只做只读 + 基础资料创建/更新/克隆，能力配置与删除不在本期。
 * 所有写操作都走 AgentService，绝不直接改 AGENT.md；更新时保留未提到的 settings。
 */
@Injectable()
export class AssistantAgentAdminService {
  constructor(
    private readonly agents: AgentService,
    private readonly mcpStore: McpFileStore,
    private readonly skills: SkillOrchestrator,
  ) {}

  async listAgents(): Promise<string> {
    try {
      const result = await this.agents.getAgents(0, AGENT_ADMIN_LIST_MAX);
      return formatAgentList(result.items as AgentAdminView[], result.total);
    } catch (error) {
      throw asAdminError('INTERNAL', error);
    }
  }

  async getAgent(id: string): Promise<string> {
    const agent = await this.loadAgent(id);
    this.assertManageableForRead(agent);
    return formatAgentDetail(agent as AgentAdminView);
  }

  async createAgent(params: AgentCreateParams): Promise<string> {
    const name = this.normalizeName(params.name);
    const id = params.id?.trim() || undefined;
    this.assertNotReservedNewId(id);
    await this.assertIdAvailable(id);

    try {
      const agent = await this.agents.createAgent({
        name,
        id,
        description: params.description ?? null,
        modelId: params.modelId || null,
        settings:
          params.systemPrompt !== undefined
            ? { systemPrompt: params.systemPrompt }
            : undefined,
      });
      return formatAgentMutation('created', agent as AgentAdminView);
    } catch (error) {
      throw asAdminError('CREATE_FAILED', error);
    }
  }

  async updateAgent(params: AgentUpdateParams): Promise<string> {
    const existing = await this.loadAgent(params.id);
    this.assertEditable(existing);

    if (params.systemPrompt !== undefined && existing.pluginPromptLocked) {
      throw new AgentAdminError(
        'PROMPT_LOCKED',
        `智能体 "${existing.id}" 的系统提示词由系统固定，不可修改；其余配置仍可调整`,
      );
    }

    const patch: Record<string, any> = {};
    const fields: string[] = [];

    if (params.name !== undefined) {
      patch.name = this.normalizeName(params.name);
      fields.push('name');
    }
    if (params.description !== undefined) {
      patch.description = params.description;
      fields.push('description');
    }
    if (params.modelId !== undefined) {
      patch.modelId = params.modelId || null;
      fields.push('modelId');
    }
    if (params.systemPrompt !== undefined) {
      // settings 是整对象替换：必须基于现有 settings 合并，避免清空工具/技能/MCP 配置。
      patch.settings = {
        ...(existing.settings ?? {}),
        systemPrompt: params.systemPrompt,
      };
      fields.push('systemPrompt');
    }

    if (fields.length === 0) {
      throw new AgentAdminError('INVALID_ARGS', '至少提供一个要修改的字段');
    }

    try {
      const agent = await this.agents.updateAgent(params.id, patch);
      return formatAgentMutation('updated', agent as AgentAdminView, {
        fields,
      });
    } catch (error) {
      throw asAdminError('UPDATE_FAILED', error);
    }
  }

  async cloneAgent(params: AgentCloneParams): Promise<string> {
    const source = await this.loadAgent(params.sourceId);
    this.assertEditable(source);

    const name = this.normalizeName(
      params.name ?? defaultCloneName(String(source.name ?? '')),
    );
    const id = params.id?.trim() || undefined;
    this.assertNotReservedNewId(id);
    await this.assertIdAvailable(id);

    const settings = this.cloneSettings(source.settings);
    try {
      const agent = await this.agents.createAgent({
        name,
        id,
        description: source.description ?? null,
        modelId: source.modelId ?? null,
        settings,
      });
      return formatAgentMutation('cloned', agent as AgentAdminView, {
        sourceId: source.id,
      });
    } catch (error) {
      throw asAdminError('CLONE_FAILED', error);
    }
  }

  async listCapabilityTargets(id: string): Promise<string> {
    const agent = await this.loadAgent(id);
    this.assertManageableForRead(agent);

    await this.mcpStore.initialize();
    const settings = isRecord(agent.settings) ? agent.settings : {};
    const plugins = isRecord(settings.plugins) ? settings.plugins : {};

    const mcp = this.mcpStore.list().map((row) => ({
      id: row.id,
      name: row.name || row.id,
      enabled:
        row.enabled !== false &&
        isToolkitAllowedByRoleConfig(plugins.mcp as any, `mcp_${row.id}`),
    }));

    const skills = this.skills
      .listSkillsForAgent(agent.id, true)
      .map((skill) => ({
        id: String(skill.id).toLowerCase(),
        name: (skill as any).manifest?.name || skill.id,
        enabled:
          isToolkitAllowedByRoleConfig(plugins.skill as any, 'skill') &&
          isSkillEnabled(settings, String(skill.id)),
      }));

    const agentResult = await this.agents.getAgents(0, AGENT_ADMIN_LIST_MAX);
    const subAgents = [
      { id: 'generic', name: 'Generic Sub-Agent' },
      ...agentResult.items.filter((item: any) => item.id !== agent.id),
    ].map((item: any) => ({
      id: item.id,
      name: item.name || item.id,
      enabled:
        isToolkitAllowedByRoleConfig(plugins.sub_agent as any, 'subagent') &&
        isSubAgentEnabled(settings, item.id),
    }));

    const toolkits = this.visibleToolkits(agent.id).map((item) => ({
      id: `${item.pluginId}:${item.kitId}`,
      name: item.name,
      enabled: isKitAllowedByRoleConfig(
        plugins as any,
        item.pluginId,
        item.kitId,
      ),
    }));

    return formatCapabilityTargets(agent.id, {
      mcp,
      skills,
      subAgents,
      toolkits,
    });
  }

  async updateCapabilities(params: AgentCapabilitiesParams): Promise<string> {
    const existing = await this.loadAgent(params.id);
    this.assertEditable(existing);

    const changed: string[] = [];
    const nextSettings: Record<string, any> = {
      ...(isRecord(existing.settings) ? existing.settings : {}),
    };
    const plugins: Record<string, any> = isRecord(nextSettings.plugins)
      ? { ...nextSettings.plugins }
      : {};

    if (params.skills) {
      const toggle = normalizeToggle(params.skills, 'skills');
      const allow = await this.assertSkillIds(existing.id, toggle.allow);
      const deny = await this.assertSkillIds(existing.id, toggle.deny);
      applySkills(nextSettings, plugins, { ...toggle, allow, deny }, allow);
      changed.push('skills');
    }

    if (params.mcp) {
      const toggle = normalizeToggle(params.mcp, 'mcp');
      const allow = await this.assertMcpIds(toggle.allow);
      const deny = await this.assertMcpIds(toggle.deny);
      applyMcp(plugins, { ...toggle, allow, deny }, allow);
      changed.push('mcp');
    }

    if (params.subAgents) {
      const toggle = normalizeSubAgentToggle(params.subAgents);
      const allow = await this.assertSubAgentIds(toggle.allow);
      applySubAgents(nextSettings, plugins, toggle, allow);
      changed.push('subAgents');
    }

    if (params.toolkits) {
      const toggle = normalizeToggle(params.toolkits, 'toolkits');
      const refs =
        toggle.mode === 'allow'
          ? this.assertToolkitRefs(existing.id, toggle.allow)
          : toggle.mode === 'deny'
            ? this.assertToolkitRefs(existing.id, toggle.deny)
            : [];
      applyToolkits(plugins, toggle, refs);
      changed.push('toolkits');
    }

    if (changed.length === 0) {
      throw new AgentAdminError(
        'INVALID_ARGS',
        '至少提供一个能力配置：toolkits/skills/mcp/subAgents',
      );
    }

    nextSettings.plugins = plugins;

    try {
      const updated = await this.agents.updateAgent(params.id, {
        settings: nextSettings,
      });
      return formatCapabilityUpdated(updated as AgentAdminView, changed);
    } catch (error) {
      throw asAdminError('UPDATE_FAILED', error);
    }
  }

  private async loadAgent(id: string): Promise<any> {
    this.assertId(id);
    try {
      return await this.agents.getAgentById(id);
    } catch {
      throw new AgentAdminError('NOT_FOUND', `智能体 "${id}" 不存在`);
    }
  }

  private assertId(id: string): void {
    if (!isValidAgentId(id)) {
      throw new AgentAdminError(
        'INVALID_ARGS',
        '非法智能体 id：只允许小写字母、数字与连字符，且以字母或数字开头',
      );
    }
  }

  private assertNotReservedNewId(id?: string): void {
    if (!id) return;
    this.assertId(id);
    if (id === DEFAULT_AGENT_ID) {
      throw new AgentAdminError(
        'PROTECTED_AGENT',
        `默认智能体 id「${DEFAULT_AGENT_ID}」为系统保留，不能用于新建`,
      );
    }
    if (id === ASSISTANT_AGENT_ID || isPluginAgentId(id)) {
      throw new AgentAdminError(
        'PROTECTED_AGENT',
        `智能体 id「${id}」为系统/插件保留，不能用于新建`,
      );
    }
  }

  private async assertIdAvailable(id?: string): Promise<void> {
    if (!id) return;
    try {
      const existing = await this.agents.getAgentById(id);
      if (existing) {
        throw new AgentAdminError(
          'ID_TAKEN',
          `智能体 id「${id}」已存在，请换一个 id 或留空自动生成`,
        );
      }
    } catch (error) {
      if (error instanceof AgentAdminError) throw error;
      // AgentService 对不存在的 id 抛普通 Error：视为可用。
    }
  }

  private assertManageableForRead(agent: any): void {
    if (agent.id === ASSISTANT_AGENT_ID) {
      throw new AgentAdminError(
        'PROTECTED_AGENT',
        '个人助理自身不能通过智能体管理工具读取或修改',
      );
    }
    if (agent.settings?.hidden === true) {
      throw new AgentAdminError(
        'HIDDEN_AGENT',
        `智能体 "${agent.id}" 是隐藏智能体，不在可管理范围内`,
      );
    }
  }

  private assertEditable(agent: any): void {
    this.assertManageableForRead(agent);
    const pluginOwned =
      Boolean(agent.pluginId) || isPluginAgentId(String(agent.id));
    // 系统插件智能体（默认助手）只锁提示词，能力自由可配置；普通插件智能体只读。
    if (pluginOwned && agent.pluginCapabilitiesLocked !== false) {
      throw new AgentAdminError(
        'PLUGIN_AGENT_READONLY',
        `智能体 "${agent.id}" 由插件注册，只能查看；请到智能体设置页调整可编辑项`,
      );
    }
  }

  private async assertSkillIds(
    agentId: string,
    ids: string[],
  ): Promise<string[]> {
    const known = new Set(
      this.skills
        .listSkillsForAgent(agentId, true)
        .map((skill) => String(skill.id).toLowerCase()),
    );
    const normalized = Array.from(
      new Set(ids.map((id) => id.trim().toLowerCase()).filter(Boolean)),
    );
    const unknown = normalized.filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw new AgentAdminError(
        'INVALID_ARGS',
        `未知技能：${unknown.join(', ')}。先用 list_capability_targets 查看可用技能`,
      );
    }
    return normalized;
  }

  private async assertMcpIds(ids: string[]): Promise<string[]> {
    await this.mcpStore.initialize();
    const known = new Set(this.mcpStore.list().map((server) => server.id));
    const normalized = Array.from(
      new Set(
        ids
          .map((id) => id.trim().replace(/^mcp_/, ''))
          .filter(Boolean),
      ),
    );
    const unknown = normalized.filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw new AgentAdminError(
        'INVALID_ARGS',
        `未知 MCP 服务器：${unknown.join(', ')}。先用 list_capability_targets 查看可用项`,
      );
    }
    return normalized;
  }

  private async assertSubAgentIds(ids: string[]): Promise<string[]> {
    const result = await this.agents.getAgents(0, AGENT_ADMIN_LIST_MAX);
    const known = new Set<string>([
      'generic',
      ...result.items.map((agent: any) => String(agent.id)),
    ]);
    const normalized = Array.from(
      new Set(ids.map((id) => id.trim()).filter(Boolean)),
    );
    const unknown = normalized.filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw new AgentAdminError(
        'INVALID_ARGS',
        `未知子代理：${unknown.join(', ')}。先用 list_capability_targets 查看可用项`,
      );
    }
    return normalized;
  }

  private assertToolkitRefs(
    agentId: string,
    refs: string[],
  ): Array<{ pluginId: string; kitId: string }> {
    const available = new Map(
      this.visibleToolkits(agentId).map((item) => [
        `${item.pluginId}:${item.kitId}`,
        item,
      ]),
    );
    const normalized: Array<{ pluginId: string; kitId: string }> = [];
    const seen = new Set<string>();

    for (const raw of refs) {
      const ref = raw.trim().replace('::', ':');
      const separator = ref.indexOf(':');
      if (separator <= 0 || separator === ref.length - 1) {
        throw new AgentAdminError(
          'INVALID_ARGS',
          `工具包引用「${raw}」格式应为 pluginId:kitId`,
        );
      }
      const pluginId = ref.slice(0, separator);
      const kitId = ref.slice(separator + 1);
      const key = `${pluginId}:${kitId}`;
      if (!available.has(key)) {
        throw new AgentAdminError(
          'INVALID_ARGS',
          `未知工具包：${key}。先用 list_capability_targets 查看可用项`,
        );
      }
      if (!seen.has(key)) {
        seen.add(key);
        normalized.push({ pluginId, kitId });
      }
    }

    return normalized;
  }

  private visibleToolkits(
    agentId: string,
  ): Array<{ pluginId: string; kitId: string; name: string }> {
    const result: Array<{
      pluginId: string;
      kitId: string;
      name: string;
    }> = [];

    for (const { pluginId, kit } of PluginRegistry.getAllToolKits()) {
      if (DEDICATED_PLUGIN_IDS.includes(pluginId)) continue;
      if (kit.def.governance === 'self') continue;
      if (!isVisibleToAgent(kit.def.visibleTo, pluginId, agentId)) continue;
      result.push({
        pluginId,
        kitId: kit.def.id,
        name: kit.def.name || kit.def.id,
      });
    }

    return result.sort((a, b) =>
      `${a.pluginId}:${a.kitId}`.localeCompare(`${b.pluginId}:${b.kitId}`),
    );
  }

  private normalizeName(value: string): string {
    const name = String(value ?? '').trim();
    if (name.length < 2 || name.length > 20) {
      throw new AgentAdminError(
        'INVALID_ARGS',
        '智能体名称长度必须在 2-20 个字符之间',
      );
    }
    return name;
  }

  private cloneSettings(
    source: Record<string, any> | null | undefined,
  ): Record<string, any> | undefined {
    const cloned: Record<string, any> = { ...(source ?? {}) };
    for (const key of INTERNAL_SETTINGS_KEYS) {
      delete cloned[key];
    }
    return Object.keys(cloned).length > 0 ? cloned : undefined;
  }
}
