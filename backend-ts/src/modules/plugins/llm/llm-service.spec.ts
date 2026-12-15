import { LlmService } from "./llm-service";
import { PluginLlmError } from "./llm.types";

function model(overrides: any = {}) {
  return {
    id: "prov1:gpt-test",
    modelName: "gpt-test",
    name: "GPT Test",
    modelType: "text",
    config: { contextWindow: 8000, maxOutputTokens: 1024, features: ["text"] },
    provider: {
      id: "prov1",
      name: "Provider 1",
      type: "openai",
      protocol: "openai",
      apiUrl: "https://example.test/v1",
      apiKey: "secret-key",
      enabled: true,
    },
    ...overrides,
  };
}

function makeService(
  options: {
    models?: any[];
    chunks?: any[];
    completeResult?: any;
    failWith?: Error;
  } = {},
) {
  const models = options.models ?? [model()];
  const calls: any[] = [];
  const providerStore = {
    listEnabledProviders: () => [
      {
        id: "prov1",
        name: "Provider 1",
        type: "openai",
        protocol: "openai",
        apiUrl: "https://example.test/v1",
        apiKey: "secret-key",
        enabled: true,
      },
    ],
    listModels: () => models,
    findModel: (id: string) => models.find((m) => m.id === id),
  };
  const llm = {
    completions: async (params: any) => {
      calls.push(params);
      if (options.failWith) throw options.failWith;
      if (!params.stream) {
        return (
          options.completeResult ?? {
            content: "hello world",
            usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
            finishReason: "stop",
          }
        );
      }
      return (async function* () {
        for (const chunk of options.chunks ?? [
          { type: "block_start", index: 0, blockType: "text" },
          { type: "text_delta", index: 0, text: "hello" },
          { type: "text_delta", index: 0, text: " world" },
          { type: "usage", usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 } },
          { type: "finish", finishReason: "stop" },
        ]) {
          yield chunk;
        }
      })();
    },
  };

  return {
    service: new LlmService(llm as any, providerStore as any),
    calls,
    models,
  };
}

