/// <reference types="jest" />

/**
 * compaction/result：压缩运行结果事件（一次运行一条）。
 *
 * 背景：一级微压缩（工具结果裁剪 + 思考剥离）是**逐条**写 message/prune 的
 * （一次运行 N 条 = N 条被改写消息），没有运行标识，前端无法把它们聚合成一张卡。
 * 于是每次运行补写一条 compaction/result 作为"这一次运行做了什么"的汇总，
 * 前端按 seq 在原位建卡（刷新后不丢、不跑到回合末尾）。
 *
 * 覆盖：
 * - 写入：事件类型/字段完整、seq 单调、缺省字段不落盘
 * - 回放：log-only —— 不改消息 surface（不是消息节点），lastProcessedSeq 正常推进
 * - 与 message/prune 并存：prune 改内容、result 只做汇总，两者互不干扰
 */
import * as os from "os";
import * as path from "path";
import * as fs from "fs";
import { JsonlBackend } from "../../src/common/persistence/jsonl-backend";
import { JsonlMessageService } from "../../src/common/persistence/jsonl-message.service";
import { foldEvents, createInitialState } from "../../src/common/persistence/replayer";
import type { BaseEvent } from "../../src/common/persistence/types";

let tmpDir: string;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-result-test-"));
  process.env.SESSION_DATA_DIR = tmpDir;
});
afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  delete process.env.SESSION_DATA_DIR;
});

async function freshStore(sid: string): Promise<{ backend: JsonlBackend; store: JsonlMessageService }> {
  const backend = new JsonlBackend();
  if (await backend.hasSession(sid)) await backend.deleteSession(sid);
  await backend.createSession(sid, { title: "t" });
  return { backend, store: new JsonlMessageService(backend) };
}

describe("compaction/result 落库与回放", () => {
  it("写入一条事件：字段完整、返回 seq", async () => {
    const sid = "cr-write";
    const { store } = await freshStore(sid);

    await store.beginTurn(sid);
    const seq = await store.appendCompactionResult(sid, {
      reason: "auto",
      tier: "micro",
      pruneEvents: 2,
      thinkingStrippedCount: 29,
      compacted: false,
    });

    const events = await store.getAllEvents(sid);
    const ev = events.find((e) => e.type === "compaction/result")!;
    expect(ev).toBeTruthy();
    expect(ev.seq).toBe(seq);
    expect(ev.data).toMatchObject({
      reason: "auto",
      tier: "micro",
      pruneEvents: 2,
      thinkingStrippedCount: 29,
      compacted: false,
    });
    // 缺省字段不落盘（避免事件体随空值膨胀）
    expect(Object.prototype.hasOwnProperty.call(ev.data, "skipReason")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(ev.data, "degraded")).toBe(false);
  });

  it("未压缩原因随事件落盘（compacted=false 路径）", async () => {
    const sid = "cr-skip";
    const { store } = await freshStore(sid);

    await store.beginTurn(sid);
    await store.appendCompactionResult(sid, {
      reason: "auto",
      tier: "llm",
      pruneEvents: 0,
      thinkingStrippedCount: 0,
      compacted: false,
      skipReason: "below-threshold",
    });

    const events = await store.getAllEvents(sid);
    const ev = events.find((e) => e.type === "compaction/result")!;
    expect(ev.data).toMatchObject({ skipReason: "below-threshold", tier: "llm" });
  });

  it("回放：log-only —— 不产生消息节点，lastProcessedSeq 正常推进", async () => {
    const sid = "cr-replay";
    const { backend, store } = await freshStore(sid);

    await store.beginTurn(sid);
    await store.appendCompactionResult(sid, {
      reason: "auto",
      tier: "micro",
      pruneEvents: 1,
      thinkingStrippedCount: 0,
      compacted: false,
    });

    const events = await store.getAllEvents(sid);
    const state = foldEvents(events as BaseEvent[], createInitialState());

    // 不进入消息 surface（不是消息节点）
    expect(state.messages).toHaveLength(0);
    // 但 seq 已消费：后续事件不会被重复处理
    const lastSeq = Math.max(...events.map((e) => e.seq));
    expect(state.lastProcessedSeq).toBe(lastSeq);
  });

  it("与 message/prune 并存：prune 改内容、result 只做汇总", async () => {
    const sid = "cr-with-prune";
    const { backend, store } = await freshStore(sid);

    await store.beginTurn(sid);
    await store.appendMessages(sid, [
      {
        id: "m1",
        role: "assistant",
        kind: "model",
        source: { kind: "model", provider: "p", model: "m" },
        metadata: {},
        content: [{ type: "text", text: "很长的工具结果原文" }],
      } as any,
    ]);
    await store.appendPrune(sid, {
      messageId: "m1",
      newContent: "截断后",
      prunedBytes: 100,
      strategy: "head_tail_prune",
    });
    await store.appendCompactionResult(sid, {
      reason: "auto",
      tier: "micro",
      pruneEvents: 1,
      thinkingStrippedCount: 0,
      compacted: false,
    });

    const events = await store.getAllEvents(sid);
    const state = foldEvents(events as BaseEvent[], createInitialState());

    const node = state.messages.find((n) => n.id === "m1")!;
    // message/prune 生效（内容被改写）
    const text = node.content.find((b: any) => b.type === "text") as any;
    expect(text.text).toBe("截断后");
    // compaction/result 不新增消息节点
    expect(state.messages).toHaveLength(1);
    expect((node.metadata as any)?.compressResult).toBeUndefined();
  });
});
