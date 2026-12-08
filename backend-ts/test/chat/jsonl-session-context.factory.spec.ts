/**
 * 工厂的"应答面"探针接线。
 *
 * 审批可用性判据必须是「有任一事件连接在线」，不能是「正看着本会话」：
 * watch 由 ChatPanel 独占持有、切会话/离开面板即释放（前端 ChatPanel.syncWatchedSession），
 * 而 submit_plan / ask_user / 命令审批都在回合中段才判定——接错探针会把
 * "用户切到别的会话继续干活"误判成"没有桌面窗口能批准"。
 *
 * 因果链：ask_requested / ask_resolved 是全局广播帧（SessionEventsService
 * ALWAYS_BROADCAST_STREAM_TYPES），任何在线连接都能收到并应答，所以投递口径就是
 * "有连接在线"，判定应与之一致。
 */
import { JsonlSessionContext } from "../../src/modules/chat/jsonl-session-context";
import { JsonlSessionContextFactory } from "../../src/modules/chat/jsonl-session-context.factory";

describe("JsonlSessionContextFactory 应答面探针", () => {
  function createFactory(sessionEvents: {
    hasConnectedClients: jest.Mock;
    hasConnectedClientForSession: jest.Mock;
  }): JsonlSessionContextFactory {
    return new JsonlSessionContextFactory(
      {} as any, // MESSAGE_STORE_TOKEN
      {} as any, // ProviderFileStore
      {} as any, // PluginManager
      {} as any, // PromptAssembler
      {} as any, // WorkspaceService
      {} as any, // TokenMeterService
      {} as any, // SessionStreamManager
      {} as any, // KnowledgeBaseService
      {} as any, // RemoteBindingStateService
      undefined, // SESSION_STORE_TOKEN（可选）
      sessionEvents as any,
    );
  }

  beforeEach(() => {
    // 只验证接线：不跑真实的模型/工作目录装配
    jest
      .spyOn(JsonlSessionContext.prototype, "initialize")
      .mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("web 会话：问的是「有没有连接在线」，不是「有没有连接看着本会话」", async () => {
    const sessionEvents = {
      hasConnectedClients: jest.fn(() => true),
      // 故意返回 false：接错探针时本用例会失败，防止又退回按会话判定
      hasConnectedClientForSession: jest.fn(() => false),
    };
    const factory = createFactory(sessionEvents);

    const ctx = await factory.createFromSession({
      id: "s1",
      sessionType: "web",
    });

    expect(ctx.hasAnswerSurface()).toBe(true);
    expect(sessionEvents.hasConnectedClients).toHaveBeenCalled();
    expect(sessionEvents.hasConnectedClientForSession).not.toHaveBeenCalled();
  });

  it("个人助理会话同样只要求桌面连接在线（IM 转发器不是应答面）", async () => {
    const sessionEvents = {
      hasConnectedClients: jest.fn(() => true),
      hasConnectedClientForSession: jest.fn(() => true),
    };
    const factory = createFactory(sessionEvents);

    const ctx = await factory.createFromSession({
      id: "a1",
      sessionType: "assistant",
    });

    expect(ctx.hasAnswerSurface()).toBe(true);
    expect(sessionEvents.hasConnectedClientForSession).not.toHaveBeenCalled();
  });
});
