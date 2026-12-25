import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SessionEventsConnectionError,
  SessionEventsDisconnectedError,
  SNAPSHOT_TIMEOUT_MS,
  type SessionEventsService,
} from "./SessionEventsService";
import { requestSessionSnapshotWithRetry } from "./sessionSnapshotRequest";

const ids = vi.hoisted(() => ({ next: 0 }));
vi.mock("@/utils/uuid", () => ({
  generateUuid: () => `snapshot-request-${++ids.next}`,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createTransport() {
  return {
    waitUntilConnected: vi.fn<SessionEventsService["waitUntilConnected"]>()
      .mockResolvedValue(undefined),
    requestOpen: vi.fn<SessionEventsService["requestOpen"]>()
      .mockResolvedValue({ sessionId: "s1", endSeq: 8 }),
  };
}

beforeEach(() => {
  ids.next = 0;
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("requestSessionSnapshotWithRetry", () => {
  it("首轮成功保留 options/signal/60s timeout，不额外请求", async () => {
    const transport = createTransport();
    const controller = new AbortController();
    const options = { turns: 15, beforeSeq: 42, signal: controller.signal };
    await expect(requestSessionSnapshotWithRetry(transport, "s1", options))
      .resolves.toMatchObject({ endSeq: 8 });
    expect(transport.waitUntilConnected).toHaveBeenCalledExactlyOnceWith(undefined, controller.signal);
    expect(transport.requestOpen).toHaveBeenCalledExactlyOnceWith("s1", {
      ...options,
      requestId: "snapshot-request-1",
    }, SNAPSHOT_TIMEOUT_MS);
  });

  it.each(["closed", "replaced", "not_connected", "send_failed"] as const)("仅 %s 连接失效重试一次，新 requestId 且不改变读页超时", async (reason) => {
    const transport = createTransport();
    const controller = new AbortController();
    const options = { turns: 15, beforeSeq: 42, signal: controller.signal };
    transport.requestOpen.mockRejectedValueOnce(new SessionEventsConnectionError(reason));
    await expect(requestSessionSnapshotWithRetry(transport, "s1", options, 45_000))
      .resolves.toMatchObject({ endSeq: 8 });
    expect(transport.waitUntilConnected.mock.calls).toEqual([
      [undefined, controller.signal],
      [45_000, controller.signal],
    ]);
    expect(transport.requestOpen.mock.calls).toEqual([
      ["s1", { ...options, requestId: "snapshot-request-1" }, 45_000],
      ["s1", { ...options, requestId: "snapshot-request-2" }, 45_000],
    ]);
  });

  it("重试必须等新连接 ready，默认等待覆盖 30s 退避，但仍有上限", async () => {
    const transport = createTransport();
    const ready = deferred<void>();
    transport.waitUntilConnected.mockResolvedValueOnce(undefined).mockReturnValueOnce(ready.promise);
    transport.requestOpen.mockRejectedValueOnce(new SessionEventsConnectionError("closed"));
    const result = requestSessionSnapshotWithRetry(transport, "s1");
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.waitUntilConnected.mock.calls).toEqual([
      [undefined, undefined],
      [SNAPSHOT_TIMEOUT_MS, undefined],
    ]);
    expect(transport.requestOpen).toHaveBeenCalledTimes(1);
    ready.resolve(undefined);
    await expect(result).resolves.toMatchObject({ endSeq: 8 });
    expect(transport.requestOpen).toHaveBeenCalledTimes(2);
  });

  it("第二次连接再失效原样抛错，总共最多两次 open", async () => {
    const transport = createTransport();
    const secondError = new SessionEventsConnectionError("send_failed");
    transport.requestOpen
      .mockRejectedValueOnce(new SessionEventsConnectionError("closed"))
      .mockRejectedValueOnce(secondError);
    await expect(requestSessionSnapshotWithRetry(transport, "s1")).rejects.toBe(secondError);
    expect(transport.requestOpen).toHaveBeenCalledTimes(2);
    expect(transport.waitUntilConnected).toHaveBeenCalledTimes(2);
    expect(ids.next).toBe(2);
  });

  it.each([
    new Error("disk boom"),
    new Error("open rejected"),
    new Error("session snapshot timeout"),
    new SessionEventsDisconnectedError(),
  ])("非连接失效 %s 不重试", async (error) => {
    const transport = createTransport();
    transport.requestOpen.mockRejectedValueOnce(error);
    await expect(requestSessionSnapshotWithRetry(transport, "s1")).rejects.toBe(error);
    expect(transport.requestOpen).toHaveBeenCalledTimes(1);
    expect(transport.waitUntilConnected).toHaveBeenCalledTimes(1);
    expect(ids.next).toBe(1);
  });

  it.each([new Error("SSE_NOT_CONNECTED"), new SessionEventsDisconnectedError()])("初始等连接失败 %s 不生成 requestId/发送/重试", async (error) => {
    const transport = createTransport();
    transport.waitUntilConnected.mockRejectedValueOnce(error);
    await expect(requestSessionSnapshotWithRetry(transport, "s1")).rejects.toBe(error);
    expect(transport.waitUntilConnected).toHaveBeenCalledTimes(1);
    expect(transport.requestOpen).not.toHaveBeenCalled();
    expect(ids.next).toBe(0);
  });

  it.each([new Error("SSE_NOT_CONNECTED"), new SessionEventsDisconnectedError()])("重连等 ready 失败 %s 不再进入第三轮", async (error) => {
    const transport = createTransport();
    transport.requestOpen.mockRejectedValueOnce(new SessionEventsConnectionError("closed"));
    transport.waitUntilConnected.mockResolvedValueOnce(undefined).mockRejectedValueOnce(error);
    await expect(requestSessionSnapshotWithRetry(transport, "s1")).rejects.toBe(error);
    expect(transport.waitUntilConnected).toHaveBeenCalledTimes(2);
    expect(transport.requestOpen).toHaveBeenCalledTimes(1);
    expect(ids.next).toBe(1);
  });

  it("已取消时不等连接、不生成 requestId、不发送", async () => {
    const transport = createTransport();
    const controller = new AbortController();
    controller.abort("switched session");
    await expect(requestSessionSnapshotWithRetry(transport, "s1", { signal: controller.signal }))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(transport.waitUntilConnected).not.toHaveBeenCalled();
    expect(transport.requestOpen).not.toHaveBeenCalled();
    expect(ids.next).toBe(0);
  });

  it("等到初始 ready 时若已取消，不再发送 open", async () => {
    const transport = createTransport();
    const ready = deferred<void>();
    const controller = new AbortController();
    transport.waitUntilConnected.mockReturnValueOnce(ready.promise);
    const result = requestSessionSnapshotWithRetry(transport, "s1", {
      signal: controller.signal,
    }).catch((error) => error);
    controller.abort();
    ready.resolve(undefined);
    expect(await result).toMatchObject({ name: "AbortError" });
    expect(transport.requestOpen).not.toHaveBeenCalled();
    expect(ids.next).toBe(0);
  });

  it("连接错误与切走同时发生时取消优先，不开始重试等待", async () => {
    const transport = createTransport();
    const controller = new AbortController();
    transport.requestOpen.mockImplementationOnce(() => {
      controller.abort();
      return Promise.reject(new SessionEventsConnectionError("closed"));
    });
    await expect(requestSessionSnapshotWithRetry(transport, "s1", { signal: controller.signal }))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(transport.waitUntilConnected).toHaveBeenCalledTimes(1);
    expect(transport.requestOpen).toHaveBeenCalledTimes(1);
  });

  it("重连等待期间切走，即使底层迟到 resolve 也不能重发", async () => {
    const transport = createTransport();
    const ready = deferred<void>();
    const controller = new AbortController();
    transport.waitUntilConnected.mockResolvedValueOnce(undefined).mockReturnValueOnce(ready.promise);
    transport.requestOpen.mockRejectedValueOnce(new SessionEventsConnectionError("closed"));
    const result = requestSessionSnapshotWithRetry(transport, "s1", {
      signal: controller.signal,
    }).catch((error) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.waitUntilConnected).toHaveBeenCalledTimes(2);
    controller.abort();
    ready.resolve(undefined);
    expect(await result).toMatchObject({ name: "AbortError" });
    expect(transport.requestOpen).toHaveBeenCalledTimes(1);
    expect(ids.next).toBe(1);
  });

  it("帧已兑现但调用方续体前切走，也返回 AbortError 而非旧快照", async () => {
    const transport = createTransport();
    const controller = new AbortController();
    transport.requestOpen.mockImplementationOnce(() => {
      controller.abort();
      return Promise.resolve({ sessionId: "s1", endSeq: 8 });
    });
    await expect(requestSessionSnapshotWithRetry(transport, "s1", { signal: controller.signal }))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(transport.requestOpen).toHaveBeenCalledTimes(1);
    expect(transport.waitUntilConnected).toHaveBeenCalledTimes(1);
  });
});
