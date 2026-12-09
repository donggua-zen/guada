import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { HttpException } from "@nestjs/common";
import { SessionService } from "./session.service";
import { SessionReplayService } from "./session-replay.service";
import { createTestSessionStore } from "./test-session-store.helper";
import type { TestSessionStore } from "./test-session-store.helper";
import type { BaseEvent } from "../../common/persistence/types";
import { foldEvents } from "../../common/persistence/replayer";

/**
 * 辅助对话（side chat）创建契约：
 * - 父会话只复制「已完成回合」的事件，统一包成 side_chat/inherit 信封；
 * - 模型侧折叠可见（含一条边界提醒），前端读页整体过滤（时间线从空白开始）；
 * - 父会话流式中的开放回合不复制；非主会话不能派生；失败回滚。
 */

const SOURCE_ID = "session-src";
const T = 1700000000000;

/** 内存版 IMessageStore：只实现辅助对话创建路径触达的方法 */
class FakeMessageStore {
  private events = new Map<string, BaseEvent[]>();
  private nextSeq = new Map<string, number>();
  importCalls: Array<{ sessionId: string; events: BaseEvent[] }> = [];
  failImport = false;

  seed(sessionId: string, events: BaseEvent[]): void {
    this.events.set(
      sessionId,
      events.map((e) => JSON.parse(JSON.stringify(e))),
    );
    this.nextSeq.set(
      sessionId,
      events.reduce((max, e) => Math.max(max, e.seq + 1), 0),
    );
  }

  has(sessionId: string): boolean {
    return this.events.has(sessionId);
  }

  read(sessionId: string): BaseEvent[] {
    return this.events.get(sessionId) ?? [];
  }

  async getAllEvents(sessionId: string): Promise<BaseEvent[]> {
    return this.read(sessionId).map((e) => JSON.parse(JSON.stringify(e)));
  }

  async tailSeq(sessionId: string): Promise<number> {
    const events = this.read(sessionId);
    return events.length > 0 ? events[events.length - 1].seq : -1;
  }

  async ensureSession(
    sessionId: string,
    opts?: { title?: string },
  ): Promise<void> {
    if (this.events.has(sessionId)) return;
    this.events.set(sessionId, [
      {
        type: "session/init",
        seq: 0,
        time: Date.now(),
        data: { title: opts?.title },
      },
    ]);
    this.nextSeq.set(sessionId, 1);
  }

  async importEvents(
    sessionId: string,
    events: BaseEvent[],
  ): Promise<{ imported: number }> {
    if (this.failImport) throw new Error("import boom");
    let seq = this.nextSeq.get(sessionId) ?? 0;
    const stored = events.map((e) => ({ ...e, seq: seq++ }));
    this.events.set(sessionId, [...this.read(sessionId), ...stored]);
    this.nextSeq.set(sessionId, seq);
    this.importCalls.push({ sessionId, events: stored });
    return { imported: stored.length };
  }

  async clearSessionTurns(sessionId: string): Promise<void> {
    this.events.delete(sessionId);
    this.nextSeq.delete(sessionId);
  }
}

