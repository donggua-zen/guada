import { WorkNotifierService } from "./work-notifier.service";
import { WorkRegistryService } from "./work-registry.service";
import {
  WorkSourceRegistry,
  registerCoreWorkSources,
} from "./work-source.registry";
import type { WorkOutcome, WorkStartSpec } from "./work.types";

/// <reference types="jest" />

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function flushAsync(times = 4): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

function makeSpec(
  overrides: Partial<WorkStartSpec> = {},
): { spec: WorkStartSpec; done: Deferred<WorkOutcome> } {
  const done = deferred<WorkOutcome>();
  const spec: WorkStartSpec = {
    source: "shell",
    label: "npm test",
    ownerSessionId: "s1",
    handle: "proc-1",
    read: jest.fn(async () => ({
      text: "all good",
      offset: 0,
      nextOffset: 8,
      size: 8,
      truncated: false,
    })),
    cancel: jest.fn(),
    done: done.promise,
    ...overrides,
  };
  return { spec, done };
}

describe("WorkNotifierService", () => {
  let registry: WorkRegistryService;
  let chatRunner: {
    hasActiveStream: jest.Mock;
    enqueueMessage: jest.Mock;
  };
  let notifier: WorkNotifierService;

  beforeEach(() => {
    const sources = new WorkSourceRegistry();
    registerCoreWorkSources(sources);
    registry = new WorkRegistryService({ emit: jest.fn() } as any, sources);
    chatRunner = {
      hasActiveStream: jest.fn(() => false),
      // 空闲路径：入队后由 ChatRunner 异步启动回合；除非模拟启动失败（onFailed），
      // 投递方在 enqueueMessage 返回后即确认交付。
      enqueueMessage: jest.fn(async () => undefined),
    };
    notifier = new WorkNotifierService(chatRunner as any, registry);
  });

  afterEach(() => {
    registry.onModuleDestroy();
  });

  it("空闲时立即投递一条完成通知，并标记 observed/delivered", async () => {
    const { spec, done } = makeSpec();
    const started = registry.start(spec);
    done.resolve({ status: "completed", exitCode: 0 });
    await flushAsync();

    await notifier.handleWorkSettled({
      ownerSessionId: "s1",
      work: registry.get(started.address, "s1")!,
      notify: true,
    });

    expect(chatRunner.enqueueMessage).toHaveBeenCalledTimes(1);
    const message = chatRunner.enqueueMessage.mock.calls[0][0];
    expect(message.sessionId).toBe("s1");
    expect(message.blocks[0].text).toContain("Background work");
    expect(message.blocks[0].text).toContain("all good");
    expect(registry.get(started.address, "s1")).toEqual(
      expect.objectContaining({
        observed: true,
        noticeStatus: "delivered",
        reported: true,
      }),
    );
  });

  it("会话忙碌时挂起，回合收尾再投递", async () => {
    const { spec, done } = makeSpec();
    const started = registry.start(spec);
    done.resolve({ status: "failed", detail: "boom" });
    await flushAsync();

    chatRunner.hasActiveStream.mockReturnValue(true);
    await notifier.handleWorkSettled({
      ownerSessionId: "s1",
      work: registry.get(started.address, "s1")!,
      notify: true,
    });
    expect(chatRunner.enqueueMessage).not.toHaveBeenCalled();
    expect(registry.get(started.address, "s1")!.noticeStatus).toBe("pending");

    chatRunner.hasActiveStream.mockReturnValue(false);
    await notifier.handleTurnFinished({
      sessionId: "s1",
      normalFinish: true,
    });
    expect(chatRunner.enqueueMessage).toHaveBeenCalledTimes(1);
    expect(registry.get(started.address, "s1")!.noticeStatus).toBe("delivered");
  });

  it("STEP_HANDOFF 落库成功后 ack，不重复投递", async () => {
    const { spec, done } = makeSpec();
    const started = registry.start(spec);
    done.resolve({ status: "completed" });
    await flushAsync();
    registry.markNoticePending(started.address);

    const appended: any[] = [];
    const publishStream = jest.fn(async () => undefined);
    await notifier.handleStepHandoffBoundary({
      sessionContext: {
        sessionId: "s1",
        generateMessageId: () => "m-notice",
        appendMessages: async (messages: any[]) => {
          appended.push(...messages);
        },
        publishStream,
      },
      iterationCount: 1,
      completedToolBatch: true,
    } as any);

    expect(appended).toHaveLength(1);
    expect(appended[0].content[0].text).toContain("all good");
    expect(publishStream).toHaveBeenCalled();
    expect(registry.get(started.address, "s1")!.noticeStatus).toBe("delivered");

    await notifier.handleStepHandoffBoundary({
      sessionContext: {
        sessionId: "s1",
        generateMessageId: () => "m-again",
        appendMessages: async () => undefined,
        publishStream,
      },
      iterationCount: 2,
      completedToolBatch: true,
    } as any);
    expect(appended).toHaveLength(1);
  });

  it("落库失败时恢复 pending，下一次收尾重投", async () => {
    const { spec, done } = makeSpec();
    const started = registry.start(spec);
    done.resolve({ status: "completed" });
    await flushAsync();
    registry.markNoticePending(started.address);

    await notifier.handleStepHandoffBoundary({
      sessionContext: {
        sessionId: "s1",
        generateMessageId: () => "m-fail",
        appendMessages: async () => {
          throw new Error("disk full");
        },
        publishStream: jest.fn(async () => undefined),
      },
      iterationCount: 1,
      completedToolBatch: true,
    } as any);

    expect(registry.get(started.address, "s1")!.noticeStatus).toBe("pending");

    await notifier.handleTurnFinished({
      sessionId: "s1",
      normalFinish: true,
    });
    expect(chatRunner.enqueueMessage).toHaveBeenCalledTimes(1);
  });

  it("STEP_HANDOFF 构建中被中止：不落库，通知回 pending", async () => {
    const controller = new AbortController();
    const { spec, done } = makeSpec({
      read: jest.fn(async () => {
        controller.abort();
        return {
          text: "late output",
          offset: 0,
          nextOffset: 11,
          size: 11,
          truncated: false,
        };
      }),
    });
    const started = registry.start(spec);
    done.resolve({ status: "completed" });
    await flushAsync();
    registry.markNoticePending(started.address);

    const appendMessages = jest.fn(async () => undefined);
    await notifier.handleStepHandoffBoundary({
      sessionContext: {
        sessionId: "s1",
        generateMessageId: () => "m-abort",
        appendMessages,
        publishStream: jest.fn(async () => undefined),
      },
      abortSignal: controller.signal,
      iterationCount: 1,
      completedToolBatch: true,
    } as any);

    expect(appendMessages).not.toHaveBeenCalled();
    expect(registry.get(started.address, "s1")!.noticeStatus).toBe("pending");
  });

  it("多通知批次构建中被中止：已构建的 claim 也一并退回 pending", async () => {
    const controller = new AbortController();
    const read = jest.fn(async () => {
      // 第一条构建读取期间用户按停止：read 内部复查 abort 后抛 AbortError
      controller.abort();
      return {
        text: "late output",
        offset: 0,
        nextOffset: 11,
        size: 11,
        truncated: false,
      };
    });
    const first = makeSpec({ read });
    const second = makeSpec({ read });
    const a = registry.start(first.spec);
    const b = registry.start(second.spec);
    first.done.resolve({ status: "completed" });
    second.done.resolve({ status: "completed" });
    await flushAsync();
    registry.markNoticePending(a.address);
    registry.markNoticePending(b.address);

    const appendMessages = jest.fn(async () => undefined);
    await notifier.handleStepHandoffBoundary({
      sessionContext: {
        sessionId: "s1",
        generateMessageId: () => "m-abort-batch",
        appendMessages,
        publishStream: jest.fn(async () => undefined),
      },
      abortSignal: controller.signal,
      iterationCount: 1,
      completedToolBatch: true,
    } as any);

    expect(appendMessages).not.toHaveBeenCalled();
    // 关键：不能只退还没开始构建的那条，已进 built 的也必须退回
    expect(registry.get(a.address, "s1")!.noticeStatus).toBe("pending");
    expect(registry.get(b.address, "s1")!.noticeStatus).toBe("pending");
  });

  it("边界落库失败：整批退回 pending", async () => {
    const first = makeSpec();
    const second = makeSpec();
    const a = registry.start(first.spec);
    const b = registry.start(second.spec);
    first.done.resolve({ status: "completed" });
    second.done.resolve({ status: "completed" });
    await flushAsync();
    registry.markNoticePending(a.address);
    registry.markNoticePending(b.address);

    await notifier.handleStepHandoffBoundary({
      sessionContext: {
        sessionId: "s1",
        generateMessageId: () => "m-append-fail",
        appendMessages: async () => {
          throw new Error("disk full");
        },
        publishStream: jest.fn(async () => undefined),
      },
      iterationCount: 1,
      completedToolBatch: true,
    } as any);

    expect(registry.get(a.address, "s1")!.noticeStatus).toBe("pending");
    expect(registry.get(b.address, "s1")!.noticeStatus).toBe("pending");
  });

  it("单条读取失败（非中止）：降级为纯状态正文，仍整批投递（不丢通知）", async () => {
    const read = jest
      .fn()
      .mockRejectedValueOnce(new Error("read boom"))
      .mockResolvedValue({
        text: "ok output",
        offset: 0,
        nextOffset: 9,
        size: 9,
        truncated: false,
      });
    const first = makeSpec({ read });
    const second = makeSpec({ read });
    const a = registry.start(first.spec);
    const b = registry.start(second.spec);
    first.done.resolve({ status: "completed" });
    second.done.resolve({ status: "completed" });
    await flushAsync();
    registry.markNoticePending(a.address);
    registry.markNoticePending(b.address);

    const appended: any[] = [];
    await notifier.handleStepHandoffBoundary({
      sessionContext: {
        sessionId: "s1",
        generateMessageId: () => "m-degraded",
        appendMessages: async (messages: any[]) => {
          appended.push(...messages);
        },
        publishStream: jest.fn(async () => undefined),
      },
      iterationCount: 1,
      completedToolBatch: true,
    } as any);

    // 读取失败只降级正文（附日志/重读指引），不阻止投递
    expect(appended).toHaveLength(1);
    expect(appended[0].content).toHaveLength(2);
    expect(registry.get(a.address, "s1")!.noticeStatus).toBe("delivered");
    expect(registry.get(b.address, "s1")!.noticeStatus).toBe("delivered");
  });

  it("混合批次（3 session + 1 shell）每个 block 保留自己的 source", async () => {
    const sessionWorks = ["s-a", "s-b", "s-c"].map((address, index) => {
      const { spec, done } = makeSpec({
        source: "session",
        address,
        addressKind: "session",
        subjectSessionId: address,
        label: `委派${index + 1}`,
        handle: undefined,
      });
      const started = registry.start(spec);
      return { started, done };
    });
    const shell = makeSpec({
      source: "shell",
      label: "npm test",
      handle: "proc-1",
    });
    const shellStarted = registry.start(shell.spec);

    chatRunner.hasActiveStream.mockReturnValue(true);
    for (const work of sessionWorks) {
      work.done.resolve({ status: "completed" });
      await flushAsync();
      await notifier.handleWorkSettled({
        ownerSessionId: "s1",
        work: registry.get(work.started.address, "s1")!,
        notify: true,
      });
      expect(registry.get(work.started.address, "s1")!.noticeStatus).toBe(
        "pending",
      );
    }
    shell.done.resolve({ status: "completed", exitCode: 0 });
    await flushAsync();
    await notifier.handleWorkSettled({
      ownerSessionId: "s1",
      work: registry.get(shellStarted.address, "s1")!,
      notify: true,
    });

    chatRunner.hasActiveStream.mockReturnValue(false);
    await notifier.handleTurnFinished({ sessionId: "s1", normalFinish: true });

    expect(chatRunner.enqueueMessage).toHaveBeenCalledTimes(1);
    const message = chatRunner.enqueueMessage.mock.calls[0][0];
    expect(message.blocks).toHaveLength(4);
    expect(message.metadata.noticeSources).toHaveLength(4);

    const sources = message.metadata.noticeSources as Array<Record<string, any>>;
    const sessionSources = sources.filter((s) => s.kind === "session_work");
    const processSources = sources.filter((s) => s.kind === "process_monitor");
    expect(sessionSources.map((s) => s.targetSessionId).sort()).toEqual([
      "s-a",
      "s-b",
      "s-c",
    ]);
    expect(processSources).toHaveLength(1);
    // message-level 代表值仍是混合批次的兼容投影
    expect(message.source.kind).toBe("process_monitor");
  });

  it("同 owner 的多个 session 通知各自跳转自己的会话", async () => {
    const works = ["s-a", "s-b", "s-c"].map((address) => {
      const { spec, done } = makeSpec({
        source: "session",
        address,
        addressKind: "session",
        subjectSessionId: address,
        label: address,
        handle: undefined,
      });
      return { started: registry.start(spec), done };
    });

    chatRunner.hasActiveStream.mockReturnValue(true);
    for (const work of works) {
      work.done.resolve({ status: "completed" });
      await flushAsync();
      await notifier.handleWorkSettled({
        ownerSessionId: "s1",
        work: registry.get(work.started.address, "s1")!,
        notify: true,
      });
    }

    chatRunner.hasActiveStream.mockReturnValue(false);
    await notifier.handleTurnFinished({ sessionId: "s1", normalFinish: true });

    const message = chatRunner.enqueueMessage.mock.calls[0][0];
    expect(message.source.kind).toBe("session_work");
    const sources = message.metadata.noticeSources as Array<Record<string, any>>;
    expect(sources).toHaveLength(3);
    expect(sources.every((s) => s.kind === "session_work")).toBe(true);
    expect(sources.map((s) => s.targetSessionId).sort()).toEqual([
      "s-a",
      "s-b",
      "s-c",
    ]);
    // 每个 block 只带自己的正文，与 source 一一对应
    expect(message.blocks).toHaveLength(3);
    expect(message.blocks[1].text).toContain("s-b");
  });

  it("启动失败（onFailed）：通知回退为 pending，可再次投递", async () => {
    const { spec, done } = makeSpec();
    const started = registry.start(spec);
    done.resolve({ status: "completed" });
    await flushAsync();

    // 入队成功但回合启动失败（非忙碌错误，不会重试）
    chatRunner.enqueueMessage.mockImplementationOnce(async (params: any) => {
      params?.onFailed?.(new Error("MODEL_NOT_RESOLVED"));
    });

    await notifier.handleWorkSettled({
      ownerSessionId: "s1",
      work: registry.get(started.address, "s1")!,
      notify: true,
    });

    const snapshot = registry.get(started.address, "s1")!;
    expect(snapshot.noticeStatus).toBe("pending");
    expect(snapshot.observed).toBe(false);
    // 下一回合还能重新投递
    await notifier.handleTurnFinished({ sessionId: "s1", normalFinish: true });
    expect(registry.get(started.address, "s1")!.noticeStatus).toBe("delivered");
  });
});
