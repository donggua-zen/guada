import { BadRequestException, HttpException, HttpStatus, Inject, Injectable, Logger, Optional } from "@nestjs/common";
import * as fs from "fs";
import * as path from "path";
import { randomUUID } from "crypto";
import { getSessionDir } from "../../common/utils/session-path.util";
import { mintOrderedId } from "../../common/utils/id.util";
import { qualifiesForProjectGroup } from "../../common/utils/workspace-key.util";
import type { BaseEvent, EventType } from "../../common/persistence/types";
import { GENERAL_PROJECT_GROUP_ID, toRow } from "./session-meta.store";
import { SESSION_STORE_TOKEN } from "./session-store.facade";
import type { SessionStoreFacade } from "./session-store.facade";
import type { ProjectGroupRow } from "../../common/store/ports/types";
import {
  extractTodoStateFromEvents,
  hasUnfinishedTodos,
  writeTodoStore,
} from "../../common/utils/todo-store.util";
import { AgentFileStore } from "../agents/agent-file.store";
import { ProviderFileStore } from "../llm-core/provider-file.store";
import { toRuntimeProviderConfig } from "../llm-core/utils/provider-runtime.util";
import { assertResolvableModelRef } from "../llm-core/utils/model-reference.util";
import { SettingsStorage } from "../../common/utils/settings-storage.util";
import { LLMService } from "../llm-core/llm.service";
import {
  withStepBracket,
  type StepBracketWriter,
} from "./step-recorder";
import type {
  LLMCompletionResult,
  StreamChunk,
} from "../llm-core/types/llm.types";
import {
  IMessageStore,
  MESSAGE_STORE_TOKEN,
} from "../../common/persistence/message-store.interface";
import { CompactionCoordinatorService } from "./compaction/compaction-coordinator.service";
import { ToolImagePruneService } from "./compaction/tool-image-prune.service";
import { SessionGroupService } from "./session-group.service";
import {
  createPaginatedResponse,
  PaginatedResponse,
  CursorPaginatedResponse,
} from "../../common/types/pagination";
import { SessionContentSearchService } from "../../common/search/session-content-search.service";
import { UrlService } from "../../common/services/url.service";
import { WorkspaceService } from "../../common/services/workspace.service";
import {
  SG_MODELS,
  SK_MOD_TITLE_MODEL,
} from "../../constants/settings.constants";
import { SessionContextFactory } from "./session-context.factory";
import { resolveSessionModel } from "./session-model.resolver";
import { resolveContextWindowBudget } from "./compaction/window-budget";
import { WorkspaceWatcherService } from "../../common/services/workspace-watcher.service";
import { SessionStreamManager } from "./session-stream.manager";
import { WorkRegistryService } from "../work/work-registry.service";
import { OnEvent } from "@nestjs/event-emitter";
import { EventBusService } from "../../common/events/event-bus.service";
import { StreamStatusChangedEvent } from "../../common/events/stream.events";
import { SessionReplayService } from "./session-replay.service";
import { mergePlanModeSettings } from "./plan-mode-settings.util";
import { normalizeSandboxMode } from "../../common/services/sandbox-policy";
import {
  SESSION_TITLE_REQUESTED,
  SESSION_TITLE_SYSTEM_PROMPT,
  buildTitleUserMessage,
  cleanGeneratedTitle,
  pickTitleInput,
  titleMaxTokens,
} from "./session-title.util";
import { resolveThinkingEffort } from "../llm-core";
import { RequestContext } from "../../common/context/request-context";
import { SidebarStateService } from "./sidebar-state.service";

/**
 * 辅助对话继承的事件白名单。
 *
 * 只复制影响模型折叠的事件：回合括号、三类消息、删除/裁剪与压缩摘要。
 * session/init、session/rotate、envelope、step/command/ask/context 等 UI/审计事件
 * 不继承——尤其 envelope 携带父会话的模型/会话标识，复制会污染子会话状态。
 */
const SIDE_CHAT_INHERITED_EVENT_TYPES: ReadonlySet<EventType> = new Set<EventType>([
  "turn/start",
  "turn/resume",
  "turn/finish",
  "user/message",
  "assistant/message",
  "tool/result",
  "turn/delete",
  "message/prune",
  "thinking/prune",
  "tool_image/prune",
  "compaction/summary",
]);

/**
 * 继承历史之后的模型侧边界提醒：每次创建只写一条，前端读路径整体过滤，UI 不可见。
 */
const SIDE_CHAT_BOUNDARY_TEXT = [
  "以下对话历史继承自父会话，仅作为理解上下文的参考。",
  "不要继续父会话中未完成的任务，只回答当前辅助对话中的新问题。",
  "除非用户在本对话中明确要求，否则不要修改工作区文件。",
].join("\n");

@Injectable()
export class SessionService {
  private readonly logger = new Logger(SessionService.name);

  constructor(
    @Inject(SESSION_STORE_TOKEN) private sessionStore: SessionStoreFacade,
    private agentStore: AgentFileStore,
    private modelStore: ProviderFileStore,
    private settingsStorage: SettingsStorage,
    private llmService: LLMService,
    @Inject(MESSAGE_STORE_TOKEN) private contextManager: IMessageStore,
    private urlService: UrlService,
    private workspaceService: WorkspaceService,
    private sessionContextFactory: SessionContextFactory,
    private workspaceWatcherService: WorkspaceWatcherService,
    private streamManager: SessionStreamManager,
    private compactionCoordinator: CompactionCoordinatorService,
    private eventBus: EventBusService,
    private sessionReplayService: SessionReplayService,
    private contentSearch: SessionContentSearchService,
    private sessionGroupService: SessionGroupService,
    // 允许直接 new 的测试/嵌入场景不挂 Registry；生产由 ChatModule imports WorkModule 注入。
    @Optional() private readonly workRegistry?: WorkRegistryService,
    // 工具截图裁剪：纯 JSONL 写入 + 快照重建，无外部依赖；测试可省略。
    @Optional() private readonly toolImagePruneService?: ToolImagePruneService,
    // 侧栏修订号：自动标题目前不发事件，需要通知其它端对账；测试可省略。
    @Optional() private readonly sidebarState?: SidebarStateService,
  ) {}

  /**
   * 会话查询（原 SessionRepository.findAll）：web 会话按分组/关键词/归档过滤，
   * lastActiveAt desc，SQLite 原生分页（COUNT + LIMIT/OFFSET 同事务快照），
   * 并水合 agent 视图。
   */
  private async querySessions(opts: {
    skip?: number;
    limit?: number;
    groupId?: string | null;
    /** 工作目录范围：null = 通用桶（空路径 + 未注册目录），string = 精确，undefined = 不过滤 */
    workspaceKey?: string | null;
    keyword?: string;
    includeArchived?: boolean;
    /** undefined = 不按置顶过滤；false = 排除置顶（分组区）；true = 仅置顶 */
    pinned?: boolean;
  }): Promise<{ items: any[]; total: number }> {
    const {
      skip = 0,
      limit = 20,
    groupId,
    workspaceKey,
    keyword,
    includeArchived = false,
    pinned,
  } = opts;
    const { rows, total } = await this.sessionStore.queryPaged(
      {
        sessionType: "web",
        archived: includeArchived ? undefined : false,
        pinned,
        groupId,
        workspace: toWorkspaceScope(workspaceKey),
        keyword,
      },
      "lastActiveDesc",
      { skip, limit },
    );
    return {
      items: await this.hydrateMany(rows.map((m) => toRow(m))),
      total,
    };
  }

  /**
   * 已归档会话查询（原 SessionRepository.findArchived）。
   */
  private async queryArchivedSessions(opts: {
    skip?: number;
    limit?: number;
    keyword?: string;
    groupId?: string | null;
  }): Promise<{ items: any[]; total: number }> {
    const { skip = 0, limit = 50, keyword, groupId } = opts;
    const { rows, total } = await this.sessionStore.queryPaged(
      {
        sessionType: "web",
        archived: true,
        groupId,
        keyword,
      },
      "updatedDesc",
      { skip, limit },
    );
    return {
      items: await this.hydrateMany(rows.map((m) => toRow(m))),
      total,
    };
  }

  /** 单会话内部读取：保留原始资源标识，供分支/辅助对话继承，响应出口再投影 URL。 */
  private async hydrateSession(id: string): Promise<any | null> {
    const meta = await this.sessionStore.get(id);
    if (!meta) return null;
    const children = await this.sessionStore.childrenOf(id);
    return this.hydrateOne({ ...meta, children });
  }

  private async hydrateOne(session: any): Promise<any> {
    if (!session) return session;
    const agent = session.agentId
      ? ((await this.agentStore.findById(session.agentId)) ?? null)
      : null;
    return this.normalizeSessionSettings({ ...session, agent });
  }

  /**
   * 返回带归一化 sandboxMode 的会话副本。
   *
   * 只改响应，不原地改写 store 缓存对象：历史 Windows 会话里可能仍是
   * read-only，读取时必须与执行侧（JsonlSessionContext）保持同一语义。
   */
  private normalizeSessionSettings<T extends Record<string, any>>(session: T): T {
    const settings = session?.settings;
    if (!settings || typeof settings !== "object") return session;
    if (settings.sandboxMode === undefined) return session;
    const normalized = normalizeSandboxMode(settings.sandboxMode);
    if (normalized === settings.sandboxMode) return session;
    return { ...session, settings: { ...settings, sandboxMode: normalized } };
  }

  /**
   * 仅在展示出口转换头像：复制会话与 agent，不污染 store 缓存或 clone 的写入值。
   * 裸 meta 没有 agent 时保留字段缺省，避免客户端合并响应时清掉已有 agent。
   */
  private toSessionView(session: any): any {
    if (!session) return session;
    return {
      ...session,
      avatarUrl: session.avatarUrl
        ? this.urlService.toResourceAbsoluteUrl(session.avatarUrl)
        : null,
      ...(session.agent
        ? {
            agent: {
              ...session.agent,
              avatarUrl: session.agent.avatarUrl
                ? this.urlService.toResourceAbsoluteUrl(session.agent.avatarUrl)
                : null,
            },
          }
        : {}),
    };
  }

