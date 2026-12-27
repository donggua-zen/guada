import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { PluginBase } from '../../plugins/base-plugin';
import { PluginApi } from '../../plugins/api/plugin-api';
import { PluginContext } from '../../plugins/types/plugin.types';
import { SkillRegistry } from '../../skills/core/skill-registry.service';
import {
  ASSISTANT_AGENT_ID,
  ASSISTANT_CAPABILITY_DISPATCH_TOOL_NAME,
  ASSISTANT_CAPABILITY_KIT_ID,
  ASSISTANT_CAPABILITY_PLUGIN_ID,
  ASSISTANT_AGENT_KIT_ID,
  ASSISTANT_AGENT_SKILL_ID,
  ASSISTANT_AGENT_TOOL_NAME,
  ASSISTANT_CAPABILITY_SKILL_ID,
  ASSISTANT_CAPABILITY_TOOL_NAME,
  ASSISTANT_MCP_KIT_ID,
  ASSISTANT_MCP_SKILL_ID,
  ASSISTANT_MCP_TOOL_NAME,
  ASSISTANT_MEMORY_KIT_ID,
  ASSISTANT_MEMORY_SKILL_ID,
  ASSISTANT_MEMORY_TOOL_NAME,
} from '../personal-assistant.constants';
import { resolveMcpDir } from '../../mcp-servers/mcp-file.store';
import { ASSISTANT_PROACTIVE_SILENT_MARKER } from '../proactive/assistant-proactive.prompt';
import { SessionInsightsService, ButlerError } from './session-insights.service';
import { SessionOrchestrationService } from './session-orchestration.service';
import {
  ASSISTANT_BUTLER_SKILL,
  ASSISTANT_BUTLER_SKILL_DESCRIPTION,
} from './butler.skill';
import {
  ASSISTANT_MCP_SKILL,
  ASSISTANT_MCP_SKILL_DESCRIPTION,
} from './assistant-mcp.skill';
import {
  AssistantMcpAdminService,
  McpAdminError,
} from './mcp-admin.service';
import {
  AssistantAgentAdminService,
  AgentAdminError,
} from './agent-admin.service';
import {
  ASSISTANT_AGENT_SKILL,
  ASSISTANT_AGENT_SKILL_DESCRIPTION,
} from './assistant-agents.skill';
import {
  AssistantMemoryError,
  AssistantMemoryService,
} from './assistant-memory.service';
import {
  ASSISTANT_MEMORY_SKILL,
  ASSISTANT_MEMORY_SKILL_DESCRIPTION,
} from './assistant-memory.skill';
import {
  formatForgetResult,
  formatMemoryEntry,
  formatMemoryList,
  formatMemorySearch,
  formatRememberResult,
} from './assistant-memory.format';
import {
  formatDelegateResult,
  formatListSessions,
  formatSearchSessions,
  formatTakeoverResult,
} from './butler.format';
import {
  BUTLER_DELEGATE_TASK_MAX_CHARS,
  BUTLER_DELEGATE_TITLE_MAX_CHARS,
  BUTLER_TAKEOVER_MESSAGE_MAX_CHARS,
  BUTLER_TAKEOVER_WAIT_MAX_MS,
} from './butler.constants';

const listSchema = z.object({
  limit: z.coerce.number().int().optional(),
  offset: z.coerce.number().int().optional(),
  keyword: z.string().optional(),
  since: z.string().optional(),
  until: z.string().optional(),
  includeArchived: z.boolean().optional(),
  sessionTypes: z.array(z.enum(['web', 'bot'])).optional(),
});

const searchSchema = z.object({
  query: z.string().min(1),
  scope: z.enum(['title', 'content', 'both']).optional(),
  since: z.string().optional(),
  until: z.string().optional(),
  includeArchived: z.boolean().optional(),
  sessionTypes: z.array(z.enum(['web', 'bot'])).optional(),
  limit: z.coerce.number().int().optional(),
});

const inspectSchema = z.object({
  sessionId: z.string().min(1),
});

