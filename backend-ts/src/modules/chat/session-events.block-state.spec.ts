/**
 * 连接补发 / 快照尾部：在飞内容以「绝对态」下发。
 *
 * 守住的不变量：
 * - 晚连上/重连只拿到 block_state（帧数 = 块数），不重放 delta 串；
 * - 读页期间 delta 不进队列 → 不产生 overflow、不丢内容；
 * - 快照尾部自带当前块绝对态。
 */
jest.mock("./session-meta.store", () => ({ TestSessionStore: class {} }));

import { SessionEventsService } from "./session-events.service";
import { SessionStreamManager } from "./session-stream.manager";

const SID = "s1";
const TID = "t1";
const MID = "m1";

function createService() {
  const manager = new SessionStreamManager();
  const service = new SessionEventsService(
    manager,
    { getSessionType: jest.fn().mockReturnValue("web") } as any,
    { epoch: "e", getAllCounts: jest.fn(() => ({})) } as any,
  );
  service.onModuleInit();
  return { manager, service };
}

function connect(service: SessionEventsService, id = "c1") {
  const raw: string[] = [];
  const connection = service.registerConnection(
    id,
    service.createConnectionId(),
    (data: string) => raw.push(data),
  );
  return { connection, raw, body: () => raw.join("") };
}

const token = (i: number) => `T${String(i).padStart(4, "0")}|`;

const textDelta = (i: number) =>
  ({ type: "text_delta", messageId: MID, turnId: TID, index: 0, text: token(i) }) as any;

const fullText = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => token(from + i)).join("");

describe("block_state：补发与快照", () => {
  it("S1 晚连上（3000 个 delta 已在产生）：只收到 1 条绝对态，不重放 delta", () => {
    const { manager, service } = createService();
    manager.startStream(SID, new AbortController());
    for (let i = 1; i <= 3000; i += 1) manager.publish(SID, textDelta(i));

    const { connection, body } = connect(service);
    service.watchSessions(connection, [SID]);
    const received = body();

    expect(received).toContain("block_state");
    expect(received).toContain(fullText(1, 3000));
    expect(received).not.toContain("stream/text_delta");
  });

  it("S2 已在线客户端断线重连：拿到的是当前块绝对态（不是补 delta 串）", () => {
    const { manager, service } = createService();
    manager.startStream(SID, new AbortController());

    const first = connect(service, "c1");
    service.watchSessions(first.connection, [SID]);
    for (let i = 1; i <= 100; i += 1) manager.publish(SID, textDelta(i));
    // 实时走 30ms 合并窗口：断言直播帧前先手动 flush
    manager.flushDeltaWindow(SID);
    expect(first.body()).toContain("stream/text_delta");

    // 断线 → 新连接（客户端已丢失内存态）
    service.unsubscribe(first.connection);
    const second = connect(service, "c2");
    service.watchSessions(second.connection, [SID]);

    const received = second.body();
    expect(received).toContain("block_state");
    expect(received).toContain(fullText(1, 100));
  });

  it("S3 读页期间 2100 个 delta：不进队列、不溢出，commit 后补绝对态", async () => {
    const { manager, service } = createService();
    manager.startStream(SID, new AbortController());
    const { connection, body } = connect(service);
    const warn = jest.spyOn((service as any).logger, "warn");

    await service.openSnapshot(connection, SID, "req1", async () => {
      for (let i = 1; i <= 2100; i += 1) manager.publish(SID, textDelta(i));
      return { events: [], endSeq: 0, nextBeforeSeq: null, hasMore: false };
    });

    const received = body();
    expect(received).toContain(fullText(1, 2100));
    expect(received).not.toContain("stream/text_delta");
    // 不再出现"丢最旧帧"的告警（delta 根本没进队列）
    expect(
      warn.mock.calls.some((args) => String(args[0]).includes("dropping oldest frame")),
    ).toBe(false);
    warn.mockRestore();
  });

  it("S4 快照尾部（T0 截取）已带当前块绝对态", async () => {
    const { manager, service } = createService();
    manager.startStream(SID, new AbortController());
    for (let i = 1; i <= 50; i += 1) manager.publish(SID, textDelta(i));

    const { connection, raw } = connect(service);
    await service.openSnapshot(connection, SID, "req2", async () => ({
      events: [],
      endSeq: 0,
      nextBeforeSeq: null,
      hasMore: false,
    }));

    const snapshot = raw
      .map((line) => JSON.parse(line))
      .find((m) => m.kind === "snapshot");
    expect(snapshot).toBeTruthy();
    const tail = snapshot.payload.tail as any[];
    const state = tail.find((f) => f.type === "block_state");
    expect(state).toMatchObject({ messageId: MID, index: 0, blockType: "text" });
    expect(state.text).toBe(fullText(1, 50));
  });

  it("S5 队列被非内容帧撑爆：清空 + 标记 resync（不再逐帧 shift）", async () => {
    const { manager, service } = createService();
    manager.startStream(SID, new AbortController());
    const { connection } = connect(service);
    const warn = jest.spyOn((service as any).logger, "warn");

    await service.openSnapshot(connection, SID, "req3", async () => {
      // usage 属于非内容帧：会进队列 → 触发溢出分支
      for (let i = 1; i <= 2100; i += 1) {
        manager.publish(SID, { type: "usage", messageId: MID, turnId: TID } as any);
      }
      return { events: [], endSeq: 0, nextBeforeSeq: null, hasMore: false };
    });

    expect(
      warn.mock.calls.some((args) => String(args[0]).includes("requiring resync")),
    ).toBe(true);
    warn.mockRestore();
  });
});