  /** 批量读取只用于展示，统一生成响应视图，不再由各列表重复转换 URL。 */
  private async hydrateMany(sessions: any[]): Promise<any[]> {
    const ids = Array.from(
      new Set(
        sessions
          .map((s) => s.agentId)
          .filter(
            (id): id is string => typeof id === "string" && id.length > 0,
          ),
      ),
    );
    const map = await this.agentStore.findManyByIds(ids);
    return sessions.map((s) =>
      this.toSessionView(
        this.normalizeSessionSettings({
          ...s,
          agent: s.agentId ? (map.get(s.agentId) ?? null) : null,
        }),
      ),
    );
  }

  /**
   * 获取用户会话列表，按最后活跃时间倒序排列
   */
  /**
   * 获取用户会话列表，支持按分组查询
   *
   * 端点是侧边栏「加载更多」专用（GET /sessions），与 sidebar 首屏同口径：
   * 排除置顶项（pinned: false）——否则置顶的旧会话会占用分页槽位，
   * 被前端过滤后表现为"少了一条"。置顶会话由 GET /sessions/pinned 提供。
   * @param groupId 分组ID，null表示未分组，undefined表示全部
   */
  async getSessions(
    skip: number = 0,
    limit: number = 20,
    groupId?: string | null,
    keyword?: string,
    includeArchived: boolean = false,
  ): Promise<PaginatedResponse<any>> {
    const { items, total } = await this.querySessions({
      skip,
      limit,
      groupId,
      keyword,
      includeArchived,
      pinned: false,
    });

    // 头像已由批量视图统一转换，此处只注入流式状态。
    const transformedItems = items.map((item) => ({
      ...item,
      isStreaming: this.streamManager.hasActiveStream(item.id),
    }));
    return createPaginatedResponse(transformedItems, total, { skip, limit });
  }

  /**
   * 侧边栏批量获取：一次请求返回所有分组 + 各分组的前 N 条会话
   * 替代前端 N+2 次串行 HTTP 请求
   *
   * 分组区排除置顶项（pinned: false）——置顶会话由 getPinnedSessions 单独提供，
   * 两者互斥避免同一会话在侧边栏出现两次；total 同步排除，保证分页计数一致。
   */
  async getSidebarSessions(limit: number = 10) {
    const groups = await this.sessionGroupService.getGroups();

    // 所有分组 ID + null（未分组），并行查询
    const groupIds: (string | null)[] = [...groups.map((g) => g.id), null];
    const results = await Promise.all(
      groupIds.map((gid) =>
        this.querySessions({
          skip: 0,
          limit,
          groupId: gid,
          includeArchived: false,
          pinned: false,
        }),
      ),
    );

    const groupSessions = groupIds.map((gid, i) => {
      const { items, total } = results[i];
      return {
        groupId: gid,
        items: items.map((item) => ({
          ...item,
          isStreaming: this.streamManager.hasActiveStream(item.id),
        })),
        total,
        hasMore: items.length < total,
      };
    });

    return { groups, groupSessions };
  }

  /**
   * 侧边栏按工作目录批量获取（目录模式）。
   *
   * 返回 = 已注册的 `project_groups`（按用户 position 排序）+ 虚拟「通用」桶。
   * 「通用」= 空 workspacePath + 未注册目录（含自动生成目录与 public），
   * 由 `workspaceKey: null` 谓词统一表达，无需在 SQL 里做命名匹配。
   */
  async getSidebarSessionsByProject(limit: number = 10) {
    const groups = await this.sessionStore.listProjectGroups();
    const results = await Promise.all([
      ...groups.map((group) =>
        this.querySessions({
          skip: 0,
          limit,
          workspaceKey: group.pathKey,
          includeArchived: false,
          pinned: false,
        }),
      ),
      // 末位是通用桶（未注册目录 + 空路径）
      this.querySessions({
        skip: 0,
        limit,
        workspaceKey: null,
        includeArchived: false,
        pinned: false,
      }),
    ]);
    const general = results[groups.length];

    // 目录分组从会话派生：没有可见会话的目录不渲染，避免侧栏出现一片
    // 「暂无任务」的空分组。分组行与用户改名/排序保留——取消归档或取消
    // 置顶后，该目录自动重新出现在侧栏。
    const visible = groups
      .map((group, index) => ({ group, result: results[index] }))
      .filter(({ result }) => result.total > 0);

    const toBucket = (groupId: string, result: { items: any[]; total: number }) => ({
      groupId,
      items: result.items.map((item) => ({
        ...item,
        isStreaming: this.streamManager.hasActiveStream(item.id),
      })),
      total: result.total,
      hasMore: result.items.length < result.total,
    });

    return {
      groupBy: "workspace",
      groups: visible.map(({ group }) => this.toProjectGroupView(group)),
      // 名称由前端 i18n 提供（后端不做文案）
      generalGroup: { id: GENERAL_PROJECT_GROUP_ID, kind: "general" },
      groupSessions: [
        ...visible.map(({ group, result }) => toBucket(group.id, result)),
        toBucket(GENERAL_PROJECT_GROUP_ID, general),
      ],
    };
  }

  /**
   * 目录模式下按桶分页（侧栏「加载更多」）。
   * - `bucketId = __general__` → 通用桶
   * - 其他 → 分组 id（未知 id 返回空页，不报错）
   */
  async getSessionsByProjectGroup(
    bucketId: string,
    skip: number = 0,
    limit: number = 20,
  ) {
    let workspaceKey: string | null | undefined;
    if (bucketId === GENERAL_PROJECT_GROUP_ID) {
      workspaceKey = null;
    } else {
      const group = await this.sessionStore.findProjectGroup(bucketId);
      workspaceKey = group?.pathKey;
    }
    if (workspaceKey === undefined) {
      return createPaginatedResponse([], 0, { skip, limit });
    }
    const { items, total } = await this.querySessions({
      skip,
      limit,
      workspaceKey,
      includeArchived: false,
      pinned: false,
    });
    return createPaginatedResponse(
      items.map((item) => ({
        ...item,
        isStreaming: this.streamManager.hasActiveStream(item.id),
      })),
      total,
      { skip, limit },
    );
  }

  /**
   * 项目分组统计（仅 web 会话，与侧栏口径一致）。
   * 供删除/归档确认弹窗展示影响范围。
   */
  async getProjectGroupStats(pathKey: string) {
    const count = async (extra: { archived?: boolean; pinned?: boolean }) =>
      (
        await this.sessionStore.queryPaged(
          { workspace: toWorkspaceScope(pathKey), sessionType: "web", ...extra },
          "lastActiveDesc",
          { skip: 0, limit: 0 },
        )
      ).total;

    const total = await count({});
    const active = await count({ archived: false });
    const pinned = await count({ archived: false, pinned: true });
    return { total, active, archived: total - active, pinned };
  }

  /**
   * 归档项目下的全部对话：置顶也归档，已归档跳过，流式输出中的跳过。
   * 返回成功归档的 id，供前端精确清理本地会话缓存。
   */
  async archiveProjectGroupSessions(
    pathKey: string,
  ): Promise<{ archived: number; skipped: number; sessionIds: string[] }> {
    const ids = (
      await this.sessionStore.query(
        { workspace: toWorkspaceScope(pathKey), sessionType: "web", archived: false },
        "createdAsc",
      )
    ).map((meta) => meta.id);
    if (ids.length === 0) {
      return { archived: 0, skipped: 0, sessionIds: [] };
    }

    const result = await this.batchArchiveSessions(ids, true);
    const skipped = new Set(result.skipped);
    const sessionIds = ids.filter((id) => !skipped.has(id));
    return {
      archived: sessionIds.length,
      skipped: skipped.size,
      sessionIds,
    };
  }

  /**
   * 删除项目下的全部对话（含已归档/置顶；子会话级联删除）。
   *
   * 先整体预检流式输出：任一会话或其子会话在跑就直接拒绝，避免"删了一半"。
   * 工作目录与其中的文件不删除（deleteWorkspace=false）。
   */
  async deleteProjectGroupSessions(
    pathKey: string,
  ): Promise<{ deleted: number; sessionIds: string[] }> {
    const metas = await this.sessionStore.query(
      { workspace: toWorkspaceScope(pathKey), sessionType: "web" },
      "createdAsc",
    );

    // 预检：主会话或任一子会话有活跃流 → 整体中止（不做部分删除）
    for (const meta of metas) {
      const activeChild = (
        await this.sessionStore.childrenOf(meta.id)
      ).find((child) => this.streamManager.hasActiveStream(child.id));
      if (this.streamManager.hasActiveStream(meta.id) || activeChild) {
        throw new HttpException(
          {
            error: activeChild
              ? "子代理正在运行中，请先停止后再删除项目"
              : "项目下有会话正在流式输出中，请先停止后再删除项目",
            code: "PROJECT_GROUP_STREAMING",
            activeSessionId: activeChild ? activeChild.id : meta.id,
          },
          HttpStatus.CONFLICT,
        );
      }
    }

    const sessionIds: string[] = [];
    for (const meta of metas) {
      await this.deleteSession(meta.id, false);
      sessionIds.push(meta.id);
    }
    return { deleted: sessionIds.length, sessionIds };
  }

  /**
   * 置顶会话清单（侧边栏顶部「已置顶」分区）。
   *
   * 归集所有「已置顶且未归档」的 web 会话，lastActiveAt desc。
   * 不分页——置顶数量天然有限；与分组区互斥（分组区查询传 pinned: false）。
   */
  async getPinnedSessions() {
    const rows = await this.sessionStore.query(
      { sessionType: "web", archived: false, pinned: true },
      "lastActiveDesc",
    );
    const items = await this.hydrateMany(rows.map((m) => toRow(m)));
    return {
      items: items.map((item) => ({
        ...item,
        isStreaming: this.streamManager.hasActiveStream(item.id),
      })),
    };
  }

