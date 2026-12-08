import { TaskExecutorService } from "../../src/modules/scheduler/task-executor.service";

/// <reference types="jest" />

function makeTask(overrides: Record<string, any> = {}): any {
  return {
    id: "task-1",
    name: "daily report",
    prompt: "summarize",
    scheduleType: "cron",
    cronExpression: "0 9 * * *",
    maxRetries: 0,
    retryInterval: 1,
    ...overrides,
  };
}

async function flushAsync(times = 6): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

describe("TaskExecutorService (scheduler 不注册 work)", () => {
  let service: TaskExecutorService;
  let chatRunner: any;
  let storage: any;
  let logs: any[];

  beforeEach(() => {
    logs = [];
    chatRunner = {
      enqueueMessage: jest.fn(async () => undefined),
      cancelStream: jest.fn(),
      peekQueuedMessage: jest.fn(() => []),
    };
    storage = {
      createLog: jest.fn(async (log: any) => {
        logs.push(log);
      }),
      updateLog: jest.fn(async (id: string, patch: any) => {
        const log = logs.find((entry) => entry.id === id);
        if (log) Object.assign(log, patch);
      }),
      getLogsByTaskId: jest.fn(async () => logs),
      updateTask: jest.fn(async () => undefined),
      getTaskById: jest.fn(async () => makeTask()),
      cleanupOldLogs: jest.fn(async () => undefined),
    };
    service = new TaskExecutorService(
      {} as any,
      chatRunner,
      { emit: jest.fn() } as any,
      storage,
      {} as any,
      {} as any,
    );
    jest
      .spyOn(service as any, "prepareSession")
      .mockResolvedValue({ sessionId: "s1" });
  });

  it("execute 投递消息；回合完成回调回填日志状态", async () => {
    const task = makeTask();
    await service.execute(task);
    await flushAsync();

    expect(chatRunner.enqueueMessage).toHaveBeenCalledTimes(1);
    expect(logs[0]).toMatchObject({ status: "running" });

    const callbacks = chatRunner.enqueueMessage.mock.calls[0][0].callbacks;
    callbacks.onComplete("completed");
    await flushAsync();

    expect(logs[0].status).toBe("completed");
  });

  it("enqueue 最终失败时日志结算 failed", async () => {
    chatRunner.enqueueMessage.mockRejectedValue(
      Object.assign(new Error("session busy"), {
        response: { code: "SESSION_BUSY" },
      }),
    );

    await service.execute(makeTask({ maxRetries: 0 }));
    await flushAsync();

    expect(logs[0].status).toBe("failed");
  });
});
