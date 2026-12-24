/// <reference types="jest" />

import type {
  ContentBlock,
  Message,
} from "../../src/common/types/conversation.types";
import { OpenAIAdapter } from "../../src/modules/llm-core/adapters/openai.adapter";
import { AnthropicAdapter } from "../../src/modules/llm-core/adapters/anthropic.adapter";
import { GeminiAdapter } from "../../src/modules/llm-core/adapters/gemini.adapter";
import { OpenAIResponseAdapter } from "../../src/modules/llm-core/adapters/openai-response.adapter";
import { emptyContentCompatStep } from "../../src/modules/chat/message-transform.pipeline";

const capability = {
  resolveThinkingWireValue: () => undefined,
  resolveThinkingOff: () => ({ supported: false, wire: undefined }),
} as any;

function msg(
  id: string,
  role: Message["role"],
  content: ContentBlock[],
): Message {
  return {
    id,
    role,
    kind: role === "user" ? "user" : "model",
    source:
      role === "tool"
        ? { kind: "tool", toolCallId: id }
        : role === "assistant"
          ? { kind: "model", provider: "p", model: "m" }
          : role === "user"
            ? { kind: "user" }
            : { kind: "plugin", plugin: "test" },
    metadata: {},
    content,
  } as Message;
}

const text = (value: string): ContentBlock => ({ type: "text", text: value });
const reasoning = (value: string): ContentBlock => ({
  type: "reasoning",
  summary: value,
});
const toolCall = (): ContentBlock => ({
  type: "tool-call",
  toolCallId: "call_1",
  name: "read",
  arguments: "{}",
});

function assistant(content: ContentBlock[]): Message {
  return msg("a1", "assistant", content);
}
function user(content: ContentBlock[]): Message {
  return msg("u1", "user", content);
}

describe("空 assistant 消息 wire 跳过", () => {
  it("OpenAI Chat：无内容且无 tool_calls 的 assistant 跳过", async () => {
    const adapter = new OpenAIAdapter(capability);
    const out: any[] = await (adapter as any).formatMessages([
      assistant([]),
      user([text("hi")]),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].role).toBe("user");
  });

  it("OpenAI Chat：reasoning-only / 空 text 的 assistant 跳过", async () => {
    const adapter = new OpenAIAdapter(capability);
    const out: any[] = await (adapter as any).formatMessages([
      assistant([reasoning("thinking")]),
      assistant([text("")]),
      user([text("hi")]),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].role).toBe("user");
  });

  it("OpenAI Chat：tool-call-only 的 assistant 保留，配对不破坏", async () => {
    const adapter = new OpenAIAdapter(capability);
    const out: any[] = await (adapter as any).formatMessages([
      assistant([toolCall()]),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].role).toBe("assistant");
    expect(out[0].content).toEqual([]);
    expect(out[0].tool_calls).toHaveLength(1);
    expect(out[0].tool_calls[0].id).toBe("call_1");
  });

  it("OpenAI Chat：user 空 content 仍通过 L1 补换行", async () => {
    const adapter = new OpenAIAdapter(capability);
    const normalized = emptyContentCompatStep.apply(
      [user([])],
      {} as any,
    );
    const out: any[] = await (adapter as any).formatMessages(normalized);
    expect(out).toHaveLength(1);
    expect(out[0].role).toBe("user");
    expect(out[0].content).toEqual([{ type: "text", text: "\n" }]);
  });

  it("OpenAI Chat：Kimi reasoning_content 兼容回填不影响跳过规则", async () => {
    const adapter = new OpenAIAdapter(capability);
    const out: any[] = await (adapter as any).formatMessages(
      [assistant([toolCall()])],
      undefined,
      true,
      { supportsReasoning: true },
    );
    expect(out).toHaveLength(1);
    expect(out[0].tool_calls).toHaveLength(1);
    expect(out[0].reasoning_content).toBe("");
  });

  it("Anthropic：空 assistant 跳过，tool-call 保留", async () => {
    const adapter = new AnthropicAdapter(capability);
    const empty = await (adapter as any).formatMessages([
      assistant([]),
      user([text("hi")]),
    ]);
    expect(empty.some((m: any) => m.role === "assistant")).toBe(false);

    const withTool = await (adapter as any).formatMessages([
      assistant([toolCall()]),
    ]);
    expect(withTool[0].role).toBe("assistant");
    expect(
      withTool[0].content.some((b: any) => b.type === "tool_use"),
    ).toBe(true);
  });

  it("Gemini：空 assistant 跳过，tool-call 保留", async () => {
    const adapter = new GeminiAdapter(capability);
    const empty = await (adapter as any).formatMessages([
      assistant([]),
      user([text("hi")]),
    ]);
    expect(empty.some((m: any) => m.role === "model")).toBe(false);

    const withTool = await (adapter as any).formatMessages([
      assistant([toolCall()]),
    ]);
    expect(withTool[0].role).toBe("model");
    expect(
      withTool[0].parts.some((p: any) => p.functionCall?.name === "read"),
    ).toBe(true);
  });

  it("OpenAI Responses：空 assistant 仍跳过", async () => {
    const adapter = new OpenAIResponseAdapter(capability);
    const out: any[] = await (adapter as any).formatInput(
      [assistant([]), user([text("hi")])],
      undefined,
      { providerId: "p1", protocol: "openai-response", modelName: "gpt-5.4" },
      true,
      {},
    );
    expect(out.some((item: any) => item.role === "assistant")).toBe(false);
    expect(out.some((item: any) => item.role === "user")).toBe(true);
  });
});
