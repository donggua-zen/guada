/**
 * publishStream 的"持久态帧自动落库"胶水：
 * - 先落库、后发布（logSeq 才能覆盖自身）；
 * - 落库失败 fail-soft（实时不能被持久化问题拖死）；
 * - 非持久态帧不产生任何写。
 */
import { JsonlSessionContext } from "./jsonl-session-context";

function createContext(opts: { appendFails?: boolean } = {}) {
  const order: string[] = [];
  const published: any[] = [];
  const warn = jest.fn();
  const appendTurnRetry = jest.fn(async () => {
    order.push("append");
    if (opts.appendFails) throw new Error("log write failed");
    return 42;
  });
  const appendContextWindowChanged = jest.fn(async () => {
    order.push("append");
    return 43;
  });
  const messageStore = {
    getLastProcessedSeq: async () => {
      order.push("seq");
      return 42;
    },
    appendTurnRetry,
    appendContextWindowChanged,
  };
  const streamManager = {
    publish: (_sessionId: string, chunk: any) => {
      order.push("publish");
      published.push(chunk);
    },
  };

  const ctx = new JsonlSessionContext(
    { id: "s1", sessionType: "web" },
    messageStore as any,
    {} as any, // modelStore
    {} as any, // pluginManager
    {} as any, // promptAssembler
    {} as any, // workspaceService
    {} as any, // tokenMeter
    streamManager as any,
    {} as any, // knowledgeBaseService
    {} as any, // bindingState
  );
  // 只替换 logger，避免测试输出噪音并便于断言
  (ctx as any).logger = { warn, debug: jest.fn(), log: jest.fn() };

  return { ctx, order, published, warn, appendTurnRetry, appendContextWindowChanged };
}

describe("publishStream：持久态帧自动落库", () => {
  it("retry：append 先于 publish，且流帧 logSeq 覆盖自身", async () => {
    const { ctx, order, published } = createContext();

    await ctx.publishStream({
      type: "retry",
      turnId: "t1",
      messageId: "m1",
      retryReason: "network_error",
      retryAttempt: 1,
      retryMaxAttempts: 3,
      retryDelayMs: 500,
    } as any);

    expect(order).toEqual(["append", "seq", "publish"]);
    expect(published[0]).toMatchObject({ type: "retry", logSeq: 42 });
  });

  it("retry：落库失败仍继续实时发布（fail-soft）", async () => {
    const { ctx, published, warn } = createContext({ appendFails: true });

    await expect(
      ctx.publishStream({
        type: "retry",
        turnId: "t1",
        retryReason: "network_error",
        retryAttempt: 1,
        retryMaxAttempts: 3,
        retryDelayMs: 500,
      } as any),
    ).resolves.toBeUndefined();

    expect(published[0]).toMatchObject({ type: "retry" });
    expect(
      warn.mock.calls.some((args) => String(args[0]).includes("持久化流帧失败")),
    ).toBe(true);
  });

  it("context_window_changed：同样先落库再发布", async () => {
    const { ctx, order, published, appendContextWindowChanged } = createContext();

    await ctx.publishStream({
      type: "context_window_changed",
      reason: "model-switch",
      modelId: "m2",
      modelName: "M2",
      effectiveContextWindow: 200000,
      usedTokens: 100,
      triggerRatio: 0.9,
      willAutoCompact: false,
      overWindow: false,
    } as any);

    expect(appendContextWindowChanged).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["append", "seq", "publish"]);
    expect(published[0]).toMatchObject({
      type: "context_window_changed",
      logSeq: 42,
    });
  });

  it("非持久态帧（text_delta / workflow_event）不产生任何写", async () => {
    const { ctx, order, appendTurnRetry, appendContextWindowChanged } =
      createContext();

    await ctx.publishStream({ type: "text_delta", text: "x" } as any);
    await ctx.publishStream({ type: "workflow_event", runId: "r1" } as any);

    expect(appendTurnRetry).not.toHaveBeenCalled();
    expect(appendContextWindowChanged).not.toHaveBeenCalled();
    expect(order).toEqual(["seq", "publish", "seq", "publish"]);
  });
});
