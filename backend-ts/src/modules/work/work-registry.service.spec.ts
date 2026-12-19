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
        readMaxBytes: 64 * 1024,
      }),
    );
    expect(registry.resolve("subagent")).toEqual(
      expect.objectContaining({
        readModel: "transcript",
        addressKind: "session",
        uiGroup: "subagent",
        readMaxBytes: 128 * 1024,
      }),
    );
    expect(registry.resolve("session")).toEqual(
      expect.objectContaining({
        readModel: "transcript",
        readMaxBytes: 128 * 1024,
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
    ).toThrow(expect.objectContaining({ code: "WORK_SOURCE_INVALID" }));
    expect(() =>
      registry.registerForPlugin("acme.installer", {
        name: "installer",
        label: "Duplicate",
      }),
    ).toThrow(expect.objectContaining({ code: "WORK_SOURCE_DUPLICATE" }));
    expect(registry.unregisterByPlugin("acme.installer")).toBe(1);
    expect(() => registry.resolve("plugin:acme.installer:installer")).toThrow(
      expect.objectContaining({ code: "WORK_SOURCE_UNKNOWN" }),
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
        observed: false,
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
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({ maxBytes: 128 * 1024, incremental: true }),
    );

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

  it("不同 source 的读取上限独立，且显式 maxBytes 被生效上限夹取", async () => {
    const seen: Array<number | undefined> = [];
    const read = jest.fn(async (opts: { maxBytes?: number }) => {
      seen.push(opts.maxBytes);
      return {
        text: "x",
        offset: 0,
        nextOffset: 1,
        size: 1,
        truncated: false,
      };
    });

    const sub = makeSpec({
      source: "subagent",
      address: "session-sub-limit",
      subjectSessionId: "sub-limit",
      read,
    });
    const subStarted = registry.start(sub.spec);
    await registry.readIncremental(subStarted.address, "s1");
    await registry.read(subStarted.address, "s1", {
      maxBytes: 10 * 1024 * 1024,
    });
    expect(seen).toEqual([128 * 1024, 128 * 1024]);

    const shell = makeSpec({ source: "shell", read });
    const shellStarted = registry.start(shell.spec);
    await registry.readIncremental(shellStarted.address, "s1");
    expect(seen[seen.length - 1]).toBe(64 * 1024);
  });

  it("插件 source 声明的 readMaxBytes 超过框架硬上限时被夹取", async () => {
    const sources = new WorkSourceRegistry();
    registerCoreWorkSources(sources);
    const descriptor = sources.registerForPlugin("acme", {
      name: "huge",
      label: "Huge",
      readMaxBytes: 10 * 1024 * 1024,
    });
    expect(descriptor.readMaxBytes).toBe(10 * 1024 * 1024);
    const local = new WorkRegistryService({ emit: jest.fn() } as any, sources);
    let seen: number | undefined;
    const read = jest.fn(async (opts: { maxBytes?: number }) => {
      seen = opts.maxBytes;
      return {
        text: "x",
        offset: 0,
        nextOffset: 1,
        size: 1,
        truncated: false,
      };
    });
    const { spec } = makeSpec({
      source: descriptor.id,
      label: "plugin",
      read,
    });
    const started = local.start(spec);
    await local.readIncremental(started.address, "s1");
    expect(seen).toBe(512 * 1024);
    local.onModuleDestroy();
  });

  it("终态读取置 observed 并 emit work.observed；observe:false 不置", async () => {
    const events: Array<{ event: string; payload: any }> = [];
    const sources = new WorkSourceRegistry();
    registerCoreWorkSources(sources);
    const local = new WorkRegistryService(
      { emit: (event: string, payload: any) => events.push({ event, payload }) } as any,
      sources,
    );
    const { spec, done } = makeSpec();
    const started = local.start(spec);
    done.resolve({ status: "failed", detail: "boom" });
    await flushAsync();

    await local.readIncremental(started.address, "s1", { observe: false });
    expect(local.get(started.address, "s1")!.observed).toBe(false);

    await local.readIncremental(started.address, "s1");
    expect(local.get(started.address, "s1")!.observed).toBe(true);
    await flushAsync();
    expect(
      events.filter(
        (event) =>
          event.event === "work.observed" &&
          event.payload.runId === started.runId,
      ),
    ).toHaveLength(1);

    local.markObserved(started.address);
    await flushAsync();
    expect(
      events.filter((event) => event.event === "work.observed"),
    ).toHaveLength(1);
    local.onModuleDestroy();
  });

  it("kill 只置 stopping 并抑制通知，watchdog 兜底 killed", async () => {
    jest.useFakeTimers();
    const { spec } = makeSpec();
    const started = registry.start(spec);

    expect(registry.kill(started.address, "s1", "stop")).toBe("requested");
    expect(registry.get(started.address, "s1")).toEqual(
      expect.objectContaining({
        status: "stopping",
        observed: true,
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

  it("配额满被拒时不改动旧 run 的终态与观察状态", async () => {
    // 先让一条会话 link 的旧 run 结算（尚未 observed，通知仍待投递）
    const settled = makeSpec({
      source: "subagent",
      address: "session-quota",
      subjectSessionId: "sub-quota",
    });
    registry.start(settled.spec);
    settled.done.resolve({ status: "completed" });
    await flushAsync();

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
    // 关键：失败的 start 不能顺手改掉旧 run
    expect(registry.get("session-quota", "s1")).toEqual(
      expect.objectContaining({ status: "completed", observed: false }),
    );
  });

  it("同一地址跨 source 复用被拒，且不改旧 run 状态", async () => {
    const first = makeSpec({
      source: "subagent",
      address: "session-mixed",
      subjectSessionId: "sub-mixed",
    });
    registry.start(first.spec);
    first.done.resolve({ status: "completed" });
    await flushAsync();

    const crossSource = makeSpec({
      source: "session",
      address: "session-mixed",
      addressKind: "session",
    });
    expect(() => registry.start(crossSource.spec)).toThrow(/already used by source/);
    expect(registry.get("session-mixed", "s1")).toEqual(
      expect.objectContaining({ status: "completed", observed: false }),
    );
  });

  it("同一 run 并发 work_read 串行消费，第二个不会重复同一段", async () => {
    const read = jest.fn(async (opts: { offset?: number }) => {
      const offset = opts.offset ?? 0;
      return {
        text: offset === 0 ? "abcdef" : "",
        offset,
        nextOffset: offset === 0 ? 6 : 6,
        size: 6,
        truncated: false,
      };
    });
    const { spec } = makeSpec({ read });
    const started = registry.start(spec);

    const [first, second] = await Promise.all([
      registry.readIncremental(started.address, "s1"),
      registry.readIncremental(started.address, "s1"),
    ]);

    expect(first.output.text).toBe("abcdef");
    expect(second.output.text).toBe("");
    expect(read).toHaveBeenLastCalledWith(
      expect.objectContaining({ offset: 6 }),
    );
  });

  it("read intent 覆盖 wait 到 readIncremental 的窗口", () => {
    const { spec } = makeSpec();
    const started = registry.start(spec);

    expect(registry.hasActiveReadConsumer(started.address, "s1")).toBe(false);
    registry.beginReadIntent(started.address, "s1");
    expect(registry.hasActiveReadConsumer(started.address, "s1")).toBe(true);
    registry.endReadIntent(started.address);
    expect(registry.hasActiveReadConsumer(started.address, "s1")).toBe(false);
  });

  it("拉取交付 claim：另一个路径已 claim 时 work_read 返回空", async () => {
    const read = jest.fn(async () => ({
      text: "abcdef",
      offset: 0,
      nextOffset: 6,
      size: 6,
      truncated: false,
    }));
    const { spec, done } = makeSpec({ read });
    const started = registry.start(spec);
    done.resolve({ status: "completed" });
    await flushAsync();

    expect(
      registry.tryClaimReadDelivery(started.address, "s1"),
    ).toBe(true);
    const second = await registry.readIncremental(started.address, "s1");
    expect(second.output.text).toBe("");
    expect(read).not.toHaveBeenCalled();

    registry.releaseReadDelivery(started.address);
    const third = await registry.readIncremental(started.address, "s1");
    expect(third.output.text).toBe("abcdef");
  });

  it("通知 claim 读走剩余内容后，终态 work_read 自然读空", async () => {
    const read = jest.fn(async (opts: { offset?: number }) => {
      const offset = opts.offset ?? 0;
      return {
        text: offset === 0 ? "abcdef" : "",
        offset,
        nextOffset: 6,
        size: 6,
        truncated: false,
      };
    });
    const { spec, done } = makeSpec({ read });
    const started = registry.start(spec);
    done.resolve({ status: "completed" });
    await flushAsync();

    expect(
      registry.tryClaimReadDelivery(started.address, "s1"),
    ).toBe(true);
    const noticeRead = await registry.readIncremental(started.address, "s1", {
      consume: true,
      observe: false,
    });
    registry.releaseReadDelivery(started.address);
    expect(noticeRead.output.text).toBe("abcdef");

    const laterRead = await registry.readIncremental(started.address, "s1");
    expect(laterRead.output.text).toBe("");
  });

  it("contentDelivered 后终态 work_read 不再返回正文", async () => {
    const read = jest.fn(async () => ({
      text: "abcdef",
      offset: 0,
      nextOffset: 6,
      size: 6,
      truncated: false,
    }));
    const { spec, done } = makeSpec({ read });
    const started = registry.start(spec);
    done.resolve({ status: "completed" });
    await flushAsync();

    const first = await registry.readIncremental(started.address, "s1");
    expect(first.output.text).toBe("abcdef");
    expect(registry.isContentDelivered(started.address)).toBe(true);

    const second = await registry.readIncremental(started.address, "s1");
    expect(second.output.text).toBe("");
  });

  it("previewIncremental 不推进游标，commitReadCursor 才推进", async () => {
    const read = jest.fn(async (opts: { offset?: number }) => {
      const offset = opts.offset ?? 0;
      return {
        text: offset === 0 ? "hello" : "",
        offset,
        nextOffset: 5,
        size: 5,
        truncated: false,
      };
    });
    const { spec } = makeSpec({ read });
    const started = registry.start(spec);

    const preview = await registry.previewIncremental(started.address, "s1");
    expect(preview.start).toEqual({});
    expect(preview.end).toEqual({ offset: 5 });
    expect(registry.snapshotReadCursor(started.address)).toEqual({});

    registry.commitReadCursor(started.address, "s1", {
      runId: started.runId,
      start: preview.start,
      end: preview.end,
    });
    expect(registry.snapshotReadCursor(started.address)).toEqual({
      offset: 5,
    });
  });

  it("commitReadCursor 在模型已并发读走后跳过，不倒退游标", async () => {
    let calls = 0;
    const read = jest.fn(async () => {
      calls += 1;
      return {
        text: "hello",
        offset: 0,
        nextOffset: calls === 1 ? 5 : 10,
        size: calls === 1 ? 5 : 10,
        truncated: false,
      };
    });
    const { spec } = makeSpec({ read });
    const started = registry.start(spec);

    const preview = await registry.previewIncremental(started.address, "s1");
    await registry.readIncremental(started.address, "s1");
    expect(registry.snapshotReadCursor(started.address)).toEqual({
      offset: 10,
    });

    registry.commitReadCursor(started.address, "s1", {
      runId: started.runId,
      start: preview.start,
      end: preview.end,
    });
    expect(registry.snapshotReadCursor(started.address)).toEqual({
      offset: 10,
    });
  });
});