  /**
   * 归档/取消归档会话
   * 流式输出中的会话禁止归档
   * 取消归档时同步更新最后活跃时间
   */
  async archiveSession(
    sessionId: string,
    archived: boolean,
  ): Promise<{ success: boolean; session?: any }> {
    const session = await this.hydrateSession(sessionId);
    if (!session) {
      throw new HttpException("会话不存在", HttpStatus.NOT_FOUND);
    }
    // 个人助理是固定入口的常驻会话：归档会让入口指向一个被隐藏的会话
    if (session.sessionType === "assistant") {
      throw new HttpException(
        { error: "个人助理会话不可归档", code: "ASSISTANT_SESSION_PROTECTED" },
        HttpStatus.BAD_REQUEST,
      );
    }

    // 归档时校验：回合进行中禁止归档（回合覆盖"准备阶段"与"流已关闭但仍在
    // 收尾"，只看流会漏判）
    if (
      archived &&
      (this.streamManager.hasActiveStream(sessionId) ||
        this.streamManager.hasActiveTurn(sessionId))
    ) {
      throw new HttpException("会话正在运行中，无法归档", HttpStatus.BAD_REQUEST);
    }

    const updateData: any = { archived };
    if (!archived) {
      updateData.lastActiveAt = new Date();
    }

    const updated = await this.sessionStore.update(sessionId, updateData);
    return { success: true, session: this.toSessionView(updated) };
  }

  /**
   * 批量归档/取消归档会话
   * 流式输出中的会话会被跳过
   */
  async batchArchiveSessions(
    sessionIds: string[],
    archived: boolean,
  ): Promise<{ success: boolean; skipped: string[] }> {
    const skipped: string[] = [];

    for (const id of sessionIds) {
      const session = await this.hydrateSession(id);
      if (!session) {
        skipped.push(id);
        continue;
      }
      if (session.sessionType === "assistant") {
        skipped.push(id);
        continue;
      }

      if (
        archived &&
        (this.streamManager.hasActiveStream(id) ||
          this.streamManager.hasActiveTurn(id))
      ) {
        skipped.push(id);
        continue;
      }

      const updateData: any = { archived };
      if (!archived) {
        updateData.lastActiveAt = new Date();
      }
      await this.sessionStore.update(id, updateData);
    }

    return { success: true, skipped };
  }

  /**
   * 获取用户已归档的会话列表
   */
  async getArchivedSessions(
    skip: number = 0,
    limit: number = 50,
    keyword?: string,
    groupId?: string | null,
  ): Promise<PaginatedResponse<any>> {
    const parsedGroupId = groupId === "null" ? null : groupId;
    const { items, total } = await this.queryArchivedSessions({ skip, limit, keyword, groupId: parsedGroupId });

    const transformedItems = items.map((item) => ({
      ...item,
      isStreaming: false,
    }));
    return createPaginatedResponse(transformedItems, total, { skip, limit });
  }

  /**
   * 根据 ID 获取单个会话详情
   */
  async getSessionById(sessionId: string) {
    const session = await this.hydrateSession(sessionId);
    if (!session) return null;

    const children = (session.children || []).filter(
      // 辅助对话（side_chat）也是子会话，但不属于「子代理」列表：
      // 它有自己的右侧标签与可写面板。只排除 side_chat，保留既有其他子会话类型。
      (child) => child.sessionType !== "side_chat",
    );
    // 子代理面板也需要 agent 名称/头像；批量视图已转换 URL，此处不再重复处理。
    const subSessions = (await this.hydrateMany(children)).map((child) => ({
      ...child,
      isStreaming: this.streamManager.hasActiveStream(child.id),
    }));

    return {
      ...this.toSessionView(session),
      // 兼容既有 children 字段：保留全部成员（含 side_chat），只投影原始行的头像。
      children: (session.children || []).map((child) => this.toSessionView(child)),
      // 顶层必须注入:前端 SSE 重连后的状态校准(useSessionEvents.resyncStreamingSessions)
      // 以"单会话详情是否仍返回 isStreaming"判断回合是否已结束——漏掉会导致切后台回来
      // 后界面永久卡在 running(列表端点均注入,此处保持契约一致)。
      isStreaming: this.streamManager.hasActiveStream(sessionId),
      subSessions,
    };
  }

  /**
   * 获取会话的压缩历史（从 JSONL compaction 事件聚合，替代已移除的 DB 线）
   * @param limit 可选，限制返回条数（最近 N 条）
   * @returns { items, total }
   */
  async getSessionSummaries(sessionId: string, limit?: number) {
    const session = await this.getSessionById(sessionId);
    if (!session) {
      throw new Error("Session not found");
    }

    return this.sessionReplayService.getCompactionHistory(sessionId, limit);
  }

  /**
   * 会话上下文窗口预算（只读，不建会话上下文）。
   *
   * 与下一回合 JsonlSessionContext.initialize 同一模型解析、同一预算公式：
   * 总窗口 = min(模型窗口, 会话上限)，有效窗口 = 总窗口 − 封顶输出预留。
   * 前端在调整 Token 上限 / 切换模型后据此即时换算环形指示器分母，不等后端下一次统计事件。
   *
   * @param maxTokensLimit 尚未落库的滑块新值（0 = 不限）；缺省用会话已存设置
   */
  async getSessionContextWindowBudget(
    sessionId: string,
    maxTokensLimit?: number | null,
  ) {
    const session = await this.hydrateSession(sessionId);
    if (!session) {
      throw new Error("Session not found");
    }

    const model = resolveSessionModel(session, this.modelStore);
    const storedLimit = (
      session.settings as Record<string, any> | undefined
    )?.maxTokensLimit;
    return resolveContextWindowBudget({
      contextWindow: model?.config?.contextWindow,
      maxOutputTokens: model?.config?.maxOutputTokens,
      maxTokensLimit: maxTokensLimit !== undefined ? maxTokensLimit : storedLimit,
    });
  }

  /**
   * 目录分组写时注册（幂等、失败不阻断建会话）。
   *
   * 只有用户显式指定的真实目录才注册；自动生成目录与 `<baseDir>/public` 不注册
   * —— 它们在侧栏目录模式下统一归入「通用」桶（避免自动目录撑爆分组列表）。
   *
   * 返回本次 ensure 出来的分组行（未注册/失败 → null），供创建响应回带：
   * 前端侧栏目录模式的桶归属完全依赖本地缓存的 projectGroups，不把新分组
   * 一起下发，首次使用某目录的会话会先落进「通用」，直到下次刷新才归位。
   */
  private async registerProjectGroupForWorkspace(
    workspacePath: string | null | undefined,
  ): Promise<ProjectGroupRow | null> {
    if (!workspacePath) return null;
    try {
      const baseDir = await this.workspaceService.getEffectiveBaseDir();
      if (!qualifiesForProjectGroup(workspacePath, baseDir)) return null;
      return await this.sessionStore.ensureProjectGroup({
        path: workspacePath,
        prepend: true,
      });
    } catch (err: any) {
      this.logger.warn(
        `Directory group registration failed for ${workspacePath}: ${err?.message ?? err}`,
      );
      return null;
    }
  }

  /**
   * 目录分组行 → 侧栏/创建响应的投影（字段口径唯一）。
   *
   * `sortOrder` 取 position、`isOverridden` 取 nameOverridden，与
   * `getSidebarSessionsByProject` 的分组投影保持一致，避免两端字段漂移。
   */
  private toProjectGroupView(group: ProjectGroupRow) {
    return {
      id: group.id,
      name: group.name,
      path: group.path,
      pathKey: group.pathKey,
      icon: group.icon,
      sortOrder: group.position,
      isOverridden: group.nameOverridden,
      kind: "workspace" as const,
    };
  }

  /**
   * 创建新会话，支持从智能体继承配置
   */
  async createSession(data: any) {
    const { modelId, agentId, title, settings, workspacePath } = data;

    let mainAgentId = agentId;

    if (!mainAgentId) {
      throw new Error("agentId is required");
    }

    // 获取智能体信息
    const agent = await this.agentStore.findById(mainAgentId);
    if (!agent) {
      throw new Error(`Agent with ID ${mainAgentId} not found`);
    }

    // 处理会话设置：过滤非法字段 + 处理 memory 继承
    const filteredSettings = this.filterAndMergeSessionSettings(
      settings,
      agent.settings,
    );

    // 确定使用的模型 ID：优先使用传入的 modelId，其次使用智能体的 modelId。
    // 全局默认对话模型已移除：两者都没有时直接拒绝创建，避免落一个无法对话的会话。
    const finalModelId = modelId || agent.modelId;
    if (!finalModelId) {
      throw new BadRequestException({
        error: "未指定模型：请先为会话或智能体选择模型",
        code: "MODEL_REQUIRED",
      });
    }

    // 验证模型是否存在（isActive 只影响前端展示，不影响实际使用）
    const model = await this.modelStore.findModel(finalModelId);
    if (!model) {
      throw new Error(`模型不存在：${finalModelId}，请检查模型配置`);
    }

    // 确定工作目录路径：客户端未传值时生成新的默认工作目录
    let finalWorkspacePath = workspacePath;
    if (finalWorkspacePath === undefined || finalWorkspacePath === null) {
      finalWorkspacePath = await this.workspaceService.generateWorkspaceDir();
    } else {
      await this.workspaceService.validateCustomWorkspacePath(finalWorkspacePath);
      await this.workspaceService.ensureDirectoryExists(finalWorkspacePath);
    }

    // 继承智能体配置
    // 0 标记首条消息后可自动命名的临时标题。旧会话、导入、分支和定时任务均不主动重命名。
    const extra = data.data && typeof data.data === "object" ? data.data : null;
    const sessionData = {
      agentId: mainAgentId,
      title: title || agent.name,
      avatarUrl: agent.avatarUrl,
      description: agent.description,
      modelId: finalModelId,
      settings: filteredSettings,
      workspacePath: finalWorkspacePath,
      groupId: data.groupId || null,
      // 通用扩展字段（导入来源等）：不索引，原样落 SessionRow.data
      data: data.autoTitle === true ? { ...extra, titleRevision: 0 } : extra,
      sessionType: "web",
    };

    const session: any = await this.sessionStore.create(sessionData);

    // 目录分组：显式目录写时注册（幂等）。失败不影响建会话。
    const projectGroup = await this.registerProjectGroupForWorkspace(
      finalWorkspacePath,
    );

    // 创建即初始化 JSONL 事件存储（eager 创建）：此后所有并发请求 hasSession 恒为 true，
    // 消除懒创建在首屏并行请求下的 TOCTOU 竞态（ensureSession 内部另有串行化兜底）。
    // 失败不阻断建会话：懒创建兜底会在首次访问时自愈补建。
    try {
      await this.contextManager.ensureSession(session.id, { title: sessionData.title });
    } catch (err: any) {
      this.logger.error(
        `Eager session storage init failed for ${session.id}: ${err?.message ?? err}`,
      );
    }

    // 只投影响应 URL，存储中的头像仍保留原始资源标识。
    return {
      ...this.toSessionView(session),
      // 本次顺带注册的目录分组（未注册目录为 null）：前端据此增量补齐侧栏分组，
      // 否则首个使用新目录的会话会先落进「通用」桶。
      projectGroup: projectGroup ? this.toProjectGroupView(projectGroup) : null,
    };
  }