const transcriptSchema = z.object({
  sessionId: z.string().min(1),
  turns: z.coerce.number().int().optional(),
  beforeSeq: z.coerce.number().int().optional(),
  maxTokens: z.coerce.number().int().optional(),
  includeTools: z.boolean().optional(),
});

const delegateSchema = z.object({
  task: z.string().min(1).max(BUTLER_DELEGATE_TASK_MAX_CHARS),
  title: z.string().max(BUTLER_DELEGATE_TITLE_MAX_CHARS).optional(),
  agentId: z.string().optional(),
  modelId: z.string().optional(),
  workspacePath: z.string().optional(),
});

const takeoverSchema = z.object({
  sessionId: z.string().min(1),
  message: z.string().min(1).max(BUTLER_TAKEOVER_MESSAGE_MAX_CHARS),
  delivery: z.enum(['queue', 'inject', 'interrupt']).optional(),
  waitMs: z.coerce
    .number()
    .int()
    .min(0)
    .max(BUTLER_TAKEOVER_WAIT_MAX_MS)
    .optional(),
});

const dispatchSchema = z.object({
  action: z
    .string()
    .min(1)
    .describe('One of: delegate_task, takeover_session'),
  params: z
    .union([z.record(z.string(), z.unknown()), z.string()])
    .optional()
    .describe(
      'Action parameters object (a JSON object string is also accepted); see skill_learn("assistant-butler") for the exact shape',
    ),
});

const mcpManageSchema = z.object({
  action: z
    .string()
    .min(1)
    .describe(
      'One of: list_servers, get_server, validate_server, apply_config, refresh_tools, test_connection',
    ),
  params: z
    .union([z.record(z.string(), z.unknown()), z.string()])
    .optional()
    .describe(
      'Action parameters object (a JSON object string is also accepted); see skill_learn("assistant-mcp") for the exact shape',
    ),
});

const mcpIdSchema = z.object({ id: z.string().min(1) });
const mcpValidateSchema = z.object({ id: z.string().min(1).optional() });

const agentManageSchema = z.object({
  action: z
    .string()
    .min(1)
    .describe(
      'One of: list_agents, get_agent, create_agent, update_agent, clone_agent, list_capability_targets, update_agent_capabilities',
    ),
  params: z
    .union([z.record(z.string(), z.unknown()), z.string()])
    .optional()
    .describe(
      'Action parameters object (a JSON object string is also accepted); see skill_learn("assistant-agents") for the exact shape',
    ),
});

const agentIdSchema = z.object({ id: z.string().min(1).max(100) });

const agentCreateSchema = z.object({
  name: z.string().min(2).max(20),
  id: z.string().min(1).max(100).optional(),
  description: z.string().max(2000).nullable().optional(),
  modelId: z.string().max(200).nullable().optional(),
  systemPrompt: z.string().max(20000).optional(),
});

const agentUpdateSchema = agentCreateSchema.partial().extend({
  id: z.string().min(1).max(100),
});

const agentCloneSchema = z.object({
  sourceId: z.string().min(1).max(100),
  name: z.string().min(2).max(20).optional(),
  id: z.string().min(1).max(100).optional(),
});

const agentCapabilityToggleSchema = z.object({
  mode: z.enum(['all', 'none', 'allow', 'deny']),
  allow: z.array(z.string().min(1)).max(300).optional(),
  deny: z.array(z.string().min(1)).max(300).optional(),
});

const agentSubAgentToggleSchema = z.object({
  mode: z.enum(['none', 'allow']),
  allow: z.array(z.string().min(1)).max(300).optional(),
});

const agentCapabilitiesSchema = z.object({
  id: z.string().min(1).max(100),
  toolkits: agentCapabilityToggleSchema.optional(),
  skills: agentCapabilityToggleSchema.optional(),
  mcp: agentCapabilityToggleSchema.optional(),
  subAgents: agentSubAgentToggleSchema.optional(),
});

