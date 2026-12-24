import { WorkPlugin } from "./work.plugin";

/**
 * work_send 的 accept-only 回执契约：
 * - started 只确认新回合被接受，不声称完成、不返回回复正文；
 * - queued 保留执行器给的 detail（为什么排队）；
 * - delivered（字节流）原样返回写入结果。
 */
async function loadTools(registry: any): Promise<Record<string, any>> {
  const plugin = new WorkPlugin(registry);
  const tools: Record<string, any> = {};
  const api: any = {
    registerNls: () => {},
    registerToolKit: () => ({
      registerTool: (def: any) => {
        tools[def.name] = def;
      },
      registerPrompt: () => {},
    }),
  };
  await plugin.onLoad(api);
  return tools;
}

describe("WorkPlugin work_send 回执", () => {
  const ctx = { session: { sessionId: "owner-1" } } as any;

  it("started：只回执 accepted，提示走通知 / work_read", async () => {
    const registry = {
      get: () => ({
        address: "session-sub-1",
        readModel: "transcript",
        status: "completed",
        source: "subagent",
      }),
      send: jest.fn().mockResolvedValue({
        delivery: "started",
        detail:
          "new turn accepted; the reply will arrive in the completion notice (use work_read to read it)",
      }),
    };
    const tools = await loadTools(registry);

    const content = await tools.work_send.execute(
      { target: "session-sub-1", input: "继续" },
      ctx,
    );

    expect(content).toContain("a new turn was accepted");
    expect(content).toContain("completion notice");
    expect(content).not.toContain("completed");
    // 不把执行器 detail 再拼一遍（与固定措辞重复）
    expect(content).not.toContain("new turn accepted;");
  });

  it("queued：保留执行器的排队原因", async () => {
    const registry = {
      get: () => ({
        address: "session-sub-1",
        readModel: "transcript",
        status: "running",
        source: "subagent",
      }),
      send: jest.fn().mockResolvedValue({
        delivery: "queued",
        detail: "current run is finishing; message queued after it",
      }),
    };
    const tools = await loadTools(registry);

    const content = await tools.work_send.execute(
      { target: "session-sub-1", input: "补充" },
      ctx,
    );

    expect(content).toContain("queued 6 bytes");
    expect(content).toContain("current run is finishing");
  });

  it("delivered：字节流写入后原样返回，byte-log 缺换行时提示", async () => {
    const registry = {
      get: () => ({
        address: "job-123",
        readModel: "byte-log",
        status: "running",
        source: "shell",
      }),
      send: jest.fn().mockResolvedValue({ delivery: "delivered" }),
    };
    const tools = await loadTools(registry);

    const content = await tools.work_send.execute(
      { target: "job-123", input: "ls" },
      ctx,
    );

    expect(content).toContain("sent 2 bytes to work job-123");
    expect(content).toContain("no trailing newline");
  });

  it("work_send 收到已中止信号：直接以 AbortError 结束，不投递", async () => {
    const registry = {
      get: () => ({
        address: "session-sub-1",
        readModel: "transcript",
        status: "running",
        source: "subagent",
      }),
      send: jest.fn(),
    };
    const tools = await loadTools(registry);
    const controller = new AbortController();
    controller.abort();

    await expect(
      tools.work_send.execute(
        { target: "session-sub-1", input: "继续" },
        ctx,
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(registry.send).not.toHaveBeenCalled();
  });

  it("work_stop 收到已中止信号：不再发起取消", async () => {
    const registry = {
      get: () => ({
        address: "job-123",
        readModel: "byte-log",
        status: "running",
        source: "shell",
      }),
      kill: jest.fn(),
    };
    const tools = await loadTools(registry);
    const controller = new AbortController();
    controller.abort();

    await expect(
      tools.work_stop.execute(
        { target: "job-123" },
        ctx,
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(registry.kill).not.toHaveBeenCalled();
  });
});

/**
 * 计划模式能力声明。
 *
 * 计划态放行 `subagent_spawn`，就必须放行 `work_stop`——否则派出去的子代理无法终止。
 * `work_send` 保持拒绝：续聊等于给子代理派新活，那才是写类能力。
 */
describe("WorkPlugin 计划模式能力声明", () => {
  const ctx = { session: { sessionId: "owner-1" } } as any;

  it("work_stop 带 allowedInPlanMode 逃生舱；work_send 不带", async () => {
    const tools = await loadTools({});

    expect(tools.work_stop.allowedInPlanMode).toBe(true);
    expect(tools.work_send.allowedInPlanMode).toBeUndefined();
  });

  it("work_stop 终止子代理工作：按 owner 会话转交 registry.kill", async () => {
    const registry = {
      kill: jest.fn().mockReturnValue("killed"),
      get: () => ({
        address: "sess-sub-1",
        readModel: "transcript",
        status: "killed",
        source: "subagent",
      }),
    };
    const tools = await loadTools(registry);

    const content = await tools.work_stop.execute(
      { target: "sess-sub-1", reason: "no longer needed" },
      ctx,
    );

    expect(registry.kill).toHaveBeenCalledWith(
      "sess-sub-1",
      "owner-1",
      "no longer needed",
    );
    expect(content).toContain("requested cancellation of work sess-sub-1");
  });
});