/** 父会话事件：init/rotate/envelope/step + 两个已完成回合 + 一个开放回合 */
function buildParentEvents(): BaseEvent[] {
  return [
    { type: "session/init", seq: 0, time: T, data: { title: "主会话" } },
    { type: "session/rotate", seq: 1, time: T + 1, data: {} },
    { type: "envelope", seq: 2, time: T + 2, data: { model: "parent-model" } },
    { type: "step/start", seq: 3, time: T + 3, data: { stepId: "s1" } },
    // 回合 A
    { type: "turn/start", seq: 4, time: T + 4, data: { turnId: "turn-a" } },
    {
      type: "user/message",
      seq: 5,
      time: T + 5,
      data: {
        messageId: "m-u1",
        kind: "user",
        blocks: [{ type: "text", text: "第一问" }],
      },
    },
    {
      type: "assistant/message",
      seq: 6,
      time: T + 6,
      data: {
        messageId: "m-a1",
        content: [{ type: "text", text: "第一答" }],
      },
    },
    { type: "turn/finish", seq: 7, time: T + 7, data: { turnId: "turn-a" } },
    // 回合 B
    { type: "turn/start", seq: 8, time: T + 8, data: { turnId: "turn-b" } },
    {
      type: "user/message",
      seq: 9,
      time: T + 9,
      data: {
        messageId: "m-u2",
        kind: "user",
        blocks: [{ type: "text", text: "第二问" }],
      },
    },
    {
      type: "assistant/message",
      seq: 10,
      time: T + 10,
      data: {
        messageId: "m-a2",
        content: [{ type: "text", text: "第二答" }],
      },
    },
    { type: "turn/finish", seq: 11, time: T + 11, data: { turnId: "turn-b" } },
    // 在途回合：turn/start 已落盘、turn/finish 尚未写入（流式中的真实形态）
    {
      type: "turn/start",
      seq: 12,
      time: T + 12,
      data: { turnId: "turn-active" },
    },
    {
      type: "user/message",
      seq: 13,
      time: T + 13,
      data: {
        messageId: "m-u3",
        kind: "user",
        blocks: [{ type: "text", text: "流式中尚未完成" }],
      },
    },
  ];
}