describe("LlmService (v6 ctx.llm)", () => {
  it("lists providers without credentials", async () => {
    const { service } = makeService();
    const providers = await service.listProviders();

    expect(providers).toEqual([
      {
        id: "prov1",
        name: "Provider 1",
        type: "openai",
        protocol: "openai",
        apiUrl: "https://example.test/v1",
      },
    ]);
    expect(JSON.stringify(providers)).not.toContain("secret-key");
  });

  it("lists models, optionally filtered by provider", async () => {
    const { service } = makeService({
      models: [model(), model({ id: "prov2:other", modelName: "other", provider: { id: "prov2", name: "P2", enabled: true } })],
    });

    expect((await service.listModels()).map((m) => m.id)).toEqual([
      "prov1:gpt-test",
      "prov2:other",
    ]);
    expect((await service.listModels("prov2")).map((m) => m.id)).toEqual(["prov2:other"]);
  });

  it("requires an explicit modelId", async () => {
    const { service } = makeService();

    await expect(service.complete({ messages: [{ role: "user", content: "hi" }] } as any)).rejects.toMatchObject(
      { code: "MODEL_REQUIRED" },
    );
  });

  it("rejects unknown models and disabled providers", async () => {
    const { service } = makeService();
    await expect(
      service.complete({ modelId: "nope", messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toMatchObject({ code: "MODEL_NOT_FOUND" });

    const disabled = makeService({
      models: [model({ provider: { ...model().provider, enabled: false } })],
    });
    await expect(
      disabled.service.complete({
        modelId: "prov1:gpt-test",
        messages: [{ role: "user", content: "hi" }],
      }),
    ).rejects.toMatchObject({ code: "MODEL_DISABLED" });
  });

  it("completes with the explicit model and maps usage", async () => {
    const { service, calls } = makeService();
    const result = await service.complete({
      modelId: "prov1:gpt-test",
      messages: [{ role: "user", content: "hi" }],
      purpose: "plugin:test",
    });

    expect(result).toEqual({
      text: "hello world",
      model: "gpt-test",
      modelId: "prov1:gpt-test",
      usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
      finishReason: "stop",
    });
    expect(calls[0]).toEqual(
      expect.objectContaining({
        model: "gpt-test",
        purpose: "plugin:test",
        stream: false,
      }),
    );
    expect(calls[0].providerConfig.apiKey).toBe("secret-key");
    // 凭据只在宿主内部调用参数里，不进入公开返回值。
    expect(JSON.stringify(result)).not.toContain("secret-key");
  });

  it("passes tools through and maps tool calls in complete", async () => {
    const { service, calls } = makeService({
      completeResult: {
        content: "",
        blocks: [
          {
            type: "tool-call",
            toolCallId: "call_1",
            name: "generate_image",
            arguments: '{"prompt":"一只猫"}',
            argumentsComplete: true,
            thoughtSignature: "sig-1",
          },
        ],
        usage: { promptTokens: 4, completionTokens: 1, totalTokens: 5 },
        finishReason: "tool_calls",
      },
    });

    const result = await service.complete({
      modelId: "prov1:gpt-test",
      messages: [{ role: "user", content: "画一只猫" }],
      tools: [
        {
          name: "generate_image",
          description: "Generate an image",
          parameters: { type: "object", properties: { prompt: { type: "string" } } },
        },
      ],
    });

    expect(calls[0].tools).toEqual([
      {
        name: "generate_image",
        description: "Generate an image",
        parameters: { type: "object", properties: { prompt: { type: "string" } } },
      },
    ]);
    expect(result.toolCalls).toEqual([
      {
        toolCallId: "call_1",
        name: "generate_image",
        arguments: '{"prompt":"一只猫"}',
        argumentsComplete: true,
        thoughtSignature: "sig-1",
      },
    ]);
    expect(result.blocks).toEqual([
      {
        type: "tool-call",
        toolCallId: "call_1",
        name: "generate_image",
        arguments: '{"prompt":"一只猫"}',
        argumentsComplete: true,
        thoughtSignature: "sig-1",
      },
    ]);
    expect(result.state?.blocks).toEqual(result.blocks);
  });

  it("maps tool history back to host messages", async () => {
    const { service, calls } = makeService();

    await service.complete({
      modelId: "prov1:gpt-test",
      system: "minimal prompt",
      messages: [
        { role: "user", content: "画一只猫" },
        {
          role: "assistant",
          blocks: [
            { type: "reasoning", summary: "先调用生图工具" },
            {
              type: "tool-call",
              toolCallId: "call_1",
              name: "generate_image",
              arguments: '{"prompt":"一只猫"}',
              argumentsComplete: true,
              thoughtSignature: "sig-1",
            },
          ],
          state: {
            metadata: {
              reasoningItems: [{ itemId: "r1" }],
              signature: "think-sig",
              ignored: "drop",
            },
          },
        },
        {
          role: "tool",
          toolCallId: "call_1",
          name: "generate_image",
          content: '{"success":true}',
        },
      ],
    });

    const hostMessages = calls[0].messages;
    expect(hostMessages[1]).toEqual(
      expect.objectContaining({
        role: "assistant",
        kind: "model",
        metadata: {
          reasoningItems: [{ itemId: "r1" }],
          signature: "think-sig",
        },
      }),
    );
    expect(hostMessages[1].content).toEqual([
      { type: "reasoning", summary: "先调用生图工具" },
      {
        type: "tool-call",
        toolCallId: "call_1",
        name: "generate_image",
        arguments: '{"prompt":"一只猫"}',
        argumentsComplete: true,
        thoughtSignature: "sig-1",
      },
    ]);
    expect(hostMessages[2]).toEqual(
      expect.objectContaining({
        role: "tool",
        kind: "model",
        source: { kind: "tool", toolCallId: "call_1" },
      }),
    );
    expect(hostMessages[2].content).toEqual([
      {
        type: "tool-result",
        toolCallId: "call_1",
        name: "generate_image",
        content: '{"success":true}',
      },
    ]);
  });

  it("streams typed tool-call blocks and protocol state", async () => {
    const { service } = makeService({
      chunks: [
        { type: "block_start", index: 0, blockType: "tool-call" },
        {
          type: "tool_call_delta",
          index: 0,
          toolCallId: "call_1",
          name: "generate_image",
          argumentsDelta: '{"prompt":"猫"}',
          thoughtSignature: "sig-1",
        },
        {
          type: "block_end",
          index: 0,
          block: {
            type: "tool-call",
            toolCallId: "call_1",
            name: "generate_image",
            arguments: '{"prompt":"猫"}',
            argumentsComplete: true,
            thoughtSignature: "sig-1",
          },
        },
        { type: "usage", usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 } },
        {
          type: "finish",
          finishReason: "tool_calls",
          reasoningItems: [{ itemId: "r1" }],
          signature: "think-sig",
          anthropicPrefixDigest: "digest",
        },
      ],
    });

    const out: any[] = [];
    for await (const chunk of service.stream({
      modelId: "prov1:gpt-test",
      messages: [{ role: "user", content: "画一只猫" }],
      tools: [
        {
          name: "generate_image",
          description: "Generate an image",
          parameters: { type: "object", properties: {} },
        },
      ],
    })) {
      out.push(chunk);
    }

    expect(out[1]).toEqual({
      type: "tool-call-delta",
      index: 0,
      id: "call_1",
      name: "generate_image",
      argumentsDelta: '{"prompt":"猫"}',
      thoughtSignature: "sig-1",
    });
    expect(out[2]).toEqual({
      type: "block-end",
      index: 0,
      block: {
        type: "tool-call",
        toolCallId: "call_1",
        name: "generate_image",
        arguments: '{"prompt":"猫"}',
        argumentsComplete: true,
        thoughtSignature: "sig-1",
      },
    });
    expect(out[4]).toEqual({
      type: "finish",
      reason: "tool_calls",
      state: {
        metadata: {
          reasoningItems: [{ itemId: "r1" }],
          signature: "think-sig",
          anthropicPrefixDigest: "digest",
        },
      },
    });
  });

  it("maps user image parts into host image blocks", async () => {
    const { service, calls } = makeService();

    await service.complete({
      modelId: "prov1:gpt-test",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "把这张图改成海边" },
            {
              type: "image",
              url: "data:image/jpeg;base64,QUJD",
            },
            {
              type: "image",
              url: "https://example.test/ref.png",
              mediaType: "image/png",
            },
            {
              type: "image",
              url: "data:text/plain;base64,QUJD",
            },
          ],
        },
      ],
    });

    expect(calls[0].messages[0].content).toEqual([
      { type: "text", text: "把这张图改成海边" },
      {
        type: "image",
        attachment: {
          mediaType: "image/jpeg",
          bytes: 3,
          url: "data:image/jpeg;base64,QUJD",
        },
      },
      {
        type: "image",
        attachment: {
          mediaType: "image/png",
          bytes: 0,
          url: "https://example.test/ref.png",
        },
      },
    ]);
  });

  it("accepts string user content and image-only content", async () => {
    const { service, calls } = makeService();

    await service.complete({
      modelId: "prov1:gpt-test",
      messages: [
        { role: "user", content: "第一段" },
        {
          role: "user",
          content: [{ type: "image", url: "data:image/png;base64,QUJD" }],
        },
      ],
    });

    expect(calls[0].messages[0].content).toEqual([
      { type: "text", text: "第一段" },
    ]);
    expect(calls[0].messages[1].content).toEqual([
      {
        type: "image",
        attachment: {
          mediaType: "image/png",
          bytes: 3,
          url: "data:image/png;base64,QUJD",
        },
      },
    ]);
  });

  it("passes model image capability to the adapter", async () => {
    const { service, calls } = makeService({
      models: [
        model({
          config: {
            contextWindow: 8000,
            maxOutputTokens: 1024,
            features: ["text"],
            inputCapabilities: ["text", "image"],
            thinkingEfforts: ["low", "high"],
          },
        }),
      ],
    });

    await service.complete({
      modelId: "prov1:gpt-test",
      messages: [{ role: "user", content: "hi" }],
    });

    expect(calls[0].modelCapabilities).toEqual({
      supportsImageInput: true,
      supportsReasoning: true,
    });
  });

  it("streams canonical chunks in order", async () => {
    const { service } = makeService({
      chunks: [
        { type: "block_start", index: 0, blockType: "text" },
        { type: "reasoning_delta", index: 0, text: "think" },
        { type: "text_delta", index: 0, text: "a" },
        { type: "tool_call_delta", index: 1, toolCallId: "t1", name: "search", argumentsDelta: "{}" },
        { type: "block_end", index: 0, block: { type: "text", text: "a" } },
        { type: "usage", usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 } },
        { type: "finish", finishReason: "stop" },
      ],
    });

    const out: any[] = [];
    for await (const chunk of service.stream({
      modelId: "prov1:gpt-test",
      messages: [{ role: "user", content: "hi" }],
    })) {
      out.push(chunk);
    }

    expect(out.map((c) => c.type)).toEqual([
      "block-start",
      "reasoning-delta",
      "text-delta",
      "tool-call-delta",
      "block-end",
      "usage",
      "finish",
    ]);
    expect(out[3]).toEqual({
      type: "tool-call-delta",
      index: 1,
      id: "t1",
      name: "search",
      argumentsDelta: "{}",
    });
  });

  it("normalizes upstream stream errors into a terminal finish", async () => {
    const { service } = makeService({ failWith: new Error("upstream down") });

    const out: any[] = [];
    for await (const chunk of service.stream({
      modelId: "prov1:gpt-test",
      messages: [{ role: "user", content: "hi" }],
    })) {
      out.push(chunk);
    }

    expect(out).toEqual([
      {
        type: "finish",
        reason: "error",
        error: { code: "UPSTREAM_ERROR", message: "upstream down" },
      },
    ]);
  });

  it("adds an incomplete finish if the upstream stream ends without one", async () => {
    const { service } = makeService({
      chunks: [{ type: "text_delta", index: 0, text: "partial" }],
    });

    const out: any[] = [];
    for await (const chunk of service.stream({
      modelId: "prov1:gpt-test",
      messages: [{ role: "user", content: "hi" }],
    })) {
      out.push(chunk);
    }

    expect(out[out.length - 1]).toEqual({ type: "finish", reason: "incomplete" });
  });

  it("prepareCall binds a config snapshot and dispatches once", async () => {
    const { service, calls } = makeService();
    const prepared = await service.prepareCall({
      modelId: "prov1:gpt-test",
      maxTokens: 64,
    });

    expect(prepared.config).toEqual({ modelId: "prov1:gpt-test", maxTokens: 64 });
    expect(prepared.modelInfo.id).toBe("prov1:gpt-test");

    const out: any[] = [];
    for await (const chunk of prepared.stream({
      messages: [{ role: "user", content: "hi" }],
    })) {
      out.push(chunk);
    }
    expect(out[out.length - 1].type).toBe("finish");
    expect(calls[0].maxTokens).toBe(64);

    expect(() =>
      prepared.stream({ messages: [{ role: "user", content: "again" }] }),
    ).toThrow(PluginLlmError);
  });

  it("forSession resolves the session model explicitly", async () => {
    const models = [model()];
    const providerStore = {
      listEnabledProviders: () => [model().provider],
      listModels: () => models,
      findModel: (id: string) => models.find((m) => m.id === id),
    };
    const calls: any[] = [];
    const llm = {
      completions: async (params: any) => {
        calls.push(params);
        return { content: "ok", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
      },
    };
    const service = new LlmService(llm as any, providerStore as any, {
      resolveSessionModel: (sessionId) => (sessionId === "s1" ? "prov1:gpt-test" : undefined),
    });

    const result = await service.forSession("s1").complete({
      messages: [{ role: "user", content: "hi" }],
    });

    expect(result.text).toBe("ok");
    expect(calls[0].model).toBe("gpt-test");
    expect(calls[0].usageContext).toEqual({ sessionId: "s1" });
  });

  it("forSession fails loudly when no model can be resolved", () => {
    const { service } = makeService();
    expect(() =>
      service.forSession("missing").complete({
        messages: [{ role: "user", content: "hi" }],
      }),
    ).toThrow(/no resolvable model/);
  });
});
