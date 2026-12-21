/// <reference types="jest" />

import * as os from "os";
import * as path from "path";
import type {
  ContentBlock,
  FileRef,
  Message,
} from "../../src/common/types/conversation.types";
import {
  mediaProjectionStep,
  mediaPathAnnotationStep,
  filePathBridgeStep,
  createDefaultMessageTransformPipeline,
  type TransformContext,
} from "../../src/modules/chat/message-transform.pipeline";
import { expandToolResultMedia } from "../../src/modules/llm-core/tool-image-expansion";

const tmp = os.tmpdir();

function mediaRef(name: string, mediaType: string): FileRef {
  return {
    mediaType,
    bytes: 3,
    name,
    url: path.join(tmp, name),
    refType: "local",
  };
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

const baseCtx: TransformContext = {
  supportsImageInput: true,
  supportsVideoInput: false,
  supportsAudioInput: false,
  supportsPdfInput: false,
  thinkingMode: false,
  reasoningCapable: false,
  providerId: "p",
  providerProtocol: "openai",
  modelName: "m",
};

describe("mediaProjectionStep（video / audio / pdf）", () => {
  it("不支持时 file 媒体块 → 带路径的占位文本；支持时保留 file 块", () => {
    const msgs = [
      userMsg([
        { type: "file", attachment: mediaRef("clip.mp4", "video/mp4") },
        { type: "file", attachment: mediaRef("doc.pdf", "application/pdf") },
        { type: "file", attachment: mediaRef("voice.wav", "audio/wav") },
      ]),
    ];
    const omitted = mediaProjectionStep.apply(msgs, baseCtx);
    expect(omitted[0].content.every((b) => b.type === "text")).toBe(true);
    const text = omitted[0].content
      .map((b) => (b as { text: string }).text)
      .join("\n");
    expect(text).toContain("Video omitted");
    expect(text).toContain("clip.mp4");
    expect(text).toContain("PDF omitted");
    expect(text).toContain("doc");
    expect(text).toContain("Audio omitted");

    const supported = mediaProjectionStep.apply(msgs, {
      ...baseCtx,
      supportsVideoInput: true,
      supportsAudioInput: true,
      supportsPdfInput: true,
    });
    expect(supported).toBe(msgs);
  });

  it("tool-result.files：混合媒体只投影不支持的类型，保留支持项供展开", () => {
    const video = mediaRef("clip.mp4", "video/mp4");
    const audio = mediaRef("voice.wav", "audio/wav");
    const msgs: Message[] = [
      {
        id: "t1",
        role: "tool",
        kind: "model",
        source: { kind: "tool", toolCallId: "c1" },
        metadata: {},
        content: [
          {
            type: "tool-result",
            toolCallId: "c1",
            name: "read",
            content: "ok",
            files: [video, audio],
          },
        ],
      },
    ];
    const out = mediaProjectionStep.apply(msgs, {
      ...baseCtx,
      supportsVideoInput: false,
      supportsAudioInput: true,
    });
    const block: any = out[0].content[0];
    expect(block.type).toBe("tool-result");
    expect(block.files).toEqual([audio]);
    expect(block.content).toContain("Video omitted");
    expect(block.content).not.toContain("Audio omitted");
    // 存储层原样
    expect((msgs[0].content[0] as any).files).toHaveLength(2);

    // 经过请求组装展开：audio 进入隐藏 user 媒体消息
    const expanded = expandToolResultMedia(out, {
      supportsImageInput: true,
      supportsVideoInput: false,
      supportsAudioInput: true,
    });
    expect(expanded).toHaveLength(2);
    const derived = expanded[1];
    expect(derived.source).toEqual({ kind: "plugin", plugin: "image" });
    expect(derived.content[0]).toEqual({
      type: "text",
      text: "[Audio returned by read]",
    });
    expect(derived.content[1]).toEqual({ type: "file", attachment: audio });
  });

  it("tool-result.files：audio 不支持时投影为文本占位并移除字段", () => {
    const audio = mediaRef("voice.wav", "audio/wav");
    const msgs: Message[] = [
      {
        id: "t1",
        role: "tool",
        kind: "model",
        source: { kind: "tool", toolCallId: "c1" },
        metadata: {},
        content: [
          {
            type: "tool-result",
            toolCallId: "c1",
            name: "read",
            content: "ok",
            files: [audio],
          },
        ],
      },
    ];
    const out = mediaProjectionStep.apply(msgs, {
      ...baseCtx,
      supportsAudioInput: false,
    });
    const block: any = out[0].content[0];
    expect(block.files).toBeUndefined();
    expect(block.content).toContain("Audio omitted");
    expect(block.content).toContain("voice.wav");
  });
});

describe("mediaPathAnnotationStep（video / audio / pdf）", () => {
  it("支持的媒体块后追加只读路径注解", () => {
    const msgs = [
      userMsg([
        { type: "file", attachment: mediaRef("clip.mp4", "video/mp4") },
        { type: "file", attachment: mediaRef("doc.pdf", "application/pdf") },
      ]),
    ];
    const out = mediaPathAnnotationStep.apply(msgs, {
      ...baseCtx,
      supportsVideoInput: true,
      supportsPdfInput: true,
    });
    expect(out[0].content).toHaveLength(4);
    const texts = out[0].content
      .filter((b) => b.type === "text")
      .map((b) => (b as { text: string }).text)
      .join("\n");
    expect(texts).toContain("Video attachment (read-only)");
    expect(texts).toContain("PDF attachment (read-only)");
  });

  it("不支持的媒体不加注解（由 mediaProjectionStep 负责占位）", () => {
    const msgs = [
      userMsg([
        { type: "file", attachment: mediaRef("clip.mp4", "video/mp4") },
      ]),
    ];
    expect(mediaPathAnnotationStep.apply(msgs, baseCtx)).toBe(msgs);
  });
});

describe("默认管线：媒体投影先于路径注解", () => {
  it("不支持的视频被投影后不再附加路径注解", () => {
    const pipeline = createDefaultMessageTransformPipeline();
    const msgs = [
      userMsg([
        { type: "file", attachment: mediaRef("clip.mp4", "video/mp4") },
      ]),
    ];
    const out = pipeline.run(msgs, baseCtx);
    expect(out[0].content).toHaveLength(1);
    expect(out[0].content[0].type).toBe("text");
    expect((out[0].content[0] as any).text).toContain("Video omitted");
  });

  it("支持的 PDF 在请求视图保留 file 块并附路径注解", () => {
    const pipeline = createDefaultMessageTransformPipeline();
    const msgs = [
      userMsg([
        { type: "file", attachment: mediaRef("doc.pdf", "application/pdf") },
      ]),
    ];
    const out = pipeline.run(msgs, {
      ...baseCtx,
      supportsPdfInput: true,
    });
    expect(out[0].content).toHaveLength(2);
    expect(out[0].content[0].type).toBe("file");
    expect(out[0].content[1].type).toBe("text");
    expect((out[0].content[1] as any).text).toContain("PDF attachment");
  });

  it("file-path-bridge 同时桥接 tool-result.files 的 workspace 引用", () => {
    const msgs: Message[] = [
      {
        id: "t1",
        role: "tool",
        kind: "model",
        source: { kind: "tool", toolCallId: "c1" },
        metadata: {},
        content: [
          {
            type: "tool-result",
            toolCallId: "c1",
            name: "read",
            content: "ok",
            files: [
              {
                mediaType: "application/pdf",
                bytes: 3,
                name: "doc.pdf",
                url: "uploads/doc.pdf",
                refType: "workspace",
              },
            ],
          },
        ],
      },
    ];
    const out = filePathBridgeStep.apply(msgs, {
      ...baseCtx,
      workspaceDir: "/ws",
    });
    const block: any = out[0].content[0];
    expect(block.files[0].refType).toBe("local");
    expect(block.files[0].url).toBe(
      path.join(path.resolve("/ws"), "uploads/doc.pdf"),
    );
    // 存储层原视图不变
    expect((msgs[0].content[0] as any).files[0].refType).toBe("workspace");
  });
});
