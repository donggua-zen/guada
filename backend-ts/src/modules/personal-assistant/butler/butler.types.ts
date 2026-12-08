import type { SessionType } from '../../../common/store/ports/types';

/** 管家本期允许列/搜的会话类型（assistant 自身永远排除，子代理/辅助对话不在本期范围） */
export type ButlerSessionType = 'web' | 'bot';

export interface ButlerListParams {
  limit?: number;
  offset?: number;
  /** 标题子串 */
  keyword?: string;
  /** YYYY-MM-DD（本地日边界）或完整 ISO；lastActiveAt >= since */
  since?: string;
  /** YYYY-MM-DD（本地日边界，右开）或完整 ISO；lastActiveAt < until */
  until?: string;
  includeArchived?: boolean;
  sessionTypes?: ButlerSessionType[];
}

export interface ButlerSearchParams {
  query: string;
  scope?: 'title' | 'content' | 'both';
  since?: string;
  until?: string;
  includeArchived?: boolean;
  sessionTypes?: ButlerSessionType[];
  limit?: number;
}

export interface ButlerInspectParams {
  sessionId: string;
}

export interface ButlerTranscriptParams {
  sessionId: string;
  turns?: number;
  beforeSeq?: number;
  maxTokens?: number;
  includeTools?: boolean;
}

/** 列表/搜索用的轻量投影：不返回 agent/model/parentId，避免发现阶段无关字段占上下文 */
export interface ButlerSessionSummary {
  id: string;
  title: string | null;
  sessionType: SessionType;
  workspacePath: string | null;
  groupId: string | null;
  archived: boolean;
  pinned: boolean;
  createdAt: string;
  lastActiveAt: string | null;
}

/** 审阅用的完整元信息（在轻量投影上补 agent/model/parentId/updatedAt） */
export interface ButlerSessionMeta extends ButlerSessionSummary {
  agent: { id: string; name: string } | null;
  modelId: string | null;
  updatedAt: string;
  parentId: string | null;
}

export interface ButlerListResult {
  items: ButlerSessionSummary[];
  total: number;
  skip: number;
  limit: number;
  hasMore: boolean;
}

export interface ButlerSearchItem extends ButlerSessionSummary {
  matchType: 'title' | 'content';
  matchSnippet?: string;
}

export interface ButlerSearchResult {
  query: string;
  scope: 'title' | 'content' | 'both';
  items: ButlerSearchItem[];
  scannedCandidates: number;
  totalCandidates: number;
  truncated: boolean;
}

export interface ButlerSubAgentSummary {
  id: string;
  title: string | null;
  status: 'running' | 'completed' | 'closed';
}

export interface ButlerInspectResult {
  session: ButlerSessionMeta & {
    isStreaming: boolean;
    subAgents: ButlerSubAgentSummary[];
  };
  /** 会话事件日志所在目录（含 manifest.json / seg-*.jsonl），供按需定向查看原始日志 */
  sessionDir: string;
}

export interface ButlerTranscriptResult {
  sessionId: string;
  title: string | null;
  text: string;
  beforeSeq?: number;
  nextBeforeSeq: number | null;
  hasMore: boolean;
  truncated: boolean;
  stats: {
    turns: number;
    events: number;
    chars: number;
    tokens: number;
  };
}

export type ButlerDeliveryMode = 'queue' | 'inject' | 'interrupt';

export interface ButlerDelegateParams {
  task: string;
  title?: string;
  agentId?: string;
  modelId?: string;
  workspacePath?: string;
}

export interface ButlerDelegateResult {
  sessionId: string;
  title: string;
  agentId: string;
  modelId: string;
  workspacePath: string;
  jobId: string | null;
  status: 'started';
  note?: string;
}

export interface ButlerTakeoverParams {
  sessionId: string;
  message: string;
  delivery?: ButlerDeliveryMode;
  waitMs?: number;
}

export interface ButlerTakeoverResult {
  sessionId: string;
  title: string | null;
  status: 'started' | 'queued' | 'interrupted' | 'completed' | 'timed_out' | 'failed';
  itemId?: string;
  reply?: string;
  note?: string;
}