const memoryManageSchema = z.object({
  action: z
    .string()
    .min(1)
    .describe(
      'One of: list_entries, search, get_entry, remember, forget',
    ),
  params: z
    .union([z.record(z.string(), z.unknown()), z.string()])
    .optional()
    .describe(
      'Action parameters object (a JSON object string is also accepted); see skill_learn("assistant-memory") for the exact shape',
    ),
});

const memoryIdSchema = z.object({ id: z.string().min(1) });

const memorySearchSchema = z.object({
  query: z.string().min(1),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});

const memoryRememberSchema = z.object({
  id: z.string().min(1).optional(),
  type: z.enum(['user', 'feedback', 'project', 'reference']).optional(),
  title: z.string().min(1).max(120).optional(),
  content: z.string().min(1).max(4000).optional(),
  why: z.string().max(1000).optional(),
  howToApply: z.string().max(1000).optional(),
  source: z.string().max(500).optional(),
  basis: z.enum(['user_statement', 'user_confirmation']).optional(),
});

const memoryForgetSchema = z.object({
  id: z.string().min(1),
  reason: z.string().max(500).optional(),
});

function normalizeParams(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // handled below
    }
    throw new ButlerError(
      'INVALID_ARGS',
      'params must be an object or a JSON object string',
    );
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  throw new ButlerError('INVALID_ARGS', 'params must be an object');
}

/**
 * 个人助理「会话管家」专属能力包。
 *
 * - 系统插件（恒启用、不可禁用），toolkit 只对 guada-personal-assistant 可见；
 * - 单一 eager 工具 + kit skill，完整参数/限制按需 skill_learn，常驻上下文只多一行技能；
 * - 所有 action 只读，输出自控上限，exemptFromLargeResult 避免写 tools_output。
 */
@Injectable()
export class PersonalAssistantCapabilitiesPlugin extends PluginBase {
  private readonly logger = new Logger(PersonalAssistantCapabilitiesPlugin.name);

  manifest = {
    id: ASSISTANT_CAPABILITY_PLUGIN_ID,
    name: '个人助理能力包',
    description:
      '个人助理专属能力：会话管家、MCP 管理、智能体管理，以及独立的长期记忆。',
    version: '1.5.0',
    category: 'system' as const,
    icon: 'images/plugins/assistant_capabilities.svg',
  };

  constructor(
    private readonly insights: SessionInsightsService,
    private readonly orchestration: SessionOrchestrationService,
    private readonly mcpAdmin: AssistantMcpAdminService,
    private readonly agentAdmin: AssistantAgentAdminService,
    private readonly memory: AssistantMemoryService,
  ) {
    super();
  }

