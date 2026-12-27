/**
 * 维护流占用与聊天相同的会话锁，却不经过 runAgentEngine 的 finally。
 * 用真实 Nest 事件订阅和流管理器跑完整收尾，不能手动调用 drain/settle 掩盖漏唤醒。
 */
import { EventEmitter2, EventEmitterModule } from "@nestjs/event-emitter";
import { Test, TestingModule } from "@nestjs/testing";
import { setImmediate as tick } from "node:timers/promises";
import { EventBusService } from "../../src/common/events/event-bus.service";
import type { StreamStatusChangedEvent } from "../../src/common/events/stream.events";
import { AgentEngine } from "../../src/modules/chat/agent-engine.service";
import { ChatRunnerService } from "../../src/modules/chat/chat-runner.service";
import { CompactionCancelledError } from "../../src/modules/chat/compaction/compaction-cancelled.error";
import { CompactionCoordinatorService } from "../../src/modules/chat/compaction/compaction-coordinator.service";
import { CompactionService } from "../../src/modules/chat/compaction/compaction.service";
import { ToolImagePruneService } from "../../src/modules/chat/compaction/tool-image-prune.service";
import { SessionContextFactory } from "../../src/modules/chat/session-context.factory";
import { SessionStreamManager } from "../../src/modules/chat/session-stream.manager";
import { SessionService } from "../../src/modules/chat/session.service";
import { UserInputQueueService } from "../../src/modules/chat/user-input-queue.service";

const sid = "maintenance-test";

function pendingWork() {
  let finish!: () => void;
  let fail!: (error: Error) => void;
  const promise = new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  return { promise, finish, fail };
}