describe("SessionService.createSideChatSession", () => {
  let store: TestSessionStore;
  let messages: FakeMessageStore;
  let service: SessionService;
  let tmpRoot: string;
  let sessionsBase: string;
  let workspaceRoot: string;

  beforeAll(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gd-side-chat-"));
    sessionsBase = path.join(tmpRoot, "sessions");
    workspaceRoot = path.join(tmpRoot, "workspaces");
    fs.mkdirSync(sessionsBase, { recursive: true });
    fs.mkdirSync(workspaceRoot, { recursive: true });
    process.env.SESSION_DATA_DIR = tmpRoot;
  });

  afterAll(() => {
    delete process.env.SESSION_DATA_DIR;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  beforeEach(async () => {
    fs.rmSync(sessionsBase, { recursive: true, force: true });
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
    fs.mkdirSync(sessionsBase, { recursive: true });
    fs.mkdirSync(workspaceRoot, { recursive: true });
    store = createTestSessionStore();
    await store.initialize();
    messages = new FakeMessageStore();

    service = new SessionService(
      store as any,
      { findById: async () => null } as any, // agentStore
      {} as any, // modelStore
      {} as any, // settingsStorage
      {} as any, // llmService
      messages as any, // contextManager
      { toResourceAbsoluteUrl: (u: string) => u } as any, // urlService
      {
        resolveSessionWorkspaceDir: async (session: any) =>
          path.join(workspaceRoot, String(session?.id ?? "unknown")),
        getEffectiveBaseDir: async () => workspaceRoot,
      } as any, // workspaceService
      {} as any, // sessionContextFactory
      {} as any, // workspaceWatcherService
      {
        hasActiveStream: () => false,
        // 回合占位/删除封闭：本 spec 关注历史继承，按"无活跃回合、未删除"处理
        hasActiveTurn: () => false,
        isClosing: () => false,
        markClosing: () => undefined,
        unmarkClosing: () => undefined,
      } as any,
      {} as any, // compactionCoordinator
      {} as any, // eventBus
      {} as any, // sessionReplayService
      {} as any, // contentSearch
      {} as any, // sessionGroupService
    );
  });

  afterEach(() => {
    store.onModuleDestroy();
  });

  async function seedParent(sessionType = "web"): Promise<void> {
    await store.create({
      id: SOURCE_ID,
      title: "主会话",
      sessionType,
      settings: { sandboxMode: "workspace-write" },
    });
    messages.seed(SOURCE_ID, buildParentEvents());
  }

  it("复制已完成回合并包装为继承信封，开放回合/UI 事件不复制", async () => {
    await seedParent();

    const created = await service.createSideChatSession(SOURCE_ID);
    const imported = messages.importCalls.find(
      (c) => c.sessionId === created.id,
    )!;
    expect(imported).toBeDefined();

    // 全部是继承信封
    expect(imported.events.every((e) => e.type === "side_chat/inherit")).toBe(
      true,
    );

    const inner = imported.events.map(
      (e) => (e.data as { event: BaseEvent }).event,
    );
    const innerTypes = new Set(inner.map((e) => e.type));
    expect(innerTypes).toEqual(
      new Set([
        "turn/start",
        "user/message",
        "assistant/message",
        "turn/finish",
      ]),
    );
    // session/init、rotate、envelope、step 不继承
    expect(innerTypes.has("session/init")).toBe(false);
    expect(innerTypes.has("envelope")).toBe(false);
    // 在途回合（开放 turn）不复制
    expect(inner.some((e) => e.type === "turn/start" && e.data.turnId === "turn-active")).toBe(false);
    expect(inner.some((e) => e.type === "user/message" && e.data.messageId === "m-u3")).toBe(false);

    // 子会话元信息
    const row = (await store.getMeta(created.id))!;
    expect(row.parentId).toBe(SOURCE_ID);
    expect(row.sessionType).toBe("side_chat");
    expect(row.title).toBe("主会话 · 辅助对话");
    expect(row.modelId).toBeNull();
  });

  it("replayer 折叠继承历史与边界提醒：模型可见、只出现一次", async () => {
    await seedParent();
    const created = await service.createSideChatSession(SOURCE_ID);
    const stored = messages.read(created.id);

    const state = foldEvents(stored);
    const messageIds = state.messages.map((m) => m.id);
    expect(messageIds).toHaveLength(5);
    expect(messageIds.slice(0, 4)).toEqual(["m-u1", "m-a1", "m-u2", "m-a2"]);

    const boundary = state.messages[state.messages.length - 1];
    expect(boundary.metadata?.sideChatBoundary).toBe(true);
    expect(boundary.role).toBe("user");
    const text = boundary.content
      .filter((b: any) => b.type === "text")
      .map((b: any) => b.text)
      .join("\n");
    expect(text).toContain("继承自父会话");
    expect(
      state.messages.filter((m) => m.metadata?.sideChatBoundary === true),
    ).toHaveLength(1);
  });

  it("前端读页过滤继承信封：零自有回合时返回空页且基线指向真实尾部", async () => {
    await seedParent();
    const created = await service.createSideChatSession(SOURCE_ID);
    const stored = messages.read(created.id);
    const tailSeq = stored[stored.length - 1].seq;
    const replay = new SessionReplayService(messages as any);

    const page = await replay.getEventPage(created.id, { turns: 10 });
    // 零自有回合：页可取到会话起点（session/init），但继承信封与父消息一律不出现
    expect(page.events.some((e) => e.type === "side_chat/inherit")).toBe(false);
    expect(page.events.some((e) => e.type === "user/message")).toBe(false);
    expect(page.events.some((e) => e.type === "assistant/message")).toBe(false);
    expect(page.endSeq).toBe(tailSeq);
    expect(page.hasMore).toBe(false);

    const after = await replay.getEventsAfter(created.id, { afterSeq: -1 });
    expect(after.events.some((e) => e.type === "side_chat/inherit")).toBe(false);
    expect(after.events.some((e) => e.type === "user/message")).toBe(false);
    expect(after.tailSeq).toBe(tailSeq);
  });

  it("非主会话不能派生辅助对话", async () => {
    await seedParent("sub_agent");
    await expect(service.createSideChatSession(SOURCE_ID)).rejects.toBeInstanceOf(
      HttpException,
    );
  });

  it("事件导入失败 → 回滚半成品子会话", async () => {
    await seedParent();
    messages.failImport = true;

    await expect(service.createSideChatSession(SOURCE_ID)).rejects.toThrow(
      "import boom",
    );

    const remaining = (await store.query({}, "createdAsc")).map((s) => s.id);
    expect(remaining).toEqual([SOURCE_ID]);
    expect(messages.has(SOURCE_ID)).toBe(true);
  });
});
