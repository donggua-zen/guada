/// <reference types="jest" />

import type {
  ContentBlock,
  FileRef,
  Message,
} from "../../src/common/types/conversation.types";
import type { ISessionContext } from "../../src/modules/chat/session-context";
import { buildSessionLlmParams } from "../../src/modules/chat/session-llm-request.builder";
import { clearMediaBudgetPressure } from "../../src/modules/llm-core/media-budget";

/**
 * 请求组装器集成契约：ensureToolPairing → 工具图片派生 → 媒体字节预算。
 * 这里只验证请求视图的可观察结果（哪些图还在、占位是否存在）。
 */

function imageRef(name: string, bytes = 150 * 1024): FileRef {
  return {
    mediaType: "image/jpeg",
    bytes,
    name,
    url: `sessions/s1/images/${name}`,
    refType: "session",
  };
}

function toolMessage(id: string, callId: string, name: string, refs: FileRef[]): Message {
  return {
    id,
    role: "tool",
    kind: "model",
    source: { kind: "tool", toolCallId: callId },
    metadata: {},
    content: [
      {
        type: "tool-result",
        toolCallId: callId,
        name,
        content: "ok",
        images: refs,
      },
    ],
  };
}

function assistantMessage(id: string): Message {
  return {
    id,
    role: "assistant",
    kind: "model",
    source: { kind: "model", provider: "p", model: "m" },
    metadata: {},
    content: [{ type: "text", text: "done" }],
  };
}

/** 带 tool-call 的 assistant 消息（配对兜底要求 tool 结果必须有对应调用） */
function assistantWithCall(id: string, callId: string, name: string): Message {
  return {
    id,
    role: "assistant",
    kind: "model",
    source: { kind: "model", provider: "p", model: "m" },
    metadata: {},
    content: [
      {
        type: "tool-call",
        toolCallId: callId,
        name,
        arguments: "{}",
      },
    ],
  };
}

function userMessage(id: string, text: string): Message {
  return {
    id,
    role: "user",
    kind: "user",
    source: { kind: "user" },
    metadata: {},
    content: [{ type: "text", text }],
  };
}

function createContext(
  messages: Message[],
  opts: {
    inputCapabilities?: string[];
    nativeToolResultMedia?: Array<"image" | "video" | "audio" | "pdf">;
  } = {},
): ISessionContext {
  const modelConfig = {
    id: "m1",
    modelName: "test-model",
    name: "test",
    provider: {},
    modelType: "chat",
    thinkingEfforts: [],
    config: {
      temperature: 0.7,
      topP: 1,
      frequencyPenalty: 0,
      inputCapabilities: opts.inputCapabilities ?? ["image"],
    },
  };
  return {
    sessionId: "s1",
    sessionType: "web",
    getModelConfig: () => modelConfig as any,
    getSystemText: () => "system",
    getResolvedPlugins: () => [],
    getThinkingEffort: () => undefined,
    getWorkspacePath: () => null,
    getNativeToolResultMedia: () => opts.nativeToolResultMedia ?? [],
  } as unknown as ISessionContext;
}

function imageBlocks(messages: Message[]): number {
  return messages.reduce(
    (sum, m) => sum + m.content.filter((b) => b.type === "image").length,
    0,
  );
}

/** 与 media-budget 的 base64 口径一致：字节数 → 编码后字符数 */
function base64Bytes(bytes: number): number {
  return Math.ceil(bytes / 3) * 4;
}