  /**
   * 分支会话：以指定助手消息所在回合为节点，复制源会话（元信息 + 事件前缀）为新会话。
   *
   * 只允许以「已完成回合」（存在 turn/finish）为节点——分支必须是完整的一轮对话，
   * 不能是中间状态。会话仍在流式生成时也可分支：流式中的回合尚未写入 turn/finish，
   * 天然无法通过锚点校验；锚点之前的日志前缀在 finish 落盘后即不可变，在途追加
   * 只产生 seq 更大的事件，不会被复制。复制范围：
   * - meta 业务字段（workspacePath 共用：分支延续同一工作目录上下文）
   * - 事件前缀（seq ≤ 锚点回合 turn/finish；剔除 session/init 与 session/rotate，
   *   两者由新会话自有初始化承担、重放均为 no-op），消息/回合 id 保留原值
   * - 会话目录内附件（refType='session'，url 内嵌源会话 id）：物理文件拷入新会话目录
   *   并改写引用，分支图片不随源会话删除断链
   * - TODO：从事件前缀中最后一个 todo 工具结果的 meta 还原锚点时刻的列表，写入
   *   分支自己的工作目录（TODO 本身不进事件流，见 common/utils/todo-store.util.ts）
   * 子代理子会话与 workflows/ 运行记录均不复制——分支只保留主对话。子代理运行中
   * 同样允许分支（克隆目录的竞态已随克隆一并消失），该取舍由前端分支前弹窗告知。
   * store/workspace/local 形态附件为外部路径引用，按现有共享语义不改写。
   */
  async branchSession(
    sourceSessionId: string,
    options: { turnId: string; title?: string },
  ) {
    const source = await this.hydrateSession(sourceSessionId);
    if (!source) {
      throw new Error("Session not found");
    }
    if (source.sessionType !== "web") {
      throw new HttpException("仅支持对网页会话分支", HttpStatus.BAD_REQUEST);
    }
    // 锚点校验：目标回合必须已完整结束（turn/finish 存在即完整一轮）。
    // 不按会话级活跃流拦截——流式中的回合没有 turn/finish，这里会拒绝；
    // 已完成回合的事件前缀不受在途追加影响，流式中分支是安全的。
    const events = await this.contextManager.getAllEvents(sourceSessionId);
    const anchorFinish = events.find(
      (e) =>
        e.type === "turn/finish" &&
        (e.data as { turnId?: string } | undefined)?.turnId === options.turnId,
    );
    if (!anchorFinish) {
      throw new HttpException(
        "分支锚点不存在或该回合尚未完成（流式中的回合不能分支，仅支持以完整一轮对话为节点分支）",
        HttpStatus.BAD_REQUEST,
      );
    }

    const created: any = await this.sessionStore.create({
      agentId: source.agentId,
      title: options.title || (source.title ? `${source.title} (fork)` : "Fork"),
      avatarUrl: source.avatarUrl,
      description: source.description,
      // 老会话未绑定模型时继承智能体模型；全局默认已移除
      modelId: source.modelId || source.agent?.modelId || null,
      settings: (() => {
        if (!source.settings) return null;
        const copied = JSON.parse(JSON.stringify(source.settings));
        copied.sandboxMode = normalizeSandboxMode(
          copied.sandboxMode ?? "workspace-write",
        );
        return copied;
      })(),
      groupId: source.groupId,
      workspacePath: source.workspacePath,
      sessionType: "web",
    });
    const newSessionId = created.id as string;

    // 分支继承同一工作目录 → 确保对应目录分组已注册（幂等）
    const projectGroup = await this.registerProjectGroupForWorkspace(
      source.workspacePath,
    );

    // 事件前缀：锚点回合（含）之前的全部事件
    const prefix = events.filter(
      (e) =>
        e.seq <= anchorFinish.seq &&
        e.type !== "session/init" &&
        e.type !== "session/rotate",
    );
    // 附件引用改写（就地改传入事件对象，纯计算）；物理拷贝在下方 try 内
    const migrated = this.rewriteSessionFileRefs(
      prefix,
      sourceSessionId,
      newSessionId,
    );

    try {
      // 新会话事件存储初始化（写 session/init seq=0）；失败不阻断（懒创建自愈）
      await this.contextManager.ensureSession(newSessionId, {
        title: created.title,
      });

      // 会话目录内附件：物理文件拷入新会话目录。
      // 走资产端口（只拷资产子目录白名单），不直接 fs.cp 整目录——
      // 那会把事件日志一起复制，而下方 importEvents 已负责重放事件。
      await this.sessionStore.copyAssets(sourceSessionId, newSessionId);

      await this.contextManager.importEvents(newSessionId, migrated);
    } catch (err: any) {
      this.logger.error(
        `Failed to branch session ${sourceSessionId} -> ${newSessionId}: ${err?.message ?? err}`,
      );
      // 回滚半成品分支（meta + JSONL 事件目录一起删，对齐 deleteSession 的级联），
      // 避免残留空分支
      await this.sessionStore.deleteSession(newSessionId).catch(() => {});
      await this.contextManager.clearSessionTurns(newSessionId).catch(() => {});
      throw err;
    }

    // TODO 重建：TODO 不进事件流，只能从锚点前最后一个 todo 工具结果的 meta 还原
    // （无 meta 的存量会话得到 null → 不写；全部完成快照也不写，避免分支出现
    // 已完成待办卡、后续 add 追加到完成列表）。
    // 置于回滚 try 之外：TODO 失败绝不能连带回滚已建好的分支。
    try {
      const todoState = extractTodoStateFromEvents(migrated);
      if (hasUnfinishedTodos(todoState)) {
        const destDir = await this.workspaceService.resolveSessionWorkspaceDir(
          created,
        );
        await writeTodoStore(destDir, newSessionId, todoState);
      }
    } catch (err: any) {
      this.logger.warn(
        `[branch] todo rebuild skipped for ${newSessionId}: ${err?.message ?? err}`,
      );
    }

    this.logger.log(
      `Branched session ${sourceSessionId} (turn=${options.turnId}) -> ${newSessionId}`,
    );

    // 转换 URL 后返回（对齐 createSession 的返回形状）
    return {
      ...this.toSessionView(created),
      projectGroup: projectGroup ? this.toProjectGroupView(projectGroup) : null,
    };
  }


