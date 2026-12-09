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
  reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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
    label: "sleep 1",
    ownerSessionId: "s1",
    handle: "1234",
    read: jest.fn(async () => ({
      text: "hello",
      offset: 0,
      nextOffset: 5,
      size: 5,
      truncated: false,
    })),
    cancel: jest.fn(),
    done: done.promise,
    ...overrides,
  };
  return { spec, done };
}

function makeRegistry(): WorkRegistryService {
  const sources = new WorkSourceRegistry();
  registerCoreWorkSources(sources);
  return new WorkRegistryService({ emit: jest.fn() } as any, sources);
}

describe("WorkSourceRegistry", () => {
  it("注册内置 source，并按 descriptor 解析", () => {
    const registry = new WorkSourceRegistry();
    registerCoreWorkSources(registry);
    expect(registry.resolve("shell")).toEqual(
      expect.objectContaining({
        readModel: "byte-log",
        addressKind: "job",
        uiGroup: "process",
      }),
    );
    expect(registry.resolve("subagent")).toEqual(
      expect.objectContaining({
        readModel: "transcript",
        addressKind: "session",
        uiGroup: "subagent",
      }),
    );
    expect(registry.isCoreSource("session")).toBe(true);
  });

  it("插件 source 被强制到 plugin 命名空间，且 v1 只允许 byte-log/snapshot", () => {
    const registry = new WorkSourceRegistry();
    registerCoreWorkSources(registry);
    const descriptor = registry.registerForPlugin("acme.installer", {
      name: "installer",
      label: "Installer",
    });
    expect(descriptor.id).toBe("plugin:acme.installer:installer");
    expect(descriptor.owner).toBe("plugin:acme.installer");
    expect(descriptor.addressKind).toBe("job");
    expect(descriptor.readModel).toBe("byte-log");

    expect(() =>
      registry.registerForPlugin("acme.installer", {
        name: "session-reader",
        label: "Session reader",
        readModel: "transcript" as any,
      }),
    ).toThrow(/cannot use readModel/);
    expect(() =>
      registry.registerForPlugin("acme.installer", {
        name: "installer",
        label: "Duplicate",
      }),
    ).toThrow(/already registered/);
    expect(registry.unregisterByPlugin("acme.installer")).toBe(1);
    expect(() => registry.resolve("plugin:acme.installer:installer")).toThrow(
      /not registered/,
    );
  });
});

