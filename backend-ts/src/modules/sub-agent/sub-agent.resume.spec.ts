import { SubAgentManager, type SubAgentResult } from "./sub-agent.manager";
import type { WorkStartSpec } from "../work/work.types";

/**
 * 子 Agent 续聊（work_send → deliver）的 accept-only 契约：
 * - running / finishing：消息入子会话队列，返回 queued；
 * - idle：后台起新回合后立即返回 started，不等回合、不返回回复正文；
 * - 每次 idle 续聊都注册一个新的 Work run（同地址、新 generation），
 *   前端胶囊可见 running、work_stop 可取消、完成时走 work.settled 通知。
 */
describe("SubAgentManager 续聊 accept-only", () => {
  const PARENT = "sess-parent";
  const SUB = "session-sub-1";

  let manager: SubAgentManager;
  let specs: WorkStartSpec[];
  let registry: any;
  let chatRunner: any;
  let sessionStore: any;

  beforeEach(() => {
    specs = [];
    registry = {
      start: jest.fn((spec: WorkStartSpec) => {
        specs.push(spec);
        return {} as any;
      }),
      get: jest.fn(() => null),
      markObserved: jest.fn(),
    };
    chatRunner = {
      hasActiveStream: jest.fn().mockReturnValue(false),
      enqueueMessage: jest.fn().mockResolvedValue(undefined),
    };
    sessionStore = {
      get: jest.fn().mockResolvedValue({
        id: SUB,
        parentId: PARENT,
        title: "子代理",
        sessionType: "sub_agent",
      }),
    };
    manager = new SubAgentManager(
      sessionStore,
      chatRunner,
      { emit: () => {} } as any,
      {} as any,
      {} as any,
      registry,
    );
  });

  const runningResult = (): SubAgentResult => ({
    subSessionId: SUB,
    status: "running",
    content: "",
    jobId: SUB,
  });

  it("空闲时立即返回 accepted，不在本次调用里等待回合或返回回复", async () => {
    const sendMessage = jest
      .spyOn(manager as any, "sendMessage")
      .mockResolvedValue(runningResult());

    const receipt = await manager.deliver({
      parentSessionId: PARENT,
      sessionId: SUB,
      message: "继续",
    });

    expect(sendMessage).toHaveBeenCalledWith(
      {
        parentSessionId: PARENT,
        sessionId: SUB,
        message: "继续",
      },
      "background",
      undefined,
      { stopGeneration: 0 },
    );
    expect(receipt).toMatchObject({
      subSessionId: SUB,
      delivery: "started",
    });
    expect(receipt.output).toBeUndefined();
    expect(receipt.detail).toContain("completion notice");
  });

  it("收尾窗口内入队并立即返回 queued", async () => {
    const lifecycle: any = {
      finishing: true,
      stopped: false,
      done: Promise.resolve(),
      resolveDone: () => {},
    };
    (manager as any).lifecycles.set(SUB, lifecycle);

    const receipt = await manager.deliver({
      parentSessionId: PARENT,
      sessionId: SUB,
      message: "补充",
    });

    expect(receipt).toMatchObject({ delivery: "queued" });
    expect(receipt.detail).toContain("current run's next turn");
    // finishing 窗口立即入队：静默门必须能看到它，当前 run 才能覆盖补充回合
    expect(chatRunner.enqueueMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: SUB,
        source: { kind: "coordinator", senderSessionId: PARENT },
      }),
    );
  });

  it("settling 窗口内不抢旧队列，done 后重新 deliver 并走新 run", async () => {
    let resolveDone!: () => void;
    const lifecycle: any = {
      finishing: true,
      settling: true,
      stopped: false,
      done: new Promise<void>((resolve) => {
        resolveDone = resolve;
      }),
      resolveDone: () => resolveDone(),
    };
    (manager as any).lifecycles.set(SUB, lifecycle);
    const sendMessage = jest
      .spyOn(manager as any, "sendMessage")
      .mockResolvedValue(runningResult());

    const receipt = await manager.deliver({
      parentSessionId: PARENT,
      sessionId: SUB,
      message: "封口后补充",
    });

    expect(receipt).toMatchObject({ delivery: "queued" });
    expect(receipt.detail).toContain("settling");
    // 旧 run 已封口：不能入旧队列
    expect(chatRunner.enqueueMessage).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();

    // 旧 run 完成并释放 lifecycle 后，重新 deliver 走 idle 路径（新的 Work run）
    (manager as any).lifecycles.delete(SUB);
    resolveDone();
    await new Promise((resolve) => setImmediate(resolve));
    expect(sendMessage).toHaveBeenCalledWith(
      {
        parentSessionId: PARENT,
        sessionId: SUB,
        message: "封口后补充",
      },
      "background",
      undefined,
      { stopGeneration: 0 },
    );
  });

  it("stop 期间 settling 投递直接拒绝", async () => {
    const lifecycle: any = {
      finishing: true,
      settling: true,
      stopped: true,
      done: Promise.resolve(),
      resolveDone: () => {},
    };
    (manager as any).lifecycles.set(SUB, lifecycle);

    await expect(
      manager.deliver({
        parentSessionId: PARENT,
        sessionId: SUB,
        message: "停止后补充",
      }),
    ).rejects.toThrow(/stopping/);
  });

  it("stop 代际变化后，旧 deferred flush 不再启动新 run", async () => {
    let resolveDone!: () => void;
    const lifecycle: any = {
      finishing: true,
      settling: true,
      stopped: false,
      done: new Promise<void>((resolve) => {
        resolveDone = resolve;
      }),
      resolveDone: () => resolveDone(),
    };
    (manager as any).lifecycles.set(SUB, lifecycle);
    const sendMessage = jest
      .spyOn(manager as any, "sendMessage")
      .mockResolvedValue(runningResult());

    await manager.deliver({
      parentSessionId: PARENT,
      sessionId: SUB,
      message: "旧代际补充",
    });

    // 模拟 stop 已经递增代际（即使 deferred map 还没来得及清）
    (manager as any).bumpStopGeneration(SUB);
    (manager as any).lifecycles.delete(SUB);
    resolveDone();
    await new Promise((resolve) => setImmediate(resolve));

    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("空闲启动窗口 stop：创建 lifecycle 后复核代际，不启动流", async () => {
    await expect(
      manager.sendMessage(
        { parentSessionId: PARENT, sessionId: SUB, message: "启动中" },
        "background",
        undefined,
        { stopGeneration: 99 },
      ),
    ).rejects.toThrow(/stopped before it started/);
    expect(chatRunner.enqueueMessage).not.toHaveBeenCalled();
  });

  it("同一地址的新一轮 run 会注册新的 Work 记录", () => {
    const first = new Promise<any>(() => {});
    const second = new Promise<any>(() => {});

    const firstId = (manager as any).registerSubAgentJob(
      SUB,
      PARENT,
      "子代理",
      first,
    );
    const secondId = (manager as any).registerSubAgentJob(
      SUB,
      PARENT,
      "子代理",
      second,
    );

    expect(firstId).toBe(SUB);
    expect(secondId).toBe(SUB);
    expect(specs).toHaveLength(2);
    expect(specs[0]!.done).toBe(first);
    expect(specs[1]!.done).toBe(second);
    expect(specs[1]).toMatchObject({
      source: "subagent",
      address: SUB,
      addressKind: "session",
      ownerSessionId: PARENT,
      subjectSessionId: SUB,
      notify: true,
    });
  });

  it("旧 run 仍 running 时不另起记录（Registry 不允许同地址并发 run）", () => {
    registry.get.mockReturnValue({ status: "running" });
    const done = new Promise<any>(() => {});

    const firstId = (manager as any).registerSubAgentJob(
      SUB,
      PARENT,
      "子代理",
      done,
    );
    const secondId = (manager as any).registerSubAgentJob(
      SUB,
      PARENT,
      "子代理",
      new Promise<any>(() => {}),
    );

    expect(secondId).toBe(firstId);
    expect(specs).toHaveLength(1);
  });
});
