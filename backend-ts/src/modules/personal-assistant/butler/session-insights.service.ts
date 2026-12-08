import { Inject, Injectable, Logger } from '@nestjs/common';
import { SESSION_STORE_TOKEN } from '../../chat/session-store.facade';
import type { SessionStoreFacade } from '../../chat/session-store.facade';
import { SessionService } from '../../chat/session.service';
import { SessionReplayService } from '../../chat/session-replay.service';
import { SessionContentSearchService } from '../../../common/search/session-content-search.service';
import { TokenizerService } from '../../../common/utils/tokenizer.service';
import { AgentFileStore } from '../../agents/agent-file.store';
import type { AgentDefinition } from '../../agents/agent-file.store';
import { createInitialState, foldEvents } from '../../../common/persistence/replayer';
import { serializeSummaryMessages } from '../../chat/compaction/summary-serializer';
import { CorruptSessionLogError } from '../../../common/persistence/errors';
import type { BaseEvent, MessageNode } from '../../../common/persistence/types';
import type {
  SessionQueryFilter,
  SessionRow,
  SessionType,
} from '../../../common/store/ports/types';
import type { Message } from '../../../common/types/conversation.types';
import { getSessionDir } from '../../../common/utils/session-path.util';
import type { ToolHandlerDef } from '../../plugins/types/plugin.types';
import { ASSISTANT_SESSION_ID } from '../personal-assistant.constants';
import {
  BUTLER_FIELD_MAX_CHARS,
  BUTLER_LIST_DEFAULT,
  BUTLER_LIST_ITEMS_MAX,
  BUTLER_LIST_MAX,
  BUTLER_SEARCH_CANDIDATES_DEFAULT,
  BUTLER_SEARCH_CANDIDATES_MAX,
  BUTLER_SEARCH_LIMIT_DEFAULT,
  BUTLER_SEARCH_LIMIT_MAX,
  BUTLER_TITLE_MATCH_LIMIT,
  BUTLER_TOOL_CALLS_KEEP,
  BUTLER_TOOL_CALLS_PER_MESSAGE_MAX,
  BUTLER_TOOL_MESSAGE_MAX_CHARS,
  BUTLER_TOOL_RUN_KEEP,
  BUTLER_TOOL_RUN_MAX_MESSAGES,
  BUTLER_TRANSCRIPT_TOKENS_DEFAULT,
  BUTLER_TRANSCRIPT_TOKENS_MAX,
  BUTLER_TRANSCRIPT_TURNS_DEFAULT,
  BUTLER_TRANSCRIPT_TURNS_MAX,
} from './butler.constants';
import type {
  ButlerInspectParams,
  ButlerInspectResult,
  ButlerListParams,
  ButlerListResult,
  ButlerSearchItem,
  ButlerSearchParams,
  ButlerSearchResult,
  ButlerSessionMeta,
  ButlerSessionSummary,
  ButlerSessionType,
  ButlerSubAgentSummary,
  ButlerTranscriptParams,
  ButlerTranscriptResult,
} from './butler.types';
import {
  buildToolDefinitionIndex,
  summarizeToolArguments,
} from './tool-arg-summary';

/** 管家工具的结构化业务错误（插件层转成 JSON error，不让异常栈进上下文）。 */
export class ButlerError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ButlerError';
  }
}

const ALL_SESSION_TYPES: SessionType[] = [
  'web',
  'bot',
  'sub_agent',
  'side_chat',
  'assistant',
  'team',
];

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function truncate(value: string, max: number = BUTLER_FIELD_MAX_CHARS): string {
  if (value.length <= max) return value;
  return `${value.slice(0, max - 1)}…`;
}

/**
 * 个人助理「会话管家」的只读查询服务。
 *
 * 设计约束（与 butler.skill.ts 的模型可见契约一致）：
 * - 列表/搜索只读 SQLite + 有界内容扫描，不触发 ensureSession/写入；
 * - 审阅/转写只读事件页，折叠后投影为紧凑 digest/文本；
 * - 所有输出有界，超出返回 truncated/游标，不写 tools_output 溢出文件。
 */