  /**
   * 创建辅助对话（side chat）：以父会话最后一个已完成回合为边界，把父会话历史
   * 复制成子会话的「继承信封」事件（`side_chat/inherit`）。
   *
   * - 模型侧：replayer 递归折叠信封内层事件 → 父历史对模型可见；
   *   末尾追加一条边界提醒（同样包在信封里），只出现一次。
   * - UI 侧：SessionReplayService 读页/增量整体过滤该类型 → 子会话时间线从空白开始。
   * - 父会话流式中的开放回合没有 turn/finish，天然被排除在边界之外；复制的是
   *   事件前缀（append-only）在完成回落后不可变，因此流式中创建是安全的。
   * - 不复制 TODO、goal、队列、后台任务、子代理会话；附件经 copyAssets 物理拷入
   *   子会话目录，引用由 rewriteSessionFileRefs 改写。
   */
  async createSideChatSession(parentSessionId: string) {
    const source = await this.hydrateSession(parentSessionId);
    if (!source) {
      throw new Error("Session not found");
    }
    // 第一版只允许主会话派生辅助对话（不允许辅助对话再开辅助对话）。
    if (source.sessionType !== "web") {
      throw new HttpException(
        "仅支持从主会话创建辅助对话",
        HttpStatus.BAD_REQUEST,
      );
    }
    // 父会话正在删除：不再派生，否则新 child 落在级联枚举之后会变成孤儿。
    if (this.streamManager.isClosing(parentSessionId)) {
      throw new HttpException(
        { error: "父会话正在删除中", code: "SESSION_CLOSING" },
        HttpStatus.CONFLICT,
      );
    }

    const events = await this.contextManager.getAllEvents(parentSessionId);
    // 稳定边界：最后一个已完成回合。父会话正在生成时，开放回合不在复制范围。
    let boundarySeq = -1;
    for (const event of events) {
      if (event.type === "turn/finish" && event.seq > boundarySeq) {
        boundarySeq = event.seq;
      }
    }
    const inherited = events.filter(
      (e) =>
        e.seq <= boundarySeq &&
        SIDE_CHAT_INHERITED_EVENT_TYPES.has(e.type),
    );

    const created: any = await this.sessionStore.create({
      agentId: source.agentId,
      title: `${source.title || "新对话"} · 辅助对话`,
      avatarUrl: source.avatarUrl,
      description: source.description,
      // 老会话未绑定模型时继承智能体模型；全局默认已移除
      modelId: source.modelId || source.agent?.modelId || null,
      settings: (() => {
        if (!source.settings) return null;
        const copied = JSON.parse(JSON.stringify(source.settings));
        copied.sandboxMode = normalizeSandboxMode(
          copied.sandboxMode ?? "workspace-write",
        );
        return copied;
      })(),
      groupId: source.groupId,
      workspacePath: source.workspacePath,
      parentId: parentSessionId,
      sessionType: "side_chat",
    });
    const newSessionId = created.id as string;

    // 附件引用改写（就地改传入事件对象，纯计算）；物理拷贝在下方 try 内
    const migrated = this.rewriteSessionFileRefs(
      inherited,
      parentSessionId,
      newSessionId,
    );
    // 继承历史与边界提醒统一包成信封：模型可见、前端读路径过滤
    const imported: BaseEvent[] = [
      ...migrated.map((event) => ({
        type: "side_chat/inherit" as const,
        seq: event.seq,
        time: event.time,
        data: { event },
      })),
      ...this.buildSideChatBoundaryEvents().map((event) => ({
        type: "side_chat/inherit" as const,
        seq: event.seq,
        time: event.time,
        data: { event },
      })),
    ];

    try {
      await this.contextManager.ensureSession(newSessionId, {
        title: created.title,
      });
      // 会话目录内附件物理拷贝（与分支同口径：只拷资产子目录，不拷事件日志）
      await this.sessionStore.copyAssets(parentSessionId, newSessionId);
      await this.contextManager.importEvents(newSessionId, imported);
    } catch (err: any) {
      this.logger.error(
        `Failed to create side chat ${parentSessionId} -> ${newSessionId}: ${err?.message ?? err}`,
      );
      // 回滚半成品（meta + JSONL 事件目录一起删），避免残留空会话
      await this.sessionStore.deleteSession(newSessionId).catch(() => {});
      await this.contextManager.clearSessionTurns(newSessionId).catch(() => {});
      throw err;
    }

    // 与分支一致：同一工作目录的分组已存在，ensure 幂等
    const projectGroup = await this.registerProjectGroupForWorkspace(
      source.workspacePath,
    );

    this.logger.log(
      `Created side chat ${parentSessionId} -> ${newSessionId} (inherited ${inherited.length} events)`,
    );

    return {
      ...this.toSessionView(created),
      projectGroup: projectGroup ? this.toProjectGroupView(projectGroup) : null,
    };
  }

  /**
   * 继承历史之后的模型侧边界提醒事件（turn 括号 + 隐藏 user message）。
   * 由调用方统一包进 `side_chat/inherit`，因此前端不会看到这个回合。
   */
  private buildSideChatBoundaryEvents(): BaseEvent[] {
    const turnId = `side-chat-boundary-${randomUUID()}`;
    // 消息 id 用消息域有序 id：压缩遮蔽区间按字典序比较，边界提醒也可能成为
    // shadowedEndId；继承的父消息同样是 m_<ULID>，时间序可直接比较。
    const messageId = mintOrderedId("m");
    const now = Date.now();
    return [
      { type: "turn/start", seq: 0, time: now, data: { turnId } },
      {
        type: "user/message",
        seq: 0,
        time: now,
        data: {
          messageId,
          blocks: [
            { type: "text", text: SIDE_CHAT_BOUNDARY_TEXT, origin: "system" },
          ],
          kind: "model",
          source: { kind: "plugin", plugin: "side_chat" },
          metadata: { hidden: true, sideChatBoundary: true },
        },
      },
      {
        type: "turn/finish",
        seq: 0,
        time: now,
        data: { turnId, finishReason: "stop", totalDurationMs: 0 },
      },
    ];
  }


  /**
   * 改写事件前缀中的会话内附件引用（refType='session'，url 内嵌 sessionId）：
   * sessions/<srcId>/... → sessions/<newId>/...（url 与 previewUrl 同步改写）。
   * 覆盖：user/message.blocks、assistant/message.content 的 attachment，
   * tool-result 块的 images，以及 tool/result 事件顶层的 images（工具图片归属字段）。
   * 就地修改传入事件（调用方持有的是 getAllEvents 新解析出的对象，无共享引用）。
   */
  private rewriteSessionFileRefs(
    events: BaseEvent[],
    sourceSessionId: string,
    targetSessionId: string,
  ): BaseEvent[] {
    const srcSegment = `sessions/${sourceSessionId}/`;
    const dstSegment = `sessions/${targetSessionId}/`;
    const rewriteUrl = (url: string) =>
      url.includes(srcSegment) ? url.split(srcSegment).join(dstSegment) : url;

    for (const event of events) {
      // 附件内嵌位置：user/message 的 blocks、assistant/message 的 content 块数组、
      // tool/result 顶层 images（工具图片不拆分落库，引用挂在工具结果上）
      const data = event.data as {
        blocks?: any[];
        content?: any[];
        images?: any[];
        files?: any[];
      };
      const blocks =
        event.type === "user/message"
          ? data?.blocks
          : event.type === "assistant/message"
            ? data?.content
            : undefined;
      const refs: any[] = [];
      if (Array.isArray(blocks)) {
        for (const block of blocks) {
          if (block?.attachment) refs.push(block.attachment);
          // tool-result 块内嵌媒体（兼容形态）
          if (Array.isArray(block?.images)) refs.push(...block.images);
          if (Array.isArray(block?.files)) refs.push(...block.files);
        }
      }
      if (event.type === "tool/result") {
        if (Array.isArray(data?.images)) refs.push(...data.images);
        if (Array.isArray(data?.files)) refs.push(...data.files);
      }
      for (const ref of refs) {
        if (ref?.refType !== "session") continue;
        if (typeof ref.url === "string") ref.url = rewriteUrl(ref.url);
        if (typeof ref.previewUrl === "string") {
          ref.previewUrl = rewriteUrl(ref.previewUrl);
        }
      }
    }
    return events;
  }

  /**
   * 过滤并合并会话设置：防止非法字段 + 处理 memory 继承
   *
   * @param sessionSettings 客户端传递的会话设置
   * @param agentSettings 智能体的默认设置
   * @returns 过滤后的安全设置
   */
  private filterAndMergeSessionSettings(
    sessionSettings: any,
    agentSettings: any,
  ) {
    if (!sessionSettings) {
      sessionSettings = {};
    }

    const filteredSettings = { ...sessionSettings };

    // 安全档位：Windows 不再提供 read-only，入口即归一化，避免历史/旧客户端
    // 把已取消的档位写进新会话。
    if (filteredSettings.sandboxMode !== undefined) {
      filteredSettings.sandboxMode = normalizeSandboxMode(
        filteredSettings.sandboxMode,
      );
    }

    // memory 配置始终从智能体继承，会话不再支持自定义 memory 覆盖
    filteredSettings.memory = agentSettings?.memory || null;
    // 移除 memoryEnabled 字段，不再使用
    delete filteredSettings.memoryEnabled;

    return filteredSettings;
  }

  /**
   * 更新会话配置
   * @param data UpdateSessionDto，仅允许更新白名单字段
   */
  async updateSession(sessionId: string, data: any) {
    const session = await this.hydrateSession(sessionId);
    if (!session) {
      throw new Error("Session not found");
    }

    // 只允许更新特定字段（工作目录路径不允许通过此接口更新）
    const allowedFields = ["modelId", "settings", "title", "groupId", "agentId", "pinned"];
    const updateData: any = {};

    for (const key of allowedFields) {
      if (data[key] !== undefined) {
        updateData[key] = data[key];
      }
    }

    // 个人助理是固定智能体/标题/分组的常驻会话：模型与安全设置可调，
    // 但身份字段不允许被普通会话更新接口改写。
    if (session.sessionType === "assistant") {
      delete updateData.title;
      delete updateData.groupId;
      delete updateData.pinned;
      if (updateData.agentId !== undefined) {
        delete updateData.agentId;
      }
    }

    // 模型引用写入边界校验：拒绝解析不到的 id（权威来源是 providers/*.yaml）
    if (updateData.modelId !== undefined) {
      assertResolvableModelRef(this.modelStore, updateData.modelId, 'modelId');
    }

    // 计划模式：合并 settings 并维护 epoch（false -> true 生成新周期）
    let planTransition: { from: boolean; to: boolean } | null = null;
    if (updateData.settings !== undefined) {
      const merged = mergePlanModeSettings(session.settings, updateData.settings);
      const nextSettings: Record<string, any> = { ...merged.settings };
      // 安全档位：即使本次只改其它字段，也把历史 read-only 收敛为当前平台支持的档位；
      // 未传时沿用会话现值，避免部分更新丢字段。
      const currentSettings =
        (session.settings as Record<string, any> | undefined) ?? {};
      nextSettings.sandboxMode = normalizeSandboxMode(
        nextSettings.sandboxMode ??
          currentSettings.sandboxMode ??
          "workspace-write",
      );
      updateData.settings = nextSettings;
      planTransition = merged.transition;
    }

    const updatedSession = await this.sessionStore.update(sessionId, updateData);

    // 用户开关的审计事件：模型退出由 submit_plan 自己写（source='tool'）
    if (planTransition) {
      try {
        await this.contextManager.appendSessionModeChanged(sessionId, {
          planEnabled: planTransition.to,
          previousPlanEnabled: planTransition.from,
          sandboxMode: (updateData.settings?.sandboxMode ??
            (session.settings as Record<string, any>)?.sandboxMode ??
            'workspace-write') as any,
          source: 'user',
        });
      } catch (error: any) {
        this.logger.warn(
          `Failed to append session mode change for ${sessionId}: ${error?.message}`,
        );
      }
    }

    // 返回与 GET /sessions/:id 同形的完整会话：PUT 响应会被客户端直接写回
    // store 作为权威快照，裸 meta 缺少 agent/subSessions，会丢展示字段。
    return (await this.getSessionById(sessionId)) ?? this.toSessionView(updatedSession);
  }

