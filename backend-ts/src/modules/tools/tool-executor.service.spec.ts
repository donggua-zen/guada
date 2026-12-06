import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ToolExecutor } from "./tool-executor.service";
import type { ISessionContext } from "../chat/session-context";

/**
 * 大结果处理与 meta 的关系：正文未超阈值时原样返回，meta 必须保留。
 *
 * 这是分支会话还原 TODO 的前提——todo 结果很短、永不触发 spill，若此处仍无条件
 * 丢弃 meta，分支就拿不到锚点时刻的 TODO。只有正文真被替换（spill/截断）时，
 * meta 才因与正文失配而被丢弃。
 */

const META = {
  card: "todo",
  action: "update",
  items: [{ content: "第一步", status: "pending" }],
};

/** 造一个只含单个工具的已决议插件信息 */
function makeSession(
  workspacePath: string | null,
  handler: (args: any, ctx: any, signal?: AbortSignal) => any,
  toolExtra: Record<string, any> = {},
): ISessionContext {
  const resolved = [
    {
      enabled: true,
      effective: "global",
      plugin: {
        id: "test-plugin",
        name: "test",
        description: "",
        version: "1.0.0",
        category: "core",
      },
      enabledTools: [
        {
          name: "todo",
          description: "todo tool",
          parameters: { type: "object", properties: {} },
          handler,
          toolSet: "todo",
          ...toolExtra,
        },
      ],
      allTools: [],
      enabledToolKits: [],
      workspaceProviders: [],
      attachmentTypes: [],
    },
  ];
  return {
    workspacePath,
    getResolvedPlugins: () => resolved,
  } as unknown as ISessionContext;
}

/** tokenizer 固定返回给定 token 数，用于控制是否跨过 spill 阈值（20000） */
function makeExecutor(tokenCount: number): ToolExecutor {
  return new ToolExecutor({} as any, {
    countTextTokens: async () => tokenCount,
  } as any);
}

describe("ToolExecutor 大结果处理与 meta", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tool-executor-spec-"));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("正文未超阈值：原样返回且 meta 保留", async () => {
    const executor = makeExecutor(100);
    const res = await executor.executeTool(
      "todo",
      {},
      "tc-1",
      makeSession(tmpRoot, async () => ({ content: "列表文本", meta: META })),
    );

    expect(res.content).toBe("列表文本");
    expect(res.meta).toEqual(META);
    expect(res.isError).toBe(false);
  });

  it("正文超阈值：spill 到文件，meta 丢弃", async () => {
    const executor = makeExecutor(99999);
    const bigContent = "x".repeat(500);
    const res = await executor.executeTool(
      "todo",
      {},
      "tc-2",
      makeSession(tmpRoot, async () => ({ content: bigContent, meta: META })),
    );

    expect(res.meta).toBeUndefined();
    expect(res.content).not.toBe(bigContent);
    const spilled = JSON.parse(res.content);
    expect(spilled.file_path).toContain(path.join(".guada", "tools_output"));
    expect(
      fs.readFileSync(path.join(tmpRoot, spilled.file_path), "utf-8"),
    ).toBe(bigContent);
  });

  it("正文超阈值且无工作目录：替换为告警 JSON，meta 丢弃", async () => {
    const executor = makeExecutor(99999);
    const res = await executor.executeTool(
      "todo",
      {},
      "tc-3",
      makeSession(null, async () => ({ content: "x".repeat(500), meta: META })),
    );

    expect(res.meta).toBeUndefined();
    expect(JSON.parse(res.content).warning).toContain("could not be saved to the workspace");
  });

  it("正文超阈值：与正文无关的 meta.link 仍保留，其余字段随正文丢弃", async () => {
    const executor = makeExecutor(99999);
    const link = { type: "sub_agent", subSessionId: "sub-1", name: "分析架构" };
    const res = await executor.executeTool(
      "todo",
      {},
      "tc-5",
      makeSession(tmpRoot, async () => ({
        content: "y".repeat(500),
        meta: { ...META, link },
      })),
    );

    // link 指向会话而非正文内容，不存在失配问题；丢了它会让子代理的长报告恰好
    // 失去"打开子代理面板"入口——而长报告正是最想点进去回看的场景
    expect(res.meta).toEqual({ link });
  });

  it("返回纯字符串的工具不受影响（无 meta 可丢）", async () => {
    const executor = makeExecutor(100);
    const res = await executor.executeTool(
      "todo",
      {},
      "tc-4",
      makeSession(tmpRoot, async () => "纯文本结果"),
    );

    expect(res.content).toBe("纯文本结果");
    expect(res.meta).toBeUndefined();
  });

  it("声明 exemptFromLargeResult 的工具：超阈值仍原样返回，meta 保留", async () => {
    const executor = makeExecutor(99999);
    const bigContent = "z".repeat(500);
    const res = await executor.executeTool(
      "todo",
      {},
      "tc-6",
      makeSession(tmpRoot, async () => ({ content: bigContent, meta: META }), {
        exemptFromLargeResult: true,
      }),
    );

    // 自管长度的工具（read / skill_learn）：正文就是模型要用的内容，
    // 被换成 2048 字符预览等于报废，通用裁剪必须放行
    expect(res.content).toBe(bigContent);
    expect(res.meta).toEqual(META);
  });
});