describe("维护流结束后调度排队消息", () => {
  let moduleRef: TestingModule;
  let service: SessionService;
  let streams: SessionStreamManager;
  let queue: UserInputQueueService;
  let runner: ChatRunnerService;
  let work: ReturnType<typeof pendingWork>;
  let statuses: string[];
  let sent: string[];

  beforeEach(async () => {
    work = pendingWork();
    statuses = [];
    sent = [];
    const context = { sessionId: sid, sessionType: "web", publishStream: jest.fn() };
    const agent = {
      run: async (_ctx: unknown, message: { content?: string; blocks?: { text?: string }[] }) => {
        sent.push(message.content ?? message.blocks?.[0]?.text ?? "");
        await tick(); // 对话在后台运行，等启动成功出队后再结束这一轮
        return { finishReason: "stop" };
      },
    };
    moduleRef = await Test.createTestingModule({
      imports: [EventEmitterModule.forRoot()],
      providers: [
        EventBusService, SessionService, SessionStreamManager, UserInputQueueService,
        ChatRunnerService, CompactionCoordinatorService,
        { provide: SessionContextFactory, useValue: { createFromSession: async () => context } },
        { provide: AgentEngine, useValue: agent },
        { provide: CompactionService, useValue: {
          compress: async () => {
            await work.promise;
            return { messages: [], compacted: false, replaced: false };
          },
        } },
        { provide: ToolImagePruneService, useValue: { prune: () => work.promise } },
      ],
    }).useMocker(() => ({})).compile();
    await moduleRef.init();
    service = moduleRef.get(SessionService);
    streams = moduleRef.get(SessionStreamManager);
    queue = moduleRef.get(UserInputQueueService);
    runner = moduleRef.get(ChatRunnerService);
    const session = { id: sid, settings: {}, sessionType: "web" };
    jest.spyOn(service as any, "hydrateSession").mockResolvedValue(session);
    jest.spyOn(service, "getSessionById").mockResolvedValue(session);
    jest.spyOn(service, "updateLastActiveAt").mockResolvedValue(null);
    moduleRef.get(EventEmitter2).on("stream.status_changed", (e: StreamStatusChangedEvent) => {
      statuses.push(`${e.payload.kind ?? "chat"}:${e.payload.status}`);
    });
  });

  afterEach(async () => { await moduleRef?.close(); });

  function add(content: string) {
    return queue.enqueue({ sessionId: sid, content }).item.id;
  }

  it("手动压缩（含无需替换的成功）释放锁后，每条消息只启动一次且保持 FIFO", async () => {
    await service.compressSession(sid);
    add("A");
    add("B");
    expect(sent).toEqual([]);
    work.finish();
    await tick();
    expect(sent).toEqual(["A"]);
    expect(queue.getSnapshot(sid).items.map(i => i.content)).toEqual(["B"]);
    await tick();
    await tick();
    expect(sent).toEqual(["A", "B"]);
    expect(queue.getCount(sid)).toBe(0);
    expect(statuses).toEqual([
      "maintenance:running", "maintenance:completed",
      "chat:running", "chat:completed", "chat:running", "chat:completed",
    ]);
  });

  it.each(["完成", "取消", "失败"])("手动暂停后，压缩%s均不覆盖暂停或自动发送", async (end) => {
    await service.compressSession(sid);
    add("A");
    queue.pause(sid, "manual");
    if (end === "取消") streams.abortStream(sid);
    if (end === "失败") work.fail(new Error("boom"));
    else work.finish();
    await tick();
    expect(sent).toEqual([]);
    expect(queue.getSnapshot(sid).paused?.reason).toBe("manual");
    queue.resume(sid);
    await tick();
    expect(sent).toEqual(["A"]);
  });

  it.each([
    ["压缩失败", new Error("boom"), "error", "error"],
    ["协调器识别取消", new CompactionCancelledError(), "user_cancel", "stopped"],
    ["停止后底层仍正常返回", null, "user_cancel", "stopped"],
  ] as const)("%s：保留消息并暂停", async (_, error, terminal, reason) => {
    await service.compressSession(sid);
    add("A");
    if (error) work.fail(error);
    else {
      streams.abortStream(sid);
      work.finish();
    }
    await tick();
    expect(statuses).toEqual(["maintenance:running", `maintenance:${terminal}`]);
    expect(streams.hasActiveStream(sid)).toBe(false);
    expect(queue.getSnapshot(sid)).toMatchObject({ paused: { reason }, items: [{ status: "queued" }] });
    expect(sent).toEqual([]);
  });

  it("立即发送抢占压缩：先发送提升项，再恢复其余队列", async () => {
    await service.compressSession(sid);
    add("A");
    await runner.sendQueuedNow(sid, add("B"));
    expect(sent).toEqual([]);
    work.fail(new Error("aborted"));
    await tick();
    expect(statuses[1]).toBe("maintenance:user_cancel");
    expect(queue.getSnapshot(sid).promotionId).toBeNull();
    await tick();
    await tick();
    expect(sent).toEqual(["B", "A"]);
    expect(queue.getCount(sid)).toBe(0);
  });

  it("空闲时立即发送：不能在提升队首之前同步启动旧队首或误报已开始", async () => {
    // 模拟尚未被唤醒的旧队列：锁已释放、未暂停，投递变更会同步触发消费。
    streams.startStream(sid, new AbortController(), "maintenance");
    add("A");
    const b = add("B");
    streams.stopStream(sid, "completed", { kind: "maintenance" });
    await runner.sendQueuedNow(sid, b);
    await tick();
    await tick();
    expect(sent).toEqual(["B", "A"]);
  });

  it.each([true, false])("工具截图裁剪与压缩共用收尾（成功=%s）", async (success) => {
    const pruning = service.pruneToolImages(sid, 2);
    await tick();
    expect(streams.hasActiveStream(sid)).toBe(true);
    add("A");
    if (success) {
      work.finish();
      await pruning;
    } else {
      work.fail(new Error("prune failed"));
      await expect(pruning).rejects.toThrow("prune failed");
    }
    await tick();
    expect(sent).toEqual(success ? ["A"] : []);
    expect(queue.getSnapshot(sid).paused?.reason).toBe(success ? undefined : "error");
  });

  it.each([true, false])("维护期间收到后台通知：空闲补发，用户优先（有用户消息=%s）", async (withUserMessage) => {
    await service.compressSession(sid);
    await runner.enqueueMessage({
      sessionId: sid,
      source: { kind: "process_monitor" },
      blocks: [{ type: "text", text: "notice" }],
    });
    if (withUserMessage) add("A");
    work.finish();
    await tick();
    await tick();
    await tick();
    expect(sent).toEqual(withUserMessage ? ["A", "notice"] : ["notice"]);
  });

  it("抢占后再手动暂停，以最新的暂停操作为准", async () => {
    await service.compressSession(sid);
    await runner.sendQueuedNow(sid, add("A"));
    queue.pause(sid, "manual");
    work.finish();
    await tick();
    expect(sent).toEqual([]);
    expect(queue.getSnapshot(sid)).toMatchObject({
      paused: { reason: "manual" },
      promotionId: null,
      items: [{ status: "queued", delivery: "interrupt" }],
    });
  });

  it("旧维护任务迟到，不能发布新流的终态或修改它的队列", async () => {
    await service.compressSession(sid);
    streams.stopStream(sid, "user_cancel", { kind: "maintenance" });
    streams.startStream(sid, new AbortController(), "maintenance");
    add("A");
    work.finish();
    await tick();
    expect(statuses).toEqual(["maintenance:running"]);
    expect(streams.hasActiveStream(sid)).toBe(true);
    expect(queue.getSnapshot(sid).paused).toBeNull();
    expect(sent).toEqual([]);
  });
});
