/**
 * 在飞块「绝对态」（block_state）契约测试。
 *
 * 守住的不变量：补发/尾部只依赖"当前块状态"，帧数 = 块数（与 token 数无关），
 * 且同一绝对态重复应用等价于一次（幂等由前端保证，后端只保证"给的是整值"）。
 */
import { SessionStreamManager } from "./session-stream.manager";

const SID = "s1";
const TID = "t1";

function start(): SessionStreamManager {
  const manager = new SessionStreamManager();
  manager.startStream(SID, new AbortController());
  return manager;
}

const token = (i: number) => `T${String(i).padStart(4, "0")}|`;

const textDelta = (i: number, messageId = "m1", index = 0) =>
  ({
    type: "text_delta",
    messageId,
    turnId: TID,
    index,
    text: token(i),
  }) as any;

const states = (manager: SessionStreamManager) =>
  manager.getInFlightBlockStates(SID) as any[];

const tail = (manager: SessionStreamManager) =>
  manager.getInFlightTail(SID) as any[];

describe("block_state：增量累积为绝对态", () => {
  it("B1 单个块 3000 个 delta → 只有 1 条绝对态，内容完整", () => {
    const manager = start();
    for (let i = 1; i <= 3000; i += 1) manager.publish(SID, textDelta(i));

    const list = states(manager);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      type: "block_state",
      turnId: TID,
      messageId: "m1",
      index: 0,
      blockType: "text",
    });
    expect(list[0].text).toBe(
      Array.from({ length: 3000 }, (_, i) => token(i + 1)).join(""),
    );

    // 尾部 = 1 条绝对态，且不含任何 delta 帧（缓冲不随 token 增长）
    const frames = tail(manager);
    expect(frames).toHaveLength(1);
    expect(frames.some((f) => f.type === "text_delta")).toBe(false);
  });

  it("B2 reasoning 与 text 分块累积，互不串内容", () => {
    const manager = start();
    manager.publish(SID, {
      type: "reasoning_delta",
      messageId: "m1",
      turnId: TID,
      index: 0,
      text: "想一想",
    } as any);
    manager.publish(SID, textDelta(1, "m1", 1));
    manager.publish(SID, textDelta(2, "m1", 1));

    const list = states(manager);
    expect(list).toHaveLength(2);
    const byIndex = new Map(list.map((s) => [s.index, s]));
    expect(byIndex.get(0)).toMatchObject({ blockType: "reasoning", text: "想一想" });
    expect(byIndex.get(1)).toMatchObject({
      blockType: "text",
      text: `${token(1)}${token(2)}`,
    });
  });

  it("B3 tool_call_delta 累积出绝对参数 + 调用 id/名称", () => {
    const manager = start();
    manager.publish(SID, {
      type: "tool_call_delta",
      messageId: "m1",
      turnId: TID,
      index: 1,
      toolCallId: "call_1",
      name: "subagent_spawn",
      argumentsDelta: '{"name":',
    } as any);
    manager.publish(SID, {
      type: "tool_call_delta",
      messageId: "m1",
      turnId: TID,
      index: 1,
      argumentsDelta: '"调研"}',
    } as any);

    const [state] = states(manager);
    expect(state).toMatchObject({
      blockType: "tool",
      toolCallId: "call_1",
      name: "subagent_spawn",
      arguments: '{"name":"调研"}',
    });
  });

  it("B4 多消息各自一条绝对态，不合并", () => {
    const manager = start();
    manager.publish(SID, textDelta(1, "m1"));
    manager.publish(SID, textDelta(2, "m2"));
    expect(states(manager).map((s) => s.messageId).sort()).toEqual(["m1", "m2"]);
  });

  it("B5 10000 个 delta 不会把缓冲撑大（尾部仍只有绝对态）", () => {
    const manager = start();
    for (let i = 1; i <= 10000; i += 1) manager.publish(SID, textDelta(i));
    expect(tail(manager)).toHaveLength(1);
  });

  it("B6 finish 清掉该消息的记录，尾部不再含它", () => {
    const manager = start();
    manager.publish(SID, textDelta(1));
    manager.publish(SID, { type: "finish", messageId: "m1", turnId: TID } as any);
    expect(states(manager)).toHaveLength(0);
    expect(tail(manager).some((f) => f.type === "block_state")).toBe(false);
  });

  it("B7 block_end 是权威值：之后迟到的 delta 不再拼接", () => {
    const manager = start();
    manager.publish(SID, textDelta(1));
    manager.publish(SID, {
      type: "block_end",
      messageId: "m1",
      turnId: TID,
      index: 0,
      block: { type: "text", text: "最终全文" },
    } as any);
    manager.publish(SID, textDelta(999));
    expect(states(manager)[0].text).toBe("最终全文");
  });

  it("B8 无活跃流 / 已停止时 publish 不累积也不抛错", () => {
    const idle = new SessionStreamManager();
    expect(() => idle.publish(SID, textDelta(1))).not.toThrow();
    expect(idle.getInFlightBlockStates(SID)).toHaveLength(0);

    const manager = start();
    manager.publish(SID, textDelta(1));
    manager.stopStream(SID, "completed");
    expect(() => manager.publish(SID, textDelta(2))).not.toThrow();
    expect(manager.getInFlightBlockStates(SID)).toHaveLength(0);
  });

  it("B9 不同 attempt（不同 messageId）互相隔离；一条 finish 不影响另一条", () => {
    const manager = start();
    manager.publish(SID, textDelta(1, "attempt-1"));
    manager.publish(SID, textDelta(2, "attempt-2"));
    manager.publish(SID, { type: "finish", messageId: "attempt-1", turnId: TID } as any);
    const list = states(manager);
    expect(list).toHaveLength(1);
    expect(list[0].messageId).toBe("attempt-2");
  });
});