describe("ToolExecutor 批量执行的中止契约（结果数组不留空洞）", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tool-executor-abort-spec-"));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("中止退出时未派发的调用也各有一条显式中断结果（空洞会让调用方逐条解引用抛错、丢整批结果）", async () => {
    const executor = makeExecutor(100);
    // 并发上限 10 → 12 条请求里必有槽位未被认领；abort 后 worker 直接 break
    const session = makeSession(tmpRoot, async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { content: "done" };
    });
    const abortController = new AbortController();
    const requests = Array.from({ length: 12 }, (_, i) => ({
      id: `tc-${i}`,
      name: "todo",
      arguments: {},
    }));

    const pending = executor.executeBatch(
      requests,
      session,
      abortController.signal,
    );
    setTimeout(() => abortController.abort(), 10);
    const responses = await pending;

    expect(responses).toHaveLength(12);
    expect(responses.every((res) => !!res)).toBe(true);
    // 未派发的槽位：显式中断结果 + 原 toolCallId（调用方据此建 tool 结果消息）
    const untouched = responses.filter((res) =>
      String(res.content).includes("aborted before dispatch"),
    );
    expect(untouched.length).toBeGreaterThan(0);
    for (const res of untouched) {
      expect(res.isError).toBe(true);
      // 未派发 ≠ 执行失败：outcome 归为 skipped，UI 显示「已跳过」
      expect(res.outcome).toBe("skipped");
      expect(requests.some((req) => req.id === res.toolCallId)).toBe(true);
    }
  });

  it("在跑的工具抛 AbortError：该条结果为 aborted，且中止后不再派发同批后续调用", async () => {
    const executor = makeExecutor(100);
    const abortController = new AbortController();
    let calls = 0;
    const session = makeSession(tmpRoot, async () => {
      calls += 1;
      // 模拟 grep/glob 收到取消：先置位，再以标准 AbortError 结束
      abortController.abort();
      const err = new Error("Request aborted by user");
      err.name = "AbortError";
      throw err;
    });

    const responses = await executor.executeBatch(
      [
        { id: "tc-abort", name: "todo", arguments: {} },
        { id: "tc-later", name: "todo", arguments: {} },
      ],
      session,
      abortController.signal,
    );

    expect(calls).toBe(1);
    expect(responses[0].outcome).toBe("aborted");
    expect(responses[0].content).toBe("Request aborted by user");
    // 未派发槽位仍是显式中断结果（保证 tool-call 配对完整）
    expect(responses[1].outcome).toBe("skipped");
    expect(String(responses[1].content)).toContain("aborted before dispatch");
  });

  it("逐工具结算回调：每请求恰一次，快工具先回调，结果数组仍与请求同序", async () => {
    const executor = makeExecutor(1);
    const session = makeSession(tmpRoot, async (args: any) => {
      const delay = Number(args?.delay ?? 0);
      await new Promise((resolve) => setTimeout(resolve, delay));
      return { content: `done-${delay}` };
    });
    const settled: string[] = [];
    const requests = [
      { id: "tc-slow", name: "todo", arguments: { delay: 40 } },
      { id: "tc-fast", name: "todo", arguments: { delay: 1 } },
    ];

    const responses = await executor.executeBatch(
      requests,
      session,
      undefined,
      (response) => {
        settled.push(response.toolCallId);
      },
    );

    // 单工具完成事件按真实完成顺序到达（前端据此逐个收敛）
    expect(settled).toEqual(["tc-fast", "tc-slow"]);
    expect(settled).toHaveLength(requests.length);
    // 结果数组不受完成顺序影响
    expect(responses.map((r) => r.toolCallId)).toEqual(["tc-slow", "tc-fast"]);
  });

  it("结算回调抛错不影响工具批次（实时通知失败必须 fail-soft）", async () => {
    const executor = makeExecutor(1);
    const session = makeSession(tmpRoot, async () => ({ content: "ok" }));

    const responses = await executor.executeBatch(
      [{ id: "tc-1", name: "todo", arguments: {} }],
      session,
      undefined,
      () => {
        throw new Error("publish boom");
      },
    );

    expect(responses[0]).toMatchObject({ toolCallId: "tc-1", content: "ok" });
  });
});
