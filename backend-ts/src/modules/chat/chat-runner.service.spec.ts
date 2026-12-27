/**
 * ChatRunnerService.startStream 僵尸流泄漏回归测试
 *
 * 背景 bug：startStream 原顺序为 startStream()（创建 ActiveStream）→ subscribe →
 * createFromSession → runAgentEngine（引擎才有错误兜底）。中间两处抛错
 * （subscribe 失败 / createFromSession 失败如 MODEL_NOT_RESOLVED）会让
 * ActiveStream 残留为僵尸：isRunning 永远 true，会话永久 SESSION_BUSY，
 * /stop 只 abort 无引擎消费信号，只能重启进程。
 *
 * 修复：createFromSession 上移到 startStream 之前（只读装配）+ startStream 后
 * 段落整体 try/catch（catch 里 stopStream 回收再 rethrow）。
 */
jest.mock("./session.service", () => ({ SessionService: class {} }));
jest.mock("./agent-engine.service", () => ({ AgentEngine: class {} }));
jest.mock("./session-context.factory", () => ({ SessionContextFactory: class {} }));
jest.mock("../../common/events/event-bus.service", () => ({
  EventBusService: class {},
}));

import { HttpException } from "@nestjs/common";
import { ChatRunnerService } from "./chat-runner.service";
import { SessionStreamManager } from "./session-stream.manager";

