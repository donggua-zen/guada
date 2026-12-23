import { PluginApiImpl } from "../api/plugin-api";
import { PluginHttpRegistry } from "../http/plugin-http.registry";
import { PluginRegistry } from "../registry/plugin-registry";

/**
 * v5 行为基线：新运行时不能改变旧 PluginApi 的公开语义。
 * 这些断言是 adapter/兼容层的安全网，不是 v6 功能测试。
 */
function makeApi() {
  const httpRegistry = new PluginHttpRegistry();
  const llmCalls: any[] = [];
  const llm = {
    complete: jest.fn(async (pluginId: string, options: any) => {
      llmCalls.push({ pluginId, options });
      return { text: "legacy", model: "first-model", usage: { promptTokens: 1, completionTokens: 1 } };
    }),
    completeStream: jest.fn(async function* () {
      yield { type: "text", text: "legacy" };
      yield { type: "finish", finishReason: "stop" };
    }),
    listModels: jest.fn(async () => [
      { id: "p1:first-model", name: "First", providerId: "p1", providerName: "P1" },
    ]),
  };
  const credentials = {
    id: "p1",
    name: "P1",
    type: "openai",
    protocol: "openai",
    apiUrl: "https://example.test/v1",
    apiKey: "sk-secret",
  };

  const api = new PluginApiImpl(
    "legacy-plugin",
    "Legacy Plugin",
    undefined,
    undefined,
    "user",
    undefined,
    { dataDir: "/tmp/legacy-plugin" },
    undefined,
    undefined,
    undefined,
    undefined,
    httpRegistry,
    llm as any,
    (providerId: string) => (providerId === "p1" ? credentials : null),
  );
  return { api, httpRegistry, llm, llmCalls, credentials };
}

describe("PluginApi v5 compatibility", () => {
  beforeEach(() => {
    PluginRegistry.registerManifest({
      id: "legacy-plugin",
      name: "Legacy Plugin",
      description: "legacy",
      version: "1.0.0",
      category: "user",
      apiVersion: 5,
    });
  });

  afterEach(() => {
    PluginRegistry.clearPlugin("legacy-plugin");
  });

  it("reports the host API version 6", () => {
    const { api } = makeApi();
    expect(api.getApiVersion()).toBe(6);
  });

  it("keeps flush semantics for tools", () => {
    const { api } = makeApi();
    api.registerTool({
      name: "legacy_tool",
      description: "legacy",
      execute: async () => "ok",
    });

    expect(PluginRegistry.getTools("legacy-plugin")).toEqual([]);
    api.flush();
    expect(PluginRegistry.getTools("legacy-plugin").map((tool) => tool.name)).toEqual([
      "legacy_tool",
    ]);
  });

  it("normalizes legacy parameters without leaking boolean required into property schema", () => {
    const { api } = makeApi();
    api.registerTool({
      name: "legacy_optional_tool",
      description: "legacy",
      parameters: {
        prompt: { type: "string" },
        ratio: { type: "string", required: false },
      },
      execute: async () => "ok",
    });
    api.flush();

    const [tool] = PluginRegistry.getTools("legacy-plugin");
    expect(tool.parameters.required).toEqual(["prompt"]);
    expect(tool.parameters.properties.ratio).toEqual({ type: "string" });
    expect(JSON.stringify(tool.parameters)).not.toContain('"required":false');
  });

  it("keeps getProviderCredentials returning the plaintext key for v5", () => {
    const { api, credentials } = makeApi();
    expect(api.getProviderCredentials("p1")).toEqual(credentials);
    expect(api.getProviderCredentials("missing")).toBeNull();
  });

  it("keeps no-modelId fallback delegated to the legacy LLM service", async () => {
    const { api, llmCalls } = makeApi();
    const result = await api.complete({ prompt: "hi" });

    expect(result.text).toBe("legacy");
    expect(llmCalls[0]).toEqual({
      pluginId: "legacy-plugin",
      options: expect.objectContaining({ prompt: "hi" }),
    });
    // v5 service 负责第一个模型兜底；PluginApi 不额外注入 modelId。
    expect(llmCalls[0].options.modelId).toBeUndefined();
  });

  it("keeps listModels and completeStream delegating to the legacy service", async () => {
    const { api, llm } = makeApi();
    expect(await api.listModels()).toEqual([
      expect.objectContaining({ id: "p1:first-model" }),
    ]);

    const chunks: any[] = [];
    for await (const chunk of api.completeStream({ prompt: "hi" })) chunks.push(chunk);
    expect(chunks).toEqual([
      { type: "text", text: "legacy" },
      { type: "finish", finishReason: "stop" },
    ]);
    expect(llm.completeStream).toHaveBeenCalledWith(
      "legacy-plugin",
      expect.objectContaining({ prompt: "hi" }),
    );
  });

  it("keeps route registration and lifecycle in the v5 path", async () => {
    const { api, httpRegistry } = makeApi();
    api.registerRoute({
      method: "GET",
      path: "ping",
      handler: async (_req, res) => res.end("pong"),
    });
    api.flush();

    expect(httpRegistry.listRoutes("legacy-plugin")).toEqual([
      { method: "GET", path: "ping" },
    ]);
    httpRegistry.unregisterPlugin("legacy-plugin");
    expect(httpRegistry.listRoutes("legacy-plugin")).toEqual([]);
  });
});
