/**
 * SessionService.generateTitle 端到端行为（无真实后端/LLM）
 *
 * 覆盖：强制思考模型的输出预算、严格标题 prompt/首条用户输入、输出清洗写库、
 * 空输出可观测（output_truncated）、模型失效回退与无模型跳过。
 */
import { SessionService } from "../../src/modules/chat/session.service";

/// <reference types="jest" />

const TITLE_MODEL = {
  id: "inst-title:m0",
  modelName: "m0",
  name: "M0",
  config: { maxOutputTokens: 384000 },
  thinkingEfforts: ["low", "high", "max"],
  provider: { id: "inst-title", type: "custom", protocol: "openai" },
};

const SESSION_MODEL = {
  id: "inst-a:m1",
  modelName: "m1",
  name: "M1",
  config: { maxOutputTokens: 8192 },
  thinkingEfforts: ["none", "low", "high"],
  provider: { id: "inst-a", type: "custom", protocol: "openai" },
};

function userMessage(id: string, text: string) {
  return {
    id,
    role: "user",
    kind: "user",
    source: { kind: "user" },
    metadata: {},
    content: [{ type: "text", text }],
  } as any;
}

function buildService(opts: {
  titleModelId?: string | null;
  sessionModelId?: string | null;
  agents?: any;
  messages?: any[];
  completion?: any;
  findModel?: (id: string) => any;
}) {
  const sessionStore = { update: jest.fn(async () => undefined) };
  const modelStore = {
    findModel: jest.fn((id: string) =>
      opts.findModel ? opts.findModel(id) : undefined,
    ),
  };
  const settingsStorage = {
    getSettingValue: jest.fn(async (group: string, key: string) => {
      if (group !== "models" || key !== "defaultTitleSummaryModelId") return null;
      return opts.titleModelId ?? null;
    }),
  };
  const llmService = {
    completions: jest.fn(async () =>
      opts.completion ?? {
        content: '{"title":"企业版启动日志排查"}',
        usage: { promptTokens: 10, completionTokens: 9, totalTokens: 19 },
        finishReason: "stop",
      },
    ),
  };
  const contextManager = {
    loadContext: jest.fn(async () => opts.messages ?? [userMessage("u1", "排查企业版启动日志")]),
    appendStepStart: jest.fn(async () => 1),
    appendStepEnd: jest.fn(async () => 2),
  };
  const sidebarState = { touch: jest.fn() };

  const service = new SessionService(
    sessionStore as any,
    {} as any,
    modelStore as any,
    settingsStorage as any,
    llmService as any,
    contextManager as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    undefined,
    undefined,
    sidebarState as any,
  );
  jest.spyOn(service, "getSessionById").mockImplementation(
    async (id: string) =>
      ({
        id,
        title: "旧标题",
        modelId: opts.sessionModelId ?? null,
        agent: opts.agents ?? null,
        sessionType: "web",
      }) as any,
  );

  return { service, sessionStore, modelStore, llmService, contextManager, sidebarState };
}

describe("SessionService.generateTitle", () => {
  it("强制思考模型：5000 token 预算、最低档思考、严格 system prompt 与首条输入", async () => {
    const { service, llmService, sessionStore, sidebarState, contextManager } = buildService({
      titleModelId: TITLE_MODEL.id,
      findModel: (id) => (id === TITLE_MODEL.id ? TITLE_MODEL : undefined),
      messages: [
        userMessage("u1", "  排查  \n  企业版启动日志  "),
        { id: "a1", role: "assistant", kind: "model", source: { kind: "model" }, metadata: {}, content: [{ type: "text", text: "回答" }] },
      ],
    });

    const result = await service.generateTitle("s1");

    expect(result).toMatchObject({
      title: "企业版启动日志排查",
      skipped: false,
      old_title: "旧标题",
      modelSource: "title",
    });
    expect(sessionStore.update).toHaveBeenCalledWith("s1", {
      title: "企业版启动日志排查",
    });
    expect(sidebarState.touch).toHaveBeenCalledWith("session-auto-title");
    expect(contextManager.loadContext).toHaveBeenCalledWith({ sessionId: "s1" });
    expect(llmService.completions).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "m0",
        maxTokens: 5000,
        thinkingEffort: "low",
        temperature: 0.3,
        stream: false,
        system: expect.stringContaining("Generate a concise title for this conversation."),
        messages: [
          expect.objectContaining({
            role: "user",
            content: [{ type: "text", text: "排查 企业版启动日志" }],
          }),
        ],
        abortSignal: expect.any(AbortSignal),
      }),
    );
  });

  it("content 为空且用满预算 → output_truncated", async () => {
    const { service, sessionStore } = buildService({
      titleModelId: TITLE_MODEL.id,
      findModel: (id) => (id === TITLE_MODEL.id ? TITLE_MODEL : undefined),
      completion: {
        content: "",
        usage: { promptTokens: 10, completionTokens: 5000, totalTokens: 5010 },
        finishReason: "stop",
      },
    });

    const result = await service.generateTitle("s1");
    expect(result).toMatchObject({ skipped: true, reason: "output_truncated" });
    expect(sessionStore.update).not.toHaveBeenCalled();
  });

  it("content 为空且未用满预算 → generation_failed", async () => {
    const { service } = buildService({
      titleModelId: TITLE_MODEL.id,
      findModel: (id) => (id === TITLE_MODEL.id ? TITLE_MODEL : undefined),
      completion: { content: "", usage: { completionTokens: 12 }, finishReason: "stop" },
    });

    const result = await service.generateTitle("s1");
    expect(result).toMatchObject({ skipped: true, reason: "generation_failed" });
  });

  it("无真实用户输入 → no_valid_messages，不调用 LLM", async () => {
    const { service, llmService } = buildService({
      titleModelId: TITLE_MODEL.id,
      findModel: (id) => (id === TITLE_MODEL.id ? TITLE_MODEL : undefined),
      messages: [{ id: "a1", role: "assistant", kind: "model", source: { kind: "model" }, metadata: {}, content: [{ type: "text", text: "回答" }] }],
    });

    const result = await service.generateTitle("s1");
    expect(result).toMatchObject({ skipped: true, reason: "no_valid_messages" });
    expect(llmService.completions).not.toHaveBeenCalled();
  });

  it("标题模型解析不到 → 回退会话当前模型", async () => {
    const { service, llmService } = buildService({
      titleModelId: "inst-deleted:gone",
      sessionModelId: SESSION_MODEL.id,
      findModel: (id) => (id === SESSION_MODEL.id ? SESSION_MODEL : undefined),
    });

    const result = await service.generateTitle("s1");
    expect(result).toMatchObject({ skipped: false, modelSource: "chat" });
    expect(llmService.completions).toHaveBeenCalledWith(
      expect.objectContaining({ model: "m1", thinkingEffort: "none", maxTokens: 5000 }),
    );
  });

  it("标题模型未配置且会话/智能体均无模型 → no_model_configured", async () => {
    const { service, llmService } = buildService({});

    const result = await service.generateTitle("s1");
    expect(result).toMatchObject({ skipped: true, reason: "no_model_configured" });
    expect(llmService.completions).not.toHaveBeenCalled();
  });
});
