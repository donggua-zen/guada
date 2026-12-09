import { SessionService } from "./session.service";

/// <reference types="jest" />

function buildService(options: {
  children?: Array<{ id: string }>;
  activeStreams?: Set<string>;
  activeTurns?: Set<string>;
}) {
  const children = options.children ?? [];
  const activeStreams = options.activeStreams ?? new Set<string>();
  const activeTurns = options.activeTurns ?? new Set<string>();
  const closing = new Set<string>();
  const sessionStore = {
    childrenOf: jest.fn(() => children),
    deleteChildrenOf: jest.fn(async () => undefined),
    deleteSession: jest.fn(async () => undefined),
    update: jest.fn(async () => ({ id: "s1" })),
  };
  const streamManager = {
    hasActiveStream: jest.fn((id: string) => activeStreams.has(id)),
    hasActiveTurn: jest.fn((id: string) => activeTurns.has(id)),
    markClosing: jest.fn((id: string) => {
      closing.add(id);
    }),
    unmarkClosing: jest.fn((id: string) => {
      closing.delete(id);
    }),
    isClosing: jest.fn((id: string) => closing.has(id)),
  };
  const contextManager = {
    clearSessionTurns: jest.fn(async () => undefined),
  };
  const workspaceWatcher = {
    stopWatchingSession: jest.fn(),
  };
  const jobRegistry = {
    disposeSession: jest.fn(async () => 0),
  };
  const service = new SessionService(
    sessionStore as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    contextManager as any,
    {} as any,
    {} as any,
    {} as any,
    workspaceWatcher as any,
    streamManager as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    jobRegistry as any,
  );
  jest
    .spyOn(service as any, "hydrateSession")
    .mockResolvedValue({ id: "s1" });
  return {
    service,
    sessionStore,
    jobRegistry,
    contextManager,
    workspaceWatcher,
    streamManager,
    closing,
  };
}

describe("SessionService.deleteSession × JobRegistry", () => {
  it("删除父会话时 dispose 父会话与 children 的 job", async () => {
    const { service, jobRegistry, sessionStore } = buildService({
      children: [{ id: "c1" }, { id: "c2" }],
    });

    await service.deleteSession("s1", false);

    expect(jobRegistry.disposeSession).toHaveBeenCalledWith("s1");
    expect(jobRegistry.disposeSession).toHaveBeenCalledWith("c1");
    expect(jobRegistry.disposeSession).toHaveBeenCalledWith("c2");
    expect(sessionStore.deleteChildrenOf).toHaveBeenCalledWith("s1");
    expect(sessionStore.deleteSession).toHaveBeenCalledWith("s1");
  });

  it("活跃流护栏先于 job 清理：拒绝删除且不 dispose", async () => {
    const { service, jobRegistry } = buildService({
      children: [{ id: "c1" }],
      activeStreams: new Set(["c1"]),
    });

    await expect(service.deleteSession("s1", false)).rejects.toMatchObject({
      response: { code: "SESSION_STREAMING" },
    });
    expect(jobRegistry.disposeSession).not.toHaveBeenCalled();
  });

  it("回合进行中（无活跃流）同样拒绝删除，并释放删除封闭", async () => {
    const { service, jobRegistry, closing } = buildService({
      activeTurns: new Set(["s1"]),
    });

    await expect(service.deleteSession("s1", false)).rejects.toMatchObject({
      response: { code: "SESSION_STREAMING" },
    });
    expect(jobRegistry.disposeSession).not.toHaveBeenCalled();
    // 失败路径必须解除封闭，否则会话在 TTL 内无法再启动回合
    expect(closing.has("s1")).toBe(false);
  });

  it("子会话回合进行中同样拒绝删除父会话", async () => {
    const { service } = buildService({
      children: [{ id: "c1" }],
      activeTurns: new Set(["c1"]),
    });

    await expect(service.deleteSession("s1", false)).rejects.toMatchObject({
      response: { code: "SESSION_STREAMING", activeSessionId: "c1" },
    });
  });

  it("删除成功：封闭标记保留（挡迟到启动），不主动解除", async () => {
    const { service, closing, sessionStore } = buildService({
      children: [{ id: "c1" }],
    });

    await service.deleteSession("s1", false);

    expect(sessionStore.deleteSession).toHaveBeenCalledWith("s1");
    expect(closing.has("s1")).toBe(true);
    expect(closing.has("c1")).toBe(true);
  });
});

describe("SessionService 归档 × 回合占位", () => {
  it("归档时回合进行中（无活跃流）被拒", async () => {
    const { service } = buildService({ activeTurns: new Set(["s1"]) });

    await expect(service.archiveSession("s1", true)).rejects.toMatchObject({
      response: "会话正在运行中，无法归档",
    });
  });

  it("批量归档跳过回合进行中的会话，其余照常归档", async () => {
    const { service, sessionStore } = buildService({
      activeTurns: new Set(["s1"]),
    });

    const result = await service.batchArchiveSessions(["s1", "s2"], true);

    expect(result.skipped).toEqual(["s1"]);
    expect(sessionStore.update).toHaveBeenCalledWith(
      "s2",
      expect.objectContaining({ archived: true }),
    );
    expect(sessionStore.update).not.toHaveBeenCalledWith(
      "s1",
      expect.anything(),
    );
  });
});
