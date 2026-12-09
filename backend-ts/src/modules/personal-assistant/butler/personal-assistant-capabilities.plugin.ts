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
  ASSISTANT_CAPABILITY_SKILL_ID,
  ASSISTANT_CAPABILITY_TOOL_NAME,
  ASSISTANT_MCP_CONFIG_SKILL_ID,
} from '../personal-assistant.constants';
import { resolveMcpDir } from '../../mcp-servers/mcp-file.store';
import { SessionInsightsService, ButlerError } from './session-insights.service';
import { SessionOrchestrationService } from './session-orchestration.service';
import {
  ASSISTANT_BUTLER_SKILL,
  ASSISTANT_BUTLER_SKILL_DESCRIPTION,
} from './butler.skill';
import {
  ASSISTANT_MCP_CONFIG_SKILL,
  ASSISTANT_MCP_CONFIG_SKILL_DESCRIPTION,
} from './personal-assistant-mcp-config.skill';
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
 * - 插件内置、core 级默认启用，但 toolkit 只对 guada-personal-assistant 可见；
 * - 单一 eager 工具 + kit skill，完整参数/限制按需 skill_learn，常驻上下文只多一行技能；
 * - 所有 action 只读，输出自控上限，exemptFromLargeResult 避免写 tools_output。
 */
@Injectable()
export class PersonalAssistantCapabilitiesPlugin extends PluginBase {
  private readonly logger = new Logger(PersonalAssistantCapabilitiesPlugin.name);

  manifest = {
    id: ASSISTANT_CAPABILITY_PLUGIN_ID,
    name: '个人助理会话管家',
    description: '个人助理专属的会话能力：查找、审阅、分页读取、任务委派与会话接管。',
    version: '1.2.0',
    category: 'core' as const,
  };

  constructor(
    private readonly insights: SessionInsightsService,
    private readonly orchestration: SessionOrchestrationService,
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
      version: '1.1.0',
      tags: ['assistant', 'session', 'butler', 'delegate', 'takeover'],
    });

    // 独立文档技能：不随会话管家 kit 启停，助理可在技能列表单独关闭。
    api.registerSkill({
      name: ASSISTANT_MCP_CONFIG_SKILL_ID,
      description: ASSISTANT_MCP_CONFIG_SKILL_DESCRIPTION,
      content: ASSISTANT_MCP_CONFIG_SKILL.split('{{MCP_DIR}}').join(
        resolveMcpDir(),
      ),
      version: '1.0.0',
      tags: ['assistant', 'mcp', 'config'],
      visibleTo: [ASSISTANT_AGENT_ID],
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

- delegate_task creates a normal web session, starts the first turn, and returns the target session id (its work address) immediately. Use work_read/work_send/work_stop or read_transcript to follow up.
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
  }

  private isAssistantContext(ctx?: PluginContext): boolean {
    const session = ctx?.session;
    return (
      !!session &&
      session.agentId === ASSISTANT_AGENT_ID &&
      (session.sessionType === 'assistant' || session.sessionType === 'sub_agent')
    );
  }

  async onUnload() {
    SkillRegistry.getInstance()?.unregisterByProvider(
      `plugin:${ASSISTANT_CAPABILITY_PLUGIN_ID}`,
    );
  }
}
