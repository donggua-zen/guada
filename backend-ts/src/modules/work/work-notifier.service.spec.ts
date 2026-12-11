import { WorkNotifierService } from "./work-notifier.service";
import type { WorkNoticePayload } from "./work-notice.types";

describe("WorkNotifierService（单通道触发）", () => {
  const work = {
    address: "job-1",
    runId: "run-1",
    ownerSessionId: "s1",
    source: "shell",
    sourceLabel: "shell",
    label: "npm test",
    status: "completed",
    observed: false,
  } as any;

  const payload: WorkNoticePayload = {
    blocks: [{ type: "text", text: "<system_reminder>x</system_reminder>" }],
    noticeSources: [
      { kind: "process_monitor", processId: "p1", jobId: "job-1" },
    ],
    messageSource: { kind: "process_monitor", processId: "p1", jobId: "job-1" },
    queueSource: { kind: "process_monitor", processId: "p1", jobId: "job-1" },
  };

  let registry: any;
  let chatRunner: any;
  let builder: any;
  let outbox: any;
  let notifier: WorkNotifierService;

  beforeEach(() => {
    registry = {
      isShuttingDown: jest.fn(() => false),
      hasActiveReadConsumer: jest.fn(() => false),
      releaseReadDelivery: jest.fn(),
    };
    chatRunner = { hasActiveStream: jest.fn(() => false) };
    builder = {
      build: jest.fn(async () => ({
        payload,
        contentClaim: { address: "job-1", runId: "run-1" },
      })),
    };
    outbox = {
      enqueue: jest.fn(async () => undefined),
      flush: jest.fn(async () => ({
        delivered: 0,
        cancelled: 0,
        failed: 0,
      })),
    };
    notifier = new WorkNotifierService(
      chatRunner as any,
      registry as any,
      builder as any,
      outbox as any,
    );
  });

  it("settle 且 owner 空闲：build → enqueue → flush(enqueue)", async () => {
    await notifier.handleWorkSettled({
      ownerSessionId: "s1",
      work,
      notify: true,
    });

    expect(registry.hasActiveReadConsumer).toHaveBeenCalled();
    expect(builder.build).toHaveBeenCalledWith(work);
    expect(outbox.enqueue).toHaveBeenCalledWith({
      work,
      payload,
      contentClaim: { address: "job-1", runId: "run-1" },
    });
    expect(outbox.flush).toHaveBeenCalledWith("s1", "enqueue");
  });

  it("settle 且 owner 忙碌：只 enqueue，不 flush", async () => {
    chatRunner.hasActiveStream.mockReturnValue(true);

    await notifier.handleWorkSettled({
      ownerSessionId: "s1",
      work,
      notify: true,
    });

    expect(outbox.enqueue).toHaveBeenCalled();
    expect(outbox.flush).not.toHaveBeenCalled();
  });

  it("已有 read consumer：不 build、不 enqueue", async () => {
    registry.hasActiveReadConsumer.mockReturnValue(true);

    await notifier.handleWorkSettled({
      ownerSessionId: "s1",
      work,
      notify: true,
    });

    expect(builder.build).not.toHaveBeenCalled();
    expect(outbox.enqueue).not.toHaveBeenCalled();
  });

  it("builder skip：不 enqueue", async () => {
    builder.build.mockResolvedValue({ skip: true });

    await notifier.handleWorkSettled({
      ownerSessionId: "s1",
      work,
      notify: true,
    });

    expect(outbox.enqueue).not.toHaveBeenCalled();
  });

  it("enqueue 抛错：释放 contentClaim", async () => {
    outbox.enqueue.mockRejectedValue(new Error("db down"));

    await notifier.handleWorkSettled({
      ownerSessionId: "s1",
      work,
      notify: true,
    });

    expect(registry.releaseReadDelivery).toHaveBeenCalledWith({
      address: "job-1",
      runId: "run-1",
    });
  });

  it("notify=false / already observed / shutdown：不产生行", async () => {
    await notifier.handleWorkSettled({
      ownerSessionId: "s1",
      work,
      notify: false,
    });
    await notifier.handleWorkSettled({
      ownerSessionId: "s1",
      work: { ...work, observed: true },
      notify: true,
    });
    registry.isShuttingDown.mockReturnValue(true);
    await notifier.handleWorkSettled({
      ownerSessionId: "s1",
      work,
      notify: true,
    });

    expect(outbox.enqueue).not.toHaveBeenCalled();
  });

  it("STEP_HANDOFF：flush(inject) 并带 sessionContext/turnId/signal", async () => {
    const sessionContext = { sessionId: "s1" };
    const abortSignal = new AbortController().signal;
    await notifier.handleStepHandoffBoundary({
      sessionContext,
      turnId: "turn-1",
      abortSignal,
      completedToolBatch: true,
      iterationCount: 1,
    } as any);

    expect(outbox.flush).toHaveBeenCalledWith("s1", "inject", {
      sessionContext,
      turnId: "turn-1",
      signal: abortSignal,
    });
  });

  it("STEP_HANDOFF abort：不 flush", async () => {
    const controller = new AbortController();
    controller.abort();
    await notifier.handleStepHandoffBoundary({
      sessionContext: { sessionId: "s1" },
      abortSignal: controller.signal,
      completedToolBatch: true,
      iterationCount: 1,
    } as any);

    expect(outbox.flush).not.toHaveBeenCalled();
  });

  it("turn_finished：仅 normalFinish 时 flush(enqueue)", async () => {
    await notifier.handleTurnFinished({
      sessionId: "s1",
      normalFinish: false,
    });
    expect(outbox.flush).not.toHaveBeenCalled();

    await notifier.handleTurnFinished({
      sessionId: "s1",
      normalFinish: true,
    });
    expect(outbox.flush).toHaveBeenCalledWith("s1", "enqueue");
  });
});