@Injectable()
export class SessionInsightsService {
  private readonly logger = new Logger(SessionInsightsService.name);

  constructor(
    @Inject(SESSION_STORE_TOKEN)
    private readonly sessionStore: SessionStoreFacade,
    private readonly sessionService: SessionService,
    private readonly sessionReplay: SessionReplayService,
    private readonly contentSearch: SessionContentSearchService,
    private readonly tokenizer: TokenizerService,
    private readonly agentStore: AgentFileStore,
  ) {}

  // ============ 列表 ============

  async listSessions(params: ButlerListParams): Promise<ButlerListResult> {
    const limit = clamp(params.limit ?? BUTLER_LIST_DEFAULT, 1, BUTLER_LIST_MAX);
    const skip = Math.max(0, Math.trunc(params.offset ?? 0));
    const filter = this.buildFilter({
      ...this.resolveSessionTypes(params.sessionTypes),
      archived: params.includeArchived ? undefined : false,
      keyword: params.keyword?.trim() || undefined,
      ...this.normalizeRange(params.since, params.until),
    });

    const page = await this.sessionStore.queryPaged(filter, 'lastActiveDesc', {
      skip,
      limit,
    });
    return {
      items: page.rows.map((row) => this.toSummary(row)),
      total: page.total,
      skip,
      limit,
      hasMore: skip + page.rows.length < page.total,
    };
  }

  // ============ 搜索 ============

  async searchSessions(params: ButlerSearchParams): Promise<ButlerSearchResult> {
    const query = params.query?.trim() ?? '';
    if (!query) {
      throw new ButlerError('INVALID_ARGS', 'search_sessions requires a non-empty query');
    }
    const scope = params.scope ?? 'both';
    const limit = clamp(
      params.limit ?? BUTLER_SEARCH_LIMIT_DEFAULT,
      1,
      BUTLER_SEARCH_LIMIT_MAX,
    );
    const baseFilter = this.buildFilter({
      ...this.resolveSessionTypes(params.sessionTypes),
      archived: params.includeArchived ? undefined : false,
      ...this.normalizeRange(params.since, params.until),
    });

    const titlePage =
      scope === 'content'
        ? { rows: [] as SessionRow[], total: 0 }
        : await this.sessionStore.queryPaged(
            { ...baseFilter, keyword: query },
            'lastActiveDesc',
            { skip: 0, limit: BUTLER_TITLE_MATCH_LIMIT },
          );

    const candidatePage =
      scope === 'title'
        ? { rows: [] as SessionRow[], total: 0 }
        : await this.sessionStore.queryPaged(baseFilter, 'lastActiveDesc', {
            skip: 0,
            limit: BUTLER_SEARCH_CANDIDATES_DEFAULT,
          });

    let scannedCandidates = 0;
    let contentMatches = new Map<string, string>();
    if (scope !== 'title' && candidatePage.rows.length > 0) {
      const scan = await this.contentSearch.scanBatch(
        query,
        candidatePage.rows.map((row) => row.id),
        0,
        Math.min(candidatePage.rows.length, BUTLER_SEARCH_CANDIDATES_MAX),
      );
      scannedCandidates = scan.scanned;
      contentMatches = scan.matches;
    }

    const byId = new Map<string, ButlerSearchItem>();

    for (const row of titlePage.rows) {
      byId.set(row.id, {
        ...this.toSummary(row),
        matchType: 'title',
      });
    }
    for (const row of candidatePage.rows) {
      const snippet = contentMatches.get(row.id);
      if (!snippet || byId.has(row.id)) continue;
      byId.set(row.id, {
        ...this.toSummary(row),
        matchType: 'content',
        matchSnippet: snippet,
      });
    }

    const items = [...byId.values()]
      .sort((a, b) => {
        if (a.matchType !== b.matchType) return a.matchType === 'title' ? -1 : 1;
        return (b.lastActiveAt ?? '').localeCompare(a.lastActiveAt ?? '');
      })
      .slice(0, limit);

    return {
      query,
      scope,
      items,
      scannedCandidates,
      totalCandidates: candidatePage.total,
      truncated:
        byId.size > items.length ||
        titlePage.total > titlePage.rows.length ||
        candidatePage.total > candidatePage.rows.length,
    };
  }

