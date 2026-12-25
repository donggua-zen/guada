import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * WebSocket 版事件客户端：连接/握手/watch 重放/快照等待器/重连监督。
 * 用内存 MockWebSocket 替代真实网络；时间用 fake timers。
 */
const hoisted = vi.hoisted(() => ({ sockets: [] as any[] }));

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  sent: any[] = [];
  closed = false;

  constructor(
    public url: string,
    public protocols?: string[],
  ) {
    hoisted.sockets.push(this);
  }

  send(data: string) {
    this.sent.push(JSON.parse(data));
  }

  close() {
    this.drop(1000);
  }

  drop(code = 1006) {
    this.closed = true;
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code });
  }

  // 测试驱动
  open() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  push(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }

  ready() {
    this.open();
    this.push({ kind: "ready", connectionId: "c1", protocol: "guada.events.v1" });
  }
}

let doc: any;
let win: any;

beforeEach(() => {
  vi.useFakeTimers();
  hoisted.sockets.length = 0;
  doc = new EventTarget() as any;
  doc.hidden = false;
  doc.visibilityState = "visible";
  win = new EventTarget();
  win.location = { protocol: "http:", host: "localhost:3000" };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", win);
  vi.stubGlobal("WebSocket", MockWebSocket);
  vi.stubGlobal("localStorage", { getItem: () => "test-token" });
  vi.stubGlobal("sessionStorage", { getItem: () => null });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

import {
  SessionEventsConnectionError,
  SessionEventsDisconnectedError,
  SessionEventsService,
  SNAPSHOT_TIMEOUT_MS,
} from "./SessionEventsService";
import { requestSessionSnapshotWithRetry } from "./sessionSnapshotRequest";

function lastSocket() {
  return hoisted.sockets[hoisted.sockets.length - 1];
}

function createService() {
  return new SessionEventsService(() => "/api/v1");
}

describe("SessionEventsService（WebSocket）连接", () => {
  it("connect：URL 带 clientId，子协议只声明版本（凭据走 Cookie）", () => {
    const service = createService();
    service.connect();

    expect(hoisted.sockets).toHaveLength(1);
    const socket = lastSocket();
    expect(socket.url).toContain("/api/v1/events/ws");
    expect(socket.url).toContain("clientId=");
    expect(socket.url).not.toContain("token");
    expect(socket.protocols).toEqual(["guada.events.v1"]);
    service.disconnect();
  });

  it("收到 ready 才算已连接，并触发 onConnected", () => {
    const service = createService();
    const connected = vi.fn();
    service.onConnected(connected);
    service.connect();

    expect(service.isConnected()).toBe(false);
    lastSocket().open();
    expect(service.isConnected()).toBe(false); // 还没 ready
    lastSocket().push({ kind: "ready" });
    expect(service.isConnected()).toBe(true);
    expect(connected).toHaveBeenCalledTimes(1);
    service.disconnect();
  });

  it("两个 pane 共享同一订阅，最后一个释放才 unwatch，重连不增加引用数", () => {
    const service = createService();
    service.connect();
    lastSocket().ready();
    service.watchSession("s1");
    service.watchSession("s1");
    expect(lastSocket().sent.filter((m: any) => m.kind === "watch")).toHaveLength(1);

    expect(service.unwatchSession("s1")).toBe(false);
    expect(lastSocket().sent.some((m: any) => m.kind === "unwatch")).toBe(false);

    service.reconnect("test reconnect");
    lastSocket().ready();
    expect(lastSocket().sent.filter((m: any) => m.kind === "watch")).toEqual([
      { kind: "watch", sessionIds: ["s1"] },
    ]);
    expect(service.unwatchSession("s1")).toBe(true);
    expect(lastSocket().sent.filter((m: any) => m.kind === "unwatch")).toEqual([
      { kind: "unwatch", sessionIds: ["s1"] },
    ]);
    expect(service.unwatchSession("s1")).toBe(false);
    service.disconnect();
  });

  it("不同会话独立计数，释放空会话不发请求", () => {
    const service = createService();
    service.connect();
    lastSocket().ready();
    service.watchSession("s1");
    service.watchSession("s2");
    expect(service.unwatchSession("")).toBe(false);
    expect(service.unwatchSession("missing")).toBe(false);
    expect(service.unwatchSession("s1")).toBe(true);
    expect(lastSocket().sent.filter((m: any) => m.kind === "unwatch")).toEqual([
      { kind: "unwatch", sessionIds: ["s1"] },
    ]);
    expect(service.unwatchSession("s2")).toBe(true);
    service.disconnect();
  });

  it("watch 在 ready 后重放（重连语义）", () => {
    const service = createService();
    service.watchSession("s1"); // 未连接：只记期望
    service.connect();
    lastSocket().ready();

    expect(
      lastSocket().sent.filter((m: any) => m.kind === "watch"),
    ).toEqual([{ kind: "watch", sessionIds: ["s1"] }]);
    service.disconnect();
  });

  it("stream/* 事件路由到 StreamEventHub；其余按 type 分发", async () => {
    const { streamEventHub } = await import("./StreamEventHub");
    const route = vi.spyOn(streamEventHub, "route").mockImplementation(() => {});
    const service = createService();
    service.connect();
    lastSocket().ready();

    const onUpdated = vi.fn();
    service.on("session_updated", onUpdated);
    lastSocket().push({
      kind: "event",
      data: {
        method: "stream/text_delta",
        payload: { sessionId: "s1", type: "text_delta", text: "a" },
      },
    });
    lastSocket().push({
      kind: "event",
      data: { type: "session_updated", sessionId: "s1", payload: {} },
    });

    expect(route).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "s1", text: "a" }),
    );
    expect(onUpdated).toHaveBeenCalledTimes(1);
    route.mockRestore();
    service.disconnect();
  });

  it("紧凑 delta 帧（后端不再下发 id/timestamp）按传输位置原样路由", async () => {
    const { streamEventHub } = await import("./StreamEventHub");
    const route = vi.spyOn(streamEventHub, "route").mockImplementation(() => {});
    const service = createService();
    service.connect();
    lastSocket().ready();

    lastSocket().push({
      kind: "event",
      data: {
        method: "stream/text_delta",
        payload: {
          sessionId: "s1",
          type: "text_delta",
          messageId: "m1",
          index: 0,
          text: "你",
          baseSeq: 12,
          chunkSeq: 3,
          streamBootId: "boot-1",
        },
      },
    });

    expect(route).toHaveBeenCalledTimes(1);
    const routed: any = route.mock.calls[0][0];
    expect(routed).toMatchObject({
      sessionId: "s1",
      type: "text_delta",
      messageId: "m1",
      text: "你",
      baseSeq: 12,
      chunkSeq: 3,
      streamBootId: "boot-1",
    });
    expect(routed.id).toBeUndefined();
    expect(routed.timestamp).toBeUndefined();

    route.mockRestore();
    service.disconnect();
  });

  it("终态帧按 terminalId 入口去重", () => {
    const service = createService();
    service.connect();
    lastSocket().ready();
    const seen: any[] = [];
    service.on("stream_status_changed", (e) => seen.push(e));

    const terminal = {
      kind: "event",
      data: {
        type: "stream_status_changed",
        sessionId: "s1",
        payload: { status: "completed", terminalId: "tid-1" },
      },
    };
    lastSocket().push(terminal);
    lastSocket().push(terminal);
    expect(seen).toHaveLength(1);
    service.disconnect();
  });

  it("连接关闭后按指数退避重连", () => {
    const service = createService();
    service.connect();
    lastSocket().ready();
    const first = lastSocket();

    first.close();
    expect(first.closed).toBe(true);
    vi.advanceTimersByTime(2_000);
    expect(hoisted.sockets.length).toBe(2);
    service.disconnect();
  });

  it("ready 携带侧栏修订号：首次与重连 meta 正确", () => {
    const service = createService();
    const listener = vi.fn();
    service.onSidebarState(listener);
    service.connect();
    lastSocket().open();
    lastSocket().push({
      kind: "ready",
      connectionId: "c1",
      protocol: "guada.events.v1",
      state: {
        scope: "sidebar",
        bootId: "boot-1",
        revision: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    });

    expect(listener).toHaveBeenLastCalledWith(
      expect.objectContaining({ bootId: "boot-1", revision: 1 }),
      { reason: "ready", reconnected: false, changed: true },
    );

    lastSocket().close();
    vi.advanceTimersByTime(2_000);
    lastSocket().open();
    lastSocket().push({
      kind: "ready",
      connectionId: "c2",
      protocol: "guada.events.v1",
      state: {
        scope: "sidebar",
        bootId: "boot-1",
        revision: 2,
        updatedAt: "2026-01-01T00:00:01.000Z",
      },
    });

    expect(listener).toHaveBeenLastCalledWith(
      expect.objectContaining({ bootId: "boot-1", revision: 2 }),
      { reason: "ready", reconnected: true, changed: true },
    );
    service.disconnect();
  });

  it("state 推送只在修订号变化时通知", () => {
    const service = createService();
    const listener = vi.fn();
    service.onSidebarState(listener);
    service.connect();
    lastSocket().open();
    lastSocket().push({
      kind: "ready",
      connectionId: "c1",
      protocol: "guada.events.v1",
      state: {
        scope: "sidebar",
        bootId: "boot-1",
        revision: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    });
    listener.mockClear();

    const frame = {
      kind: "state",
      scope: "sidebar",
      bootId: "boot-1",
      revision: 2,
      updatedAt: "2026-01-01T00:00:01.000Z",
    };
    lastSocket().push(frame);
    lastSocket().push(frame);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({ revision: 2 }),
      { reason: "push", reconnected: false, changed: true },
    );
    service.disconnect();
  });

  it("每 60s 发一次 state/ping；隐藏时不发", () => {
    const service = createService();
    service.connect();
    lastSocket().ready();
    lastSocket().sent.length = 0;

    vi.advanceTimersByTime(60_000);
    expect(lastSocket().sent).toContainEqual({ kind: "state/ping" });

    doc.hidden = true;
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    lastSocket().sent.length = 0;
    vi.advanceTimersByTime(60_000);
    expect(lastSocket().sent).not.toContainEqual({ kind: "state/ping" });
    service.disconnect();
  });

  it("短时间隐藏后回前台补一次 state/ping（不触发重连）", () => {
    const service = createService();
    service.connect();
    lastSocket().ready();
    lastSocket().sent.length = 0;

    doc.hidden = true;
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    doc.hidden = false;
    doc.visibilityState = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));

    expect(hoisted.sockets).toHaveLength(1);
    expect(lastSocket().sent).toContainEqual({ kind: "state/ping" });
    service.disconnect();
  });

  it("页面隐藏超过 15s 后恢复可见 → 重建连接", () => {
    const service = createService();
    service.connect();
    lastSocket().ready();

    doc.hidden = true;
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(20_000);
    doc.hidden = false;
    doc.visibilityState = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));

    expect(hoisted.sockets.length).toBe(2);
    service.disconnect();
  });
});

