import type { ApiContext } from "./api-context";
import type { Session, SessionGroup, SessionListResponse, SearchSessionResponse, SidebarSessionsResponse, SidebarProjectSessionsResponse, ProjectGroup, GroupStats, ArchiveSessionGroupResult, ArchiveProjectGroupResult, DeleteProjectGroupResult, CreateSessionRequest, UpdateSessionRequest, SessionPlanItem, GoalStateResponse, SessionCreatedResponse, ContextWindowBudget } from "@/types/session";

/**
 * 目录分组行的接口归一化。
 *
 * `GET /project-groups` 直接返回存储行（`position` / `nameOverridden`），
 * 而侧栏快照用的是视图投影（`sortOrder` / `isOverridden` / `kind`）。这里统一
 * 成前端 `ProjectGroup`，避免同一实体在不同入口拿到两套字段名。
 */
type ProjectGroupApiRow = Partial<ProjectGroup> & {
  position?: number;
  nameOverridden?: boolean;
};

function normalizeProjectGroupRow(row: ProjectGroupApiRow): ProjectGroup {
  return {
    id: String(row.id ?? ""),
    name: String(row.name ?? ""),
    path: row.path ?? null,
    pathKey: row.pathKey ?? null,
    icon: row.icon ?? null,
    sortOrder: row.sortOrder ?? row.position ?? 0,
    isOverridden: row.isOverridden ?? row.nameOverridden ?? false,
    kind: "workspace",
  };
}

export interface SessionApi {
  /** 创建会话；响应可能回带本次写时注册的目录分组（projectGroup） */
  createSession(data: CreateSessionRequest): Promise<SessionCreatedResponse>;
  /** 分支会话：以指定回合（助手消息所在回合）为节点完整复制源会话 */
  branchSession(sessionId: string, data: { turnId: string; title?: string }): Promise<SessionCreatedResponse>;
  /** 辅助对话：从主会话派生继承历史（模型可见、UI 隐藏）的可写子会话 */
  createSideChatSession(sessionId: string): Promise<SessionCreatedResponse>;
  /** 关闭辅助对话：终止运行、清队列/后台作业，保留会话历史 */
  closeSideChatSession(sessionId: string): Promise<{ success: boolean; stopped: boolean }>;
  /** 页面卸载时 best-effort 终止辅助对话（sendBeacon/keepalive，不等待响应） */
  closeSideChatSessionKeepalive(sessionId: string): void;
  deleteSession(sessionId: string, deleteWorkspace?: boolean): Promise<{ success: boolean }>;
  fetchSession(sessionId: string): Promise<Session>;
  /** 计划历史（转录构建：身份 = submit_plan toolCallId，含状态与正文；「计划」面板用） */
  fetchSessionPlans(sessionId: string): Promise<{ plans: SessionPlanItem[] }>;
  fetchSessions(skip?: number, limit?: number, groupId?: string | null, keyword?: string, includeArchived?: boolean, projectGroupId?: string): Promise<SessionListResponse>;
  /** 侧边栏批量加载；groupBy='workspace' 时返回目录分组（含虚拟「通用」桶） */
  fetchSidebarSessions(limit?: number, groupBy?: 'group' | 'workspace'): Promise<SidebarSessionsResponse | SidebarProjectSessionsResponse>;
  /** 目录分组清单（按 position 升序） */
  fetchProjectGroups(): Promise<ProjectGroup[]>;
  /** 手动注册项目目录 */
  createProjectGroup(path: string): Promise<ProjectGroup>;
  /** 置顶会话清单（侧边栏顶部「已置顶」分区；与分组区互斥） */
  fetchPinnedSessions(): Promise<{ items: Session[] }>;
  fetchArchivedSessions(skip?: number, limit?: number, keyword?: string, groupId?: string | null): Promise<SessionListResponse>;
  searchSessions(keyword: string, cursor?: string, limit?: number, includeArchived?: boolean): Promise<SearchSessionResponse>;
  archiveSession(sessionId: string, archived: boolean): Promise<{ success: boolean; session?: Session }>;
  batchArchiveSessions(sessionIds: string[], archived: boolean): Promise<{ success: boolean; skipped: string[] }>;
  updateSession(sessionId: string, data: UpdateSessionRequest): Promise<Session>;
  fetchSessionGroups(): Promise<SessionGroup[]>;
  createSessionGroup(data: { name: string; icon?: string | null }): Promise<SessionGroup>;
  updateSessionGroup(groupId: string, data: { name?: string; icon?: string | null }): Promise<SessionGroup>;
  deleteSessionGroup(groupId: string): Promise<{ success: boolean }>;
  reorderSessionGroups(groupIds: string[]): Promise<{ success: boolean }>;
  /** 手工分组统计（归档确认弹窗用） */
  fetchSessionGroupStats(groupId: string): Promise<GroupStats>;
  /** 归档本分组：归档组内全部对话（流式输出中的跳过，分组保留） */
  archiveSessionGroup(groupId: string): Promise<ArchiveSessionGroupResult>;
  /** 更新目录分组显示名和/或图标（不改磁盘目录） */
  updateProjectGroup(
    groupId: string,
    data: { name?: string; icon?: string | null },
  ): Promise<ProjectGroup>;
  /** 目录分组排序（需完整 id 集合） */
  reorderProjectGroups(groupIds: string[]): Promise<{ success: boolean }>;
  /** 项目统计（删除/归档确认弹窗用） */
  fetchProjectGroupStats(groupId: string): Promise<GroupStats>;
  /** 归档项目：归档其下全部对话（流式输出中的跳过） */
  archiveProjectGroup(groupId: string): Promise<ArchiveProjectGroupResult>;
  /** 删除项目：删除其下全部对话（工作目录与文件保留） */
  deleteProjectGroup(groupId: string): Promise<DeleteProjectGroupResult>;
  generateSessionTitle(sessionId: string): Promise<{ title: string; skipped?: boolean; reason?: string }>;
  























































































































































































































