describe("ChatRunnerService.startStream 流生命周期", () => {
  const sessionId = "s-zombie";
  const session = { id: sessionId, sessionType: "web", settings: {} };

  let streamManager: SessionStreamManager;
  let sessionService: {
    getSessionById: jest.Mock;
    updateLastActiveAt: jest.Mock;
  };
  let agentEngine: { run: jest.Mock };
  let sessionContextFactory: { createFromSession: jest.Mock };
  let eventBus: { emit: jest.Mock };
  let runner: ChatRunnerService;

  beforeEach(() => {
    streamManager = new SessionStreamManager();
    sessionService = {
      getSessionById: jest.fn().mockResolvedValue(session),
      updateLastActiveAt: jest.fn().mockResolvedValue("2026-08-24T00:00:00.000Z"),
    };
    agentEngine = { run: jest.fn() };
    sessionContextFactory = { createFromSession: jest.fn() };
    eventBus = { emit: jest.fn() };
    const userInputQueue = {
      hasPending: jest.fn(() => false),
      hasAnyPending: jest.fn(() => false),
      getState: jest.fn(() => undefined),
      consumePromotion: jest.fn(() => null),
      resume: jest.fn(),
      pause: jest.fn(),
    };
    runner = new ChatRunnerService(
      streamManager,
      sessionService as any,
      agentEngine as any,
      sessionContextFactory as any,
      eventBus as any,
      userInputQueue as any,
    );
  });

  it("createFromSession 抛错：错误原样上抛，不残留僵尸流", async () => {
    const boom = new Error("MODEL_NOT_RESOLVED: no model configured");
    sessionContextFactory.createFromSession.mockRejectedValue(boom);

    await expect(
      runner.startStream({
        sessionId,
        userMessage: { content: "hi" },
      }),
    ).rejects.toThrow("MODEL_NOT_RESOLVED");

    // 关键断言：ActiveStream 从未创建/已被回收——会话不会被卡死在 SESSION_BUSY
    expect(streamManager.hasActiveStream(sessionId)).toBe(false);
    // 失败后立即可重试（修复前第二次必 SESSION_BUSY）
    await expect(
      runner.startStream({
        sessionId,
        userMessage: { content: "hi" },
      }),
    ).rejects.toThrow("MODEL_NOT_RESOLVED");
    expect(streamManager.hasActiveStream(sessionId)).toBe(false);
  });

  it("callbacks 订阅失败：stopStream 回收 ActiveStream，错误码透传", async () => {
    sessionContextFactory.createFromSession.mockResolvedValue({
      sessionId,
      workspacePath: "/tmp",
      sessionType: "web",
    });
    // 强制 subscribe 失败（返回 null → SUBSCRIBE_FAILED）
    jest.spyOn(streamManager, "subscribe").mockReturnValue(null);

    let caught: any;
    try {
      await runner.startStream(
        { sessionId, userMessage: { content: "hi" } },
        { onEvent: jest.fn(), onComplete: jest.fn(), onError: jest.fn() },
      );
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(HttpException);
    expect(caught.getStatus()).toBe(409);
    expect(caught.getResponse()).toMatchObject({ code: "SUBSCRIBE_FAILED" });
    expect(streamManager.hasActiveStream(sessionId)).toBe(false);
  });

  it("正常路径：引擎结束后流被收尾关闭（重排不破坏生命周期）", async () => {
    sessionContextFactory.createFromSession.mockResolvedValue({
      sessionId,
      workspacePath: "/tmp",
      sessionType: "web",
    });
    // 引擎 Promise 由测试手动控制，消除"立即 resolve 的 mock 抢跑断言"的竞态
    let resolveEngine!: (v: { finishReason: string }) => void;
    agentEngine.run.mockImplementation(
      () => new Promise((res) => (resolveEngine = res)),
    );

    const unsubscribe = await runner.startStream({
      sessionId,
      userMessage: { content: "hi" },
    });
    expect(typeof unsubscribe).toBe("function");
    // startStream 返回时引擎在后台运行，流处于活跃态
    expect(streamManager.hasActiveStream(sessionId)).toBe(true);
    expect(streamManager.getActiveStreams()[0].lastActiveAt).toBe(
      "2026-08-24T00:00:00.000Z",
    );
    expect(agentEngine.run).toHaveBeenCalledTimes(1);

    // 引擎正常结束 → runAgentEngine 收尾关闭流
    resolveEngine({ finishReason: "stop" });
    await new Promise((r) => setTimeout(r, 20));

    expect(streamManager.hasActiveStream(sessionId)).toBe(false);
    // 状态事件：running → completed 成对广播
    const statuses = eventBus.emit.mock.calls
      .filter((c) => c[0] === "stream.status_changed")
      .map((c) => c[1].payload);
    expect(statuses.map((p) => p.status)).toEqual(["running", "completed"]);
    expect(statuses[1]).not.toHaveProperty("scheduled");
    expect(statuses[0].lastActiveAt).toBe("2026-08-24T00:00:00.000Z");
  });

  it.each([
    { status: "completed", dryRuns: [false], scheduled: true },
    { status: "error", dryRuns: [false], scheduled: true },
    { status: "user_cancel", dryRuns: [false], scheduled: true },
    { status: "completed", dryRuns: [true], scheduled: undefined },
    { status: "completed", dryRuns: [true, false], scheduled: true },
  ])(
    "调度队列 $status（dryRun=$dryRuns）：只标记正式任务终态",
    async ({ status, dryRuns, scheduled }) => {
      sessionContextFactory.createFromSession.mockResolvedValue({ sessionId, sessionType: "web" });
      if (status === "completed") {
        agentEngine.run.mockResolvedValue({ finishReason: "stop" });
      } else {
        const error = new Error("boom");
        if (status === "user_cancel") error.name = "AbortError";
        agentEngine.run.mockRejectedValue(error);
      }

      // 占用会话再统一消费，让试跑与正式任务走实际的队列合并、来源映射路径。
      const callbacks = { onEvent: jest.fn(), onComplete: jest.fn(), onError: jest.fn() };
      streamManager.startStream(sessionId, new AbortController());
      for (const dryRun of dryRuns) {
        await runner.enqueueMessage({
          sessionId,
          blocks: [{ type: "text", text: "report" }],
          source: { kind: "scheduler", schedulerId: "task", ...(dryRun ? { dryRun } : {}) },
          callbacks: dryRun ? undefined : callbacks,
        });
      }
      streamManager.stopStream(sessionId, "completed");
      await runner.processQueue(sessionId);

      const payloads = eventBus.emit.mock.calls
        .filter(([name]) => name === "stream.status_changed")
        .map(([, event]) => event.payload);
      expect(payloads.map((p) => p.status)).toEqual(["running", status]);
      expect(payloads[0]).not.toHaveProperty("scheduled");
      expect(payloads[1].scheduled).toBe(scheduled);
      if (scheduled) expect(callbacks.onComplete).toHaveBeenCalledWith(status);
    },
  );

  it("running 事件携带 web 会话的侧栏投影，供其它端本地缺会话时直接插入", async () => {
    sessionService.getSessionById.mockResolvedValue({
      id: sessionId,
      sessionType: "web",
      title: "历史会话",
      avatarUrl: null,
      groupId: "g1",
      pinned: false,
      archived: false,
      workspacePath: "/work/a",
      workspaceKey: "work-a",
      modelId: "m1",
      agentId: "a1",
      createdAt: "2026-08-01T00:00:00.000Z",
      updatedAt: "2026-08-01T00:00:00.000Z",
      closeReason: null,
    });
    sessionContextFactory.createFromSession.mockResolvedValue({
      sessionId,
      workspacePath: "/work/a",
      sessionType: "web",
    });
    agentEngine.run.mockResolvedValue({ finishReason: "stop" });

    await runner.startStream({ sessionId, userMessage: { content: "hi" } });
    await new Promise((r) => setTimeout(r, 0));

    const runningEvent = eventBus.emit.mock.calls.find(
      (call) =>
        call[0] === "stream.status_changed" &&
        call[1].payload.status === "running",
    )?.[1];
    expect(runningEvent.payload.session).toMatchObject({
      id: sessionId,
      title: "历史会话",
      groupId: "g1",
      workspacePath: "/work/a",
      workspaceKey: "work-a",
      lastActiveAt: "2026-08-24T00:00:00.000Z",
      updatedAt: "2026-08-24T00:00:00.000Z",
      sessionType: "web",
      isStreaming: true,
      modelId: "m1",
      agentId: "a1",
    });
  });

  it("bot/sub_agent 会话的 running 事件不携带侧栏投影", async () => {
    sessionService.getSessionById.mockResolvedValue({
      id: sessionId,
      sessionType: "bot",
      title: "bot 会话",
    });
    sessionContextFactory.createFromSession.mockResolvedValue({
      sessionId,
      workspacePath: "/tmp",
      sessionType: "bot",
    });
    agentEngine.run.mockResolvedValue({ finishReason: "stop" });

    await runner.startStream({ sessionId, userMessage: { content: "hi" } });
    await new Promise((r) => setTimeout(r, 0));

    const runningEvent = eventBus.emit.mock.calls.find(
      (call) =>
        call[0] === "stream.status_changed" &&
        call[1].payload.status === "running",
    )?.[1];
    expect(runningEvent.payload.session).toBeUndefined();
  });

  describe("队列合并的块级 source", () => {
    const makeItem = (
      text: string,
      noticeSource: Record<string, unknown>,
    ) => ({
      id: `q-${text}`,
      sessionId,
      blocks: [{ type: "text" as const, text }],
      source: { kind: "process_monitor" as const },
      createdAt: new Date(),
      metadata: { noticeSources: [noticeSource] },
    });

    beforeEach(() => {
      sessionContextFactory.createFromSession.mockResolvedValue({
        sessionId,
        workspacePath: "/tmp",
        sessionType: "web",
      });
      agentEngine.run.mockResolvedValue({ finishReason: "stop" });
    });

    it("多个 noticeSources 时不合并 text 块，metadata 与 block 一一对应", async () => {
      await (runner as any).executeQueueItem([
        makeItem("会话A完成", {
          kind: "session_work",
          targetSessionId: "s-a",
        }),
        makeItem("进程B完成", { kind: "process_monitor", jobId: "job-b" }),
      ]);

      const userMessage = agentEngine.run.mock.calls[0][1];
      expect(userMessage.blocks).toHaveLength(2);
      expect(userMessage.blocks.map((b: any) => b.text)).toEqual([
        "会话A完成",
        "进程B完成",
      ]);
      expect(userMessage.metadata.noticeSources).toEqual([
        { kind: "session_work", targetSessionId: "s-a" },
        { kind: "process_monitor", jobId: "job-b" },
      ]);
    });

    it("普通队列消息仍按原语义合并相邻 text 块", async () => {
      const first = makeItem("第一段", { kind: "session_work" });
      delete (first as any).metadata;
      const second = makeItem("第二段", { kind: "session_work" });
      delete (second as any).metadata;

      await (runner as any).executeQueueItem([first, second]);

      const userMessage = agentEngine.run.mock.calls[0][1];
      expect(userMessage.blocks).toHaveLength(1);
      expect(userMessage.blocks[0].text).toBe("第一段\n第二段");
      expect(userMessage.metadata?.noticeSources).toBeUndefined();
    });

    it("带 source 的块与无 source 的块混排时不合并，source 数对不上就丢弃", async () => {
      const legacy = makeItem("旧通知", { kind: "session_work" });
      delete (legacy as any).metadata;
      const notice = makeItem("新通知", {
        kind: "session_work",
        targetSessionId: "s-a",
      });

      await (runner as any).executeQueueItem([legacy, notice]);

      const userMessage = agentEngine.run.mock.calls[0][1];
      // 保留块边界，避免把两个通知合并后套用第一个 block 的 source
      expect(userMessage.blocks).toHaveLength(2);
      expect(userMessage.metadata?.noticeSources).toBeUndefined();
    });
  });
});
