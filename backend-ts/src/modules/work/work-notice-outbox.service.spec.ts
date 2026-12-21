import { WorkNoticeOutboxService } from "./work-notice-outbox.service";
import { InMemoryWorkNoticeStore } from "./work-notice.store";
import type { WorkNoticePayload } from "./work-notice.types";

function payload(address: string): WorkNoticePayload {
  return {
    blocks: [{ type: "text", text: `<system_reminder>${address}</system_reminder>` }],
    noticeSources: [
      { kind: "process_monitor", processId: address, jobId: address },
    ],
    messageSource: {
      kind: "process_monitor",
      processId: address,
      jobId: address,
    },
    queueSource: {
      kind: "process_monitor",
      processId: address,
      jobId: address,
    },
  };
}

function work(address: string, runId: string, observed = false) {
  return {
    address,
    runId,
    ownerSessionId: "s1",
    source: "shell",
    sourceLabel: "shell",
    label: address,
    status: "completed",
    observed,
  } as any;
}

describe("WorkNoticeOutboxService（单通道）", () => {
  let store: InMemoryWorkNoticeStore;
  let registry: any;
  let chatRunner: any;
  let outbox: WorkNoticeOutboxService;

  beforeEach(() => {
    store = new InMemoryWorkNoticeStore();
    registry = {
      get: jest.fn((address: string) => ({
        address,
        runId: "run-1",
        observed: false,
      })),
      markObserved: jest.fn(),
      releaseReadDelivery: jest.fn(),
    };
    chatRunner = {
      enqueueMessage: jest.fn(async () => undefined),
    };
    outbox = new WorkNoticeOutboxService(
      registry as any,
      chatRunner as any,
      store,
    );
  });

  it("enqueue → flush(enqueue)：整批一条消息，接受即 delivered/observed", async () => {
    const claim = { address: "job-1", runId: "run-1" };
    await outbox.enqueue({
      work: work("job-1", "run-1"),
      payload: payload("job-1"),
      contentClaim: claim,
    });

    const result = await outbox.flush("s1", "enqueue");

    expect(result.delivered).toBe(1);
    expect(chatRunner.enqueueMessage).toHaveBeenCalledTimes(1);
    expect(chatRunner.enqueueMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "s1",
        blocks: payload("job-1").blocks,
        metadata: { noticeSources: payload("job-1").noticeSources },
      }),
    );
    expect((await store.list("s1"))[0]!.status).toBe("delivered");
    expect(registry.markObserved).toHaveBeenCalledWith({
      address: "job-1",
      runId: "run-1",
    });
    expect(registry.releaseReadDelivery).toHaveBeenCalledWith(claim);
  });

  it("enqueue 失败：行回 pending，保留 contentClaim 等重试", async () => {
    chatRunner.enqueueMessage.mockRejectedValue(new Error("queue down"));
    const claim = { address: "job-1", runId: "run-1" };
    await outbox.enqueue({
      work: work("job-1", "run-1"),
      payload: payload("job-1"),
      contentClaim: claim,
    });

    const result = await outbox.flush("s1", "enqueue");

    expect(result.failed).toBe(1);
    expect((await store.list("s1"))[0]!.status).toBe("pending");
    expect(registry.markObserved).not.toHaveBeenCalled();
    expect(registry.releaseReadDelivery).not.toHaveBeenCalled();
  });

  it("flush 前已 observed：行取消并释放 claim", async () => {
    const claim = { address: "job-1", runId: "run-1" };
    await outbox.enqueue({
      work: work("job-1", "run-1"),
      payload: payload("job-1"),
      contentClaim: claim,
    });
    registry.get.mockReturnValue({
      address: "job-1",
      runId: "run-1",
      observed: true,
    });

    const result = await outbox.flush("s1", "enqueue");

    expect(result.delivered).toBe(0);
    expect(chatRunner.enqueueMessage).not.toHaveBeenCalled();
    expect((await store.list("s1"))[0]!.status).toBe("cancelled");
    expect(registry.releaseReadDelivery).toHaveBeenCalledWith(claim);
  });

  it("flush(inject)：append 后 delivered，publish 失败不回滚", async () => {
    const sessionContext = {
      generateMessageId: () => "m-notice",
      appendMessages: jest.fn(async () => undefined),
      publishStream: jest.fn(async () => {
        throw new Error("no live stream");
      }),
    };
    const claim = { address: "job-1", runId: "run-1" };
    await outbox.enqueue({
      work: work("job-1", "run-1"),
      payload: payload("job-1"),
      contentClaim: claim,
    });

    const result = await outbox.flush("s1", "inject", {
      sessionContext: sessionContext as any,
      turnId: "turn-1",
    });

    expect(result.delivered).toBe(1);
    expect(sessionContext.appendMessages).toHaveBeenCalledWith([
      expect.objectContaining({
        id: "m-notice",
        role: "user",
        metadata: expect.objectContaining({
          noticeSources: payload("job-1").noticeSources,
        }),
      }),
    ]);
    expect((await store.list("s1"))[0]!.status).toBe("delivered");
    expect(registry.markObserved).toHaveBeenCalled();
    expect(registry.releaseReadDelivery).toHaveBeenCalledWith(claim);
  });

  it("flush(inject) append 失败：回 pending，不 observed，保留 claim", async () => {
    const sessionContext = {
      generateMessageId: () => "m-notice",
      appendMessages: jest.fn(async () => {
        throw new Error("disk full");
      }),
      publishStream: jest.fn(),
    };
    const claim = { address: "job-1", runId: "run-1" };
    await outbox.enqueue({
      work: work("job-1", "run-1"),
      payload: payload("job-1"),
      contentClaim: claim,
    });

    const result = await outbox.flush("s1", "inject", {
      sessionContext: sessionContext as any,
    });

    expect(result.failed).toBe(1);
    expect((await store.list("s1"))[0]!.status).toBe("pending");
    expect(registry.markObserved).not.toHaveBeenCalled();
    expect(registry.releaseReadDelivery).not.toHaveBeenCalled();
  });

  it("同 owner 并发 flush 不重复入队", async () => {
    let release!: () => void;
    chatRunner.enqueueMessage.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    await outbox.enqueue({
      work: work("job-1", "run-1"),
      payload: payload("job-1"),
    });

    const first = outbox.flush("s1", "enqueue");
    const second = outbox.flush("s1", "enqueue");
    await new Promise((r) => setImmediate(r));
    release();
    await Promise.all([first, second]);

    expect(chatRunner.enqueueMessage).toHaveBeenCalledTimes(1);
  });

  it("迟到的旧 run enqueue 不会取消新 run 的行", async () => {
    registry.get.mockReturnValue({
      address: "job-1",
      runId: "run-old",
      observed: false,
    });
    await outbox.enqueue({
      work: work("job-1", "run-old"),
      payload: payload("job-1"),
    });

    registry.get.mockReturnValue({
      address: "job-1",
      runId: "run-new",
      observed: false,
    });
    await outbox.enqueue({
      work: work("job-1", "run-new"),
      payload: payload("job-1"),
    });

    const result = await outbox.flush("s1", "enqueue");

    expect(result.delivered).toBe(1);
    expect(chatRunner.enqueueMessage).toHaveBeenCalledTimes(1);
    const rows = await store.list("s1");
    expect(rows.find((row) => row.runId === "run-old")?.status).toBe(
      "cancelled",
    );
    expect(rows.find((row) => row.runId === "run-new")?.status).toBe(
      "delivered",
    );
  });

  it("多行合并成一条消息", async () => {
    registry.get.mockImplementation((address: string) => ({
      address,
      runId: address === "job-1" ? "run-1" : "run-2",
      observed: false,
    }));
    await outbox.enqueue({
      work: work("job-1", "run-1"),
      payload: payload("job-1"),
    });
    await outbox.enqueue({
      work: work("job-2", "run-2"),
      payload: payload("job-2"),
    });

    await outbox.flush("s1", "enqueue");

    expect(chatRunner.enqueueMessage).toHaveBeenCalledTimes(1);
    expect(chatRunner.enqueueMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        blocks: [
          ...payload("job-1").blocks,
          ...payload("job-2").blocks,
        ],
        metadata: {
          noticeSources: [
            ...payload("job-1").noticeSources,
            ...payload("job-2").noticeSources,
          ],
        },
      }),
    );
  });

  it("session.deleted：取消 pending 行并释放 claim", async () => {
    const claim = { address: "job-1", runId: "run-1" };
    await outbox.enqueue({
      work: work("job-1", "run-1"),
      payload: payload("job-1"),
      contentClaim: claim,
    });

    await outbox.handleSessionDeleted({ sessionId: "s1" });

    expect((await store.list("s1"))[0]!.status).toBe("cancelled");
    expect(registry.releaseReadDelivery).toHaveBeenCalledWith(claim);
  });

  it("assistant owner enqueue routes through proactive intercept hook", async () => {
    const eventBus = {
      serial: jest.fn(async (_event: string, payload: any) => {
        expect(payload.sessionId).toBe("assistant");
        expect(payload.trigger).toMatchObject({
          kind: "work",
          sourceId: "run-1",
          content: expect.stringContaining("job-1"),
        });
        return { handled: true };
      }),
    };
    const assistantOutbox = new WorkNoticeOutboxService(
      registry as any,
      chatRunner as any,
      store,
      eventBus as any,
    );
    const assistantWork = {
      ...work("job-1", "run-1"),
      ownerSessionId: "assistant",
    };
    await assistantOutbox.enqueue({
      work: assistantWork,
      payload: payload("job-1"),
    });

    const result = await assistantOutbox.flush("assistant", "enqueue");

    expect(result.delivered).toBe(1);
    expect(eventBus.serial).toHaveBeenCalledWith(
      "assistant.proactive.intercept",
      expect.any(Object),
      expect.any(Function),
    );
    expect(chatRunner.enqueueMessage).not.toHaveBeenCalled();
    expect((await store.list("assistant"))[0]!.status).toBe("delivered");
  });
});