  // ============ 审阅 ============

  async inspectSession(params: ButlerInspectParams): Promise<ButlerInspectResult> {
    const row = await this.requireReadableSession(params.sessionId);
    const agents = await this.agentMapFor([row]);
    const detail = await this.sessionService.getSessionById(row.id);

    const subAgents: ButlerSubAgentSummary[] = (
      Array.isArray(detail?.subSessions) ? detail.subSessions : []
    )
      .slice(0, BUTLER_LIST_ITEMS_MAX)
      .map((child: any) => ({
        id: String(child.id),
        title: child.title ?? null,
        status: child.isStreaming
          ? ('running' as const)
          : child.closedAt
            ? ('closed' as const)
            : ('completed' as const),
      }));

    return {
      session: {
        ...this.toMeta(row, agents),
        isStreaming: detail?.isStreaming === true,
        subAgents,
      },
      // 原始事件日志目录：需要细节时由模型用文件工具定向查看（grep/tail），
      // 不再在 inspect 里返回容易误导的“最近消息”摘要。
      sessionDir: getSessionDir(row.id),
    };
  }

  // ============ 转写 ============

  async readTranscript(
    params: ButlerTranscriptParams,
  ): Promise<ButlerTranscriptResult> {
    const row = await this.requireReadableSession(params.sessionId);
    const turns = clamp(
      params.turns ?? BUTLER_TRANSCRIPT_TURNS_DEFAULT,
      1,
      BUTLER_TRANSCRIPT_TURNS_MAX,
    );
    const maxTokens = clamp(
      params.maxTokens ?? BUTLER_TRANSCRIPT_TOKENS_DEFAULT,
      1000,
      BUTLER_TRANSCRIPT_TOKENS_MAX,
    );
    const includeTools = params.includeTools !== false;

    let page: Awaited<ReturnType<SessionReplayService['getEventPage']>>;
    try {
      page = await this.sessionReplay.getEventPage(row.id, {
        beforeSeq: params.beforeSeq,
        turns,
      });
    } catch (error) {
      if (error instanceof CorruptSessionLogError) {
        throw new ButlerError(
          'CORRUPT_LOG',
          `Session log is corrupt and cannot be read: ${row.id}`,
        );
      }
      throw error;
    }

    const state = foldEvents(page.events, createInitialState(), {
      applyCompressionPrune: false,
      ignoreCompaction: true,
    });
    const visible = state.messages.filter((m) => this.isVisibleMessage(m));
    const turnMeta = this.collectTurnMeta(page.events);

    const grouped = new Map<string, MessageNode[]>();
    for (const message of visible) {
      const key = message.turnId ?? 'unknown';
      const list = grouped.get(key) ?? [];
      list.push(message);
      grouped.set(key, list);
    }

    const blocks: Array<{ text: string; startSeq: number | null }> = [];
    const toolDefs = buildToolDefinitionIndex();
    for (const [turnId, messages] of grouped) {
      const formatted = this.formatTurnMessages(messages, includeTools, toolDefs);
      if (formatted.length === 0) continue;
      const meta = turnMeta.get(turnId);
      const header = this.turnHeader(turnId, meta);
      blocks.push({
        text: `${header}\n${formatted.join('\n')}`,
        startSeq: meta?.startSeq ?? messages[0]?.seq ?? null,
      });
    }

    let selected = blocks;
    let text = selected.map((b) => b.text).join('\n\n');
    let truncated = page.hasMore;
    let tokens = await this.tokenizer.countTextTokens('default', text, false);

    if (tokens > maxTokens) {
      truncated = true;
      while (selected.length > 1 && tokens > maxTokens) {
        selected = selected.slice(1);
        text = selected.map((b) => b.text).join('\n\n');
        tokens = await this.tokenizer.countTextTokens('default', text, false);
      }
      // 字符估算对中文会严重低估：按实测 token 比例逐步裁剪，直到真正落入预算。
      let guard = 0;
      while (tokens > maxTokens && text.length > 200 && guard < 6) {
        const nextLength = Math.max(
          200,
          Math.floor(text.length * (maxTokens / tokens) * 0.9),
        );
        if (nextLength >= text.length) break;
        text = `${text.slice(0, nextLength - 20)}\n[...truncated...]`;
        tokens = await this.tokenizer.countTextTokens('default', text, false);
        guard += 1;
      }
    }

    const dropped = blocks.length - selected.length;
    const nextBeforeSeq =
      dropped > 0 && selected.length > 0 && selected[0].startSeq !== null
        ? selected[0].startSeq - 1
        : page.nextBeforeSeq;

    return {
      sessionId: row.id,
      title: row.title ?? null,
      text,
      beforeSeq: params.beforeSeq,
      nextBeforeSeq,
      hasMore: page.hasMore || dropped > 0,
      truncated,
      stats: {
        turns: selected.length,
        events: page.events.length,
        chars: text.length,
        tokens,
      },
    };
  }

