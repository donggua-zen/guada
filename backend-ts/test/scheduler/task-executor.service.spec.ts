import { TaskExecutorService } from "../../src/modules/scheduler/task-executor.service";
import { ASSISTANT_SESSION_ID } from "../../src/modules/personal-assistant/personal-assistant.constants";
import { ASSISTANT_PROACTIVE_INTERCEPT_HOOK } from "../../src/modules/personal-assistant/proactive/assistant-proactive.types";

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
  let eventBus: any;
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
    eventBus = {
      emit: jest.fn(),
      serial: jest.fn(async (_event: string, _payload: any, fallback: () => any) =>
        fallback(),
      ),
    };
    service = new TaskExecutorService(
      {} as any,
      chatRunner,
      eventBus,
      storage,
      {} as any,
      {} as any,
    );
    jest
      .spyOn(service as any, "prepareSession")
      .mockResolvedValue({ sessionId: "s1" });
  });

  it.each([
    { reason: "completed", status: "completed", error: null, cancelled: undefined },
    { reason: "error", status: "failed", error: "回合结束原因: error", cancelled: undefined },
    { reason: "user_cancel", status: "failed", error: "回合结束原因: user_cancel", cancelled: true },
  ])("execute 回调 $reason：保留结算日志，只给用户停止事件加 cancelled", async ({ reason, status, error, cancelled }) => {
    const task = makeTask();
    await service.execute(task);
    await flushAsync();

    expect(chatRunner.enqueueMessage).toHaveBeenCalledTimes(1);
    expect(logs[0]).toMatchObject({ status: "running" });

    const callbacks = chatRunner.enqueueMessage.mock.calls[0][0].callbacks;
    callbacks.onComplete(reason);
    await flushAsync();

    expect(logs[0]).toMatchObject({ status, error });
    expect(logs[0]).not.toHaveProperty("cancelled");
    expect(eventBus.emit).toHaveBeenCalledTimes(1);
    expect(eventBus.emit).toHaveBeenCalledWith(
      "scheduler.task_finished",
      expect.objectContaining({ taskId: task.id, sessionId: "s1", status, error }),
    );
    expect(eventBus.emit.mock.calls[0][1].cancelled).toBe(cancelled);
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

  it("proactive assistant task routes through intercept hook instead of raw enqueue", async () => {
    (service as any).prepareSession.mockResolvedValue({
      sessionId: ASSISTANT_SESSION_ID,
    });
    eventBus.serial.mockImplementationOnce(async (_event: string, payload: any) => {
      payload.callbacks.onComplete("completed");
      return { handled: true };
    });

    await service.execute(
      makeTask({ proactive: true, name: "assistant check" }),
    );
    await flushAsync();

    expect(eventBus.serial).toHaveBeenCalledWith(
      ASSISTANT_PROACTIVE_INTERCEPT_HOOK,
      expect.objectContaining({
        sessionId: ASSISTANT_SESSION_ID,
        trigger: expect.objectContaining({
          kind: "schedule",
          sourceId: "task-1",
          content: "summarize",
        }),
      }),
      expect.any(Function),
    );
    expect(chatRunner.enqueueMessage).not.toHaveBeenCalled();
    expect(logs[0].status).toBe("completed");
    expect(storage.updateTask).toHaveBeenCalledWith(
      "task-1",
      expect.objectContaining({ lastRunAt: expect.any(String) }),
    );
  });

  it("proactive task falls back to raw enqueue when hook does not handle", async () => {
    (service as any).prepareSession.mockResolvedValue({
      sessionId: ASSISTANT_SESSION_ID,
    });
    eventBus.serial.mockImplementationOnce(async (_e: string, _p: any, fb: any) =>
      fb(),
    );

    await service.execute(makeTask({ proactive: true }));
    await flushAsync();

    expect(chatRunner.enqueueMessage).toHaveBeenCalledTimes(1);
  });
});
