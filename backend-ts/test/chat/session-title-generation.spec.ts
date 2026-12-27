/**
 * SessionService.generateTitle 端到端行为（无真实后端/LLM）
 *
 * 覆盖：强制思考模型的输出预算、严格标题 prompt/首条用户输入、输出清洗写库、
 * 空输出可观测（output_truncated）、模型失效回退与无模型跳过。
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { SessionService } from "../../src/modules/chat/session.service";
import { SessionMetaStore } from "../../src/modules/chat/session-meta.store";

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
  store?: SessionMetaStore;
}) {
  const sessionStore = { applyGeneratedTitle: jest.fn(async () => true) };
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
    ensureSession: jest.fn(async () => {}),
    loadContext: jest.fn(async () => opts.messages ?? [userMessage("u1", "排查企业版启动日志")]),
    appendStepStart: jest.fn(async () => 1),
    appendStepEnd: jest.fn(async () => 2),
  };
  const sidebarState = { touch: jest.fn() };

  const service = new SessionService(
    (opts.store ?? sessionStore) as any,
    { findManyByIds: async () => new Map(), findById: async () => ({ name: "Agent" }) } as any,
    modelStore as any,
    settingsStorage as any,
    llmService as any,
    contextManager as any,
    {} as any,
    { generateWorkspaceDir: async () => null } as any,
    {} as any,
    {} as any,
    { hasActiveStream: () => true } as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    undefined,
    undefined,
    sidebarState as any,
  );
  if (!opts.store) jest.spyOn(service, "getSessionById").mockImplementation(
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

describe("会话重命名与自动标题（真实 SQLite）", () => {
  const previousRoot = process.env.SESSION_DATA_DIR;
  let root: string;
  let store: SessionMetaStore;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "guada-title-"));
    process.env.SESSION_DATA_DIR = root;
    store = new SessionMetaStore();
    await store.create({ id: "s1", title: "初始标题", modelId: SESSION_MODEL.id, sessionType: "web" });
  });

  afterEach(() => {
    store.onModuleDestroy();
    if (previousRoot === undefined) delete process.env.SESSION_DATA_DIR;
    else process.env.SESSION_DATA_DIR = previousRoot;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("新建聊天：首条正文落库后独立生成一次，保留其他元数据和活跃时间", async () => {
    const { service, llmService, contextManager, sidebarState } = buildService({ store, findModel: () => SESSION_MODEL });
    const session = await service.createSession({
      agentId: "a", modelId: SESSION_MODEL.id, title: "内容前缀", autoTitle: true, data: { extra: 42 },
    });
    expect(session.data).toMatchObject({ titleRevision: 0, extra: 42 });
    expect(llmService.completions).not.toHaveBeenCalled();
    const event = { sessionId: session.id, input: "排查企业版启动日志" };
    const result = await service.onTitleRequested(event);
    expect(result.skipped).toBe(false);
    expect(contextManager.loadContext).not.toHaveBeenCalled();
    expect(await store.get(session.id)).toMatchObject({
      title: "企业版启动日志排查", lastActiveAt: session.lastActiveAt,
      data: { titleRevision: 1, extra: 42 },
    });
    await service.onTitleRequested(event);
    await service.generateTitle(session.id);
    expect(llmService.completions).toHaveBeenCalledTimes(1);
    expect(sidebarState.touch).toHaveBeenCalledTimes(1);
    const renamed = await service.updateSession(session.id, { title: "确认标题" });
    expect(renamed.data).toMatchObject({ titleRevision: 2, extra: 42 });
    expect((await store.get(session.id))?.title).toBe("确认标题");
  });

  it("用户改名后又改回占位原文，旧结果仍不能覆盖；删除也不会复活会话", async () => {
    await store.update("s1", { title: "新名字" });
    await store.update("s1", { title: "初始标题" });
    expect(await store.applyGeneratedTitle("s1", "初始标题", "迟到结果")).toBe(false);
    expect(await store.get("s1")).toMatchObject({ title: "初始标题", data: { titleRevision: 2 } });
    await store.deleteRows(["s1"]);
    expect(await store.applyGeneratedTitle("s1", "初始标题", "迟到结果")).toBe(false);
    expect(await store.get("s1")).toBeNull();
  });

  it("先改名，后收到生成请求：手动标题不应被覆盖", async () => {
    const { service, llmService } = buildService({ store, findModel: () => SESSION_MODEL });
    await service.updateSession("s1", { title: "用户自定义名称" });
    await service.generateTitle("s1");
    expect((await store.get("s1"))?.title).toBe("用户自定义名称");
    expect(llmService.completions).not.toHaveBeenCalled();
  });

  it("生成中改名：迟到的模型结果不能回写数据库或触发自动标题对账", async () => {
    const { service, llmService, sidebarState } = buildService({ store, findModel: () => SESSION_MODEL });
    let started!: () => void;
    let finish!: (value: { content: string }) => void;
    const request = new Promise<void>(resolve => { started = resolve; });
    llmService.completions.mockImplementationOnce(() => {
      started();
      return new Promise(resolve => { finish = resolve; });
    });
    const generating = service.generateTitle("s1");
    await request;
    await service.updateSession("s1", { title: "用户自定义名称" });
    expect((await store.get("s1"))?.title).toBe("用户自定义名称");
    finish({ content: "模型迟到的标题" });
    const result = await generating;
    expect((await store.get("s1"))?.title).toBe("用户自定义名称");
    expect(result.skipped).toBe(true);
    expect(sidebarState.touch).not.toHaveBeenCalled();
  });
});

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
    expect(sessionStore.applyGeneratedTitle).toHaveBeenCalledWith("s1", "旧标题", "企业版启动日志排查");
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
    expect(sessionStore.applyGeneratedTitle).not.toHaveBeenCalled();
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