  /**
   * 手动压缩会话上下文。
   * @param instructions `/compact <instructions>` 的附加指令：只拼进摘要提示词，不落库
   */
  compressSession(
    sessionId: string,
    instructions?: string,
  ): Promise<{ success: boolean; started: boolean }>;
  /** 工具截图裁剪：保留最近 keepTurns 个用户轮，更早轮次的工具图移出后续请求上下文 */
  pruneToolImages(
    sessionId: string,
    keepTurns: number,
  ): Promise<{
    success: boolean;
    keptTurns: number;
    prunedImages: number;
    prunedBytes: number;
  }>;
  fetchSessionSummaries(
    sessionId: string,
    limit?: number,
  ): Promise<{ items: SessionSummaryItem[]; total: number }>;
  /**
   * 上下文窗口预算（与下一回合会话上下文同一口径）。
   * @param maxTokensLimit 尚未落库的滑块新值（0 = 不限）；缺省用会话已存设置
   */
  fetchSessionContextBudget(
    sessionId: string,
    maxTokensLimit?: number,
  ): Promise<ContextWindowBudget>;
  getWorkspacePath(sessionId: string): Promise<{ workspacePath: string }>;
  getSessionTodo(sessionId: string): Promise<{ items: Array<{ content: string; status: string }> }>;
  /** 会话目标全量状态（REST 基线；SSE goal_updated 不补发，重连需重拉） */
  getSessionGoal(sessionId: string): Promise<GoalStateResponse>;
  /** 新建/覆盖目标：expectedRevision 为乐观锁，缺省由后端按当前 revision 处理 */
  setSessionGoal(
    sessionId: string,
    data: {
      objective: string;
      maxRounds?: number;
      tokenBudget?: number | null;
      expectedRevision?: number;
    },
  ): Promise<GoalStateResponse>;
  /** 清除目标（DELETE 带请求体） */
  clearSessionGoal(sessionId: string, expectedRevision?: number): Promise<GoalStateResponse>;
  /** 暂停目标迭代 */
  pauseSessionGoal(
    sessionId: string,
    expectedRevision: number,
    reason?: string,
  ): Promise<GoalStateResponse>;
  /** 恢复目标迭代 */
  resumeSessionGoal(sessionId: string, expectedRevision: number): Promise<GoalStateResponse>;
  /** Work 控制面：全量快照。 */
  getSessionWork(
    sessionId: string,
  ): Promise<{ bootId: string; revision: number; works: UiWorkInfo[] }>;
  killSessionWork(
    sessionId: string,
    target: string,
    reason?: string,
  ): Promise<{ success: boolean; outcome: string; status: string }>;
  getSessionWorkOutput(
    sessionId: string,
    target: string,
    opts?: { offset?: number; maxBytes?: number },
  ): Promise<UiWorkOutput>;
  getWorkflowRuns(sessionId: string): Promise<{ runs: import("@/types/stream/workflow.types").WorkflowRunState[] }>;
}

