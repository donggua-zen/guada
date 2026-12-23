import { SessionService } from "./session.service";
import { GENERAL_PROJECT_GROUP_ID } from "./session-meta.store";

type TestRow = Record<string, any>;

const SESSION_AVATAR = "uploads/avatars/session.png";
const AGENT_AVATAR =
  "plugins/default-assistant/assets/images/avatars/assistant-default.jpg";
const TIMESTAMP = "2026-12-23T12:00:00.000Z";

function makeSession(overrides: TestRow = {}): TestRow {
  return Object.freeze({
    id: "session",
    title: "Task",
    sessionType: "web",
    agentId: "agent",
    avatarUrl: SESSION_AVATAR,
    modelId: "provider:model",
    settings: Object.freeze({}),
    workspacePath: null,
    groupId: null,
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
    lastActiveAt: TIMESTAMP,
    ...overrides,
  });
}

function makeAgent(overrides: TestRow = {}): TestRow {
  return Object.freeze({
    id: "agent",
    name: "Agent",
    avatarUrl: AGENT_AVATAR,
    modelId: "provider:model",
    settings: Object.freeze({}),
    ...overrides,
  });
}

/** 只用直接 new 与内存 mock；克隆事件、目录注册与资产复制均不触碰磁盘。 */
function buildService(options: {
  session?: TestRow;
  rows?: TestRow[];
  children?: TestRow[];
  agents?: TestRow[];
} = {}) {
  const session = options.session ?? makeSession();
  const rows = options.rows ?? [session];
  const children = options.children ?? [];
  const agents = options.agents ?? [makeAgent()];
  const stored = new Map<string, TestRow>();
  for (const row of [session, ...rows, ...children]) stored.set(row.id, row);
  const agentMap = new Map<string, TestRow>();
  for (const agent of agents) agentMap.set(agent.id, agent);
  const createdRows: TestRow[] = [];
  const projectGroup = {
    id: "project",
    name: "Project",
    path: "/project",
    pathKey: "/project",
    position: 0,
    nameOverridden: false,
    icon: null,
  };

  const sessionStore = {
    get: jest.fn(async (id: string) => stored.get(id) ?? null),
    childrenOf: jest.fn(async () => children),
    queryPaged: jest.fn(async () => ({ rows, total: rows.length })),
    query: jest.fn(async () => rows),
    getManyByIds: jest.fn(async (ids: string[]) =>
      ids.map((id) => stored.get(id)).filter((row): row is TestRow => !!row),
    ),
    listWebSessionIds: jest.fn(async () => rows.map((row) => row.id)),
    listProjectGroups: jest.fn(async () => [projectGroup]),
    findProjectGroup: jest.fn(async (id: string) =>
      id === projectGroup.id ? projectGroup : null,
    ),
    ensureProjectGroup: jest.fn(async () => projectGroup),
    create: jest.fn(async (data: TestRow) => {
      const created = makeSession({
        ...data,
        id: `created-${createdRows.length + 1}`,
      });
      createdRows.push(created);
      stored.set(created.id, created);
      return created;
    }),
    update: jest.fn(async (id: string, patch: TestRow) => {
      const current = stored.get(id);
      if (!current) return null;
      const updated = Object.freeze({ ...current, ...patch });
      stored.set(id, updated);
      return updated;
    }),
    copyAssets: jest.fn(async () => undefined),
    deleteSession: jest.fn(async () => undefined),
  };
  const agentStore = {
    findById: jest.fn(async (id: string) => agentMap.get(id) ?? null),
    findManyByIds: jest.fn(async (ids: string[]) => {
      const result = new Map<string, TestRow>();
      for (const id of ids) {
        const agent = agentMap.get(id);
        if (agent) result.set(id, agent);
      }
      return result;
    }),
  };
  const urlService = {
    // 故意不幂等，不能依赖 UrlService 掩盖展示链路中的重复转换。
    toResourceAbsoluteUrl: jest.fn((value: string) =>
      /^https?:\/\//i.test(value) ? value : `abs:${value}`,
    ),
  };
  const contextManager = {
    ensureSession: jest.fn(async () => undefined),
    getAllEvents: jest.fn(async () => [
      { type: "turn/start", seq: 0, time: 1, data: { turnId: "turn" } },
      { type: "turn/finish", seq: 1, time: 2, data: { turnId: "turn" } },
    ]),
    importEvents: jest.fn(async () => ({ imported: 2 })),
    clearSessionTurns: jest.fn(async () => undefined),
  };
  const contentSearch = {
    scanBatch: jest.fn(async () => ({
      matches: new Map<string, string>(
        rows.map((row) => [row.id, `snippet:${row.id}`]),
      ),
      scanned: rows.length,
    })),
  };
  const service = new SessionService(
    sessionStore as any,
    agentStore as any,
    { findModel: () => ({ id: "provider:model" }) } as any,
    {} as any,
    {} as any,
    contextManager as any,
    urlService as any,
    {
      generateWorkspaceDir: async () => "/workspace/WORK-2026-12-23-ABCD",
      getEffectiveBaseDir: async () => "/workspace",
      validateCustomWorkspacePath: async () => undefined,
      ensureDirectoryExists: async () => undefined,
    } as any,
    {} as any,
    {} as any,
    {
      hasActiveStream: (id: string) => id === "child",
      hasActiveTurn: () => false,
      isClosing: () => false,
    } as any,
    {} as any,
    {} as any,
    {} as any,
    contentSearch as any,
    { getGroups: async () => [{ id: "group", name: "Group" }] } as any,
  );
  return {
    service,
    sessionStore,
    urlService,
    session,
    children,
    agents,
    stored,
    createdRows,
    projectGroup,
  };
}