describe("buildSessionLlmParams 媒体预算集成", () => {
  afterEach(() => clearMediaBudgetPressure("s1"));

  it("预算充足：全部工具图进入请求视图", () => {
    const messages = [
      userMessage("u1", "go"),
      assistantWithCall("a1", "c1", "browser_run"),
      toolMessage("t1", "c1", "browser_run", [imageRef("a.jpg")]),
      assistantWithCall("a2", "c2", "browser_run"),
      toolMessage("t2", "c2", "browser_run", [imageRef("b.jpg")]),
    ];
    const params = buildSessionLlmParams(createContext(messages), {
      messages,
      requestMediaBudgetBytes: 8 * 1024 * 1024,
    });
    expect(imageBlocks(params.messages)).toBe(2);
    expect(params.requestMedia).toEqual({
      attachedBytes: 2 * base64Bytes(150 * 1024),
      retainedImages: 2,
      retainedMedia: 2,
      budgetBytes: 8 * 1024 * 1024,
      omittedImages: 0,
      omittedMedia: 0,
    });
  });

  it("超预算：较旧的工具图退化为占位文本，最新的保留", () => {
    const messages = [
      userMessage("u1", "go"),
      assistantWithCall("a1", "c1", "browser_run"),
      toolMessage("t1", "c1", "browser_run", [imageRef("old.jpg")]),
      assistantWithCall("a2", "c2", "browser_run"),
      toolMessage("t2", "c2", "browser_run", [imageRef("new.jpg")]),
    ];
    const params = buildSessionLlmParams(createContext(messages), {
      messages,
      // 只装得下一张（150KB → base64 ~200KB）
      requestMediaBudgetBytes: 210 * 1024,
    });
    expect(imageBlocks(params.messages)).toBe(1);
    const texts = params.messages
      .flatMap((m) => m.content)
      .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
      .map((b) => b.text);
    expect(texts.some((t) => t.includes("media budget"))).toBe(true);
    // mediaOverlay：被占位替换的图片明细（messageId = wire 派生消息 id，占位文本随 step 事件落轨迹）
    expect(params.requestMedia).toEqual({
      attachedBytes: base64Bytes(150 * 1024),
      retainedImages: 1,
      retainedMedia: 1,
      budgetBytes: 210 * 1024,
      omittedImages: 1,
      omittedMedia: 1,
      mediaOverlay: [
        {
          messageId: "t1:tool-images",
          blockIndex: 1,
          placeholder: expect.stringContaining("media budget"),
        },
      ],
    });
  });

  it("非多模态模型：仍不派生图片（预算投影不制造 image 块）", () => {
    const messages = [
      userMessage("u1", "go"),
      assistantWithCall("a1", "c1", "browser_run"),
      toolMessage("t1", "c1", "browser_run", [imageRef("a.jpg")]),
    ];
    const params = buildSessionLlmParams(
      createContext(messages, { inputCapabilities: [] }),
      { messages },
    );
    expect(imageBlocks(params.messages)).toBe(0);
    expect(params.requestMedia).toEqual({
      attachedBytes: 0,
      retainedImages: 0,
      retainedMedia: 0,
      budgetBytes: expect.any(Number),
      omittedImages: 0,
      omittedMedia: 0,
    });
  });

  it("原生工具图片：保留在 tool-result，不生成隐藏 user 消息，并计入 requestMedia", () => {
    const messages = [
      userMessage("u1", "go"),
      assistantWithCall("a1", "c1", "browser_run"),
      toolMessage("t1", "c1", "browser_run", [imageRef("a.jpg")]),
    ];
    const params = buildSessionLlmParams(
      createContext(messages, {
        inputCapabilities: ["text", "image"],
        nativeToolResultMedia: ["image"],
      }),
      { messages },
    );
    expect(params.messages.some((m) => m.metadata?.hidden === true)).toBe(false);
    expect(imageBlocks(params.messages)).toBe(0);
    const tool = params.messages.find((m) => m.id === "t1")!;
    const block: any = tool.content[0];
    expect(block.images).toHaveLength(1);
    expect(block.content).not.toContain("following user message");
    expect(params.modelCapabilities?.nativeToolResultMedia).toEqual(["image"]);
    expect(params.requestMedia).toMatchObject({
      attachedBytes: base64Bytes(150 * 1024),
      retainedImages: 1,
      retainedMedia: 1,
      omittedImages: 0,
      omittedMedia: 0,
    });
  });

  it("deriveToolResultImages=false：剥离原生 tool-result 媒体（摘要不携带）", () => {
    const messages = [
      userMessage("u1", "go"),
      assistantWithCall("a1", "c1", "browser_run"),
      toolMessage("t1", "c1", "browser_run", [imageRef("a.jpg")]),
    ];
    const params = buildSessionLlmParams(
      createContext(messages, {
        inputCapabilities: ["text", "image"],
        nativeToolResultMedia: ["image"],
      }),
      { messages, deriveToolResultImages: false },
    );
    expect(params.messages.some((m) => m.metadata?.hidden === true)).toBe(false);
    const tool = params.messages.find((m) => m.id === "t1")!;
    const block: any = tool.content[0];
    expect(block.images).toBeUndefined();
    expect(params.modelCapabilities?.nativeToolResultMedia).toEqual([]);
    expect(params.requestMedia).toMatchObject({
      attachedBytes: 0,
      retainedImages: 0,
      retainedMedia: 0,
    });
  });
});