export type UiJobKind =
  | "shell"
  | "remote-shell"
  | "subagent"
  | "session"
  | "workflow"
  | "scheduler"
  | "transfer";

export type UiJobStatus =
  | "running"
  | "stopping"
  | "completed"
  | "killed"
  | "failed"
  | "lost";

/** 后端 JobProgress 的前端形态（目前只有 transfer 提供） */
export interface UiJobProgress {
  done: number;
  total?: number;
  /** 后端拼好的一句摘要，如 "41% · 17.3MB/s · ETA 00:01:42" */
  note?: string;
}

/** 后端 WorkSnapshot 映射后的前端视图（GET /sessions/:id/work + work_snapshot） */
export interface UiJobInfo {
  id: string;
  kind: UiJobKind;
  label: string;
  sessionId: string;
  status: UiJobStatus;
  detail?: string;
  handle?: string;
  startedAt: number;
  finishedAt?: number;
  exitCode?: number | null;
  logFilePath?: string;
  logSize?: number;
  progress?: UiJobProgress;
  /** Work 控制面字段（新快照携带；旧 jobs 快照缺省） */
  address?: string;
  runId?: string;
  source?: string;
  sourceLabel?: string;
  uiGroup?: "process" | "subagent" | "session" | "plugin";
  recovered?: boolean;
  observed?: boolean;
  readModel?: "byte-log" | "transcript" | "snapshot";
}

/** GET /sessions/:id/work 的 WorkSnapshot */
export interface UiWorkInfo {
  address: string;
  addressKind: "job" | "session";
  runId: string;
  source: string;
  sourceLabel: string;
  uiGroup: "process" | "subagent" | "session" | "plugin";
  readModel: "byte-log" | "transcript" | "snapshot";
  ownerSessionId: string;
  subjectSessionId?: string;
  label: string;
  status: UiJobStatus;
  detail?: string;
  handle?: string;
  startedAt: number;
  finishedAt?: number;
  exitCode?: number | null;
  logFilePath?: string;
  logSize?: number;
  progress?: UiJobProgress;
  observed: boolean;
  recovered: boolean;
}

/** GET /sessions/:id/work/:target/output */
export interface UiWorkOutput {
  /** 组件视图用：等于 address（后端不返回该字段） */
  jobId?: string;
  address: string;
  runId: string;
  text: string;
  offset: number;
  nextOffset: number;
  size: number;
  truncated: boolean;
  logFilePath?: string;
  status: UiJobStatus;
  exitCode: number | null;
  nextCursor?: string | null;
  droppedBytes?: number;
}

/** 压缩历史条目（GET /sessions/:id/summaries，与后端 CompactionHistoryItem 同构） */
export interface SessionSummaryItem {
  /** 摘要括号 = summaryMessageId；纯裁剪 = `prune_<seq>` */
  id: string;
  createdAt: string;
  /** 摘要文本；纯裁剪为 null */
  summaryContent: string | null;
  shadowedCount: number;
  cleaningStrategy: "summarized" | "discarded" | "pruned_only";
  compressionStats: {
    beforeTokenCount?: number;
    afterTokenCount?: number;
  };
}

