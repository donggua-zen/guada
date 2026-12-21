/// <reference types="jest" />

import type {
  ContentBlock,
  FileRef,
  Message,
} from "../../src/common/types/conversation.types";
import { OpenAIAdapter } from "../../src/modules/llm-core/adapters/openai.adapter";
import { OpenAIResponseAdapter } from "../../src/modules/llm-core/adapters/openai-response.adapter";
import { AnthropicAdapter } from "../../src/modules/llm-core/adapters/anthropic.adapter";
import { GeminiAdapter } from "../../src/modules/llm-core/adapters/gemini.adapter";

const capability = {
  resolveThinkingWireValue: () => undefined,
  resolveThinkingOff: () => ({ supported: false, wire: undefined }),
} as any;

function mediaFile(
  mediaType: string,
  name: string,
  base64 = "QUJD",
): ContentBlock {
  const attachment: FileRef = {
    mediaType,
    bytes: 3,
    name,
    url: `data:${mediaType};base64,${base64}`,
    refType: "local",
  };
  return { type: "file", attachment };
}

function userMsg(content: ContentBlock[]): Message {
  return {
    id: "u1",
    role: "user",
    kind: "user",
    source: { kind: "user" },
    metadata: {},
    content,
  };
}

const ALL_CAPS = {
  supportsImageInput: true,
  supportsVideoInput: true,
  supportsAudioInput: true,
  supportsPdfInput: true,
};