  /**
   * 删除会话及其关联的消息
   * @param sessionId 会话 ID
   * @param deleteWorkspace 是否同时删除工作目录（默认 false）
   */
  async deleteSession(sessionId: string, deleteWorkspace: boolean = false) {
    const session = await this.hydrateSession(sessionId);
    if (!session) {
      throw new Error("Session not found");
    }
    // 固定入口的常驻会话：删除后助理入口会失效，且通道绑定仍指向该 id
    if (session.sessionType === "assistant") {
      throw new HttpException(
        { error: "个人助理会话不可删除", code: "ASSISTANT_SESSION_PROTECTED" },
        HttpStatus.BAD_REQUEST,
      );
    }

    // 级联范围：主会话 + 全部子会话（子代理、辅助对话等）。
    const children = await this.sessionStore.childrenOf(sessionId);
    const scope = [sessionId, ...children.map((child) => child.id)];

    // 先封闭启动入口，再检查运行态。顺序反过来的话，"检查通过 → 启动回合 →
    // 删除"之间仍有窗口：startStream 的准备阶段（getSessionById /
    // createFromSession）还没有 ActiveStream，护栏会把它当空闲放行。
    for (const id of scope) this.streamManager.markClosing(id);

    let removed = false;
    try {
      // 运行中禁止删除：流与回合都要看。回合覆盖"准备阶段"和"流已关闭但仍在
      // 收尾（队列/事件）"两段，只看流会漏判，引擎会继续往已删目录写 JSONL。
      const busyChild = children.find(
        (c) =>
          this.streamManager.hasActiveStream(c.id) ||
          this.streamManager.hasActiveTurn(c.id),
      );
      const mainBusy =
        this.streamManager.hasActiveStream(sessionId) ||
        this.streamManager.hasActiveTurn(sessionId);
      if (mainBusy || busyChild) {
        throw new HttpException(
          {
            error: busyChild
              ? "子会话正在运行中，请先停止后再删除会话"
              : "会话正在运行中（回合尚未结束），无法删除",
            code: "SESSION_STREAMING",
            activeSessionId: busyChild ? busyChild.id : sessionId,
          },
          HttpStatus.CONFLICT,
        );
      }

      // 子会话（子代理 / workflow 成员，含已结束的）随主会话一并删除：
      // 子会话通过 parentId 关联；只删主会话会让它们变成孤儿，因此一并清理。
      // 先取消并清理父/子会话的后台作业，避免删除后 job 仍尝试投递到不存在的会话。
      if (this.workRegistry) {
        try {
          await Promise.all(
            scope.map((id) => this.workRegistry!.disposeSession(id)),
          );
        } catch (err: any) {
          this.logger.warn(
            `清理会话后台作业失败 (${sessionId}): ${err?.message ?? err}`,
          );
        }
      }

      await this.sessionStore.deleteChildrenOf(sessionId);

      // 级联删除消息（deleteSession 同时清理 JSONL 事件目录）
      await this.sessionStore.deleteSession(sessionId);
      // 会话行已删：视为删除成功，封闭标记保留到 TTL 到期（挡迟到启动）。
      removed = true;

      // 同步删除 JSONL 事件存储目录（含子会话），避免遗留孤儿目录。
      // 失败不影响会话删除本身：DB 行已删，目录可稍后手工清理。
      try {
        await this.contextManager.clearSessionTurns(sessionId);
        for (const child of children) {
          await this.contextManager.clearSessionTurns(child.id);
        }
      } catch (err: any) {
        this.logger.error(
          `Failed to delete session storage for ${sessionId}: ${err?.message ?? err}`,
        );
      }

      // 数据库删除成功后再停止监听并关闭对应 SSE
      this.workspaceWatcherService.stopWatchingSession(sessionId);

      // 根据参数决定是否删除工作目录
      if (deleteWorkspace) {
        // 用户勾选了删除工作目录，同步删除默认工作目录
        try {
          await this.workspaceService.cleanupDefaultWorkspace(sessionId);
          this.logger.log(`Default workspace deleted for session ${sessionId}`);
        } catch (err: any) {
          this.logger.error(
            `Failed to delete default workspace for session ${sessionId}: ${err.message}`,
          );
          // 不抛出错误，避免影响会话删除
        }
      } else {
        // 用户未勾选，保留工作目录，不做任何操作
        this.logger.log(`Workspace preserved for session ${sessionId}`);
      }
    } finally {
      // 失败：解除封闭（会话仍在，应可继续使用）；成功：保留到 TTL 到期，
      // 挡住删除后迟到的 preloadedSession 启动把已删会话写回来。
      if (!removed) {
        for (const id of scope) this.streamManager.unmarkClosing(id);
      }
    }
  }

  /** 用户消息已落库才启动；独立于发送请求和前端连接，切换会话不取消。 */
  @OnEvent(SESSION_TITLE_REQUESTED)
  onTitleRequested({ sessionId, input }: { sessionId: string; input: string }) {
    return RequestContext.run({ sessionId, requestId: randomUUID() }, () =>
      this.generateTitle(sessionId, input),
    );
  }

  /** 兼容旧客户端的 generate-title 请求；同一会话同一时刻最多发起一次模型调用。 */
  private readonly generatingTitles = new Set<string>();

  async generateTitle(sessionId: string, firstInput?: string) {
    if (this.generatingTitles.has(sessionId)) {
      return { title: "", skipped: true, reason: "already_generating" };
    }
    this.generatingTitles.add(sessionId);
    let session: any = null;
    try {
      // 验证会话归属权
      session = await this.getSessionById(sessionId);
      if (!session) {
        throw new Error("Session not found");
      }

      // 子代理会话与 Bot 会话的标题由系统维护：
      // - sub_agent 用固定标识；
      // - bot 的标题承载外部用户/群标识，自动改写会让会话列表失去稳定身份；
      // - side_chat 标题固定为「父标题 · 辅助对话」，多开由右侧标签序号区分。
      if (
        session.sessionType === "sub_agent" ||
        session.sessionType === "bot" ||
        session.sessionType === "side_chat" ||
        session.sessionType === "assistant"
      ) {
        return {
          title: session.title,
          skipped: true,
          reason: `session_type_${session.sessionType}`,
        };
      }

      // 拒绝已被手动或自动定名的会话；只有本轮显式标记过的占位标题才由后台主动命名。
      const revision = session.data?.titleRevision;
      if ((revision ?? 0) !== 0 || (firstInput !== undefined && revision !== 0)) {
        return { title: session.title, skipped: true, reason: "title_already_set" };
      }

      // 解析模型：标题模型优先；失效/未配置时回退会话模型 → 智能体模型。
      const resolved = await this.resolveAuxiliaryModel(sessionId, {
        fallbackWhenTitleModelUnresolved: true,
        session,
      });
      if ("reason" in resolved) {
        this.logger.warn(
          `No model available for title generation of session ${sessionId}: ${resolved.reason}`,
        );
        return {
          title: session.title,
          skipped: true,
          reason: resolved.reason,
        };
      }
      const { model, source: modelSource } = resolved;

      // 自动触发直接使用本次已入库的首条真实正文；只有兼容旧版的 HTTP 请求需要重读历史。
      const titleInput = firstInput ?? pickTitleInput(
        await this.contextManager.loadContext({ sessionId }),
      );
      if (!titleInput) {
        this.logger.warn(
          `Session ${sessionId} has no valid user input for title generation`,
        );
        return {
          title: session.title,
          skipped: true,
          reason: "no_valid_messages",
        };
      }

      const titleMessages = [buildTitleUserMessage(titleInput)];
      const maxTokens = titleMaxTokens(model.config);
      const titleStepWriter: StepBracketWriter = {
        sessionId,
        appendStepStart: (data) => this.contextManager.appendStepStart(sessionId, data),
        appendStepEnd: (data) => this.contextManager.appendStepEnd(sessionId, data),
      };
      const timeoutSignal = AbortSignal.timeout(60_000);
      const requestSignal = RequestContext.abortSignal();
      const abortSignal = requestSignal
        ? AbortSignal.any([timeoutSignal, requestSignal])
        : timeoutSignal;
      const response = await withStepBracket(
        titleStepWriter,
        {
          turnId: null,
          step: 1,
          source: "session_title",
          model: model.modelName,
          provider: model.provider?.id,
          requestId: randomUUID(),
          fullInput: titleMessages,
        },
        async () => {
          const r = (await this.llmService.completions({
            model: model.modelName,
            messages: titleMessages,
            system: SESSION_TITLE_SYSTEM_PROMPT,
            temperature: 0.3, // 较低的温度使输出更稳定
            // min(5000, 模型 maxOutputTokens)。思考模型的思维链
            // 也计入 completion_tokens，固定 50 token 会在正文前被吃光。
            maxTokens,
            // 取模型最低可用档（无 off 档的强制思考模型会被 clamp 成最低非 off 档）
            thinkingEffort: resolveThinkingEffort(model, "none"),
            stream: false,
            providerConfig: toRuntimeProviderConfig(model.provider),
            purpose: "session_title",
            usageContext: { sessionId },
            abortSignal,
          })) as LLMCompletionResult;
          return {
            value: r,
            end: {
              ...(r.usage === undefined ? {} : { usage: r.usage }),
              ...(r.finishReason === undefined ? {} : { finishReason: r.finishReason }),
            },
          };
        },
      );

      this.logger.log(
        `Title generation response for session ${sessionId}:`,
        JSON.stringify(response),
      );

      // 输出清洗：JSON / fenced JSON / 首行兜底，去思考痕迹、引号与末尾标点。
      const newTitle = cleanGeneratedTitle(response.content);
      if (!newTitle) {
        const completionTokens = response.usage?.completionTokens;
        const truncated =
          response.finishReason === "length" ||
          (typeof completionTokens === "number" && completionTokens >= maxTokens);
        const reason = truncated ? "output_truncated" : "generation_failed";
        this.logger.warn(
          `Failed to generate title for session ${sessionId} ` +
            `(model=${model.modelName}, reason=${reason}, finishReason=${response.finishReason ?? "unknown"}, ` +
            `completionTokens=${completionTokens ?? "unknown"}, contentChars=${response.content?.length ?? 0})`,
        );
        return {
          title: session.title,
          skipped: true,
          reason,
        };
      }

      // 模型执行期间可能已手动改名。最终由存储层原子决定是否仍可覆盖占位标题。
      const applied = await this.sessionStore.applyGeneratedTitle(sessionId, session.title, newTitle);
      if (!applied) {
        const latest = await this.sessionStore.get(sessionId);
        return { title: latest?.title ?? "", skipped: true, reason: "title_changed" };
      }
      // 自动标题没有 session.updated 事件：通知所有端重拉侧栏，不产生未读提示。
      this.sidebarState?.touch("session-auto-title");

      this.logger.log(
        `Successfully generated title '${newTitle}' for session ${sessionId}`,
      );

      return {
        title: newTitle,
        skipped: false,
        old_title: session.title,
        modelSource,
      };
    } catch (error: any) {
      this.logger.error(
        `Error generating title for session ${sessionId}: ${error.message}`,
        error.stack,
      );
      return {
        title: session?.title || "",
        skipped: true,
        reason: "error",
        error: error.message,
      };
    } finally {
      this.generatingTitles.delete(sessionId);
    }
  }

