import { ShellPlugin } from "./shell.plugin";

/**
 * ShellPlugin.handleRemoteAskpass —— 远端 sudo 密码卡的工具层接线：
 * - 有应答面 → 调 AskService.requestSudoPassword，密码原样返回；
 * - 无应答面（bot / 子代理 / 前端断开）→ fail-closed 返回 null，不建卡；
 * - AskService 拒绝/抛错 → 返回 null（不中断 execute RPC，让 sudo 失败）。
 */
describe("ShellPlugin remote askpass", () => {
  function buildPlugin(requestSudoPassword: jest.Mock) {
    return new ShellPlugin(
      {} as any,
      { requestSudoPassword } as any,
      {} as any,
      {} as any,
    );
  }

  const target = { connectionName: "prod", basePath: "/srv/app" } as any;

  function ctxWith(hasSurface: boolean) {
    return {
      toolCallId: "call-1",
      session: {
        sessionId: "s1",
        sessionType: hasSurface ? "web" : "sub_agent",
        hasAnswerSurface: () => hasSurface,
      },
    } as any;
  }

  it("有应答面 → 拉起密码卡并返回密码", async () => {
    const ask = jest.fn().mockResolvedValue("pw-1");
    const plugin = buildPlugin(ask);

    const got = await (plugin as any).handleRemoteAskpass(
      target,
      "sudo systemctl restart nginx",
      ctxWith(true),
      undefined,
      "[sudo] password for deploy:",
    );

    expect(got).toBe("pw-1");
    expect(ask).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "s1" }),
      expect.objectContaining({
        toolCallId: "call-1",
        toolName: "run_command",
        connectionName: "prod",
        command: "sudo systemctl restart nginx",
        prompt: "[sudo] password for deploy:",
      }),
    );
  });

  it("无应答面（子代理/机器人/前端未连接）→ 直接返回 null，不建卡", async () => {
    const ask = jest.fn();
    const plugin = buildPlugin(ask);

    const got = await (plugin as any).handleRemoteAskpass(
      target,
      "sudo id",
      ctxWith(false),
      undefined,
      "Password:",
    );

    expect(got).toBeNull();
    expect(ask).not.toHaveBeenCalled();
  });

  it("用户拒绝/AskService 抛错 → 返回 null（不中断 execute RPC）", async () => {
    const ask = jest.fn().mockRejectedValue(new Error("user denied"));
    const plugin = buildPlugin(ask);

    await expect(
      (plugin as any).handleRemoteAskpass(target, "sudo id", ctxWith(true), undefined, ""),
    ).resolves.toBeNull();
  });

  it("缺少 session → 返回 null", async () => {
    const ask = jest.fn();
    const plugin = buildPlugin(ask);

    await expect(
      (plugin as any).handleRemoteAskpass(target, "sudo id", {} as any, undefined, ""),
    ).resolves.toBeNull();
    expect(ask).not.toHaveBeenCalled();
  });
});
