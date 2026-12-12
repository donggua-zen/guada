/**
 * 会话上下文窗口预算（SessionService.getSessionContextWindowBudget）
 *
 * 前端在调整 Token 上限 / 切换模型后据此即时换算环形指示器分母：必须与下一回合
 * 会话上下文同一模型解析、同一预算公式，否则圆环与实际压缩阈值对不上。
 */
import { SessionService } from "../../src/modules/chat/session.service";
import { ModelNotResolvedError } from "../../src/modules/llm-core/model-not-resolved.error";

/// <reference types="jest" />

const SESSION_MODEL = {
  id: "inst:m1",
  modelName: "m1",
  name: "M1",
  provider: { id: "inst", type: "custom", protocol: "openai" },
  config: { contextWindow: 200_000, maxOutputTokens: 40_000 },
};

const AGENT_MODEL = {
  ...SESSION_MODEL,
  id: "inst-agent:m2",
  modelName: "m2",
  name: "M2",
  provider: { id: "inst-agent", type: "custom", protocol: "openai" },
  config: {},
};

/** session = null 表示会话不存在 */
function buildService(opts: {
  session?: Record<string, any> | null;
  agent?: { modelId: string } | null;
  findModel?: (id: string) => any;
}) {
  const sessionStore = {
    get: jest.fn(async () =>
      opts.session === null
        ? null
        : { id: "s1", settings: {}, ...(opts.session || {}) },
    ),
    childrenOf: jest.fn(async () => []),
  };
  const agentStore = { findById: jest.fn(async () => opts.agent ?? null) };
  const modelStore = {
    findModel: jest.fn((id: string) =>
      opts.findModel ? opts.findModel(id) : undefined,
    ),
  };

  const service = new SessionService(
    sessionStore as any, // 1 sessionStore
    agentStore as any, // 2 agentStore
    modelStore as any, // 3 modelStore
    {} as any, // 4 settingsStorage
    {} as any, // 5 llmService
    {} as any, // 6 contextManager
    {} as any, // 7 urlService
    {} as any, // 8 workspaceService
    {} as any, // 9 sessionContextFactory
    {} as any, // 10 workspaceWatcherService
    {} as any, // 11 streamManager
    {} as any, // 12 compactionCoordinator
    {} as any, // 13 eventBus
    {} as any, // 14 sessionReplayService
    {} as any, // 15 contentSearch
    {} as any, // 16 sessionGroupService
  );
  return { service, sessionStore, modelStore };
}

const byId = (...models: Array<{ id: string }>) => (id: string) =>
  models.find((m) => m.id === id);

describe("会话上下文窗口预算", () => {
  it("上限小于模型窗口：总窗口取上限，再扣封顶输出预留", async () => {
    const { service } = buildService({
      session: { modelId: SESSION_MODEL.id, settings: { maxTokensLimit: 100_000 } },
      findModel: byId(SESSION_MODEL),
    });

    expect(await service.getSessionContextWindowBudget("s1")).toEqual({
      totalContextWindow: 100_000,
      effectiveContextWindow: 79_000, // 100K − min(40K, 21K)
      outputReserveTokens: 21_000,
    });
  });

  it("未设上限：总窗口取模型窗口", async () => {
    const { service } = buildService({
      session: { modelId: SESSION_MODEL.id, settings: { maxTokensLimit: null } },
      findModel: byId(SESSION_MODEL),
    });

    expect(await service.getSessionContextWindowBudget("s1")).toEqual({
      totalContextWindow: 200_000,
      effectiveContextWindow: 179_000,
      outputReserveTokens: 21_000,
    });
  });

  it("覆盖值优先于已存设置（滑块新值尚未落库）；0 = 不限", async () => {
    const { service } = buildService({
      session: { modelId: SESSION_MODEL.id, settings: { maxTokensLimit: 100_000 } },
      findModel: byId(SESSION_MODEL),
    });

    const raised = await service.getSessionContextWindowBudget("s1", 128_000);
    expect(raised.totalContextWindow).toBe(128_000);

    const unlimited = await service.getSessionContextWindowBudget("s1", 0);
    expect(unlimited.totalContextWindow).toBe(200_000);
  });

  it("模型未声明窗口与最大输出：窗口按 128000，预留按默认再封顶 21K", async () => {
    const { service } = buildService({
      session: { modelId: AGENT_MODEL.id },
      findModel: byId(AGENT_MODEL),
    });

    expect(await service.getSessionContextWindowBudget("s1")).toEqual({
      totalContextWindow: 128_000,
      effectiveContextWindow: 107_000, // 128K − min(32K, 21K)
      outputReserveTokens: 21_000,
    });
  });

  it("会话未绑定模型 → 回退智能体默认模型", async () => {
    const { service, modelStore } = buildService({
      session: { modelId: null, agentId: "a1" },
      agent: { modelId: AGENT_MODEL.id },
      findModel: byId(SESSION_MODEL, AGENT_MODEL),
    });

    const budget = await service.getSessionContextWindowBudget("s1", 64_000);
    expect(modelStore.findModel).toHaveBeenCalledWith(AGENT_MODEL.id);
    expect(budget.totalContextWindow).toBe(64_000);
    expect(budget.outputReserveTokens).toBe(16_000); // min(32K, 64K/4, 21K)
  });

  it("会话不存在 → Session not found", async () => {
    const { service } = buildService({ session: null });

    await expect(service.getSessionContextWindowBudget("s1")).rejects.toThrow(
      "Session not found",
    );
  });

  it("模型解析不到 → fail-loud（与回合启动同一错误，不静默换模型）", async () => {
    const { service } = buildService({
      session: { modelId: "inst-deleted:gone", settings: { maxTokensLimit: 100_000 } },
      findModel: byId(SESSION_MODEL),
    });

    await expect(
      service.getSessionContextWindowBudget("s1"),
    ).rejects.toThrow(ModelNotResolvedError);
  });
});
