/**
 * 实时增量合并窗口（30ms）契约。
 *
 * 守住的不变量：
 * - 一个窗口内同一块的 delta 只出 **1 帧**，内容是拼接后的全文/全参数；
 * - 任何非增量帧到达前必须先 flush（顺序不能乱）；
 * - 停流不再有悬置帧、不泄漏定时器；
 * - 绝对态（补发用的 block_state）不受窗口影响，永远是当前值。
 */
import { SessionStreamManager } from "./session-stream.manager";

const SID = "s1";
const TID = "t1";
const MID = "m1";

function start(manager = new SessionStreamManager(), sid = SID): SessionStreamManager {
  manager.startStream(sid, new AbortController(), "chat");
  return manager;
}

const text = (t: string, extra: Record<string, unknown> = {}) =>
  ({ type: "text_delta", messageId: MID, turnId: TID, index: 0, text: t, ...extra }) as any;

const toolDelta = (args: string, extra: Record<string, unknown> = {}) =>
  ({
    type: "tool_call_delta",
    messageId: MID,
    turnId: TID,
    index: 0,
    argumentsDelta: args,
    ...extra,
  }) as any;

/** relay 收到的帧（按调用顺序） */
function frames(relay: jest.Mock): any[] {
  return relay.mock.calls.map((c) => c[1]);
}

afterEach(() => {
  jest.useRealTimers();
});

