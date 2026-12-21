/// <reference types="jest" />

import * as os from "os";
import * as path from "path";
import type {
  FileRef,
  Message,
} from "../../src/common/types/conversation.types";
import { expandToolResultImages, expandToolResultMedia } from "../../src/modules/llm-core/tool-image-expansion";

/**
 * 工具图片 wire 派生契约：
 * - 存储层不拆消息，图片挂在 tool-result.images；
 * - 请求组装边界为多模态模型派生一条隐藏 user 消息；
 * - 连续工具结果保持连续，派生消息统一插在整组之后；
 * - 非多模态模型不派生（由 L1 image-projection 投影为文本）。
 */

const ctx = { supportsImageInput: true, workspaceDir: null };

function textMessage(id: string, text: string): Message {
  return {
    id,
    role: "user",
    kind: "user",
    source: { kind: "user" },
    metadata: {},
    content: [{ type: "text", text }],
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

function toolMessage(
  id: string,
  toolCallId: string,
  name: string,
  images?: FileRef[],
): Message {
  return {
    id,
    role: "tool",
    kind: "model",
    source: { kind: "tool", toolCallId },
    metadata: {},
    content: [
      {
        type: "tool-result",
        toolCallId,
        name,
        content: "ok",
        ...(images ? { images } : {}),
      },
    ],
  };
}

function imageRef(name: string): FileRef {
  return {
    mediaType: "image/png",
    bytes: 128,
    name,
    url: path.join(os.tmpdir(), name),
    refType: "local",
  };
}

describe("expandToolResultImages", () => {
  it("单工具单图：整组之后插入一条隐藏 user 消息（标签 + image + 只读路径注解）", () => {
    const ref = imageRef("shot.png");
    const tool = toolMessage("t1", "call_1", "image_view", [ref]);
    const messages = [
      textMessage("u1", "看图"),
      assistantMessage("a1"),
      tool,
      assistantMessage("a2"),
    ];

    const out = expandToolResultImages(messages, ctx);

    expect(out).toHaveLength(messages.length + 1);
    expect(out[0]).toBe(messages[0]);
    expect(out[1]).toBe(messages[1]);
    // 非原生媒体：wire tool-result 副本移除 images 并追加动态交付说明
    expect(out[2]).not.toBe(tool);
    const sanitizedBlock: any = out[2].content[0];
    expect(sanitizedBlock.images).toBeUndefined();
    expect(sanitizedBlock.content).toContain(
      "[Image will be provided in the following user message.]",
    );
    // 派生消息紧跟整组工具结果，位于后续 assistant 之前
    const derived = out[3];
    expect(derived.role).toBe("user");
    expect(derived.kind).toBe("model");
    expect(derived.source).toEqual({ kind: "plugin", plugin: "image" });
    expect(derived.metadata.hidden).toBe(true);
    expect(derived.metadata.derivedFromToolResults).toEqual([
      { toolCallId: "call_1", name: "image_view" },
    ]);
    expect(derived.id).toBe("t1:tool-images");

    expect(derived.content).toHaveLength(3);
    expect(derived.content[0]).toEqual({
      type: "text",
      text: "[Image returned by image_view]",
    });
    expect(derived.content[1]).toEqual({ type: "image", attachment: ref });
    const note = derived.content[2] as { type: string; text: string };
    expect(note.type).toBe("text");
    expect(note.text).toContain(path.normalize(ref.url!));
    expect(out[4]).toBe(messages[3]);
  });

  it("并行工具结果保持连续：派生消息插在整组之后，而不是插在工具结果中间", () => {
    const ref = imageRef("a.png");
    const messages = [
      textMessage("u1", "go"),
      assistantMessage("a1"),
      toolMessage("t1", "call_1", "image_view", [ref]),
      toolMessage("t2", "call_2", "web_search"),
      assistantMessage("a2"),
    ];

    const out = expandToolResultImages(messages, ctx);

    expect(out).toHaveLength(6);
    expect(out[2].id).toBe("t1");
    expect(out[3].id).toBe("t2");
    expect(out[4].id).toBe("t2:tool-images");
    expect(out[5].id).toBe("a2");
    // 无图工具不产生标签
    const texts = out[4].content
      .filter((b) => b.type === "text")
      .map((b: any) => b.text)
      .filter((text: string) => text.startsWith("[Image returned by"));
    expect(texts).toEqual(["[Image returned by image_view]"]);
  });

  it("多个带图工具合并为一条派生消息，标签按工具顺序排列", () => {
    const a = imageRef("a.png");
    const b = imageRef("b.png");
    const messages = [
      assistantMessage("a1"),
      toolMessage("t1", "call_1", "image_view", [a]),
      toolMessage("t2", "call_2", "browser_run", [b]),
    ];

    const out = expandToolResultImages(messages, ctx);
    expect(out).toHaveLength(4);
    const derived = out[3];
    expect(derived.metadata.derivedFromToolResults).toEqual([
      { toolCallId: "call_1", name: "image_view" },
      { toolCallId: "call_2", name: "browser_run" },
    ]);
    const labels = derived.content
      .filter((block) => block.type === "text")
      .map((block: any) => block.text)
      .filter((text: string) => text.startsWith("[Image returned by"));
    expect(labels).toEqual([
      "[Image returned by image_view]",
      "[Image returned by browser_run]",
    ]);
    const imageBlocks = derived.content.filter((block) => block.type === "image");
    expect(imageBlocks).toHaveLength(2);
  });

  it("非多模态模型：不派生（原样返回，由 L1 管线投影）", () => {
    const messages = [
      toolMessage("t1", "call_1", "image_view", [imageRef("a.png")]),
    ];
    expect(
      expandToolResultImages(messages, {
        ...ctx,
        supportsImageInput: false,
      }),
    ).toBe(messages);
  });

  it("没有图片：原样返回（零拷贝）", () => {
    const messages = [
      assistantMessage("a1"),
      toolMessage("t1", "call_1", "web_search"),
    ];
    expect(expandToolResultImages(messages, ctx)).toBe(messages);
  });

  it("data: 内联图无物理路径：不追加路径注解", () => {
    const ref: FileRef = {
      mediaType: "image/png",
      bytes: 3,
      url: "data:image/png;base64,QUJD",
      refType: "local",
    };
    const messages = [toolMessage("t1", "call_1", "image_view", [ref])];

    const out = expandToolResultImages(messages, ctx);
    const derived = out[1];
    expect(derived.content).toHaveLength(2);
    expect(derived.content[0]).toEqual({
      type: "text",
      text: "[Image returned by image_view]",
    });
    expect(derived.content[1]).toEqual({ type: "image", attachment: ref });
  });

  it("prunedImages：不生成 image 块，路径文案追加到 tool-result.content", () => {
    const pruned = imageRef("old.png");
    const tool = prunedToolMessage("t1", "call_1", "browser", undefined, [pruned]);
    const messages = [
      textMessage("u1", "go"),
      assistantMessage("a1"),
      tool,
      assistantMessage("a2"),
    ];

    const out = expandToolResultImages(messages, ctx);
    // 只有 prunedImages：不派生隐藏 user 消息
    expect(out).toHaveLength(messages.length);
    const block = out.find((m) => m.id === "t1")!.content[0] as {
      type: "tool-result";
      content: string;
      images?: FileRef[];
      prunedImages?: FileRef[];
    };
    expect(block.images).toEqual([]);
    expect("prunedImages" in block).toBe(false);
    expect(block.content).toContain("[Image pruned from context");
    expect(block.content).toContain(pruned.url);
    expect(block.content).toContain("image_view");
  });

  it("retained + pruned 混合：保留图照常派生，裁剪图只留路径文案", () => {
    const keep = imageRef("keep.png");
    const pruned = imageRef("old.png");
    const tool = prunedToolMessage("t1", "call_1", "browser", [keep], [pruned]);
    const messages = [
      textMessage("u1", "go"),
      assistantMessage("a1"),
      tool,
      assistantMessage("a2"),
    ];

    const out = expandToolResultImages(messages, ctx);
    expect(out).toHaveLength(messages.length + 1);

    const toolBlock = out.find((m) => m.id === "t1")!.content[0] as {
      content: string;
      prunedImages?: FileRef[];
    };
    expect("prunedImages" in toolBlock).toBe(false);
    expect(toolBlock.content).toContain(pruned.url);

    const derived = out.find((m) => m.metadata?.hidden)!;
    expect(
      derived.content.some(
        (b) => b.type === "image" && b.attachment.name === "keep.png",
      ),
    ).toBe(true);
    expect(
      derived.content.some(
        (b) => b.type === "text" && b.text.includes("old.png"),
      ),
    ).toBe(false);
  });
});

function prunedToolMessage(
  id: string,
  toolCallId: string,
  name: string,
  images: FileRef[] | undefined,
  prunedImages: FileRef[] | undefined,
): Message {
  return {
    id,
    role: "tool",
    kind: "model",
    source: { kind: "tool", toolCallId },
    metadata: {},
    content: [
      {
        type: "tool-result",
        toolCallId,
        name,
        content: "ok",
        images: images ?? [],
        ...(prunedImages ? { prunedImages } : {}),
      },
    ],
  };
}

describe("expandToolResultMedia（video / audio / pdf 工具结果）", () => {
  function mediaMessage(
    id: string,
    toolCallId: string,
    name: string,
    files: FileRef[],
    prunedFiles?: FileRef[],
  ): Message {
    return {
      id,
      role: "tool",
      kind: "model",
      source: { kind: "tool", toolCallId },
      metadata: {},
      content: [
        {
          type: "tool-result",
          toolCallId,
          name,
          content: "ok",
          files,
          ...(prunedFiles ? { prunedFiles } : {}),
        },
      ],
    };
  }

  function fileRef(name: string, mediaType: string): FileRef {
    return {
      mediaType,
      bytes: 3,
      name,
      url: path.join(os.tmpdir(), name),
      refType: "local",
    };
  }

  it("video/pdf 支持时：派生隐藏 user 媒体消息（标签 + file 块 + 路径注解）", () => {
    const video = fileRef("clip.mp4", "video/mp4");
    const pdf = fileRef("doc.pdf", "application/pdf");
    const messages = [mediaMessage("t1", "c1", "read", [video, pdf])];
    const out = expandToolResultMedia(messages, {
      supportsImageInput: false,
      supportsVideoInput: true,
      supportsPdfInput: true,
      workspaceDir: null,
    });
    expect(out).toHaveLength(2);
    const derived = out[1];
    expect(derived.id).toBe("t1:tool-images");
    expect(derived.content[0]).toEqual({
      type: "text",
      text: "[Video returned by read]",
    });
    expect(derived.content[1]).toEqual({ type: "file", attachment: video });
    expect((derived.content[2] as any).text).toContain("Video attachment");
    expect((derived.content[3] as any).text).toBe("[PDF returned by read]");
    expect(derived.content[4]).toEqual({ type: "file", attachment: pdf });
  });

  it("不支持 video/pdf 时不派生（由 L1 投影）", () => {
    const messages = [
      mediaMessage("t1", "c1", "read", [
        fileRef("clip.mp4", "video/mp4"),
        fileRef("doc.pdf", "application/pdf"),
      ]),
    ];
    expect(
      expandToolResultMedia(messages, {
        supportsImageInput: true,
        supportsVideoInput: false,
        supportsPdfInput: false,
      }),
    ).toBe(messages);
  });

  it("audio 支持时：派生隐藏 user 媒体消息（标签 + file 块 + 路径注解）", () => {
    const audio = fileRef("voice.wav", "audio/wav");
    const messages = [mediaMessage("t1", "c1", "read", [audio])];
    const out = expandToolResultMedia(messages, {
      supportsImageInput: false,
      supportsAudioInput: true,
      workspaceDir: null,
    });
    expect(out).toHaveLength(2);
    const derived = out[1];
    expect(derived.id).toBe("t1:tool-images");
    expect(derived.content[0]).toEqual({
      type: "text",
      text: "[Audio returned by read]",
    });
    expect(derived.content[1]).toEqual({ type: "file", attachment: audio });
    expect((derived.content[2] as any).text).toContain("Audio attachment");
  });

  it("audio 不支持时不派生（由 L1 投影为文本占位）", () => {
    const messages = [
      mediaMessage("t1", "c1", "read", [
        fileRef("voice.wav", "audio/wav"),
      ]),
    ];
    const ctx = {
      supportsImageInput: true,
      supportsAudioInput: false,
      supportsVideoInput: true,
      supportsPdfInput: true,
    };
    expect(expandToolResultMedia(messages, ctx)).toBe(messages);
  });

  it("音频与不支持音频的模型：混合媒体只展开支持的类型", () => {
    const audio = fileRef("voice.wav", "audio/wav");
    const pdf = fileRef("doc.pdf", "application/pdf");
    const messages = [mediaMessage("t1", "c1", "read", [audio, pdf])];
    const out = expandToolResultMedia(messages, {
      supportsImageInput: false,
      supportsAudioInput: true,
      supportsPdfInput: false,
    });
    const derived = out[1];
    expect(derived.content.some((b: any) => b.type === "file" && b.attachment === audio)).toBe(true);
    expect(derived.content.some((b: any) => b.type === "file" && b.attachment === pdf)).toBe(false);
  });

  it("原生 image：保留在 tool-result 内，不派生隐藏 user 消息，也不追加后续消息说明", () => {
    const ref = imageRef("native.png");
    const tool = toolMessage("t1", "call_1", "image_view", [ref]);
    const messages = [
      textMessage("u1", "看图"),
      assistantMessage("a1"),
      tool,
      assistantMessage("a2"),
    ];
    const out = expandToolResultMedia(messages, {
      supportsImageInput: true,
      nativeToolResultMedia: ["image"],
    });
    expect(out).toBe(messages);
    const block: any = out[2].content[0];
    expect(block.images).toEqual([ref]);
    expect(block.content).toBe("ok");
  });

  it("混合媒体：原生 pdf 留在 tool-result，非原生 audio 派生并从 wire 块移除", () => {
    const pdf = fileRef("doc.pdf", "application/pdf");
    const audio = fileRef("voice.wav", "audio/wav");
    const tool = mediaMessage("t1", "c1", "read", [pdf, audio]);
    const out = expandToolResultMedia([tool], {
      supportsImageInput: false,
      supportsAudioInput: true,
      supportsPdfInput: true,
      nativeToolResultMedia: ["pdf"],
      workspaceDir: null,
    });
    expect(out).toHaveLength(2);
    const block: any = out[0].content[0];
    expect(block.files).toEqual([pdf]);
    expect(block.content).toContain(
      "[Audio will be provided in the following user message.]",
    );
    const derived = out[1];
    expect(derived.content[0]).toEqual({
      type: "text",
      text: "[Audio returned by read]",
    });
    expect(derived.content.some((b: any) => b.type === "file" && b.attachment === audio)).toBe(true);
    expect(derived.content.some((b: any) => b.type === "file" && b.attachment === pdf)).toBe(false);
  });

  it("原生 pdf：保留在 tool-result，不派生也不移除字段", () => {
    const pdf = fileRef("doc.pdf", "application/pdf");
    const tool = mediaMessage("t1", "c1", "read", [pdf]);
    const out = expandToolResultMedia([tool], {
      supportsImageInput: false,
      supportsPdfInput: true,
      nativeToolResultMedia: ["pdf"],
      workspaceDir: null,
    });
    expect(out).toHaveLength(1);
    const block: any = out[0].content[0];
    expect(block.files).toEqual([pdf]);
    expect(block.content).toBe("ok");
  });

  it("prunedFiles：转路径文案追加到 tool-result.content 并移除字段（含 audio 标签）", () => {
    const pruned = fileRef("old.pdf", "application/pdf");
    const prunedAudio = fileRef("old.wav", "audio/wav");
    const messages = [
      mediaMessage("t1", "c1", "read", [], [pruned, prunedAudio]),
    ];
    const out = expandToolResultMedia(messages, {
      supportsImageInput: true,
      supportsPdfInput: true,
      supportsAudioInput: true,
    });
    expect(out).toHaveLength(1);
    const block: any = out[0].content[0];
    expect(block.prunedFiles).toBeUndefined();
    expect(block.content).toContain("PDF file pruned");
    expect(block.content).toContain("old.pdf");
    expect(block.content).toContain("Audio file pruned");
    expect(block.content).toContain("old.wav");
  });
});