  /**
   * 解析辅助生成任务（自动标题 / 提交信息）所用模型。
   *
   * 标题总结模型优先；未配置或解析不到时按 fallbackWhenTitleModelUnresolved
   * 决定是否回退当前对话模型（会话自选 modelId → 智能体 modelId）。
   * 提交信息保持 fail-loud：显式配置了标题模型但解析不到 → model_not_found。
   */
  private async resolveAuxiliaryModel(
    sessionId: string,
    opts: {
      fallbackWhenTitleModelUnresolved?: boolean;
      session?: any;
    } = {},
  ): Promise<{ model: any; source: "title" | "chat" } | { reason: string }> {
    const titleModelId = await this.settingsStorage.getSettingValue(
      SG_MODELS,
      SK_MOD_TITLE_MODEL,
    );
    if (titleModelId) {
      const model = this.modelStore.findModel(titleModelId);
      if (model) return { model, source: "title" };
      if (!opts.fallbackWhenTitleModelUnresolved) {
        return { reason: "model_not_found" };
      }
      this.logger.warn(
        `Title summary model ${titleModelId} not found, falling back to session model`,
      );
    }

    // 会话自选模型即用户当前对话所用模型；老会话未绑定时回退智能体模型。
    const session = opts.session ?? (await this.getSessionById(sessionId));
    const sessionModelId = session?.modelId as string | undefined;
    if (sessionModelId) {
      const model = this.modelStore.findModel(sessionModelId);
      return model ? { model, source: "chat" } : { reason: "model_not_found" };
    }

    const agentModelId = session?.agent?.modelId as string | undefined;
    if (agentModelId) {
      const model = this.modelStore.findModel(agentModelId);
      return model ? { model, source: "chat" } : { reason: "model_not_found" };
    }

    return { reason: "no_model_configured" };
  }

  /** @deprecated 保留别名，内部统一走 resolveAuxiliaryModel */
  private async resolveCommitMessageModel(
    sessionId: string,
  ): Promise<{ model: any; source: "title" | "chat" } | { reason: string }> {
    return this.resolveAuxiliaryModel(sessionId, {
      fallbackWhenTitleModelUnresolved: false,
    });
  }

  /**
   * 根据 git diff 流式生成提交信息（SSE）
   * 模型选择：优先标题总结模型（SK_MOD_TITLE_MODEL），无则回退当前对话模型
   * （会话自选 modelId → 智能体 modelId）
   * 事件序列：{ type: "text", content } 增量 / { type: "done", message, modelId, modelName, modelSource } /
   *          { type: "skipped", reason }
   * @param sessionId 会话 ID（用于解析当前对话模型）
   * @param diffText git diff 文本
   * @param constraintText 项目提交约束（.guada/git/commit_constraint.md 内容，可为空）
   * @param abortSignal 取消信号
   */
  async *generateCommitMessageStream(
    sessionId: string,
    diffText: string,
    constraintText?: string,
    abortSignal?: AbortSignal,
  ): AsyncGenerator<
    { type: string; content?: string; message?: string; modelId?: string; modelName?: string; modelSource?: string; reason?: string; error?: string },
    void,
    unknown
  > {
    try {
      if (!diffText?.trim()) {
        yield { type: "skipped", reason: "empty_diff" };
        return;
      }

      // 1. 模型选择：标题总结模型优先，无则回退当前对话模型
      const resolved = await this.resolveCommitMessageModel(sessionId);
      if ("reason" in resolved) {
        yield { type: "skipped", reason: resolved.reason };
        return;
      }
      const { model, source: modelSource } = resolved;

      // 2. 构建提示词：引导输出项目提交风格（Conventional Commits + 中文标题 + 要点正文）
      const constraintSection =
        constraintText?.trim()
          ? `\n项目提交规范（必须严格遵守）：\n${constraintText.trim()}\n`
          : "";
      const prompt = `你是一名资深工程师，请根据以下 git diff 生成一条规范的提交信息。

提交信息格式要求：
1. 第一行为标题：type(scope): 中文描述（type 取 feat/fix/refactor/chore/docs/style/perf/test；scope 可选，如组件/模块名）
2. 若改动有多个要点，标题下空一行，用编号列表（1. 2. 3.）补充 2-5 条要点
3. 直接返回提交信息本体，不要任何解释、引号或代码块包裹
${constraintSection}
git diff：
${diffText}

生成的提交信息：`;

      // 3. 流式调用 LLM（禁用思考）
      const stream = (await this.llmService.completions({
        model: model.modelName,
        messages: [
          {
            id: "commit",
            role: "user",
            kind: "user",
            source: { kind: "user" },
            metadata: {},
            content: [{ type: "text", text: prompt }],
          },
        ],
        temperature: 0.3,
        // 不传 maxTokens：思考模型的思维链也计入 completion_tokens，固定预算容易在
        // 正文开始前被思考吃光（finish_reason=length 且零 text_delta → 误报空）。
        // 交给协议/模型默认输出上限（Anthropic 适配器无值时的兜底为 8192）。
        thinkingEffort: resolveThinkingEffort(model, "none"),
        stream: true,
        abortSignal,
        providerConfig: toRuntimeProviderConfig(model.provider),
        purpose: "commit_message",
        usageContext: { sessionId },
      })) as AsyncGenerator<StreamChunk>;

      let fullText = "";
      let finishReason: string | undefined;
      for await (const chunk of stream) {
        if (abortSignal?.aborted) break;
        // 规范词表：正文增量为 text_delta（text 字段）；reasoning_delta 是思考内容，不计入
        if (chunk?.type === "text_delta" && chunk.text) {
          fullText += chunk.text;
          yield { type: "text", content: chunk.text };
        } else if (chunk?.type === "finish") {
          finishReason = chunk.finishReason;
        }
      }

      const message = fullText.trim();
      if (!message) {
        this.logger.warn(
          `生成提交信息：模型未返回文本内容（model=${model.modelName}, finishReason=${finishReason ?? "unknown"}）`,
        );
        // length 且零正文 = 思考/前缀把输出预算吃光，与"模型真的没输出"区分开，
        // 前端按不同文案提示（前者重试或换模型可解，后者多为供应商异常）
        yield {
          type: "skipped",
          reason: finishReason === "length" ? "output_truncated" : "generation_failed",
        };
        return;
      }
      yield {
        type: "done",
        message,
        modelId: model.id,
        modelName: model.modelName,
        modelSource,
      };
    } catch (error: any) {
      if (abortSignal?.aborted) {
        yield { type: "skipped", reason: "aborted" };
        return;
      }
      this.logger.error(
        `Error streaming commit message: ${error.message}`,
        error.stack,
      );
      yield { type: "skipped", reason: "error", error: error.message };
    }
  }