export const sessionApi: SessionApi = {
  async createSession(this: ApiContext, data: CreateSessionRequest) {
    return await this._request<SessionCreatedResponse>("/sessions", { method: "POST", data });
  },

  async branchSession(this: ApiContext, sessionId: string, data: { turnId: string; title?: string }) {
    return await this._request<SessionCreatedResponse>(`/sessions/${sessionId}/branch`, { method: "POST", data });
  },

  async createSideChatSession(this: ApiContext, sessionId: string) {
    return await this._request<SessionCreatedResponse>(`/sessions/${sessionId}/side-chat`, { method: "POST", data: {} });
  },

  async closeSideChatSession(this: ApiContext, sessionId: string) {
    return await this._request<{ success: boolean; stopped: boolean }>(`/sessions/${sessionId}/side-chat/close`, { method: "POST", data: {} });
  },

  closeSideChatSessionKeepalive(this: ApiContext, sessionId: string) {
    const base = this.baseURL.replace(/\/$/, "");
    const url = `${base}/sessions/${encodeURIComponent(sessionId)}/side-chat/close`;
    try {
      const body = new Blob(["{}"], { type: "application/json" });
      if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
        navigator.sendBeacon(url, body);
        return;
      }
      void fetch(url, {
        method: "POST",
        keepalive: true,
        headers: { "content-type": "application/json" },
        body: "{}",
      });
    } catch {
      // 页面卸载路径：best-effort，失败不阻断
    }
  },

  async deleteSession(this: ApiContext, sessionId: string, deleteWorkspace: boolean = false) {
    const url = deleteWorkspace
      ? `/sessions/${sessionId}?deleteWorkspace=true`
      : `/sessions/${sessionId}`;
    return await this._request(url, { method: "DELETE" });
  },

  async fetchSession(this: ApiContext, sessionId: string) {
    return await this._request(`/sessions/${sessionId}`);
  },

  async fetchSessionPlans(this: ApiContext, sessionId: string) {
    return await this._request<{ plans: SessionPlanItem[] }>(
      `/sessions/${sessionId}/plans`,
    );
  },

  async fetchSessions(this: ApiContext, skip?: number, limit?: number, groupId?: string | null, keyword?: string, includeArchived?: boolean, projectGroupId?: string) {
    const params = new URLSearchParams();
    if (skip !== undefined) params.append("skip", skip.toString());
    if (limit !== undefined) params.append("limit", limit.toString());
    if (groupId !== undefined) params.append("groupId", groupId === null ? "null" : groupId);
    if (keyword) params.append("keyword", keyword);
    if (includeArchived) params.append("includeArchived", "true");
    if (projectGroupId) params.append("projectGroupId", projectGroupId);

    const queryString = params.toString();
    const url = queryString ? `/sessions?${queryString}` : "/sessions";

    return await this._request(url);
  },

  async fetchSidebarSessions(this: ApiContext, limit?: number, groupBy?: 'group' | 'workspace') {
    const params = new URLSearchParams();
    if (limit) params.append("limit", limit.toString());
    if (groupBy && groupBy !== 'group') params.append("groupBy", groupBy);
    const queryString = params.toString();
    const url = queryString ? `/sessions/sidebar?${queryString}` : "/sessions/sidebar";
    return await this._request(url);
  },

  async fetchProjectGroups(this: ApiContext) {
    // 接口返回存储行（position/nameOverridden），归一成 ProjectGroup 投影
    const rows = await this._request<ProjectGroupApiRow[]>("/project-groups");
    return (Array.isArray(rows) ? rows : []).map(normalizeProjectGroupRow);
  },

  async createProjectGroup(this: ApiContext, projectPath: string) {
    const row = await this._request<ProjectGroupApiRow>("/project-groups", {
      method: "POST",
      data: { path: projectPath },
    });
    return normalizeProjectGroupRow(row);
  },

  async fetchPinnedSessions(this: ApiContext) {
    return await this._request<{ items: Session[] }>("/sessions/pinned");
  },

  async fetchArchivedSessions(this: ApiContext, skip?: number, limit?: number, keyword?: string, groupId?: string | null) {
    const params = new URLSearchParams();
    if (skip !== undefined) params.append("skip", skip.toString());
    if (limit !== undefined) params.append("limit", limit.toString());
    if (keyword) params.append("keyword", keyword);
    if (groupId !== undefined) params.append("groupId", groupId === null ? "null" : groupId);

    const queryString = params.toString();
    const url = queryString ? `/sessions/archived?${queryString}` : "/sessions/archived";

    return await this._request(url);
  },

  async searchSessions(this: ApiContext, keyword: string, cursor?: string, limit?: number, includeArchived?: boolean) {
    const params = new URLSearchParams();
    params.append("keyword", keyword);
    if (cursor) params.append("cursor", cursor);
    if (limit) params.append("limit", limit.toString());
    if (includeArchived) params.append("includeArchived", "true");
    return await this._request(`/sessions/search?${params.toString()}`);
  },

  async archiveSession(this: ApiContext, sessionId: string, archived: boolean) {
    return await this._request(`/sessions/${sessionId}/archive`, {
      method: "PUT",
      data: { archived },
    });
  },

  async batchArchiveSessions(this: ApiContext, sessionIds: string[], archived: boolean) {
    return await this._request(`/sessions/batch-archive`, {
      method: "POST",
      data: { sessionIds, archived },
    });
  },

  async updateSession(this: ApiContext, sessionId: string, data: UpdateSessionRequest) {
    return await this._request<Session>(`/sessions/${sessionId}`, {
      method: "PUT",
      data,
    });
  },

  async fetchSessionGroups(this: ApiContext) {
    return await this._request("/session-groups");
  },

  async createSessionGroup(this: ApiContext, data: { name: string; icon?: string | null }) {
    return await this._request("/session-groups", {
      method: "POST",
      data,
    });
  },

  async updateSessionGroup(
    this: ApiContext,
    groupId: string,
    data: { name?: string; icon?: string | null },
  ) {
    return await this._request(`/session-groups/${groupId}`, {
      method: "PUT",
      data,
    });
  },

  async deleteSessionGroup(this: ApiContext, groupId: string) {
    return await this._request(`/session-groups/${groupId}`, {
      method: "DELETE",
    });
  },

  async reorderSessionGroups(this: ApiContext, groupIds: string[]) {
    return await this._request("/session-groups/reorder", {
      method: "POST",
      data: { groupIds },
    });
  },

  async fetchSessionGroupStats(this: ApiContext, groupId: string) {
    return await this._request<GroupStats>(`/session-groups/${groupId}/stats`);
  },

  async archiveSessionGroup(this: ApiContext, groupId: string) {
    return await this._request<ArchiveSessionGroupResult>(
      `/session-groups/${groupId}/archive`,
      { method: "POST" },
    );
  },

  async updateProjectGroup(
    this: ApiContext,
    groupId: string,
    data: { name?: string; icon?: string | null },
  ) {
    const row = await this._request<ProjectGroupApiRow>(`/project-groups/${groupId}`, {
      method: "PUT",
      data,
    });
    return normalizeProjectGroupRow(row);
  },

  async reorderProjectGroups(this: ApiContext, groupIds: string[]) {
    return await this._request("/project-groups/reorder", {
      method: "POST",
      data: { groupIds },
    });
  },

  async fetchProjectGroupStats(this: ApiContext, groupId: string) {
    return await this._request<GroupStats>(
      `/project-groups/${groupId}/stats`,
    );
  },

  async archiveProjectGroup(this: ApiContext, groupId: string) {
    return await this._request<ArchiveProjectGroupResult>(
      `/project-groups/${groupId}/archive`,
      { method: "POST" },
    );
  },

  async deleteProjectGroup(this: ApiContext, groupId: string) {
    return await this._request<DeleteProjectGroupResult>(
      `/project-groups/${groupId}`,
      { method: "DELETE" },
    );
  },

  async generateSessionTitle(this: ApiContext, sessionId: string) {
    return await this._request(`/sessions/${sessionId}/generate-title`, {
      method: "POST",
    });
  },

  async compressSession(
    this: ApiContext,
    sessionId: string,
    instructions?: string,
  ) {
    return await this._request(`/sessions/${sessionId}/compress`, {
      method: "POST",
      data: instructions === undefined ? {} : { instructions },
    });
  },

  async pruneToolImages(this: ApiContext, sessionId: string, keepTurns: number) {
    return await this._request(`/sessions/${sessionId}/prune-tool-images`, {
      method: "POST",
      data: { keepTurns },
    });
  },

  async fetchSessionSummaries(this: ApiContext, sessionId: string, limit?: number) {
    const params = limit ? `?limit=${limit}` : '';
    return await this._request(`/sessions/${sessionId}/summaries${params}`, {
      method: "GET",
    });
  },

  async fetchSessionContextBudget(this: ApiContext, sessionId: string, maxTokensLimit?: number) {
    const params = maxTokensLimit === undefined ? "" : `?maxTokensLimit=${maxTokensLimit}`;
    return await this._request<ContextWindowBudget>(`/sessions/${sessionId}/context-budget${params}`, {
      method: "GET",
    });
  },

  async getWorkspacePath(this: ApiContext, sessionId: string) {
    return await this._request(`/sessions/${sessionId}/workspace-path`);
  },

  async getSessionTodo(this: ApiContext, sessionId: string) {
    return await this._request(`/sessions/${sessionId}/todo`);
  },

  async getSessionGoal(this: ApiContext, sessionId: string) {
    return await this._request<GoalStateResponse>(`/sessions/${sessionId}/goal`);
  },

  async setSessionGoal(
    this: ApiContext,
    sessionId: string,
    data: {
      objective: string;
      maxRounds?: number;
      tokenBudget?: number | null;
      expectedRevision?: number;
    },
  ) {
    return await this._request<GoalStateResponse>(`/sessions/${sessionId}/goal`, {
      method: "PUT",
      data,
    });
  },

  async clearSessionGoal(this: ApiContext, sessionId: string, expectedRevision?: number) {
    return await this._request<GoalStateResponse>(`/sessions/${sessionId}/goal`, {
      method: "DELETE",
      data: expectedRevision === undefined ? {} : { expectedRevision },
    });
  },

  async pauseSessionGoal(
    this: ApiContext,
    sessionId: string,
    expectedRevision: number,
    reason?: string,
  ) {
    return await this._request<GoalStateResponse>(`/sessions/${sessionId}/goal/pause`, {
      method: "POST",
      data: reason === undefined ? { expectedRevision } : { expectedRevision, reason },
    });
  },

  async resumeSessionGoal(this: ApiContext, sessionId: string, expectedRevision: number) {
    return await this._request<GoalStateResponse>(`/sessions/${sessionId}/goal/resume`, {
      method: "POST",
      data: { expectedRevision },
    });
  },

  async getSessionWork(this: ApiContext, sessionId: string) {
    return await this._request(`/sessions/${sessionId}/work`);
  },

  async killSessionWork(
    this: ApiContext,
    sessionId: string,
    target: string,
    reason?: string,
  ) {
    const query = reason ? `?reason=${encodeURIComponent(reason)}` : "";
    return await this._request(
      `/sessions/${sessionId}/work/${encodeURIComponent(target)}/stop${query}`,
      { method: "POST" },
    );
  },

  async getSessionWorkOutput(
    this: ApiContext,
    sessionId: string,
    target: string,
    opts?: { offset?: number; maxBytes?: number },
  ) {
    const params = new URLSearchParams();
    if (opts?.offset !== undefined) params.set("offset", String(opts.offset));
    if (opts?.maxBytes !== undefined) params.set("maxBytes", String(opts.maxBytes));
    const query = params.toString();
    return await this._request(
      `/sessions/${sessionId}/work/${encodeURIComponent(target)}/output${query ? `?${query}` : ""}`,
    );
  },

  async getWorkflowRuns(this: ApiContext, sessionId: string) {
    return await this._request(`/sessions/${sessionId}/workflow/runs`);
  },
};