describe("四个适配器的 PDF / video / audio wire", () => {
  it("OpenAI Chat：pdf→file、audio→input_audio、video→video_url", async () => {
    const adapter = new OpenAIAdapter(capability);
    const out: any[] = await (adapter as any).formatMessages(
      [
        userMsg([
          { type: "text", text: "看附件" },
          mediaFile("application/pdf", "doc.pdf"),
          mediaFile("audio/wav", "voice.wav"),
          mediaFile("video/mp4", "clip.mp4"),
        ]),
      ],
      undefined,
      false,
      ALL_CAPS,
    );
    const parts = out[0].content;
    expect(parts).toContainEqual({
      type: "file",
      file: {
        filename: "doc.pdf",
        file_data: "data:application/pdf;base64,QUJD",
      },
    });
    expect(parts).toContainEqual({
      type: "input_audio",
      input_audio: { data: "QUJD", format: "wav" },
    });
    expect(parts).toContainEqual({
      type: "video_url",
      video_url: { url: "data:video/mp4;base64,QUJD" },
    });
  });

  it("OpenAI Chat：音频格式不支持或模型未声明时回退文本", async () => {
    const adapter = new OpenAIAdapter(capability);
    const out: any[] = await (adapter as any).formatMessages(
      [
        userMsg([
          mediaFile("audio/ogg", "voice.ogg"),
          mediaFile("application/pdf", "doc.pdf"),
        ]),
      ],
      undefined,
      false,
      { supportsPdfInput: false },
    );
    const parts = out[0].content;
    expect(parts.every((p: any) => p.type === "text")).toBe(true);
    expect(parts.map((p: any) => p.text).join("\n")).toContain("doc.pdf");
    expect(parts.map((p: any) => p.text).join("\n")).toContain("voice.ogg");
  });

  it("OpenAI Responses：pdf→input_file、audio→input_audio；video 回退文本", async () => {
    const adapter = new OpenAIResponseAdapter(capability);
    const current = {
      providerId: "p1",
      protocol: "openai-response",
      modelName: "gpt-6.3-astra",
    };
    const out: any[] = await (adapter as any).formatInput(
      [
        userMsg([
          mediaFile("application/pdf", "doc.pdf"),
          mediaFile("video/mp4", "clip.mp4"),
          mediaFile("audio/wav", "voice.wav"),
          mediaFile("audio/mp4", "memo.m4a"),
        ]),
      ],
      undefined,
      current,
      true,
      { supportsPdfInput: true, supportsVideoInput: false, supportsAudioInput: true },
    );
    const parts = out[0].content;
    expect(parts).toContainEqual({
      type: "input_file",
      filename: "doc.pdf",
      file_data: "data:application/pdf;base64,QUJD",
    });
    expect(parts).toContainEqual({
      type: "input_audio",
      audio_url: "data:audio/wav;base64,QUJD",
    });
    expect(parts).toContainEqual({
      type: "input_audio",
      audio_url: "data:audio/mp4;base64,QUJD",
    });
    const text = parts
      .filter((p: any) => p.type === "input_text")
      .map((p: any) => p.text)
      .join("\n");
    expect(text).toContain("clip.mp4");
    expect(text).not.toContain("voice.wav");
  });

  it("OpenAI Responses：audio 未声明或格式不支持（flac）时回退文本", async () => {
    const adapter = new OpenAIResponseAdapter(capability);
    const current = {
      providerId: "p1",
      protocol: "openai-response",
      modelName: "gpt-5.4",
    };
    const out: any[] = await (adapter as any).formatInput(
      [
        userMsg([
          mediaFile("audio/wav", "voice.wav"),
          mediaFile("audio/flac", "song.flac"),
        ]),
      ],
      undefined,
      current,
      true,
      { supportsAudioInput: false },
    );
    expect(out[0].content.every((p: any) => p.type === "input_text")).toBe(true);
    const text = out[0].content.map((p: any) => p.text).join("\n");
    expect(text).toContain("voice.wav");
    expect(text).toContain("song.flac");

    const out2: any[] = await (adapter as any).formatInput(
      [userMsg([mediaFile("audio/flac", "song.flac")])],
      undefined,
      current,
      true,
      { supportsAudioInput: true },
    );
    // 单个文本 part 会收敛为字符串（Responses 单文本消息优化）
    expect(typeof out2[0].content).toBe("string");
    expect(String(out2[0].content)).toContain("song.flac");
  });

  it("Anthropic：pdf→document、video→video；audio 回退文本", async () => {
    const adapter = new AnthropicAdapter(capability);
    const out: any[] = await (adapter as any).formatMessages(
      [
        userMsg([
          mediaFile("application/pdf", "doc.pdf"),
          mediaFile("video/mp4", "clip.mp4"),
          mediaFile("audio/wav", "voice.wav"),
        ]),
      ],
      { modelCapabilities: ALL_CAPS },
    );
    const blocks = out[0].content;
    expect(blocks).toContainEqual({
      type: "document",
      source: {
        type: "base64",
        media_type: "application/pdf",
        data: "QUJD",
      },
      title: "doc.pdf",
    });
    expect(blocks).toContainEqual({
      type: "video",
      source: {
        type: "base64",
        media_type: "video/mp4",
        data: "QUJD",
      },
    });
    const text = blocks
      .filter((b: any) => b.type === "text")
      .map((b: any) => b.text)
      .join("\n");
    expect(text).toContain("voice.wav");
  });

  it("Anthropic：未声明 pdf 时回退文本，不产生 document 块", async () => {
    const adapter = new AnthropicAdapter(capability);
    const out: any[] = await (adapter as any).formatMessages(
      [userMsg([mediaFile("application/pdf", "doc.pdf")])],
      { modelCapabilities: { supportsPdfInput: false } },
    );
    expect(out[0].content.every((b: any) => b.type === "text")).toBe(true);
    expect(JSON.stringify(out[0].content)).toContain("doc.pdf");
  });

  it("Gemini：pdf/video/audio 均走 inlineData", async () => {
    const adapter = new GeminiAdapter(capability);
    const out: any[] = await (adapter as any).formatMessages(
      [
        userMsg([
          mediaFile("application/pdf", "doc.pdf"),
          mediaFile("video/mp4", "clip.mp4"),
          mediaFile("audio/wav", "voice.wav"),
        ]),
      ],
      ALL_CAPS,
    );
    const parts = out[0].parts;
    expect(parts).toContainEqual({
      inlineData: {
        data: "QUJD",
        mimeType: "application/pdf",
      },
    });
    expect(parts).toContainEqual({
      inlineData: {
        data: "QUJD",
        mimeType: "video/mp4",
      },
    });
    expect(parts).toContainEqual({
      inlineData: {
        data: "QUJD",
        mimeType: "audio/wav",
      },
    });
  });
});

describe("Anthropic PDF beta header", () => {
  it("请求含 PDF 时附带 pdfs-2024-09-25 beta 头", async () => {
    const adapter = new AnthropicAdapter(capability);
    const create = jest.fn().mockResolvedValue({
      content: [],
      usage: { input_tokens: 1, output_tokens: 0 },
      stop_reason: "end_turn",
    });
    jest
      .spyOn(adapter as any, "createClient")
      .mockReturnValue({ messages: { create } });
    const params: any = {
      model: "claude-sonnet-4-5",
      messages: [userMsg([mediaFile("application/pdf", "doc.pdf")])],
      providerConfig: { apiKey: "sk-test", apiUrl: "https://api.anthropic.com" },
      modelCapabilities: { supportsPdfInput: true },
      stream: false,
    };
    for await (const _chunk of adapter.chatCompletion(params)) {
      // drain
    }
    expect(create).toHaveBeenCalledTimes(1);
    const options = create.mock.calls[0][1];
    expect(options.headers?.["anthropic-beta"]).toBe("pdfs-2024-09-25");
    const body = create.mock.calls[0][0];
    expect(JSON.stringify(body.messages)).toContain('"type":"document"');
  });
});
