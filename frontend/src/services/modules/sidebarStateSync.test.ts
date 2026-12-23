import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  SidebarStateChangeMeta,
  SidebarStateSnapshot,
} from "./SessionEventsService";
import {
  SidebarStateSync,
  type SidebarStateSyncOptions,
} from "./sidebarStateSync";

function stateFromKey(key: string): SidebarStateSnapshot {
  const [bootId, revision] = key.split(":");
  return {
    scope: "sidebar",
    bootId,
    revision: Number(revision),
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function createHarness(overrides: Partial<SidebarStateSyncOptions> = {}) {
  let key: string | null = "boot-1:1";
  let visible = true;
  const listeners = new Set<
    (state: SidebarStateSnapshot, meta: SidebarStateChangeMeta) => void
  >();
  const refresh = vi.fn(async () => true);
  const ping = vi.fn();
  const sync = new SidebarStateSync({
    getStateKey: () => key,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ping,
    refresh,
    isVisible: () => visible,
    // 现有用例不依赖周期兜底；需要时由用例显式覆盖
    periodicReconcileMs: 0,
    ...overrides,
  });

  return {
    sync,
    refresh,
    ping,
    setKey(next: string | null) {
      key = next;
    },
    setVisible(next: boolean) {
      visible = next;
    },
    push(
      nextKey: string | null,
      meta: SidebarStateChangeMeta = {
        reason: "push",
        reconnected: false,
        changed: true,
      },
    ) {
      key = nextKey;
      if (!nextKey) return;
      for (const listener of listeners) {
        listener(stateFromKey(nextKey), meta);
      }
    },
  };
}

describe("SidebarStateSync", () => {
  let doc: EventTarget;
  let win: EventTarget;

  beforeEach(() => {
    vi.useFakeTimers();
    doc = new EventTarget();
    win = new EventTarget();
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", win);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("修订号未变不刷新；变化后防抖合并为一次", async () => {
    const h = createHarness();
    h.sync.start();
    h.sync.markApplied();

    h.push("boot-1:1");
    await vi.advanceTimersByTimeAsync(400);
    expect(h.refresh).not.toHaveBeenCalled();

    h.push("boot-1:2");
    h.push("boot-1:3");
    expect(h.refresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(400);
    expect(h.refresh).toHaveBeenCalledTimes(1);
    h.sync.stop();
  });

  it("null 基线后首次 ready：没有 HTTP stamp 证明已覆盖，仍需补账一次", async () => {
    const h = createHarness();
    h.setKey(null);
    h.sync.start();
    h.sync.markApplied(null);

    h.push("boot-1:1", {
      reason: "ready",
      reconnected: false,
      changed: true,
    });
    await vi.advanceTimersByTimeAsync(399);
    expect(h.refresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.refresh).toHaveBeenCalledTimes(1);
    h.sync.stop();
  });

  it("首屏从 null 发起、ready 在响应应用前到达：markApplied 仍使用开始时基线补账", async () => {
    const h = createHarness();
    h.setKey(null);
    h.sync.start();
    h.push("boot-1:1", {
      reason: "ready",
      reconnected: false,
      changed: true,
    });
    // 首屏尚未应用时推送不单独刷新；随后不能把当前 key 误认成 HTTP 的快照版本。
    await vi.advanceTimersByTimeAsync(400);
    expect(h.refresh).not.toHaveBeenCalled();
    h.sync.markApplied(null);

    await vi.advanceTimersByTimeAsync(400);
    expect(h.refresh).toHaveBeenCalledTimes(1);
    h.sync.stop();
  });

  it("null 基线的首次 ready 和紧随的新修订号防抖合并，应用后相同 key 不重复刷新", async () => {
    const h = createHarness();
    h.setKey(null);
    h.sync.start();
    h.sync.markApplied(null);
    h.push("boot-1:1", {
      reason: "ready",
      reconnected: false,
      changed: true,
    });
    h.push("boot-1:2");

    await vi.advanceTimersByTimeAsync(400);
    expect(h.refresh).toHaveBeenCalledTimes(1);
    h.push("boot-1:2");
    await vi.advanceTimersByTimeAsync(400);
    expect(h.refresh).toHaveBeenCalledTimes(1);
    h.sync.stop();
  });

  it("已应用相同 key 的首次 ready 不刷新，不把所有首次 ready 都当成强制补账", async () => {
    const h = createHarness();
    h.sync.start();
    h.sync.markApplied("boot-1:1");
    h.push("boot-1:1", {
      reason: "ready",
      reconnected: false,
      changed: false,
    });

    await vi.advanceTimersByTimeAsync(400);
    expect(h.refresh).not.toHaveBeenCalled();
    h.sync.stop();
  });

  it("重连时即使修订号相同也强制刷新一次", async () => {
    const h = createHarness();
    h.sync.start();
    h.sync.markApplied();

    h.push("boot-1:1", {
      reason: "ready",
      reconnected: true,
      changed: false,
    });
    await vi.advanceTimersByTimeAsync(400);
    expect(h.refresh).toHaveBeenCalledTimes(1);
    h.sync.stop();
  });

  it("页面隐藏时挂起，恢复可见后刷新", async () => {
    const h = createHarness();
    h.sync.start();
    h.sync.markApplied();
    h.setVisible(false);

    h.push("boot-1:2");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.refresh).not.toHaveBeenCalled();

    h.setVisible(true);
    doc.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.ping).toHaveBeenCalled();
    expect(h.refresh).toHaveBeenCalledTimes(1);
    h.sync.stop();
  });

  it("单飞 + trailing：刷新期间的新修订号结束后补跑一次", async () => {
    const h = createHarness();
    let resolveFirst: (applied: boolean) => void = () => {};
    h.refresh.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => {
        resolveFirst = resolve;
      }),
    );
    h.sync.start();
    h.sync.markApplied();

    h.push("boot-1:2");
    await vi.advanceTimersByTimeAsync(400);
    expect(h.refresh).toHaveBeenCalledTimes(1);

    h.push("boot-1:3");
    resolveFirst(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.refresh).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(400);
    expect(h.refresh).toHaveBeenCalledTimes(2);
    h.sync.stop();
  });

  it("失败按退避重试，成功后停止", async () => {
    const h = createHarness();
    h.refresh
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce(true);
    h.sync.start();
    h.sync.markApplied();

    h.push("boot-1:2");
    await vi.advanceTimersByTimeAsync(400);
    expect(h.refresh).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.refresh).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.refresh).toHaveBeenCalledTimes(2);
    h.sync.stop();
  });

  it("refresh 返回 false（忙）时 1s 后强制重试", async () => {
    const h = createHarness();
    h.refresh.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    h.sync.start();
    h.sync.markApplied();

    h.push("boot-1:2");
    await vi.advanceTimersByTimeAsync(400);
    expect(h.refresh).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.refresh).toHaveBeenCalledTimes(2);
    h.sync.stop();
  });

  it("markApplied 时修订号已经变新：立即排一次对账", async () => {
    const h = createHarness();
    h.sync.start();
    h.setKey("boot-1:5");
    h.sync.markApplied("boot-1:4");

    await vi.advanceTimersByTimeAsync(400);
    expect(h.refresh).toHaveBeenCalledTimes(1);
    h.sync.stop();
  });

  it("stop 清理等待中的定时器", async () => {
    const h = createHarness();
    h.sync.start();
    h.sync.markApplied();
    h.push("boot-1:2");
    h.sync.stop();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.refresh).not.toHaveBeenCalled();
  });

  it("恢复可见且距上次应用超过阈值：revision 没变也强制刷新", async () => {
    const h = createHarness({ visibleReconcileMinMs: 5_000 });
    h.sync.start();
    h.sync.markApplied();

    // 没有 revision 推送，仅时间流逝超过阈值
    await vi.advanceTimersByTimeAsync(5_000);
    h.setVisible(true);
    doc.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);

    expect(h.ping).toHaveBeenCalled();
    expect(h.refresh).toHaveBeenCalledTimes(1);
    h.sync.stop();
  });

  it("窗口聚焦且距上次应用超过阈值：revision 没变也强制刷新", async () => {
    const h = createHarness({ focusReconcileMinMs: 10_000 });
    h.sync.start();
    h.sync.markApplied();

    await vi.advanceTimersByTimeAsync(10_000);
    win.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);

    expect(h.refresh).toHaveBeenCalledTimes(1);
    h.sync.stop();
  });

  it("窗口聚焦未超过阈值：不刷新", async () => {
    const h = createHarness({ focusReconcileMinMs: 10_000 });
    h.sync.start();
    h.sync.markApplied();

    win.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);

    expect(h.refresh).not.toHaveBeenCalled();
    h.sync.stop();
  });

  it("可见时周期兜底：到周期强制刷新一次（revision 没变）", async () => {
    const h = createHarness({ periodicReconcileMs: 60_000 });
    h.sync.start();
    h.sync.markApplied();

    await vi.advanceTimersByTimeAsync(59_999);
    expect(h.refresh).not.toHaveBeenCalled();

    // 60s 到点触发周期回调；回调里 schedule(true, 0) 的 0ms 定时器再走一个 tick
    await vi.advanceTimersByTimeAsync(2);
    expect(h.refresh).toHaveBeenCalledTimes(1);
    h.sync.stop();
  });

  it("隐藏时周期兜底不拉，恢复可见后立即补一次", async () => {
    const h = createHarness({ periodicReconcileMs: 60_000 });
    h.sync.start();
    h.sync.markApplied();
    h.setVisible(false);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.refresh).not.toHaveBeenCalled();

    h.setVisible(true);
    doc.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.refresh).toHaveBeenCalledTimes(1);
    h.sync.stop();
  });

  it("stop 清理周期兜底定时器", async () => {
    const h = createHarness({ periodicReconcileMs: 60_000 });
    h.sync.start();
    h.sync.markApplied();
    h.sync.stop();

    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.refresh).not.toHaveBeenCalled();
  });
});