type Fixture = ReturnType<typeof buildService>;

function expectOnlyRawUrlInputs(fixture: Fixture): void {
  for (const [value] of fixture.urlService.toResourceAbsoluteUrl.mock.calls) {
    expect(value.startsWith("abs:")).toBe(false);
  }
}

const listCases: Array<{
  name: string;
  read: (fixture: Fixture) => Promise<TestRow[]>;
}> = [
  {
    name: "普通列表",
    read: async ({ service }) => (await service.getSessions()).items,
  },
  {
    name: "手工分组 sidebar",
    read: async ({ service }) =>
      (await service.getSidebarSessions()).groupSessions.flatMap((g) => g.items),
  },
  {
    name: "目录分组 sidebar",
    read: async ({ service }) =>
      (await service.getSidebarSessionsByProject()).groupSessions.flatMap(
        (g) => g.items,
      ),
  },
  {
    name: "目录桶分页",
    read: async ({ service, projectGroup }) =>
      (await service.getSessionsByProjectGroup(projectGroup.id)).items,
  },
  {
    name: "通用桶分页",
    read: async ({ service }) =>
      (await service.getSessionsByProjectGroup(GENERAL_PROJECT_GROUP_ID)).items,
  },
  {
    name: "pinned",
    read: async ({ service }) => (await service.getPinnedSessions()).items,
  },
  {
    name: "归档列表",
    read: async ({ service }) => (await service.getArchivedSessions()).items,
  },
  {
    name: "搜索 title 阶段",
    read: async ({ service }) => (await service.searchSessions("Task")).items,
  },
  {
    name: "搜索 content 阶段",
    read: async ({ service, sessionStore }) => {
      sessionStore.queryPaged.mockResolvedValueOnce({ rows: [], total: 0 });
      const cursor = Buffer.from(
        JSON.stringify({ phase: "content", offset: 0 }),
      ).toString("base64");
      return (await service.searchSessions("content", cursor)).items;
    },
  },
];