  async onLoad(api: PluginApi) {
    const kit = api.registerToolKit({
      id: ASSISTANT_CAPABILITY_KIT_ID,
      name: '会话管家',
      description:
        'Session butler: list, search, inspect and read transcripts, delegate to a new session, or continue an existing session.',
      loadMode: 'eager',
      // "self" only matches plugin-owned agents; the assistant is a disk-backed hidden agent.
      visibleTo: [ASSISTANT_AGENT_ID],
      handler: async (ctx: PluginContext) => {
        return this.isAssistantContext(ctx)
          ? { loadMode: 'eager' as const }
          : { loadMode: 'none' as const };
      },
    });

    kit.registerSkill({
      name: ASSISTANT_CAPABILITY_SKILL_ID,
      description: ASSISTANT_BUTLER_SKILL_DESCRIPTION,
      content: ASSISTANT_BUTLER_SKILL,
      version: '1.2.0',
      tags: ['assistant', 'session', 'butler', 'delegate', 'takeover'],
    });

    kit.registerPrompt({
      frequency: 'REGULAR',
      description: 'Session butler usage',
      content: () => `## Session butler
- When the user asks to summarize recent work, find or review a session, call skill_learn("assistant-butler") first, then use assistant_session.
- To create a visible task session, use assistant_dispatch(action="delegate_task"). Keep the session id for progress checks and follow-ups. Registered work reports completion automatically.
- To continue an existing Web session, use assistant_dispatch(action="takeover_session"). The default is to queue until the current turn ends; only use interrupt when the user explicitly asks.
- Do not take over your own session, sub-agent sessions, side chats, or bot sessions; do not escalate delegated session permissions.`,
    });

    kit.registerPrompt({
      frequency: 'REGULAR',
      description: 'Proactive assistant guidance',
      content: () => `## Proactive messages
- Use the scheduler tools to arrange reminders or periodic checks in this assistant conversation when the user asks for them.
- A background-triggered turn includes <assistant_proactive_trigger>. Follow its protocol: if the user truly needs to know now, reply with only the concise user-facing message; otherwise reply with only ${ASSISTANT_PROACTIVE_SILENT_MARKER}.
- Never mention the trigger mechanism or send filler/status spam.`,
    });

    // MCP 管理能力包：配置本身仍由模型直接编辑 YAML；
    // 工具只负责校验、应用、刷新工具和测试连接。
    const mcpKit = api.registerToolKit({
      id: ASSISTANT_MCP_KIT_ID,
      name: 'MCP 管理',
      description:
        'MCP server management: list, validate, apply YAML configs, refresh tools and test connections.',
      loadMode: 'eager',
      // 与会话管家相同：只对助理智能体可见；执行层还会再校验一次。
      visibleTo: [ASSISTANT_AGENT_ID],
      handler: async (ctx: PluginContext) => {
        return this.isAssistantContext(ctx)
          ? { loadMode: 'eager' as const }
          : { loadMode: 'none' as const };
      },
    });

    mcpKit.registerSkill({
      name: ASSISTANT_MCP_SKILL_ID,
      description: ASSISTANT_MCP_SKILL_DESCRIPTION,
      content: ASSISTANT_MCP_SKILL.split('{{MCP_DIR}}').join(resolveMcpDir()),
      version: '1.0.0',
      tags: ['assistant', 'mcp', 'manage'],
    });

    mcpKit.registerPrompt({
      frequency: 'REGULAR',
      description: 'MCP management usage',
      content: () => `## MCP management
- When the user asks to add, modify, delete, or toggle MCP servers, refresh tools, or test a connection, call skill_learn("assistant-mcp") first.
- Add, modify, delete, and toggle still edit the MCP YAML directly; mcp_manage only validates, applies, refreshes, and tests.
- After editing, call validate_server. Use refresh_tools for transport, command, args, or env changes; use apply_config for name, description, toggle, or deletion; use test_connection when connectivity matters.
- refresh_tools and test_connection may start the configured command; tell the user the target and confirm first.
- Writes outside the config directory still require file-write approval; in an IM-only session without approval, provide the change and do not claim it was written.
- Never expose secrets in headers, env, URL query parameters, or args.`,
    });

    // 智能体管理能力包：只对助理主会话开放；子代理执行任务时不提供改角色定义的能力。
    const agentKit = api.registerToolKit({
      id: ASSISTANT_AGENT_KIT_ID,
      name: '智能体管理',
      description:
        'Agent management: list, inspect, create, update and clone agent definitions.',
      loadMode: 'eager',
      visibleTo: [ASSISTANT_AGENT_ID],
      handler: async (ctx: PluginContext) => {
        return this.isAssistantMainSession(ctx)
          ? { loadMode: 'eager' as const }
          : { loadMode: 'none' as const };
      },
    });

    agentKit.registerSkill({
      name: ASSISTANT_AGENT_SKILL_ID,
      description: ASSISTANT_AGENT_SKILL_DESCRIPTION,
      content: ASSISTANT_AGENT_SKILL,
      version: '1.0.0',
      tags: ['assistant', 'agent', 'manage'],
    });

    agentKit.registerPrompt({
      frequency: 'REGULAR',
      description: 'Agent management usage',
      content: () => `## Agent management
- When the user asks to view, create, update, or clone agents, call skill_learn("assistant-agents") first.
- Only normal, visible agents can be managed; plugin agents are read-only; the personal assistant itself and hidden agents are protected.
- Call get_agent before editing; change only the fields the user named; preserve the rest.
- For tools, skills, MCP, or sub-agents, call list_capability_targets first, then update_agent_capabilities; allow/deny replaces the whole group, so confirm intent first.
- Deletion is not supported; direct the user to agent settings.
- Changes mainly affect new turns and sessions; existing sessions keep their model and some settings snapshot.`,
    });

    // 独立长期记忆：助手主会话专属；子代理不共享、不写入。
    const memoryKit = api.registerToolKit({
      id: ASSISTANT_MEMORY_KIT_ID,
      name: '长期记忆',
      description:
        'Assistant long-term memory: injected index, remember/forget/search.',
      loadMode: 'eager',
      visibleTo: [ASSISTANT_AGENT_ID],
      handler: async (ctx: PluginContext) => {
        return this.isAssistantMainSession(ctx)
          ? { loadMode: 'eager' as const }
          : { loadMode: 'none' as const };
      },
    });

    memoryKit.registerSkill({
      name: ASSISTANT_MEMORY_SKILL_ID,
      description: ASSISTANT_MEMORY_SKILL_DESCRIPTION,
      content: ASSISTANT_MEMORY_SKILL,
      version: '1.0.0',
      tags: ['assistant', 'memory', 'long-term'],
    });

    memoryKit.registerPrompt({
      frequency: 'VOLATILE',
      description: '助理长期记忆索引',
      content: async (ctx: PluginContext) => this.memory.buildMemoryPrompt(ctx),
    });

    kit.registerTool({
      name: ASSISTANT_CAPABILITY_TOOL_NAME,
      description: `Read the user's sessions (read-only): list, search, inspect and page through a transcript.

Actions: list_sessions, search_sessions, inspect_session, read_transcript.

PREREQUISITE: call skill_learn("assistant-butler") before using this tool. It is the only source of truth for action parameters, date formats, limits and examples.`,
      inputSchema: z.object({
        action: z
          .string()
          .min(1)
          .describe(
            'One of: list_sessions, search_sessions, inspect_session, read_transcript',
          ),
        params: z
          .union([z.record(z.string(), z.unknown()), z.string()])
          .optional()
          .describe(
            'Action parameters object (a JSON object string is also accepted); see skill_learn("assistant-butler") for the exact shape',
          ),
      }),
      readOnly: true,
      allowedInPlanMode: true,
      dangerLevel: 'safe',
      exemptFromLargeResult: true,
      execute: async (args, ctx) => {
        if (!this.isAssistantContext(ctx)) {
          throw new Error(
            'assistant_session is only available inside the personal assistant session or its sub-agent',
          );
        }

        const action = String(args.action ?? '').trim();
        try {
          const params = normalizeParams(args.params);
          switch (action) {
            case 'list_sessions':
              return formatListSessions(
                await this.insights.listSessions(listSchema.parse(params)),
              );
            case 'search_sessions':
              return formatSearchSessions(
                await this.insights.searchSessions(searchSchema.parse(params)),
              );
            case 'inspect_session':
              return JSON.stringify(
                await this.insights.inspectSession(
                  inspectSchema.parse(params),
                ),
              );
            case 'read_transcript':
              return JSON.stringify(
                await this.insights.readTranscript(
                  transcriptSchema.parse(params),
                ),
              );
            default:
              throw new ButlerError(
                'INVALID_ARGS',
                `Unknown action "${action}". Use: list_sessions, search_sessions, inspect_session, read_transcript.`,
              );
          }
        } catch (error) {
          if ((error as { name?: string })?.name === 'AbortError') throw error;
          if (error instanceof ButlerError) {
            return `ERROR ${error.code}: ${error.message}`;
          }
          if (error instanceof z.ZodError) {
            return `ERROR INVALID_ARGS: ${error.issues
              .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
              .join('; ')}`;
          }
          this.logger.error(
            `assistant_session ${action} failed: ${(error as Error)?.message ?? error}`,
          );
          return 'ERROR INTERNAL: Session butler failed unexpectedly; see backend logs.';
        }
      },
    });

    kit.registerTool({
      name: ASSISTANT_CAPABILITY_DISPATCH_TOOL_NAME,
      description: `Write actions on the user's sessions: delegate a task to a new visible web session, or continue an existing web session.

Actions: delegate_task, takeover_session.

- delegate_task creates a web session and returns its id immediately. For registered work, prefer the completion notice. Use work_read for necessary status checks, work_send for follow-up instructions or work_stop to cancel. If work=-, inspect the existing session instead.
- takeover_session sends a message into an existing web session. If it is busy, the default is to queue until the current turn ends; only use delivery="interrupt" when the user explicitly asks to interrupt.

PREREQUISITE: call skill_learn("assistant-butler") before using this tool. It is the only source of truth for action parameters and safety rules.`,
      inputSchema: dispatchSchema,
      readOnly: false,
      allowedInPlanMode: false,
      dangerLevel: 'high',
      exemptFromLargeResult: true,
      execute: async (args, ctx, signal) => {
        if (!this.isAssistantContext(ctx)) {
          throw new Error(
            'assistant_dispatch is only available inside the personal assistant session or its sub-agent',
          );
        }

        const action = String(args.action ?? '').trim();
        try {
          const params = normalizeParams(args.params);
          switch (action) {
            case 'delegate_task':
              return formatDelegateResult(
                await this.orchestration.delegateTask(
                  delegateSchema.parse(params),
                  signal,
                ),
              );
            case 'takeover_session':
              return formatTakeoverResult(
                await this.orchestration.takeoverSession(
                  takeoverSchema.parse(params),
                  signal,
                ),
              );
            default:
              throw new ButlerError(
                'INVALID_ARGS',
                `Unknown action "${action}". Use: delegate_task, takeover_session.`,
              );
          }
        } catch (error) {
          if ((error as { name?: string })?.name === 'AbortError') throw error;
          if (error instanceof ButlerError) {
            return `ERROR ${error.code}: ${error.message}`;
          }
          if (error instanceof z.ZodError) {
            return `ERROR INVALID_ARGS: ${error.issues
              .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
              .join('; ')}`;
          }
          this.logger.error(
            `assistant_dispatch ${action} failed: ${(error as Error)?.message ?? error}`,
          );
          return 'ERROR INTERNAL: Session dispatch failed unexpectedly; see backend logs.';
        }
      },
    });

    mcpKit.registerTool({
      name: ASSISTANT_MCP_TOOL_NAME,
      description: `Manage local MCP servers. Add, update, delete and toggle servers by editing their YAML files; this tool only lists, validates, applies config, refreshes tools and tests connections.

Actions: list_servers, get_server, validate_server, apply_config, refresh_tools, test_connection.

- list_servers/get_server/validate_server are read-only and redact secrets.
- apply_config reloads YAML and the MCP plugin; deleted/disabled/transport-changed servers release connections.
- refresh_tools fetches tools/list and may start the configured command.
- test_connection probes connectivity and may start the configured command.

PREREQUISITE: call skill_learn("assistant-mcp") before using this tool. It is the only source of truth for action parameters, YAML format and safety rules.`,
      inputSchema: mcpManageSchema,
      readOnly: false,
      allowedInPlanMode: false,
      dangerLevel: 'high',
      exemptFromLargeResult: true,
      execute: async (args, ctx) => {
        if (!this.isAssistantContext(ctx)) {
          throw new Error(
            'mcp_manage is only available inside the personal assistant session or its sub-agent',
          );
        }

        const action = String(args.action ?? '').trim();
        try {
          const params = normalizeParams(args.params);
          switch (action) {
            case 'list_servers':
              return await this.mcpAdmin.listServers();
            case 'get_server':
              return await this.mcpAdmin.getServer(
                mcpIdSchema.parse(params).id,
              );
            case 'validate_server':
              return await this.mcpAdmin.validateServer(
                mcpValidateSchema.parse(params).id,
              );
            case 'apply_config':
              return await this.mcpAdmin.applyConfig();
            case 'refresh_tools':
              return await this.mcpAdmin.refreshTools(
                mcpIdSchema.parse(params).id,
              );
            case 'test_connection':
              return await this.mcpAdmin.testConnection(
                mcpIdSchema.parse(params).id,
              );
            default:
              throw new ButlerError(
                'INVALID_ARGS',
                `Unknown action "${action}". Use: list_servers, get_server, validate_server, apply_config, refresh_tools, test_connection.`,
              );
          }
        } catch (error) {
          if ((error as { name?: string })?.name === 'AbortError') throw error;
          if (error instanceof ButlerError) {
            return `ERROR ${error.code}: ${error.message}`;
          }
          if (error instanceof McpAdminError) {
            return `ERROR ${error.code}: ${error.message}`;
          }
          if (error instanceof z.ZodError) {
            return `ERROR INVALID_ARGS: ${error.issues
              .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
              .join('; ')}`;
          }
          this.logger.error(
            `mcp_manage ${action} failed: ${(error as Error)?.message ?? error}`,
          );
          return 'ERROR INTERNAL: MCP management failed unexpectedly; see backend logs.';
        }
      },
    });

    agentKit.registerTool({
      name: ASSISTANT_AGENT_TOOL_NAME,
      description: `Manage agent definitions (the roles on the Agents page), not sub-agent sessions.

Actions: list_agents, get_agent, create_agent, update_agent, clone_agent, list_capability_targets, update_agent_capabilities.

- Only normal, visible agents (including virtual plugin-registered agents) can be managed.
- The built-in default assistant is a system-plugin virtual agent: non-prompt settings can be changed, but its system prompt is fixed (PROMPT_LOCKED).
- Ordinary plugin-registered agents are read-only; the personal assistant itself and hidden agents are protected.
- Delete is not supported in this phase.
- update_agent preserves unspecified settings; clone_agent copies config and prompt but not avatar.
- update_agent_capabilities supports toolkits/skills/MCP/sub-agents with all/none/allow/deny modes; allow/deny replace that capability group.

PREREQUISITE: call skill_learn("assistant-agents") before using this tool. It is the only source of truth for action parameters and safety rules.`,
      inputSchema: agentManageSchema,
      readOnly: false,
      allowedInPlanMode: false,
      dangerLevel: 'high',
      exemptFromLargeResult: true,
      execute: async (args, ctx) => {
        if (!this.isAssistantMainSession(ctx)) {
          throw new Error(
            'agent_manage is only available inside the personal assistant main session',
          );
        }

        const action = String(args.action ?? '').trim();
        try {
          const params = normalizeParams(args.params);
          switch (action) {
            case 'list_agents':
              return await this.agentAdmin.listAgents();
            case 'get_agent':
              return await this.agentAdmin.getAgent(
                agentIdSchema.parse(params).id,
              );
            case 'create_agent':
              return await this.agentAdmin.createAgent(
                agentCreateSchema.parse(params),
              );
            case 'update_agent':
              return await this.agentAdmin.updateAgent(
                agentUpdateSchema.parse(params),
              );
            case 'clone_agent':
              return await this.agentAdmin.cloneAgent(
                agentCloneSchema.parse(params),
              );
            case 'list_capability_targets':
              return await this.agentAdmin.listCapabilityTargets(
                agentIdSchema.parse(params).id,
              );
            case 'update_agent_capabilities':
              return await this.agentAdmin.updateCapabilities(
                agentCapabilitiesSchema.parse(params),
              );
            default:
              throw new ButlerError(
                'INVALID_ARGS',
                `Unknown action "${action}". Use: list_agents, get_agent, create_agent, update_agent, clone_agent, list_capability_targets, update_agent_capabilities.`,
              );
          }
        } catch (error) {
          if ((error as { name?: string })?.name === 'AbortError') throw error;
          if (error instanceof ButlerError) {
            return `ERROR ${error.code}: ${error.message}`;
          }
          if (error instanceof AgentAdminError) {
            return `ERROR ${error.code}: ${error.message}`;
          }
          if (error instanceof z.ZodError) {
            return `ERROR INVALID_ARGS: ${error.issues
              .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
              .join('; ')}`;
          }
          this.logger.error(
            `agent_manage ${action} failed: ${(error as Error)?.message ?? error}`,
          );
          return 'ERROR INTERNAL: Agent management failed unexpectedly; see backend logs.';
        }
      },
    });

    memoryKit.registerTool({
      name: ASSISTANT_MEMORY_TOOL_NAME,
      description: `Read and maintain the assistant's independent long-term memory.

Actions: list_entries, search, get_entry, remember, forget.

- Memories are durable user facts/preferences, not task state or chat logs.
- Only user-stated or user-confirmed information; never secrets.
- remember creates a new entry or updates one by id; forget writes a tombstone.

PREREQUISITE: call skill_learn("assistant-memory") before using this tool. It is the only source of truth for memory types, parameters and safety rules.`,
      inputSchema: memoryManageSchema,
      readOnly: false,
      allowedInPlanMode: false,
      dangerLevel: 'normal',
      exemptFromLargeResult: true,
      execute: async (args, ctx) => {
        if (!this.isAssistantMainSession(ctx)) {
          throw new Error(
            'memory_manage is only available inside the personal assistant main session',
          );
        }

        const action = String(args.action ?? '').trim();
        try {
          const params = normalizeParams(args.params);
          switch (action) {
            case 'list_entries':
              return formatMemoryList(await this.memory.listEntries());
            case 'search': {
              const input = memorySearchSchema.parse(params);
              return formatMemorySearch(
                input.query,
                await this.memory.search(input.query, input.limit),
              );
            }
            case 'get_entry':
              return formatMemoryEntry(
                await this.memory.getEntry(memoryIdSchema.parse(params).id),
              );
            case 'remember': {
              const result = await this.memory.remember(
                memoryRememberSchema.parse(params),
              );
              return formatRememberResult(result.action, result.entry);
            }
            case 'forget': {
              const input = memoryForgetSchema.parse(params);
              return formatForgetResult(
                await this.memory.forget(input.id, input.reason),
              );
            }
            default:
              throw new ButlerError(
                'INVALID_ARGS',
                `Unknown action "${action}". Use: list_entries, search, get_entry, remember, forget.`,
              );
          }
        } catch (error) {
          if ((error as { name?: string })?.name === 'AbortError') throw error;
          if (error instanceof ButlerError) {
            return `ERROR ${error.code}: ${error.message}`;
          }
          if (error instanceof AssistantMemoryError) {
            return `ERROR ${error.code}: ${error.message}`;
          }
          if (error instanceof z.ZodError) {
            return `ERROR INVALID_ARGS: ${error.issues
              .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
              .join('; ')}`;
          }
          this.logger.error(
            `memory_manage ${action} failed: ${(error as Error)?.message ?? error}`,
          );
          return 'ERROR INTERNAL: Memory management failed unexpectedly; see backend logs.';
        }
      },
    });
  }

  private isAssistantContext(ctx?: PluginContext): boolean {
    const session = ctx?.session;
    return (
      !!session &&
      session.agentId === ASSISTANT_AGENT_ID &&
      (session.sessionType === 'assistant' || session.sessionType === 'sub_agent')
    );
  }

  /** 智能体管理只允许助理主会话使用，子代理不可改角色定义。 */
  private isAssistantMainSession(ctx?: PluginContext): boolean {
    const session = ctx?.session;
    return (
      !!session &&
      session.agentId === ASSISTANT_AGENT_ID &&
      session.sessionType === 'assistant'
    );
  }

  async onUnload() {
    SkillRegistry.getInstance()?.unregisterByProvider(
      `plugin:${ASSISTANT_CAPABILITY_PLUGIN_ID}`,
    );
  }
}
