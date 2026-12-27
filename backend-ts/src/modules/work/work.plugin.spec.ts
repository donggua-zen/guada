import { WorkPlugin } from "./work.plugin";

/**
 * work_send 的 accept-only 回执契约：
 * - started 只确认新回合被接受，不声称完成、不返回回复正文；
 * - queued 保留执行器给的 detail（为什么排队）；
 * - delivered（字节流）原样返回写入结果。
 */
async function loadTools(registry: any, prompts: any[] = []): Promise<Record<string, any>> {
  const plugin = new WorkPlugin(registry);
  const tools: Record<string, any> = {};
  const api: any = {
    registerNls: () => {},
    registerToolKit: () => ({
      registerTool: (def: any) => {
        tools[def.name] = def;
      },
      registerPrompt: (def: any) => prompts.push(def),
    }),
  };
  await plugin.onLoad(api);
  return tools;
}

describe("WorkPlugin 后台任务提示", () => {
  it("主会话只在无需监控时结束回合，子代理必须保护本地进程", async () => {
    const prompts: any[] = [];
    const tools = await loadTools({}, prompts);
    const promptFor = (sessionType: string) => prompts[0].content({ session: { sessionType } });
    const main = await promptFor("web");
    const child = await promptFor("sub_agent");
    expect(main).toContain("end this turn");
    expect(main).toContain("resume the session");
    expect(main).toContain("no monitoring is needed");
    expect(main).toContain("When only the final result is pending");
    expect(child).not.toContain("end this turn");
    expect(child).toContain("stops your local background processes");
    expect(child).toContain("bounded work_read waits");
    for (const text of [main, child]) {
      expect(text).toContain("Background work reports completion automatically");
      expect(text).toContain("Even with notifications");
      expect(text).toContain("Lengthen intervals");
      expect(text).toContain("bytes transferred over time");
      expect(text).toContain("does not prove a stall");
      expect(text).toContain("Fetch missing output only if needed");
      expect(text).toContain("Verify the result before claiming success");
    }
    expect(tools.work_list.description).toContain("prefer work_read");
    expect(tools.work_read.description).toContain("fresh progress snapshot");
    expect(tools.work_read.description).toContain("If you need omitted content");
    const wait = tools.work_read.inputSchema.shape.wait_ms.description;
    expect(wait).toContain("next interval");
    for (const text of [main, child, wait, ...Object.values(tools).map(t => t.description)]) {
      expect(text).not.toMatch(/do not poll|read once|one-off work_read|do not repeat after a timeout/i);
      expect(text).not.toMatch(/no notice is guaranteed|notification is not guaranteed|if the tool explicitly says|recover missing output as directed/i);
    }
  });

  it("等待超时后可拉长间隔再次检查，终态和正文不受影响", async () => {
    const registry = {
      beginReadIntent: jest.fn(), endReadIntent: jest.fn(), wait: jest.fn(),
      readIncremental: jest.fn()
        .mockResolvedValueOnce({
          output: { text: "" }, work: { source: "shell", status: "running" }, incremental: true,
        })
        .mockResolvedValueOnce({
          output: { text: "done" }, work: { source: "shell", status: "completed", exitCode: 0 },
        }),
    };
    const tools = await loadTools(registry);
    const ctx = { session: { sessionId: "owner-1" } };
    const running = await tools.work_read.execute({ target: "job-1", wait_ms: 15000 }, ctx);
    expect(registry.wait).toHaveBeenCalledTimes(1);
    expect(running.content).toContain("(no new output since last read)");
    expect(running.content).toMatch(/\[Work hint: .*automatically.*Check progress.*Avoid rapid polling.*\]\n\[status: running\]$/);
    expect(running.meta.backgrounded).toBe(true);
    const done = await tools.work_read.execute({ target: "job-1", wait_ms: 45000 }, ctx);
    expect(done.content).toBe("done\n[status: completed, exit code: 0]");
    expect(registry.wait.mock.calls.map(args => args[2])).toEqual([15000, 45000]);
  });

  it.each([
    { source: "plugin:sample:download", recovered: false, guidance: "Check progress" },
    { source: "subagent", recovered: true, guidance: "wait_ms may return immediately" },
  ])("$source 的运行提示只补充监控建议，保留插件自己的通知说明", async ({ source, recovered, guidance }) => {
    const registry = {
      beginReadIntent: jest.fn(), endReadIntent: jest.fn(),
      readIncremental: jest.fn().mockResolvedValue({
        output: { text: "partial" }, work: { source, recovered, status: "running" },
      }),
    };
    const tools = await loadTools(registry);
    const ctx = { session: { sessionId: "owner-1" } };
    const result = await tools.work_read.execute({ target: "target-1" }, ctx);
    expect(result.content).toContain(guidance);
    expect(result.content).not.toMatch(/notification|reported automatically|bounded waits/i);
  });
});

describe("WorkPlugin work_send 回执", () => {
  const ctx = { session: { sessionId: "owner-1" } } as any;

  it("started：只确认接受新回合，提示通知和按需检查", async () => {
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
    expect(content).toContain("Check progress");
    expect(content).toContain("Avoid rapid polling");
    expect(content).not.toContain("work_read");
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
    expect(content).toContain("completion notice");
    expect(content).not.toContain("work_read");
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