  // ============ 内部：过滤/投影 ============

  private resolveSessionTypes(types?: ButlerSessionType[]): {
    sessionType?: SessionType;
    excludeSessionTypes?: SessionType[];
  } {
    const requested = Array.from(
      new Set((types?.length ? types : ['web']) as string[]),
    );
    for (const type of requested) {
      if (type !== 'web' && type !== 'bot') {
        throw new ButlerError(
          'INVALID_ARGS',
          `sessionTypes only supports "web" and "bot"; got "${type}"`,
        );
      }
    }
    if (requested.length === 1) {
      return { sessionType: requested[0] as SessionType };
    }
    return {
      excludeSessionTypes: ALL_SESSION_TYPES.filter(
        (type) => !requested.includes(type),
      ),
    };
  }

  private buildFilter(filter: SessionQueryFilter): SessionQueryFilter {
    return filter;
  }

  private normalizeRange(
    since?: string,
    until?: string,
  ): { activeFrom?: string; activeTo?: string } {
    const activeFrom = this.normalizeBoundary(since);
    const activeTo = this.normalizeBoundary(until);
    if (activeFrom && activeTo && activeFrom >= activeTo) {
      throw new ButlerError(
        'INVALID_ARGS',
        'since must be earlier than until (left-closed, right-open range)',
      );
    }
    return { activeFrom, activeTo };
  }

  /** YYYY-MM-DD 归一为本地日 00:00（右开边界语义）；完整 ISO 原样 canonical 化。 */
  private normalizeBoundary(value: string | undefined): string | undefined {
    if (!value || !value.trim()) return undefined;
    const trimmed = value.trim();
    const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
    if (dateOnly) {
      const year = Number(dateOnly[1]);
      const month = Number(dateOnly[2]) - 1;
      const day = Number(dateOnly[3]);
      const date = new Date(year, month, day, 0, 0, 0, 0);
      // 拒绝 2026-02-30 / 2026-13-01 这类会被 Date 静默进位的输入
      if (
        Number.isNaN(date.getTime()) ||
        date.getFullYear() !== year ||
        date.getMonth() !== month ||
        date.getDate() !== day
      ) {
        throw new ButlerError('INVALID_ARGS', `Invalid date: ${value}`);
      }
      return date.toISOString();
    }
    const date = new Date(trimmed);
    if (Number.isNaN(date.getTime())) {
      throw new ButlerError('INVALID_ARGS', `Invalid date: ${value}`);
    }
    return date.toISOString();
  }

  private async requireReadableSession(sessionId: string): Promise<SessionRow> {
    const id = String(sessionId ?? '').trim();
    if (!id) {
      throw new ButlerError('INVALID_ARGS', 'sessionId is required');
    }
    if (id === ASSISTANT_SESSION_ID) {
      throw new ButlerError(
        'SESSION_TYPE_NOT_ALLOWED',
        'The assistant cannot read its own session through this tool.',
      );
    }
    const row = await this.sessionStore.get(id);
    if (!row) {
      throw new ButlerError('SESSION_NOT_FOUND', `Session not found: ${id}`);
    }
    if (row.sessionType === 'assistant') {
      throw new ButlerError(
        'SESSION_TYPE_NOT_ALLOWED',
        'Assistant sessions are not readable through the butler.',
      );
    }
    if (row.sessionType !== 'web' && row.sessionType !== 'bot') {
      throw new ButlerError(
        'SESSION_TYPE_NOT_ALLOWED',
        `Direct reading is only supported for web/bot sessions; inspect the parent session instead (got ${row.sessionType}).`,
      );
    }
    return row;
  }

