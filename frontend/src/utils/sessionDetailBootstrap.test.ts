import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionDetailBootstrap } from "./sessionDetailBootstrap";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

// 只模拟调用边界：HTTP 是否真的已发送由 markRequestStarted 记录，不挂载 Vue/应用服务。
function createHarness(initialStateKey: string | null = null) {
  const bootstrap = createSessionDetailBootstrap(initialStateKey);
  const request = vi.fn<() => Promise<string>>().mockResolvedValue("current");
  const read = async () => {
    await bootstrap.waitUntilReadyOrGrace();
    if (!bootstrap.markRequestStarted()) return;
    return await request();
  };
  const ready = () => bootstrap.onReady() ? read() : undefined;
  return { bootstrap, request, read, ready };
}

describe("sessionDetailBootstrap", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("懒建 gate：首次读取共用一个 400ms grace，后来的等待不延长计时", async () => {
    const bootstrap = createSessionDetailBootstrap(null);
    expect(vi.getTimerCount()).toBe(0);
    const first = bootstrap.waitUntilReadyOrGrace();
    const released = vi.fn();
    void first.then(released);

    await vi.advanceTimersByTimeAsync(399);
    expect(released).not.toHaveBeenCalled();
    expect(bootstrap.waitUntilReadyOrGrace()).toBe(first);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(released).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    // 未建连时超时后的读取也不再等待一个新 grace。
    expect(bootstrap.waitUntilReadyOrGrace()).toBe(first);
    bootstrap.dispose();
  });

  it("ready 在 grace 内到达：原读取释放后只发一次 HTTP，不另补首连请求", async () => {
    const h = createHarness();
    const initial = h.read();
    await vi.advanceTimersByTimeAsync(399);
    expect(h.request).not.toHaveBeenCalled();

    expect(h.ready()).toBeUndefined();
    await expect(initial).resolves.toBe("current");
    expect(h.request).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(400);
    expect(h.request).toHaveBeenCalledTimes(1);
    h.bootstrap.dispose();
  });

  it("一直没有 ready：400ms 后仍读取 HTTP，后续读取不会再等 grace", async () => {
    const h = createHarness();
    const initial = h.read();
    await vi.advanceTimersByTimeAsync(400);
    await expect(initial).resolves.toBe("current");
    expect(h.request).toHaveBeenCalledTimes(1);

    await expect(h.read()).resolves.toBe("current");
    expect(h.request).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    h.bootstrap.dispose();
  });

  it.each(["in-flight", "fulfilled", "rejected"] as const)(
    "迟到 ready：pre-ready HTTP 已 %s，仍独立发出补偿请求",
    async (status) => {
      const h = createHarness();
      const old = deferred<string>();
      h.request.mockReturnValueOnce(old.promise).mockResolvedValueOnce("fresh");
      const initial = h.read().catch((error: Error) => error);
      await vi.advanceTimersByTimeAsync(400);
      expect(h.request).toHaveBeenCalledTimes(1);

      if (status === "fulfilled") {
        old.resolve("old");
        await expect(initial).resolves.toBe("old");
      } else if (status === "rejected") {
        const error = new Error("network");
        old.reject(error);
        await expect(initial).resolves.toBe(error);
      }

      // 即使旧 HTTP 仍在途，也不能共享它的 Promise 来吞掉补偿。
      await expect(h.ready()).resolves.toBe("fresh");
      expect(h.request).toHaveBeenCalledTimes(2);
      if (status === "in-flight") {
        old.resolve("old");
        await expect(initial).resolves.toBe("old");
      }
      h.bootstrap.dispose();
    },
  );

  it("grace 已到但 HTTP 续体尚未执行时 ready 先到：以实际发送边界判断，不多补一次", async () => {
    const h = createHarness();
    const initial = h.read();
    // 同步推进 timer，不先执行 Promise 续体。
    vi.advanceTimersByTime(400);
    expect(h.request).not.toHaveBeenCalled();
    expect(h.ready()).toBeUndefined();

    await expect(initial).resolves.toBe("current");
    expect(h.request).toHaveBeenCalledTimes(1);
    h.bootstrap.dispose();
  });

  it("首次 ready 早于首次详情调用：稍后读取立即发送，仍只需一次", async () => {
    const h = createHarness();
    expect(h.ready()).toBeUndefined();
    await expect(h.read()).resolves.toBe("current");
    expect(h.request).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    h.bootstrap.dispose();
  });

  it("首连读取后每次重连都要求新请求，不按 key 相同或时间很近短路", async () => {
    const h = createHarness();
    const initial = h.read();
    expect(h.ready()).toBeUndefined();
    await initial;

    await expect(h.ready()).resolves.toBe("current");
    await expect(h.ready()).resolves.toBe("current");
    expect(h.request).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
    h.bootstrap.dispose();
  });

  it("已知 key 可能来自旧连接：立即读 HTTP，首次观察到的 ready 也必须补偿", async () => {
    const h = createHarness("boot-1:1");
    await expect(h.read()).resolves.toBe("current");
    expect(h.request).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    await expect(h.ready()).resolves.toBe("current");
    expect(h.request).toHaveBeenCalledTimes(2);
    h.bootstrap.dispose();
  });

  it("dispose 释放并清理等待，不再允许 HTTP、timer 或迟到 ready 刷新", async () => {
    const h = createHarness();
    const initial = h.read();
    await vi.advanceTimersByTimeAsync(200);
    h.bootstrap.dispose();
    h.bootstrap.dispose();

    await expect(initial).resolves.toBeUndefined();
    expect(h.request).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(h.ready()).toBeUndefined();
    await expect(h.read()).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.request).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["ready", "timeout"] as const)(
    "%s 已释放 gate、但 HTTP 续体前 dispose：仍不能发送",
    async (release) => {
      const h = createHarness();
      const initial = h.read();
      if (release === "ready") expect(h.ready()).toBeUndefined();
      else vi.advanceTimersByTime(400);
      h.bootstrap.dispose();

      await expect(initial).resolves.toBeUndefined();
      expect(h.request).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});