describe("SessionService avatar URL 响应投影", () => {
  it.each(listCases)("$name 与详情返回相同的两级头像地址", async ({ read }) => {
    const fixture = buildService();
    const detail = await fixture.service.getSessionById(fixture.session.id);
    expect(detail.avatarUrl).toBe(`abs:${SESSION_AVATAR}`);
    expect(detail.agent.avatarUrl).toBe(`abs:${AGENT_AVATAR}`);

    const items = await read(fixture);
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) {
      expect(item.avatarUrl).toBe(detail.avatarUrl);
      expect(item.agent.avatarUrl).toBe(detail.agent.avatarUrl);
      expect(item.agent).not.toBe(fixture.agents[0]);
    }
    expect(fixture.session.avatarUrl).toBe(SESSION_AVATAR);
    expect(fixture.agents[0].avatarUrl).toBe(AGENT_AVATAR);
    expectOnlyRawUrlInputs(fixture);
  });

  it("详情的 children/subSessions 分别投影原始行，过滤 side_chat 且不污染共享 agent", async () => {
    const child = makeSession({
      id: "child",
      sessionType: "sub_agent",
      parentId: "session",
      avatarUrl: "agents/child/avatar.png",
    });
    const side = makeSession({
      id: "side",
      sessionType: "side_chat",
      parentId: "session",
      agentId: null,
      avatarUrl: "agents/side/avatar.png",
    });
    const fixture = buildService({ children: [child, side] });
    const first = await fixture.service.getSessionById("session");
    await fixture.service.getPinnedSessions();
    const second = await fixture.service.getSessionById("session");

    for (const detail of [first, second]) {
      expect(detail).not.toBe(fixture.session);
      expect(detail.agent).not.toBe(fixture.agents[0]);
      expect(detail.agent.avatarUrl).toBe(`abs:${AGENT_AVATAR}`);
      expect(detail.isStreaming).toBe(false);
      expect(detail.children.map((row: TestRow) => row.id)).toEqual([
        "child",
        "side",
      ]);
      expect(detail.children[0]).not.toBe(child);
      expect(detail.children[0].avatarUrl).toBe("abs:agents/child/avatar.png");
      expect(detail.children[0]).not.toHaveProperty("agent");
      expect(detail.children[1].avatarUrl).toBe("abs:agents/side/avatar.png");
      expect(detail.subSessions).toHaveLength(1);
      expect(detail.subSessions[0]).toMatchObject({
        id: "child",
        avatarUrl: "abs:agents/child/avatar.png",
        isStreaming: true,
        agent: { avatarUrl: `abs:${AGENT_AVATAR}` },
      });
      expect(detail.subSessions[0].agent).not.toBe(fixture.agents[0]);
    }
    expect(child.avatarUrl).toBe("agents/child/avatar.png");
    expect(side.avatarUrl).toBe("agents/side/avatar.png");
    expect(fixture.session.avatarUrl).toBe(SESSION_AVATAR);
    expect(fixture.agents[0].avatarUrl).toBe(AGENT_AVATAR);
    expectOnlyRawUrlInputs(fixture);
  });

  it.each([null, undefined, "", "http://cdn.example/avatar.jpg", "https://cdn.example/avatar.jpg"])(
    "空头像归一为 null，HTTP(S) 保持原值：%s",
    async (avatarUrl) => {
      const fixture = buildService({
        session: makeSession({ avatarUrl }),
        agents: [makeAgent({ avatarUrl })],
      });
      const detail = await fixture.service.getSessionById("session");
      const list = await fixture.service.getSessions();
      for (const view of [detail, ...list.items]) {
        expect(view.avatarUrl).toBe(avatarUrl || null);
        expect(view.agent.avatarUrl).toBe(avatarUrl || null);
      }
      if (!avatarUrl) {
        expect(fixture.urlService.toResourceAbsoluteUrl).not.toHaveBeenCalled();
      }
      expect(fixture.session.avatarUrl).toBe(avatarUrl);
      expect(fixture.agents[0].avatarUrl).toBe(avatarUrl);
      expectOnlyRawUrlInputs(fixture);
    },
  );

  it.each([null, "missing"])("无 agent 或 agent 不存在时保持 null：%s", async (agentId) => {
    const fixture = buildService({
      session: makeSession({ agentId }),
      agents: [],
    });
    expect((await fixture.service.getSessionById("session")).agent).toBeNull();
    expect((await fixture.service.getSessions()).items[0].agent).toBeNull();
  });

  it("create 只转换响应，继承的头像仍以 raw 写入且不额外补 agent:null", async () => {
    const fixture = buildService();
    const result = await fixture.service.createSession({ agentId: "agent" });
    const created = fixture.createdRows[0];

    expect(fixture.sessionStore.create).toHaveBeenCalledWith(
      expect.objectContaining({ avatarUrl: AGENT_AVATAR }),
    );
    expect(created.avatarUrl).toBe(AGENT_AVATAR);
    expect(result).not.toBe(created);
    expect(result.avatarUrl).toBe(`abs:${AGENT_AVATAR}`);
    expect(result).not.toHaveProperty("agent");
    expect(result).toHaveProperty("projectGroup");
    expect(fixture.agents[0].avatarUrl).toBe(AGENT_AVATAR);
    expectOnlyRawUrlInputs(fixture);
  });

  it.each(["branch", "side-chat"])("%s 继承 raw 头像，详情读取不会污染 clone 写入", async (kind) => {
    const fixture = buildService();
    await fixture.service.getSessionById("session");
    const result = kind === "branch"
      ? await fixture.service.branchSession("session", { turnId: "turn" })
      : await fixture.service.createSideChatSession("session");
    const created = fixture.createdRows[0];

    expect(fixture.sessionStore.create).toHaveBeenCalledWith(
      expect.objectContaining({ avatarUrl: SESSION_AVATAR }),
    );
    expect(created.avatarUrl).toBe(SESSION_AVATAR);
    expect(result.avatarUrl).toBe(`abs:${SESSION_AVATAR}`);
    expect(result).not.toHaveProperty("agent");
    expect(result).toHaveProperty("projectGroup");
    expect((await fixture.service.getSessionById(created.id)).avatarUrl).toBe(
      result.avatarUrl,
    );
    expect(fixture.session.avatarUrl).toBe(SESSION_AVATAR);
    expect(fixture.agents[0].avatarUrl).toBe(AGENT_AVATAR);
    expectOnlyRawUrlInputs(fixture);
  });

  it.each([true, false])("单条归档/取消归档响应转换 raw meta：%s", async (archived) => {
    const fixture = buildService();
    const result = await fixture.service.archiveSession("session", archived);
    const stored = fixture.stored.get("session")!;

    expect(result.success).toBe(true);
    expect(result.session).not.toBe(stored);
    expect(result.session.avatarUrl).toBe(`abs:${SESSION_AVATAR}`);
    expect(result.session).not.toHaveProperty("agent");
    expect(stored.archived).toBe(archived);
    expect(stored.avatarUrl).toBe(SESSION_AVATAR);
    expectOnlyRawUrlInputs(fixture);
  });

  it("update 的完整详情响应不再重复转换", async () => {
    const fixture = buildService();
    const result = await fixture.service.updateSession("session", { title: "Updated" });

    expect(result.title).toBe("Updated");
    expect(result.avatarUrl).toBe(`abs:${SESSION_AVATAR}`);
    expect(result.agent.avatarUrl).toBe(`abs:${AGENT_AVATAR}`);
    expect(fixture.sessionStore.update).toHaveBeenCalledWith("session", { title: "Updated" });
    expect(fixture.stored.get("session")!.avatarUrl).toBe(SESSION_AVATAR);
    expectOnlyRawUrlInputs(fixture);
  });

  it("update 的裸 meta fallback 也投影 URL，但不补 agent:null", async () => {
    const fixture = buildService();
    fixture.sessionStore.get
      .mockResolvedValueOnce(fixture.session)
      .mockResolvedValueOnce(null);
    const result = await fixture.service.updateSession("session", { title: "Updated" });

    expect(result).not.toBe(fixture.stored.get("session"));
    expect(result.title).toBe("Updated");
    expect(result.avatarUrl).toBe(`abs:${SESSION_AVATAR}`);
    expect(result).not.toHaveProperty("agent");
    expect(fixture.stored.get("session")!.avatarUrl).toBe(SESSION_AVATAR);
    expectOnlyRawUrlInputs(fixture);
  });
});
