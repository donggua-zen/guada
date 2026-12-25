import { describe, it, expect, vi } from "vitest";
import { messageApi, messageToTurnContent } from "./message.api";
import type { ApiContext } from "./api-context";

describe("会话事件请求的取消信号", () => {
  it("事件页只把 signal 放进 axios config，分页参数仍在 query", async () => {
    const controller = new AbortController();
    const response = { events: [], endSeq: 7, nextBeforeSeq: null, hasMore: false };
    const request = vi.fn().mockResolvedValue(response);
    const ctx = { _request: request } as unknown as ApiContext;

    const result = await messageApi.fetchSessionEvents.call(ctx, "s1", {
      beforeSeq: 7,
      turns: 2,
      signal: controller.signal,
    });

    expect(result).toBe(response);
    expect(request).toHaveBeenCalledWith("/sessions/s1/events?beforeSeq=7&turns=2", {
      signal: controller.signal,
    });
  });

  it("事件页只传 signal 时不附加 query", async () => {
    const controller = new AbortController();
    const request = vi.fn().mockResolvedValue({});
    const ctx = { _request: request } as unknown as ApiContext;

    await messageApi.fetchSessionEvents.call(ctx, "s1", { signal: controller.signal });

    expect(request).toHaveBeenCalledWith("/sessions/s1/events", { signal: controller.signal });
  });

  it("尾部增量只把 signal 放进 axios config，游标与批上限仍在 query", async () => {
    const controller = new AbortController();
    const response = { events: [], endSeq: 7, tailSeq: 7, hasMoreAfter: false };
    const request = vi.fn().mockResolvedValue(response);
    const ctx = { _request: request } as unknown as ApiContext;

    const result = await messageApi.fetchSessionEventsTail.call(ctx, "s1", {
      afterSeq: 4,
      limit: 500,
      signal: controller.signal,
    });

    expect(result).toBe(response);
    expect(request).toHaveBeenCalledWith("/sessions/s1/events/tail?afterSeq=4&limit=500", {
      signal: controller.signal,
    });
  });

  it("不传 signal 时保留原有默认查询语义", async () => {
    const request = vi.fn().mockResolvedValue({});
    const ctx = { _request: request } as unknown as ApiContext;

    await messageApi.fetchSessionEvents.call(ctx, "s1");
    await messageApi.fetchSessionEventsTail.call(ctx, "s1", { afterSeq: 0 });

    expect(request).toHaveBeenNthCalledWith(1, "/sessions/s1/events", { signal: undefined });
    expect(request).toHaveBeenNthCalledWith(2, "/sessions/s1/events/tail?afterSeq=0", {
      signal: undefined,
    });
  });
});

/**
 * 通知批次的消息级 source 只代表整批；块级 noticeSources 才是每个 EventCard 的真相。
 * 这里锁住"块优先、缺省回退"的契约，防止混合批次又全部渲染成同一种卡片。
 */
describe("messageToTurnContent 的块级 source", () => {
  const msg = (over: Record<string, any> = {}) =>
    ({
      id: "m-notice",
      role: "user",
      kind: "user",
      createdAt: Date.parse("2026-08-24T00:00:00.000Z"),
      content: [
        { type: "text", text: "委派A完成" },
        { type: "text", text: "委派B完成" },
        { type: "text", text: "进程C完成" },
      ],
      source: { kind: "process_monitor", jobId: "job-c" },
      metadata: {
        noticeSources: [
          { kind: "session_work", targetSessionId: "s-a" },
          { kind: "session_work", targetSessionId: "s-b" },
          { kind: "process_monitor", jobId: "job-c" },
        ],
      },
      ...over,
    }) as any;

  it("每个 block 使用自己的 noticeSources[index]", () => {
    const content = messageToTurnContent(msg());

    expect(content).toHaveLength(3);
    expect(content.map((c) => (c as any).source)).toEqual([
      { kind: "session_work", targetSessionId: "s-a" },
      { kind: "session_work", targetSessionId: "s-b" },
      { kind: "process_monitor", jobId: "job-c" },
    ]);
    // noticeSources 是消息级投递信息，不应平铺进每个 block 的 metadata
    expect((content[0] as any).metadata?.noticeSources).toBeUndefined();
  });

  it("没有 noticeSources 的历史消息回退 message-level source", () => {
    const message = msg({ metadata: {} });
    message.content = [{ type: "text", text: "旧通知" }];

    const content = messageToTurnContent(message);

    expect(content).toHaveLength(1);
    expect((content[0] as any).source).toEqual({
      kind: "process_monitor",
      jobId: "job-c",
    });
  });

  it("noticeSources 缺项时按 index 回退，不越界错位", () => {
    const message = msg();
    message.metadata = {
      noticeSources: [{ kind: "session_work", targetSessionId: "s-a" }],
    };

    const content = messageToTurnContent(message);

    expect((content[0] as any).source).toEqual({
      kind: "session_work",
      targetSessionId: "s-a",
    });
    expect((content[1] as any).source).toEqual({
      kind: "process_monitor",
      jobId: "job-c",
    });
  });
});