describe("SessionEventsService（WebSocket）快照等待器", () => {
  function readyService() {
    const service = createService();
    service.connect();
    lastSocket().ready();
    return service;
  }

  it("requestOpen 发送 open；snapshot 帧兑现", async () => {
    const service = readyService();
    const wait = service.requestOpen("s1", {
      requestId: "req-1",
      turns: 15,
    });

    expect(lastSocket().sent).toContainEqual({
      kind: "open",
      requestId: "req-1",
      sessionId: "s1",
      turns: 15,
      beforeSeq: undefined,
    });
    lastSocket().push({
      kind: "snapshot",
      requestId: "req-1",
      payload: { requestId: "req-1", sessionId: "s1", endSeq: 3 },
    });
    await expect(wait).resolves.toMatchObject({ endSeq: 3 });
    service.disconnect();
  });

  it("error 载荷 → reject", async () => {
    const service = readyService();
    const wait = service.requestOpen("s1", { requestId: "req-1" });
    lastSocket().push({
      kind: "snapshot",
      requestId: "req-1",
      payload: { requestId: "req-1", error: "disk boom" },
    });
    await expect(wait).rejects.toThrow("disk boom");
    service.disconnect();
  });

  it("ack ok=false → reject", async () => {
    const service = readyService();
    const wait = service.requestOpen("s1", { requestId: "req-1" });
    lastSocket().push({ kind: "ack", requestId: "req-1", ok: false, reason: "bad" });
    await expect(wait).rejects.toThrow("bad");
    service.disconnect();
  });

  it("超时 → reject", async () => {
    const service = readyService();
    const wait = service.waitForSnapshot("req-1", 1000);
    const assertion = expect(wait).rejects.toThrow("timeout");
    vi.advanceTimersByTime(1000);
    await assertion;
    service.disconnect();
  });

  it("waitUntilConnected：ready 后 resolve", async () => {
    const service = createService();
    service.connect();
    const wait = service.waitUntilConnected(5000);
    lastSocket().ready();
    await expect(wait).resolves.toBeUndefined();
    service.disconnect();
  });

  it("disconnect：拒绝所有等待中的快照", async () => {
    const service = readyService();
    const wait = service.waitForSnapshot("req-1", 1000);
    service.disconnect();
    await expect(wait).rejects.toThrow("disconnected");
  });

  it("unexpected close 立即拒绝这一代所有快照，不等 60s", async () => {
    const service = readyService();
    const first = service.requestOpen("s1", { requestId: "req-1" }).catch((error) => error);
    const second = service.requestOpen("s2", { requestId: "req-2" }).catch((error) => error);

    lastSocket().drop();

    for (const error of await Promise.all([first, second])) {
      expect(error).toBeInstanceOf(SessionEventsConnectionError);
      expect(error).toMatchObject({
        code: "SESSION_EVENTS_CONNECTION_INVALIDATED",
        reason: "closed",
      });
    }
    expect((service as any).snapshotWaiters.size).toBe(0);
    expect(hoisted.sockets).toHaveLength(1); // 尚未走到 2s 重连，更没有推进到快照超时
    service.disconnect();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["connect", "reconnect"] as const)("%s 换代立即拒绝旧请求，旧 socket 晚帧不影响新请求", async (method) => {
    const service = readyService();
    const oldSocket = lastSocket();
    const lateMessage = oldSocket.onmessage;
    const lateClose = oldSocket.onclose;
    const oldWait = service.requestOpen("s1", { requestId: "same-id" }).catch((error) => error);

    if (method === "connect") service.connect();
    else service.reconnect("test replacement");

    expect(await oldWait).toMatchObject({ reason: "replaced" });
    expect(oldSocket.closed).toBe(true);
    lastSocket().ready();
    const delivered = vi.fn();
    const nextWait = service.requestOpen("s1", { requestId: "same-id" }).then(delivered);
    lateMessage?.({ data: JSON.stringify({
      kind: "snapshot",
      requestId: "same-id",
      payload: { endSeq: 1 },
    }) });
    lateClose?.({ code: 1006 });
    await Promise.resolve();
    expect(delivered).not.toHaveBeenCalled();
    expect(service.isConnected()).toBe(true);
    lastSocket().push({
      kind: "snapshot",
      requestId: "same-id",
      payload: { endSeq: 2 },
    });
    await nextWait;
    expect(delivered).toHaveBeenCalledExactlyOnceWith({ endSeq: 2 });
    service.disconnect();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("主动 connect 清掉旧退避 timer，避免新连接又被后台 timer 换代", () => {
    const service = readyService();
    lastSocket().drop();
    service.connect();
    const replacement = lastSocket();
    replacement.ready();
    vi.advanceTimersByTime(2_000);
    expect(hoisted.sockets).toHaveLength(2);
    expect(service.isConnected()).toBe(true);
    service.disconnect();
  });

  it("disconnect 是非重试错误，并清掉快照的 timer 与 abort 监听", async () => {
    const service = readyService();
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const result = service.requestOpen("s1", {
      requestId: "req-1",
      signal: controller.signal,
    }).catch((error) => error);
    service.disconnect();
    const error = await result;
    expect(error).toBeInstanceOf(SessionEventsDisconnectedError);
    expect(error).not.toBeInstanceOf(SessionEventsConnectionError);
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    expect((service as any).snapshotWaiters.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await expect(service.requestOpen("s1", { requestId: "req-2" }))
      .rejects.toBeInstanceOf(SessionEventsDisconnectedError);
    expect(hoisted.sockets).toHaveLength(1);
  });

  it("open send 抛错立即拒绝这一代所有 waiter 并安排重连，不走静默 send", async () => {
    const service = readyService();
    const socket = lastSocket();
    const first = service.requestOpen("s1", { requestId: "req-1" }).catch((error) => error);
    vi.spyOn(socket, "send").mockImplementation(() => {
      throw new Error("socket send failed");
    });
    const second = service.requestOpen("s1", { requestId: "req-2" }).catch((error) => error);
    for (const error of await Promise.all([first, second])) {
      expect(error).toBeInstanceOf(SessionEventsConnectionError);
      expect(error).toMatchObject({ reason: "send_failed" });
    }
    expect(socket.closed).toBe(true);
    expect((service as any).snapshotWaiters.size).toBe(0);
    vi.advanceTimersByTime(2_000);
    expect(hoisted.sockets).toHaveLength(2);
    service.disconnect();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["no_socket", "connecting", "before_ready", "closed_before_onclose"])("%s 时 open 立即失败且不留快照 waiter", async (phase) => {
    const service = createService();
    if (phase !== "no_socket") service.connect();
    if (phase === "before_ready") lastSocket().open();
    if (phase === "closed_before_onclose") {
      lastSocket().ready();
      lastSocket().readyState = MockWebSocket.CLOSED;
    }
    await expect(service.requestOpen("s1", { requestId: "req-1" }))
      .rejects.toMatchObject({ reason: "not_connected" });
    expect((service as any).snapshotWaiters.size).toBe(0);
    expect(lastSocket()?.sent.some((message: any) => message.kind === "open") ?? false).toBe(false);
    service.disconnect();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([false, true])("预先 abort（ready=%s）不发送、不注册 timer/监听器", async (ready) => {
    const service = createService();
    service.connect();
    if (ready) lastSocket().ready();
    const controller = new AbortController();
    controller.abort(new Error("custom abort reason"));
    const add = vi.spyOn(controller.signal, "addEventListener");
    const timers = vi.getTimerCount();
    await expect(service.requestOpen("s1", {
      requestId: "req-1",
      signal: controller.signal,
    })).rejects.toMatchObject({ name: "AbortError" });
    await expect(service.waitUntilConnected(5_000, controller.signal))
      .rejects.toMatchObject({ name: "AbortError" });
    await expect(service.waitForSnapshot("req-2", 60_000, controller.signal))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(add).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(timers);
    expect((service as any).snapshotWaiters.size).toBe(0);
    expect((service as any).connectionWaiters.size).toBe(0);
    expect(lastSocket().sent.some((message: any) => message.kind === "open")).toBe(false);
    service.disconnect();
  });

  it("等待快照期间 abort 拒绝并清理；signal 不进入 WS 帧，晚帧无效", async () => {
    const service = readyService();
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const timers = vi.getTimerCount();
    const result = service.requestOpen("s1", {
      requestId: "req-1",
      signal: controller.signal,
    }).catch((error) => error);
    expect(lastSocket().sent.find((message: any) => message.kind === "open")).not.toHaveProperty("signal");
    expect(vi.getTimerCount()).toBe(timers + 1);
    controller.abort();
    expect(await result).toMatchObject({ name: "AbortError" });
    expect((service as any).snapshotWaiters.size).toBe(0);
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(vi.getTimerCount()).toBe(timers);
    lastSocket().push({ kind: "snapshot", requestId: "req-1", payload: { endSeq: 99 } });
    lastSocket().push({ kind: "ack", requestId: "req-1", ok: false });
    expect((service as any).snapshotWaiters.size).toBe(0);
    service.disconnect();
  });

  it.each(["snapshot", "server_error", "ack", "timeout"])("%s 结束也清掉快照 timer/abort 监听", async (outcome) => {
    const service = readyService();
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const timers = vi.getTimerCount();
    const result = service.requestOpen("s1", {
      requestId: "req-1",
      signal: controller.signal,
    }, 1_000).catch((error) => error);
    if (outcome === "snapshot") {
      lastSocket().push({ kind: "snapshot", requestId: "req-1", payload: { endSeq: 8 } });
    } else if (outcome === "server_error") {
      lastSocket().push({ kind: "snapshot", requestId: "req-1", payload: { error: "disk boom" } });
    } else if (outcome === "ack") {
      lastSocket().push({ kind: "ack", requestId: "req-1", ok: false, reason: "rejected" });
    } else {
      vi.advanceTimersByTime(1_000);
    }
    const value = await result;
    if (outcome === "snapshot") expect(value).toEqual({ endSeq: 8 });
    else {
      expect(value).toBeInstanceOf(Error);
      expect(value).not.toBeInstanceOf(SessionEventsConnectionError);
    }
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(vi.getTimerCount()).toBe(timers);
    expect((service as any).snapshotWaiters.size).toBe(0);
    service.disconnect();
  });

  it("保留 60s 快照超时，不能用缩短 timeout 掩盖旧连接悬挂", async () => {
    const service = readyService();
    const result = service.requestOpen("s1", { requestId: "req-1" }).catch((error) => error);
    vi.advanceTimersByTime(SNAPSHOT_TIMEOUT_MS - 1);
    expect((service as any).snapshotWaiters.size).toBe(1);
    vi.advanceTimersByTime(1);
    expect(await result).toMatchObject({ message: "session snapshot timeout" });
    expect((service as any).snapshotWaiters.size).toBe(0);
    service.disconnect();
  });

  it("显式取消 waiter 拒绝 AbortError，而不是只删除 map 留下悬挂 promise", async () => {
    const service = readyService();
    const timers = vi.getTimerCount();
    const result = service.waitForSnapshot("req-1").catch((error) => error);
    service.cancelSnapshotWait("req-1");
    expect(await result).toMatchObject({ name: "AbortError" });
    expect(vi.getTimerCount()).toBe(timers);
    expect((service as any).snapshotWaiters.size).toBe(0);
    service.disconnect();
  });

  it("重复 requestId 拒绝新请求，不覆盖旧 waiter 或重复发送 open", async () => {
    const service = readyService();
    const first = service.requestOpen("s1", { requestId: "req-1" });
    await expect(service.requestOpen("s1", { requestId: "req-1" }))
      .rejects.toThrow("duplicate session snapshot requestId");
    await expect(service.waitForSnapshot("req-1"))
      .rejects.toThrow("duplicate session snapshot requestId");
    expect(lastSocket().sent.filter((message: any) => message.kind === "open")).toHaveLength(1);
    lastSocket().push({ kind: "snapshot", requestId: "req-1", payload: { endSeq: 2 } });
    await expect(first).resolves.toEqual({ endSeq: 2 });
    expect((service as any).snapshotWaiters.size).toBe(0);
    service.disconnect();
  });

  it("waitUntilConnected 在 connect 前也可等待，兼容子组件先挂载", async () => {
    const service = createService();
    const wait = service.waitUntilConnected();
    service.connect();
    lastSocket().ready();
    await expect(wait).resolves.toBeUndefined();
    expect((service as any).connectionWaiters.size).toBe(0);
    service.disconnect();
  });

  it("等待 ready 期间 abort 清理 timer/监听器；后续 ready 不会唤醒旧请求", async () => {
    const service = createService();
    service.connect();
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const timers = vi.getTimerCount();
    const result = service.waitUntilConnected(5_000, controller.signal).catch((error) => error);
    expect((service as any).connectionWaiters.size).toBe(1);
    controller.abort();
    expect(await result).toMatchObject({ name: "AbortError" });
    expect(vi.getTimerCount()).toBe(timers);
    expect((service as any).connectionWaiters.size).toBe(0);
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    lastSocket().ready();
    service.disconnect();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["ready", "timeout", "disconnect"])("等待 ready 的 %s 结局均清理 timer/监听器", async (outcome) => {
    const service = createService();
    service.connect();
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const timers = vi.getTimerCount();
    const result = service.waitUntilConnected(1_000, controller.signal).catch((error) => error);
    if (outcome === "ready") lastSocket().ready();
    else if (outcome === "timeout") vi.advanceTimersByTime(1_000);
    else service.disconnect();
    const value = await result;
    if (outcome === "ready") expect(value).toBeUndefined();
    else if (outcome === "disconnect") expect(value).toBeInstanceOf(SessionEventsDisconnectedError);
    else expect(value).toMatchObject({ message: "SSE_NOT_CONNECTED" });
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    expect((service as any).connectionWaiters.size).toBe(0);
    expect(vi.getTimerCount()).toBe(outcome === "disconnect" ? 0 : timers);
    service.disconnect();
    await expect(service.waitUntilConnected()).rejects.toBeInstanceOf(SessionEventsDisconnectedError);
  });

  it("workspace 事件只分发给 workspace 监听器", () => {
    const service = readyService();
    const listener = vi.fn();
    service.onWorkspaceEvent(listener);
    lastSocket().push({
      kind: "workspace",
      data: { type: "change", sessionId: "s1", path: "a.ts" },
    });
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({ path: "a.ts" }),
    );
    service.disconnect();
  });
});

describe("快照请求跨真实运输层重连", () => {
  it("断线立即释放旧 waiter，等新 ready 后新 requestId 重试一次并成功", async () => {
    const service = createService();
    service.connect();
    const first = lastSocket();
    first.ready();
    const result = requestSessionSnapshotWithRetry(service, "s1", { turns: 15 });
    await vi.advanceTimersByTimeAsync(0);
    const firstOpen = first.sent.find((message: any) => message.kind === "open");
    expect(firstOpen).toBeDefined();
    first.drop();
    await vi.advanceTimersByTimeAsync(0);
    expect((service as any).snapshotWaiters.size).toBe(0);
    expect((service as any).connectionWaiters.size).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    const second = lastSocket();
    second.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(second.sent.some((message: any) => message.kind === "open")).toBe(false);
    second.ready();
    await vi.advanceTimersByTimeAsync(0);
    const secondOpen = second.sent.find((message: any) => message.kind === "open");
    expect(secondOpen.requestId).not.toBe(firstOpen.requestId);
    expect(secondOpen).toMatchObject({ sessionId: "s1", turns: 15 });
    second.push({ kind: "snapshot", requestId: secondOpen.requestId, payload: { endSeq: 7 } });
    await expect(result).resolves.toEqual({ endSeq: 7 });
    expect((service as any).snapshotWaiters.size).toBe(0);
    expect((service as any).connectionWaiters.size).toBe(0);
    service.disconnect();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("第二代再断线就停止，不在第三代继续重试快照", async () => {
    const service = createService();
    service.connect();
    lastSocket().ready();
    const result = requestSessionSnapshotWithRetry(service, "s1").catch((error) => error);
    await vi.advanceTimersByTimeAsync(0);
    lastSocket().drop();
    await vi.advanceTimersByTimeAsync(2_000);
    const second = lastSocket();
    second.ready();
    await vi.advanceTimersByTimeAsync(0);
    expect(second.sent.filter((message: any) => message.kind === "open")).toHaveLength(1);
    second.drop();
    expect(await result).toMatchObject({ reason: "closed" });
    await vi.advanceTimersByTimeAsync(2_000);
    lastSocket().ready();
    await vi.advanceTimersByTimeAsync(0);
    expect(lastSocket().sent.some((message: any) => message.kind === "open")).toBe(false);
    expect((service as any).snapshotWaiters.size).toBe(0);
    expect((service as any).connectionWaiters.size).toBe(0);
    service.disconnect();
  });

  it("切走取消重连等待；即使新连接随后 ready 也不再发 open", async () => {
    const service = createService();
    service.connect();
    lastSocket().ready();
    const controller = new AbortController();
    const result = requestSessionSnapshotWithRetry(service, "s1", {
      signal: controller.signal,
    }).catch((error) => error);
    await vi.advanceTimersByTimeAsync(0);
    lastSocket().drop();
    await vi.advanceTimersByTimeAsync(0);
    expect((service as any).connectionWaiters.size).toBe(1);
    controller.abort();
    expect(await result).toMatchObject({ name: "AbortError" });
    expect((service as any).connectionWaiters.size).toBe(0);
    await vi.advanceTimersByTimeAsync(2_000);
    lastSocket().ready();
    await vi.advanceTimersByTimeAsync(0);
    expect(lastSocket().sent.some((message: any) => message.kind === "open")).toBe(false);
    service.disconnect();
    expect(vi.getTimerCount()).toBe(0);
  });
});
