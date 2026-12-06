import { BadRequestException, NotFoundException } from "@nestjs/common";
import { SideChatService } from "./side-chat.service";

/**
 * 辅助对话关闭契约：
 * - 只允许 side_chat；
 * - 运行中 abort、清队列、dispose 后台作业；
 * - 保留会话行与历史，只写 closedAt/closeReason；
 * - 空闲/重复关闭幂等。
 */
describe("SideChatService.close", () => {
  function createService() {
    const sessionService = {
      getSessionById: jest.fn(),
    };
    const streamManager = {
      hasActiveStream: jest.fn(),
      abortStream: jest.fn(),
      stopStream: jest.fn(),
    };
    const chatRunner = {
      clearSessionQueue: jest.fn(),
    };
    const userInputQueue = {
      clearSession: jest.fn(),
    };
    const jobRegistry = {
      disposeSession: jest.fn().mockResolvedValue(0),
    };
    const sessionStore = {
      update: jest.fn().mockResolvedValue({}),
      deleteSession: jest.fn(),
    };
    const service = new SideChatService(
      sessionService as any,
      streamManager as any,
      chatRunner as any,
      userInputQueue as any,
      jobRegistry as any,
      sessionStore as any,
    );
    return {
      service,
      sessionService,
      streamManager,
      chatRunner,
      userInputQueue,
      jobRegistry,
      sessionStore,
    };
  }

  it("拒绝非辅助对话会话", async () => {
    const ctx = createService();
    ctx.sessionService.getSessionById.mockResolvedValue({
      id: "sess-web",
      sessionType: "web",
    });

    await expect(ctx.service.close("sess-web")).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(ctx.streamManager.abortStream).not.toHaveBeenCalled();
    expect(ctx.chatRunner.clearSessionQueue).not.toHaveBeenCalled();
    expect(ctx.sessionStore.update).not.toHaveBeenCalled();
  });

  it("会话不存在时返回 404", async () => {
    const ctx = createService();
    ctx.sessionService.getSessionById.mockResolvedValue(null);

    await expect(ctx.service.close("missing")).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it("运行中：abort + 清内部/用户队列 + dispose 作业，历史不删除", async () => {
    const ctx = createService();
    ctx.sessionService.getSessionById.mockResolvedValue({
      id: "sess-side",
      sessionType: "side_chat",
    });
    ctx.streamManager.hasActiveStream.mockReturnValue(true);

    const result = await ctx.service.close("sess-side");

    expect(result).toEqual({ success: true, stopped: true });
    expect(ctx.chatRunner.clearSessionQueue).toHaveBeenCalledWith("sess-side");
    expect(ctx.userInputQueue.clearSession).toHaveBeenCalledWith("sess-side");
    expect(ctx.streamManager.abortStream).toHaveBeenCalledWith("sess-side");
    // 刻意不用 stopStream：避免 isRunning 提前置 false 后允许并发新回合
    expect(ctx.streamManager.stopStream).not.toHaveBeenCalled();
    expect(ctx.jobRegistry.disposeSession).toHaveBeenCalledWith("sess-side");
    expect(ctx.sessionStore.update).toHaveBeenCalledWith(
      "sess-side",
      expect.objectContaining({
        closedAt: expect.any(String),
        closeReason: "side_chat_closed",
      }),
    );
    // 保留会话历史
    expect(ctx.sessionStore.deleteSession).not.toHaveBeenCalled();
  });

  it("空闲：不 abort，但仍清理队列/作业并标记关闭", async () => {
    const ctx = createService();
    ctx.sessionService.getSessionById.mockResolvedValue({
      id: "sess-side",
      sessionType: "side_chat",
    });
    ctx.streamManager.hasActiveStream.mockReturnValue(false);

    const result = await ctx.service.close("sess-side");

    expect(result).toEqual({ success: true, stopped: false });
    expect(ctx.streamManager.abortStream).not.toHaveBeenCalled();
    expect(ctx.chatRunner.clearSessionQueue).toHaveBeenCalledWith("sess-side");
    expect(ctx.userInputQueue.clearSession).toHaveBeenCalledWith("sess-side");
    expect(ctx.jobRegistry.disposeSession).toHaveBeenCalledWith("sess-side");
  });

  it("重复关闭幂等；后台作业清理失败也不阻断关闭", async () => {
    const ctx = createService();
    ctx.sessionService.getSessionById.mockResolvedValue({
      id: "sess-side",
      sessionType: "side_chat",
    });
    ctx.streamManager.hasActiveStream.mockReturnValue(false);
    ctx.jobRegistry.disposeSession.mockRejectedValue(new Error("dispose boom"));

    await expect(ctx.service.close("sess-side")).resolves.toEqual({
      success: true,
      stopped: false,
    });
    await expect(ctx.service.close("sess-side")).resolves.toEqual({
      success: true,
      stopped: false,
    });
    expect(ctx.chatRunner.clearSessionQueue).toHaveBeenCalledTimes(2);
    expect(ctx.sessionStore.update).toHaveBeenCalledTimes(2);
  });
});