describe("实时增量窗口", () => {
  it("L1 窗口内 20 片 text_delta → 30ms 后只出 1 帧，内容拼接完整", () => {
    jest.useFakeTimers();
    const mgr = start();
    const relay = jest.fn();
    mgr.setStreamRelay(relay);

    for (let i = 0; i < 20; i += 1) mgr.publish(SID, text(String(i % 10)));

    expect(relay).toHaveBeenCalledTimes(0);
    expect(mgr.getStreamStatus(SID)?.pendingDeltaCount).toBe(1);

    jest.advanceTimersByTime(29);
    expect(relay).toHaveBeenCalledTimes(0);

    jest.advanceTimersByTime(1);
    expect(relay).toHaveBeenCalledTimes(1);
    expect(frames(relay)[0]).toMatchObject({
      type: "text_delta",
      messageId: MID,
      text: "01234567890123456789",
    });
    // 出帧后窗口清空
    expect(mgr.getStreamStatus(SID)?.pendingDeltaCount).toBe(0);
    expect(mgr.getStreamStatus(SID)?.lastFlushAt).toBeGreaterThan(0);
  });

  it("L2 非增量帧到达前强制 flush：正文先于 block_end", () => {
    const mgr = start();
    const relay = jest.fn();
    mgr.setStreamRelay(relay);

    mgr.publish(SID, text("AB"));
    mgr.publish(SID, {
      type: "block_end",
      messageId: MID,
      turnId: TID,
      index: 0,
      block: { type: "text", text: "AB" },
    } as any);

    expect(frames(relay).map((f) => f.type)).toEqual(["text_delta", "block_end"]);
    expect(frames(relay)[0].text).toBe("AB");
  });

  it("L2b finish 同样先 flush（否则最后的字会被终态覆盖）", () => {
    const mgr = start();
    const relay = jest.fn();
    mgr.setStreamRelay(relay);

    mgr.publish(SID, text("last"));
    mgr.publish(SID, { type: "finish", messageId: MID, finishReason: "stop" } as any);

    expect(frames(relay).map((f) => f.type)).toEqual(["text_delta", "finish"]);
  });

  it("L3 stopStream 先吐出窗口内的帧，且不留下定时器", () => {
    jest.useFakeTimers();
    const mgr = start();
    const relay = jest.fn();
    mgr.setStreamRelay(relay);

    mgr.publish(SID, text("tail"));
    expect(relay).toHaveBeenCalledTimes(0);

    mgr.stopStream(SID, "completed");

    expect(relay).toHaveBeenCalledTimes(1);
    expect(frames(relay)[0].text).toBe("tail");
    expect(jest.getTimerCount()).toBe(0);
  });

  it("L4 不同块各自合并，不串内容", () => {
    const mgr = start();
    const relay = jest.fn();
    mgr.setStreamRelay(relay);

    mgr.publish(SID, text("A", { index: 0 }));
    mgr.publish(SID, {
      type: "reasoning_delta",
      messageId: MID,
      turnId: TID,
      index: 1,
      text: "R",
    } as any);
    mgr.publish(SID, text("B", { index: 0 }));

    expect(mgr.getStreamStatus(SID)?.pendingDeltaCount).toBe(2);
    mgr.flushDeltaWindow(SID);

    const out = frames(relay);
    expect(out).toHaveLength(2);
    expect(out.find((f) => f.type === "text_delta")?.text).toBe("AB");
    expect(out.find((f) => f.type === "reasoning_delta")?.text).toBe("R");
  });

  it("L5 tool 参数分片合并为绝对参数，身份字段保留首片", () => {
    const mgr = start();
    const relay = jest.fn();
    mgr.setStreamRelay(relay);

    mgr.publish(
      SID,
      toolDelta('{"name":', { toolCallId: "call_1", name: "subagent_spawn" }),
    );
    // 后续分片通常不带 toolCallId/name
    mgr.publish(SID, toolDelta('"调研"}'));
    mgr.flushDeltaWindow(SID);

    const frame = frames(relay)[0];
    expect(frame).toMatchObject({
      type: "tool_call_delta",
      toolCallId: "call_1",
      name: "subagent_spawn",
      argumentsDelta: '{"name":"调研"}',
    });
  });

  it("L6 窗口内合并体积达到 256KiB → 立即出帧（不等窗口）", () => {
    jest.useFakeTimers();
    const mgr = start();
    const relay = jest.fn();
    mgr.setStreamRelay(relay);

    const chunk = "x".repeat(64 * 1024);
    for (let i = 0; i < 4; i += 1) mgr.publish(SID, text(chunk));

    // 4 × 64KiB = 256KiB：最后一帧入窗时命中上限 → 同步 flush
    expect(relay).toHaveBeenCalledTimes(1);
    expect(frames(relay)[0].text).toHaveLength(256 * 1024);
  });

  it("L7 窗口未到期时，补发用的绝对态已是全文（不受窗口影响）", () => {
    jest.useFakeTimers();
    const mgr = start();
    mgr.publish(SID, text("hello"));

    const [state] = mgr.getInFlightBlockStates(SID) as any[];
    expect(state.text).toBe("hello");
    // 实时帧仍在窗口里没发
    expect(mgr.getStreamStatus(SID)?.pendingDeltaCount).toBe(1);

    mgr.stopStream(SID, "completed"); // 顺手清定时器
  });

  it("L8 多会话窗口互不影响", () => {
    jest.useFakeTimers();
    const mgr = new SessionStreamManager();
    start(mgr, "s1");
    start(mgr, "s2");
    const relay = jest.fn();
    mgr.setStreamRelay(relay);

    mgr.publish("s1", text("a1"));
    mgr.publish("s1", text("a2"));
    mgr.publish("s2", text("b1"));

    expect(mgr.getStreamStatus("s1")?.pendingDeltaCount).toBe(1);
    expect(mgr.getStreamStatus("s2")?.pendingDeltaCount).toBe(1);

    jest.advanceTimersByTime(30);

    const bySession = new Map<string, string[]>();
    for (const call of relay.mock.calls) {
      const sid = call[0] as string;
      bySession.set(sid, [...(bySession.get(sid) ?? []), call[1].text]);
    }
    expect(bySession.get("s1")).toEqual(["a1a2"]);
    expect(bySession.get("s2")).toEqual(["b1"]);
  });
});