  /**
   * 手动触发会话压缩（异步）
   *
   * 以 kind='maintenance' 维护伪流占用会话（与对话互斥、防重复压缩、支持取消），
   * 压缩事件（compression_start/end/summary/error）经现有流管道下发，REST 立即返回。
   * 使用 SessionContextFactory 确保与 Agent 对话使用完全一致的参数
   */
  async compressSession(
    sessionId: string,
    opts: { instructions?: string } = {},
  ) {
    const session = await this.hydrateSession(sessionId);
    if (!session) {
      throw new Error("Session not found or unauthorized");
    }

    // 检查会话是否正在流式输出（含压缩维护流），避免干扰工作流程
    if (this.streamManager.hasActiveStream(sessionId)) {
      throw new HttpException(
        {
          error: "当前会话正在流式输出，请等待结束后再压缩",
          code: "SESSION_STREAMING",
        },
        HttpStatus.CONFLICT,
      );
    }

    const context = await this.sessionContextFactory.createFromSession(session);

    // 维护伪流：压缩事件经流管道下发；startStream 失败 = 已有任务进行中（含并发压缩）
    const abortController = new AbortController();
    if (!this.streamManager.startStream(sessionId, abortController, "maintenance")) {
      throw new HttpException(
        { error: "当前会话已有任务进行中", code: "SESSION_BUSY" },
        HttpStatus.CONFLICT,
      );
    }

    this.logger.log(`Manual compression started (async maintenance stream) for session ${sessionId}`);

    this.emitMaintenanceStatus(sessionId, "running");

    void this.compactionCoordinator
      .maybeCompress(context, {
        force: true,
        reason: "manual",
        abortSignal: abortController.signal,
        ...(opts.instructions === undefined
          ? {}
          : { instructions: opts.instructions }),
      })
      .then((outcome) => this.finishMaintenance(sessionId, abortController, outcome))
      .catch((error: any) => {
        // coordinator 内部已捕获压缩错误并广播 compression_error；此处兜底流生命周期
        this.logger.error(
          `Manual compression failed for session ${sessionId}: ${error?.message ?? error}`,
        );
        this.finishMaintenance(sessionId, abortController, {
          errorMessage: error?.message ?? String(error),
        });
      });

    return { success: true, started: true };
  }

  /** 先释放维护流，再广播终态供 ChatRunner 调度队列。 */
  private finishMaintenance(
    sessionId: string,
    abortController: AbortController,
    outcome: { cancelled?: boolean; errorMessage?: string } = {},
  ): void {
    // stopStream 清理时也会 abort，必须在它之前区分用户停止和正常完成。
    const status = abortController.signal.aborted || outcome.cancelled
      ? "user_cancel"
      : outcome.errorMessage !== undefined ? "error" : "completed";
    const stopped = this.streamManager.stopStream(sessionId, status, {
      kind: "maintenance",
      abortController,
    });
    if (!stopped) return; // 旧任务迟到，不能结算另一条流的队列
    this.emitMaintenanceStatus(sessionId, status, {
      reason: status,
      ...(status === "error" ? { error: outcome.errorMessage } : {}),
    });
  }

  /** 维护伪流的运行状态广播（手动压缩 / 工具截图裁剪共用） */
  private emitMaintenanceStatus(
    sessionId: string,
    status: StreamStatusChangedEvent["payload"]["status"],
    extra?: Partial<StreamStatusChangedEvent["payload"]>,
  ): void {
    const statusEvent: StreamStatusChangedEvent = {
      sessionId,
      timestamp: new Date().toISOString(),
      payload: { status, kind: "maintenance", ...extra },
    };
    this.eventBus.emit("stream.status_changed", statusEvent);
  }

  /**
   * 工具截图裁剪：保留最近 N 个用户轮，把更早轮次的 tool-result.images
   * 移出后续请求上下文（不删文件、不改 UI）。
   *
   * 与手动压缩一样用 maintenance 伪流持会话锁；操作只是 JSONL 写入 + 快照重建，
   * 同步完成后返回，裁剪结果与新的 context_stats 已落库/广播。
   */
  async pruneToolImages(sessionId: string, keepTurns: number) {
    const session = await this.hydrateSession(sessionId);
    if (!session) {
      throw new HttpException(
        { error: "Session not found or unauthorized", code: "SESSION_NOT_FOUND" },
        HttpStatus.NOT_FOUND,
      );
    }
    if (!this.toolImagePruneService) {
      throw new HttpException(
        { error: "Tool image prune service unavailable", code: "INTERNAL_ERROR" },
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
    if (this.streamManager.hasActiveStream(sessionId)) {
      throw new HttpException(
        {
          error: "当前会话正在流式输出，请等待结束后再裁剪",
          code: "SESSION_STREAMING",
        },
        HttpStatus.CONFLICT,
      );
    }

    const context = await this.sessionContextFactory.createFromSession(session);
    const abortController = new AbortController();
    if (!this.streamManager.startStream(sessionId, abortController, "maintenance")) {
      throw new HttpException(
        { error: "当前会话已有任务进行中", code: "SESSION_BUSY" },
        HttpStatus.CONFLICT,
      );
    }

    this.emitMaintenanceStatus(sessionId, "running");
    let ok = false;
    try {
      const result = await this.toolImagePruneService.prune(context, keepTurns);
      ok = true;
      return { success: true, ...result };
    } catch (error: any) {
      this.logger.error(
        `Tool image prune failed for session ${sessionId}: ${error?.message ?? error}`,
      );
      throw error;
    } finally {
      this.finishMaintenance(
        sessionId,
        abortController,
        ok ? undefined : { errorMessage: "tool_image_prune_failed" },
      );
    }
  }

  /**
   * 更新会话最后活跃时间
   */
  async updateLastActiveAt(sessionId: string): Promise<string | null> {
    return await this.sessionStore.updateLastActiveAt(sessionId);
  }

  // ── 会话搜索 ──

  /**
   * 搜索会话 — 标题匹配（SQL LIKE）+ 消息内容匹配（JSONL 实时批扫描）
   *
   * 游标协议（base64 JSON，前端不透明透传）：
   * - 无 cursor：title 阶段 —— 标题命中先行返回，并携带扫描清单规模（progress.total）
   * - { phase: "content", offset }：content 阶段 —— 每次扫描 limit 个会话，
   *   前端自动循环拉取直到 hasMore=false，结果边扫边出（VSCode 式渐进）
   *
   * 内容扫描零索引零缓存：每批读 JSONL → 展示链路折叠 → 文本匹配 → 即弃，
   * 不存在索引断供/同步延迟问题（替代已移除的 FTS5 旁路索引）。
   * 扫描顺序 = lastActiveAt DESC，结果大致按新旧程度陆续出现。
   *
   * @param limit 每批扫描的会话数（钳制 1..100）
   */
  async searchSessions(
    keyword: string,
    cursor?: string,
    limit: number = 25,
    includeArchived: boolean = false,
  ): Promise<CursorPaginatedResponse<any>> {
    const batchSize = Math.min(Math.max(limit, 1), 100);
    if (!keyword.trim()) {
      return {
        items: [],
        hasMore: false,
        nextCursor: null,
        progress: { scanned: 0, total: 0 },
      };
    }

    // 标题匹配（两个阶段都查：title 阶段直接返回，content 阶段用于去重）
    const titleMatches = await this.querySessions({ skip: 0, limit: 200, keyword, includeArchived });
    const titleIds = new Set<string>(titleMatches.items.map((s: any) => s.id));

    // 解析游标（旧版时间游标/base64("time|id") 解析失败时视为首扫，自然降级）
    let phase: "title" | "content" = "title";
    let offset = 0;
    if (cursor) {
      try {
        const decoded = JSON.parse(Buffer.from(cursor, "base64").toString("utf-8"));
        if (decoded?.phase === "content") {
          phase = "content";
          offset = Math.max(0, Number(decoded.offset) || 0);
        }
      } catch { /* invalid cursor — ignore */ }
    }

    // 全量会话 id 清单（扫描顺序 = lastActiveAt DESC；bot/子代理会话被 sessionType 排除）
    const scanIds = await this.sessionStore.listWebSessionIds(includeArchived);
    const total = scanIds.length;

    if (phase === "title") {
      const items = titleMatches.items.map((item: any) => ({
        ...item,
        isStreaming: this.streamManager.hasActiveStream(item.id),
        matchType: "title" as const,
      }));
      return {
        items,
        hasMore: total > 0,
        nextCursor: total > 0 ? encodeScanCursor(0) : null,
        progress: { scanned: 0, total },
      };
    }

    // content 阶段：扫描一批会话
    const { matches, scanned } = await this.contentSearch.scanBatch(
      keyword, scanIds, offset, batchSize,
    );
    const nextOffset = offset + scanned;
    const contentIds = [...matches.keys()].filter((id) => !titleIds.has(id));

    let items: any[] = [];
    if (contentIds.length > 0) {
      const rows = await this.sessionStore.getManyByIds(contentIds);
      const charMap = await this.agentStore.findManyByIds(
        rows
          .map((r: any) => r.agentId)
          .filter((id: any): id is string => typeof id === "string" && id.length > 0),
      );
      const rowMap = new Map(
        rows.map((r: any) => [
          r.id,
          {
            ...r,
            agent: r.agentId ? charMap.get(r.agentId) ?? null : null,
          },
        ]),
      );
      // 保持扫描顺序（lastActiveAt DESC）
      items = contentIds
        .map((id) => rowMap.get(id))
        .filter(Boolean)
        .map((item: any) => ({
          ...this.toSessionView(item),
          isStreaming: this.streamManager.hasActiveStream(item.id),
          matchType: "content" as const,
          matchSnippet: matches.get(item.id),
        }));
    }

    const hasMore = nextOffset < total;
    return {
      items,
      hasMore,
      nextCursor: hasMore ? encodeScanCursor(nextOffset) : null,
      progress: { scanned: nextOffset, total },
    };
  }
}

/** 搜索游标编码：base64(JSON { phase, offset })，前端不透明透传 */
function encodeScanCursor(offset: number): string {
  return Buffer.from(
    JSON.stringify({ phase: "content", offset }),
    "utf-8",
  ).toString("base64");
}

/**
 * 旧的三态 `workspaceKey`（string / null / undefined）→ 端口的显式 `WorkspaceScope`。
 *
 * 端口把「通用桶」从 SQL 子查询提升成语义值，由驱动自行解析——这样 HTTP 后端
 * 才能在服务端按已注册分组求差集，而不是把 `NOT IN (SELECT ...)` 泄漏到接口上。
 */
function toWorkspaceScope(
  workspaceKey: string | null | undefined,
): import('../../common/store/ports/types').WorkspaceScope | undefined {
  if (workspaceKey === undefined) return undefined;
  if (workspaceKey === null) return { scope: 'general' };
  return { scope: 'exact', workspaceKey };
}