  private async agentMapFor(
    rows: SessionRow[],
  ): Promise<Map<string, AgentDefinition>> {
    const ids = Array.from(
      new Set(
        rows
          .map((row) => row.agentId)
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      ),
    );
    return this.agentStore.findManyByIds(ids);
  }

  /** 列表/搜索投影：只保留发现会话所需的字段 */
  private toSummary(row: SessionRow): ButlerSessionSummary {
    return {
      id: row.id,
      title: row.title ?? null,
      sessionType: row.sessionType,
      workspacePath: row.workspacePath ?? null,
      groupId: row.groupId ?? null,
      archived: row.archived === true,
      pinned: row.pinned === true,
      createdAt: row.createdAt,
      lastActiveAt: row.lastActiveAt ?? null,
    };
  }

  private toMeta(
    row: SessionRow,
    agents: Map<string, AgentDefinition>,
  ): ButlerSessionMeta {
    const agent = row.agentId ? agents.get(row.agentId) : undefined;
    return {
      ...this.toSummary(row),
      agent: row.agentId
        ? { id: row.agentId, name: agent?.name || row.agentId }
        : null,
      modelId: row.modelId ?? null,
      updatedAt: row.updatedAt,
      parentId: row.parentId ?? null,
    };
  }

  // ============ 内部：事件折叠 ============

  private isVisibleMessage(message: MessageNode): boolean {
    return (
      message.metadata?.hidden !== true &&
      message.source?.kind !== 'plugin'
    );
  }

  private collectTurnMeta(events: BaseEvent[]): Map<
    string,
    {
      startSeq: number;
      time?: number;
      modelName?: string;
      finishReason?: string;
    }
  > {
    const result = new Map<
      string,
      {
        startSeq: number;
        time?: number;
        modelName?: string;
        finishReason?: string;
      }
    >();
    for (const event of events) {
      const data = event.data as Record<string, unknown>;
      if (event.type === 'turn/start' && typeof data.turnId === 'string') {
        result.set(data.turnId, {
          startSeq: event.seq,
          time: event.time,
          ...(typeof data.modelName === 'string'
            ? { modelName: data.modelName }
            : {}),
        });
      } else if (event.type === 'turn/finish' && typeof data.turnId === 'string') {
        const current = result.get(data.turnId) ?? { startSeq: event.seq };
        current.finishReason =
          typeof data.finishReason === 'string' ? data.finishReason : undefined;
        result.set(data.turnId, current);
      }
    }
    return result;
  }

  private turnHeader(
    turnId: string,
    meta?: { time?: number; modelName?: string; finishReason?: string },
  ): string {
    const parts: string[] = [`## Turn ${turnId}`];
    if (meta?.time) parts.push(new Date(meta.time).toISOString());
    if (meta?.modelName) parts.push(`model=${meta.modelName}`);
    if (meta?.finishReason) parts.push(`finish=${meta.finishReason}`);
    return parts.join(' · ');
  }

