/// <reference types="jest" />

import {
  filterInputCapabilitiesForProtocol,
  mediaKindOfAttachment,
  normalizeInputCapabilities,
  protocolInputCapabilities,
  resolveEffectiveInputCapabilities,
} from "../../src/modules/llm-core/utils/model-capabilities.util";

describe("normalizeInputCapabilities", () => {
  it("text 恒在首位、去重、规范序", () => {
    expect(
      normalizeInputCapabilities(["pdf", "image", "text", "video", "image"]),
    ).toEqual(["text", "image", "video", "pdf"]);
    expect(normalizeInputCapabilities(undefined)).toEqual(["text"]);
    expect(normalizeInputCapabilities([])).toEqual(["text"]);
  });

  it("非严格模式忽略未知值；严格模式抛错", () => {
    expect(normalizeInputCapabilities(["image", "bogus"])).toEqual([
      "text",
      "image",
    ]);
    expect(() =>
      normalizeInputCapabilities(["bogus"], { strict: true }),
    ).toThrow(/Unknown input capability/);
    expect(() =>
      normalizeInputCapabilities("image", { strict: true }),
    ).toThrow(/array/);
  });
});

describe("protocolInputCapabilities", () => {
  it("四协议矩阵", () => {
    expect(protocolInputCapabilities("openai")).toEqual([
      "text",
      "image",
      "video",
      "audio",
      "pdf",
    ]);
    expect(protocolInputCapabilities("openai-response")).toEqual([
      "text",
      "image",
      "audio",
      "pdf",
    ]);
    expect(protocolInputCapabilities("anthropic")).toEqual([
      "text",
      "image",
      "video",
      "pdf",
    ]);
    expect(protocolInputCapabilities("gemini")).toEqual([
      "text",
      "image",
      "video",
      "audio",
      "pdf",
    ]);
    expect(protocolInputCapabilities("mock")).toEqual(["text", "image"]);
    expect(protocolInputCapabilities("plugin-custom")).toBeUndefined();
  });
});

describe("filterInputCapabilitiesForProtocol", () => {
  it("按协议裁剪并保留 text；未知协议不限制", () => {
    expect(
      filterInputCapabilitiesForProtocol(
        ["text", "image", "video", "audio", "pdf"],
        "anthropic",
      ),
    ).toEqual(["text", "image", "video", "pdf"]);
    expect(
      filterInputCapabilitiesForProtocol(["text", "audio", "video"], "openai-response"),
    ).toEqual(["text", "audio"]);
    expect(
      filterInputCapabilitiesForProtocol(["text", "audio"], "plugin-custom"),
    ).toEqual(["text", "audio"]);
  });

  it("严格模式仍拒绝未知能力", () => {
    expect(() =>
      filterInputCapabilitiesForProtocol(["image", "bogus"], "openai", {
        strict: true,
      }),
    ).toThrow(/Unknown input capability/);
  });
});

describe("resolveEffectiveInputCapabilities", () => {
  const model = (caps: string[], protocol?: string) => ({
    config: { inputCapabilities: caps },
    provider: protocol ? { protocol } : undefined,
  });

  it("模型声明与协议能力取交集", () => {
    const responses = resolveEffectiveInputCapabilities(
      model(["text", "image", "video", "audio", "pdf"], "openai-response"),
    );
    expect(responses.effective).toEqual(["text", "image", "audio", "pdf"]);
    expect(responses.supportsVideoInput).toBe(false);
    expect(responses.supportsAudioInput).toBe(true);
    expect(responses.supportsPdfInput).toBe(true);

    const anthropic = resolveEffectiveInputCapabilities(
      model(["text", "image", "audio", "pdf"], "anthropic"),
    );
    expect(anthropic.supportsAudioInput).toBe(false);
    expect(anthropic.supportsImageInput).toBe(true);
    expect(anthropic.supportsPdfInput).toBe(true);
  });

  it("协议不支持但模型声明支持时，有效能力为 false", () => {
    const effective = resolveEffectiveInputCapabilities(
      model(["text", "image", "audio"], "anthropic"),
    );
    expect(effective.supportsAudioInput).toBe(false);
    expect(effective.declared).toContain("audio");
  });

  it("未知协议（插件协议）不额外限制，沿用模型声明", () => {
    const effective = resolveEffectiveInputCapabilities(
      model(["text", "image", "video"], "my-protocol"),
    );
    expect(effective.effective).toEqual(["text", "image", "video"]);
  });

  it("显式 protocol 参数优先于 provider.protocol", () => {
    const effective = resolveEffectiveInputCapabilities(
      model(["text", "video"], "openai"),
      "openai-response",
    );
    expect(effective.supportsVideoInput).toBe(false);
    expect(effective.protocol).toBe("openai-response");
  });
});

describe("mediaKindOfAttachment", () => {
  it("按 MIME 判定 image/video/audio/pdf，SVG 等非视觉图片归 other", () => {
    expect(
      mediaKindOfAttachment({ mediaType: "image/png" }),
    ).toBe("image");
    expect(
      mediaKindOfAttachment({ mediaType: "video/mp4; codecs=avc1" }),
    ).toBe("video");
    expect(
      mediaKindOfAttachment({ mediaType: "audio/wav" }),
    ).toBe("audio");
    expect(
      mediaKindOfAttachment({ mediaType: "application/pdf" }),
    ).toBe("pdf");
    expect(
      mediaKindOfAttachment({ mediaType: "image/svg+xml" }),
    ).toBe("other");
    expect(
      mediaKindOfAttachment({ mediaType: "text/plain" }),
    ).toBe("other");
  });

  it("MIME 缺省时按扩展名兜底", () => {
    expect(
      mediaKindOfAttachment({
        mediaType: "",
        name: "clip.MP4",
      }),
    ).toBe("video");
    expect(
      mediaKindOfAttachment({
        mediaType: "application/octet-stream",
        fileExtension: "mp3",
      }),
    ).toBe("audio");
    expect(
      mediaKindOfAttachment({
        mediaType: "",
        url: "uploads/report.pdf",
      }),
    ).toBe("pdf");
  });
});