describe("WorkRegistryService", () => {
  let registry: WorkRegistryService;

  beforeEach(() => {
    registry = makeRegistry();
  });

  afterEach(() => {
    registry.onModuleDestroy();
    jest.useRealTimers();
  });

  it("start mint job 地址，list/get 可用，settle first-wins", async () => {
    const { spec, done } = makeSpec();
    const started = registry.start(spec);

    expect(started.address).toMatch(/^job-/);
    expect(started.addressKind).toBe("job");
    expect(started.runId).toMatch(/^run-/);
    expect(registry.list("s1")).toEqual([
      expect.objectContaining({
        address: started.address,
        source: "shell",
        label: "sleep 1",
        status: "running",
      }),
    ]);

    done.resolve({ status: "completed", exitCode: 0 });
    await flushAsync();

    expect(registry.get(started.address, "s1")).toEqual(
      expect.objectContaining({
        status: "completed",
        exitCode: 0,
        reported: false,
      }),
    );

    registry.settle(started.address, { status: "failed" });
    expect(registry.get(started.address, "s1")!.status).toBe("completed");
  });

  it("byte-log 增量读取推进 run 级 offset", async () => {
    const read = jest.fn(async (opts: { offset?: number }) =>
      opts.offset === 6
        ? {
            text: "ghi",
            offset: 6,
            nextOffset: 9,
            size: 9,
            truncated: false,
          }
        : {
            text: "abcdef",
            offset: 0,
            nextOffset: 6,
            size: 6,
            truncated: false,
          },
    );
    const { spec } = makeSpec({ read });
    const started = registry.start(spec);

    const first = await registry.readIncremental(started.address, "s1");
    expect(first.incremental).toBe(false);
    expect(first.output.text).toBe("abcdef");
    expect(registry.snapshotReadCursor(started.address)).toEqual({ offset: 6 });

    const second = await registry.readIncremental(started.address, "s1");
    expect(second.incremental).toBe(true);
    expect(second.output.text).toBe("ghi");
    expect(registry.snapshotReadCursor(started.address)).toEqual({ offset: 9 });
  });

  it("transcript 游标是 link 级，跨 run 连续读取", async () => {
    const read = jest
      .fn()
      .mockImplementation(async (opts: { cursor?: string }) => ({
        text: opts.cursor ? "turn-2" : "turn-1",
        offset: 0,
        nextOffset: 6,
        size: 6,
        truncated: false,
        nextCursor: opts.cursor ? "turn-3" : "turn-2",
      }));
    const first = makeSpec({
      source: "subagent",
      address: "session-sub-1",
      subjectSessionId: "sub-1",
      read,
    });
    const started = registry.start(first.spec);

    await registry.readIncremental(started.address, "s1");
    expect(registry.snapshotReadCursor(started.address)).toEqual({
      cursor: "turn-2",
    });

    first.done.resolve({ status: "completed" });
    await flushAsync();

    const second = makeSpec({
      source: "subagent",
      address: "session-sub-1",
      subjectSessionId: "sub-1",
      read,
    });
    const secondStarted = registry.start(second.spec);
    await registry.readIncremental(secondStarted.address, "s1");

    expect(read).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor: "turn-2", incremental: true }),
    );
    expect(registry.snapshotReadCursor(secondStarted.address)).toEqual({
      cursor: "turn-3",
    });
  });

  it("claim/ack delivered 抑制通知；ack retry 恢复 pending 与游标", async () => {
    const { spec, done } = makeSpec();
    const started = registry.start(spec);
    done.resolve({ status: "failed", detail: "boom" });
    await flushAsync();
    registry.markNoticePending(started.address);

    const claims = registry.claimPendingNotices("s1", "test");
    expect(claims).toHaveLength(1);
    expect(claims[0]!.snapshot.noticeStatus).toBe("claimed");

    registry.ackNotice(claims[0]!.claimId, { delivered: false, retry: true });
    expect(
      registry.get(started.address, "s1")!.noticeStatus,
    ).toBe("pending");

    const retried = registry.claimPendingNotices("s1", "test");
    expect(retried).toHaveLength(1);
    registry.ackNotice(retried[0]!.claimId, { delivered: true });
    expect(registry.get(started.address, "s1")).toEqual(
      expect.objectContaining({
        observed: true,
        noticeStatus: "delivered",
        reported: true,
      }),
    );
  });

  it("kill 只置 stopping 并抑制通知，watchdog 兜底 killed", async () => {
    jest.useFakeTimers();
    const { spec } = makeSpec();
    const started = registry.start(spec);

    expect(registry.kill(started.address, "s1", "stop")).toBe("requested");
    expect(registry.get(started.address, "s1")).toEqual(
      expect.objectContaining({
        status: "stopping",
        reported: true,
      }),
    );

    jest.advanceTimersByTime(20_000);
    await Promise.resolve();
    expect(registry.get(started.address, "s1")!.status).toBe("killed");
  });

  it("同 link 追加 run；旧 run 迟到 done 不影响新 run", async () => {
    const first = makeSpec({
      source: "subagent",
      address: "session-sub-1",
      subjectSessionId: "sub-1",
    });
    const firstStarted = registry.start(first.spec);
    first.done.resolve({ status: "completed" });
    await flushAsync();

    const second = makeSpec({
      source: "subagent",
      address: "session-sub-1",
      subjectSessionId: "sub-1",
    });
    const secondStarted = registry.start(second.spec);

    expect(secondStarted.runId).not.toBe(firstStarted.runId);
    expect(secondStarted.status).toBe("running");
    expect(registry.list("s1")).toHaveLength(1);

    first.done.resolve({ status: "failed" });
    await flushAsync();
    expect(registry.get(secondStarted.address, "s1")!.status).toBe("running");
  });

  it("disposeSession 按 subject 清理会话 link", async () => {
    const { spec, done } = makeSpec({
      source: "subagent",
      address: "session-sub-1",
      subjectSessionId: "sub-1",
    });
    registry.start(spec);
    done.resolve({ status: "completed" });
    await flushAsync();

    expect(await registry.disposeSession("sub-1")).toBe(1);
    expect(registry.list("s1")).toEqual([]);
    expect(registry.has("session-sub-1")).toBe(false);
  });

  it("wait 收到已中止信号：立即以 AbortError 结束，不推进 observed", async () => {
    const { spec } = makeSpec();
    const started = registry.start(spec);
    const controller = new AbortController();
    controller.abort();

    await expect(
      registry.wait(started.address, "s1", 5_000, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(registry.get(started.address, "s1")!.observed).toBe(false);
  });

  it("wait 等待中被中止：不等到超时，保留 running", async () => {
    const { spec } = makeSpec();
    const started = registry.start(spec);
    const controller = new AbortController();
    const pending = registry.wait(started.address, "s1", 15_000, controller.signal);

    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(registry.get(started.address, "s1")!.status).toBe("running");
  });

  it("readIncremental 与 send 在已中止时不再执行执行器", async () => {
    const read = jest.fn();
    const send = jest.fn();
    const { spec } = makeSpec({ read, send });
    const started = registry.start(spec);
    const controller = new AbortController();
    controller.abort();

    await expect(
      registry.readIncremental(started.address, "s1", {
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    await expect(
      registry.send(started.address, "s1", "hi", controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(read).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("emitSnapshot 先分配 revision：晚完成的旧快照不会拿到更大版本", async () => {
    const events: Array<{ event: string; payload: any }> = [];
    const sources = new WorkSourceRegistry();
    registerCoreWorkSources(sources);
    const local = new WorkRegistryService(
      { emit: (event: string, payload: any) => events.push({ event, payload }) } as any,
      sources,
    );
    const first = deferred<any>();
    const second = deferred<any>();
    jest
      .spyOn(local as any, "snapshot")
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const p1 = (local as any).emitSnapshot("s1");
    const p2 = (local as any).emitSnapshot("s1");

    // 后发起的快照先完成：它拿到 revision 2
    second.resolve({ works: [] });
    await p2;
    // 先发起但后完成的旧快照拿到 revision 1，前端会按 revision 丢弃
    first.resolve({ works: [] });
    await p1;

    const revisions = events
      .filter((e) => e.event === "work.changed")
      .map((e) => e.payload.revision);
    expect(revisions).toEqual([2, 1]);
    local.onModuleDestroy();
  });

  it("配额满被拒时不清掉旧 run 的 pending 通知", async () => {
    // 先让一条会话 link 的旧 run 结算并挂起通知
    const settled = makeSpec({
      source: "subagent",
      address: "session-quota",
      subjectSessionId: "sub-quota",
    });
    registry.start(settled.spec);
    settled.done.resolve({ status: "completed" });
    await flushAsync();
    registry.markNoticePending("session-quota");
    expect(registry.hasPendingNotices("s1")).toBe(true);

    // 占满 owner 配额（10 条 running）
    for (let i = 0; i < 10; i++) {
      registry.start(makeSpec().spec);
    }

    // 配额满：复用同一 link 追加 run 被拒
    const next = makeSpec({
      source: "subagent",
      address: "session-quota",
      subjectSessionId: "sub-quota",
    });
    expect(() => registry.start(next.spec)).toThrow(/limit reached/);
    // 关键：旧通知不能被上一次失败的 start 顺手 supersede
    expect(registry.get("session-quota", "s1")!.noticeStatus).toBe("pending");
    expect(registry.hasPendingNotices("s1")).toBe(true);
  });

  it("同一地址跨 source 复用被拒，且不改旧通知状态", async () => {
    const first = makeSpec({
      source: "subagent",
      address: "session-mixed",
      subjectSessionId: "sub-mixed",
    });
    registry.start(first.spec);
    first.done.resolve({ status: "completed" });
    await flushAsync();
    registry.markNoticePending("session-mixed");

    const crossSource = makeSpec({
      source: "session",
      address: "session-mixed",
      addressKind: "session",
    });
    expect(() => registry.start(crossSource.spec)).toThrow(/already used by source/);
    expect(registry.get("session-mixed", "s1")!.noticeStatus).toBe("pending");
  });

  it("旧 claim 的 retry 不会回退新 run 的 transcript 游标", async () => {
    const read = jest.fn(async (opts: { cursor?: string }) => ({
      text: "turn",
      offset: 0,
      nextOffset: 4,
      size: 4,
      truncated: false,
      nextCursor: opts.cursor === "turn-1" ? "turn-2" : "turn-1",
    }));
    const first = makeSpec({
      source: "subagent",
      address: "session-cursor",
      subjectSessionId: "sub-cursor",
      read,
    });
    registry.start(first.spec);
    await registry.readIncremental("session-cursor", "s1");
    expect(registry.snapshotReadCursor("session-cursor")).toEqual({
      cursor: "turn-1",
    });

    first.done.resolve({ status: "completed" });
    await flushAsync();
    registry.markNoticePending("session-cursor");
    const claim = registry.claimPendingNotices("s1", "test")[0]!;

    // 新 run 复用同一地址，并把 link 级游标推进到 turn-2
    const second = makeSpec({
      source: "subagent",
      address: "session-cursor",
      subjectSessionId: "sub-cursor",
      read,
    });
    registry.start(second.spec);
    await registry.readIncremental("session-cursor", "s1");
    expect(registry.snapshotReadCursor("session-cursor")).toEqual({
      cursor: "turn-2",
    });

    // 旧 claim 迟到失败：只能回滚旧 run，不能把新 run 的游标退回 turn-1
    registry.ackNotice(claim.claimId, { delivered: false, retry: true });
    expect(registry.snapshotReadCursor("session-cursor")).toEqual({
      cursor: "turn-2",
    });
    expect(registry.get(claim.runId)!.noticeStatus).toBe("pending");
  });

  it("无新 run 时 claim retry 仍能正确回滚游标", async () => {
    const read = jest.fn(async (opts: { cursor?: string }) => ({
      text: "turn",
      offset: 0,
      nextOffset: 4,
      size: 4,
      truncated: false,
      nextCursor: opts.cursor === "turn-1" ? "turn-2" : "turn-1",
    }));
    const work = makeSpec({
      source: "subagent",
      address: "session-rollback",
      subjectSessionId: "sub-rollback",
      read,
    });
    registry.start(work.spec);
    await registry.readIncremental("session-rollback", "s1");
    work.done.resolve({ status: "completed" });
    await flushAsync();
    registry.markNoticePending("session-rollback");

    const claim = registry.claimPendingNotices("s1", "test")[0]!;
    registry.ackNotice(claim.claimId, { delivered: false, retry: true });
    expect(registry.snapshotReadCursor("session-rollback")).toEqual({
      cursor: "turn-1",
    });
    expect(registry.get("session-rollback", "s1")!.noticeStatus).toBe("pending");
  });
});
