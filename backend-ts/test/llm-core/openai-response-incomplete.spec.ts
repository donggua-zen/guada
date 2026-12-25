/// <reference types="jest" />

/**
 * OpenAI Responses 协议的 incomplete_details.reason → finishReason 词表。
 *
 * 曾经把非输出上限的 incomplete 一律写成 stop，导致 content_filter 在
 * Responses 链路上连安全原因都丢失（AgentEngine 只能看到"正常结束"）。
 * 本用例锁定：content_filter 保留原值，输出上限仍归 length，其余仍 stop。
 */
import { OpenAIResponseAdapter } from "../../src/modules/llm-core/adapters/openai-response.adapter";

async function* eventStream(events: any[]): AsyncGenerator<any> {
  for (const event of events) yield event;
}

async function collectStream(events: any[]): Promise<any[]> {
  const adapter = new OpenAIResponseAdapter({} as any);
  const chunks: any[] = [];
  for await (const chunk of (adapter as any).handleStreamResponse(eventStream(events))) {
    chunks.push(chunk);
  }
  return chunks;
}

function incompleteEvent(reason: string | null) {
  return {
    type: "response.incomplete",
    response: {
      id: "resp_incomplete",
      status: "incomplete",
      incomplete_details: reason === null ? null : { reason },
      output: [],
      usage: { input_tokens: 12, output_tokens: 0, total_tokens: 12 },
    },
  };
}

describe("OpenAIResponseAdapter - incomplete reason", () => {
  it("content_filter → finish.content_filter（保留原值）", async () => {
    const chunks = await collectStream([incompleteEvent("content_filter")]);
    expect(chunks.find((c) => c.type === "finish")?.finishReason).toBe("content_filter");
  });

  it.each(["max_output_tokens", "model_context_window_exceeded"])(
    "%s → length（输出上限语义不变）",
    async (reason) => {
      const chunks = await collectStream([incompleteEvent(reason)]);
      expect(chunks.find((c) => c.type === "finish")?.finishReason).toBe("length");
    },
  );

  it("无 incomplete_details → stop（保持原行为）", async () => {
    const chunks = await collectStream([incompleteEvent(null)]);
    expect(chunks.find((c) => c.type === "finish")?.finishReason).toBe("stop");
  });

  it("非流式：status=incomplete + content_filter → content_filter", async () => {
    const adapter = new OpenAIResponseAdapter({} as any);
    const chunks = [
      ...(adapter as any).handleNonStreamResponse({
        id: "resp_nonstream",
        status: "incomplete",
        incomplete_details: { reason: "content_filter" },
        output: [],
        usage: { input_tokens: 5, output_tokens: 0, total_tokens: 5 },
      }),
    ];
    expect(chunks.find((c: any) => c.type === "finish")?.finishReason).toBe("content_filter");
  });

  it("非流式：status=completed 仍为 stop", async () => {
    const adapter = new OpenAIResponseAdapter({} as any);
    const chunks = [
      ...(adapter as any).handleNonStreamResponse({
        id: "resp_done",
        status: "completed",
        output: [
          { type: "message", content: [{ type: "output_text", text: "正常回答" }] },
        ],
        usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
      }),
    ];
    expect(chunks.find((c: any) => c.type === "finish")?.finishReason).toBe("stop");
  });
});