  /**
   * 连续工具步骤折叠：纯工具调用/工具结果消息连成一段时，只保留头尾，
   * 中间用一条省略标记代替。带文本的 assistant 消息会打断折叠（它是有效节点）。
   */
  private formatTurnMessages(
    messages: MessageNode[],
    includeTools: boolean,
    toolDefs: Map<string, ToolHandlerDef>,
  ): string[] {
    const out: string[] = [];
    let i = 0;
    while (i < messages.length) {
      if (!this.isToolOnlyMessage(messages[i], includeTools)) {
        const text = this.formatMessage(messages[i], includeTools, toolDefs);
        if (text) out.push(text);
        i += 1;
        continue;
      }

      let j = i;
      while (j < messages.length && this.isToolOnlyMessage(messages[j], includeTools)) {
        j += 1;
      }
      const run = messages.slice(i, j);
      if (run.length <= BUTLER_TOOL_RUN_MAX_MESSAGES) {
        for (const message of run) {
          const text = this.formatMessage(message, includeTools, toolDefs);
          if (text) out.push(text);
        }
      } else {
        const head = run.slice(0, BUTLER_TOOL_RUN_KEEP);
        const tail = run.slice(-BUTLER_TOOL_RUN_KEEP);
        const omitted = run.slice(
          BUTLER_TOOL_RUN_KEEP,
          run.length - BUTLER_TOOL_RUN_KEEP,
        );
        for (const message of head) {
          const text = this.formatMessage(message, includeTools, toolDefs);
          if (text) out.push(text);
        }
        let calls = 0;
        let results = 0;
        for (const message of omitted) {
          for (const block of message.content) {
            if (block.type === 'tool-call') calls += 1;
            else if (block.type === 'tool-result') results += 1;
          }
        }
        out.push(
          `[... ${omitted.length} tool steps omitted (${calls} calls, ${results} results) ...]`,
        );
        for (const message of tail) {
          const text = this.formatMessage(message, includeTools, toolDefs);
          if (text) out.push(text);
        }
      }
      i = j;
    }
    return out;
  }

  private isToolOnlyMessage(
    message: MessageNode,
    includeTools: boolean,
  ): boolean {
    if (!includeTools) return false;
    if (message.role === 'tool') return true;
    if (message.role !== 'assistant') return false;
    const hasText = message.content.some(
      (block) =>
        block.type === 'text' &&
        block.origin !== 'system' &&
        block.text.trim().length > 0,
    );
    if (hasText) return false;
    return message.content.some((block) => block.type === 'tool-call');
  }

  private formatMessage(
    message: MessageNode,
    includeTools: boolean,
    toolDefs: Map<string, ToolHandlerDef>,
  ): string {
    if (!includeTools && message.role === 'tool') return '';
    const content = message.content.filter((block) => {
      // 系统注入文案（sandbox/plan mode 提醒等）不属于用户对话内容
      if (block.type === 'text' && block.origin === 'system') return false;
      if (
        !includeTools &&
        (block.type === 'tool-call' || block.type === 'tool-result')
      ) {
        return false;
      }
      return true;
    });
    if (content.length === 0) return '';

    const toolCallCount = content.filter(
      (block) => block.type === 'tool-call',
    ).length;
    const processed: Message['content'] = [];
    let callIndex = 0;
    let omittedPlaced = false;
    for (const block of content) {
      if (block.type !== 'tool-call') {
        processed.push(block);
        continue;
      }
      callIndex += 1;
      const omit =
        toolCallCount > BUTLER_TOOL_CALLS_PER_MESSAGE_MAX &&
        callIndex > BUTLER_TOOL_CALLS_KEEP &&
        callIndex <= toolCallCount - BUTLER_TOOL_CALLS_KEEP;
      if (omit) {
        if (!omittedPlaced) {
          const omittedCount =
            toolCallCount - BUTLER_TOOL_CALLS_KEEP * 2;
          processed.push({
            type: 'text',
            text: `[... ${omittedCount} parallel tool calls omitted ...]`,
          });
          omittedPlaced = true;
        }
        continue;
      }
      processed.push({
        ...block,
        arguments: summarizeToolArguments(
          block.name,
          block.arguments,
          toolDefs,
        ),
      });
    }

    const sanitized = {
      ...message,
      content: processed,
    } as Message;
    const hasToolBlock = processed.some(
      (block) => block.type === 'tool-call' || block.type === 'tool-result',
    );
    const text = serializeSummaryMessages([sanitized]).trim();
    return truncate(
      text,
      hasToolBlock ? BUTLER_TOOL_MESSAGE_MAX_CHARS : BUTLER_FIELD_MAX_CHARS,
    );
  }
}
