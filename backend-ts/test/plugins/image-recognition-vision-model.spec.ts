/**
 * 图像识别（独立视觉模型路径）流式词表回归 + 送出字节形态
 *
 * 回归：曾按旧词表读 `type: "text" / content`，与适配器输出的 text_delta 不匹配，
 * 视觉模型明明返回了描述却被丢弃 → 恒回退 "Unable to recognize image content"。
 *
 * 字节形态：该路径不经引擎物化，字节由插件直接发给视觉助手。统一转 JPEG 再发——
 * 视觉助手网关普遍只收 png/jpeg/gif/webp，原样发 TIFF/HEIF/SVG 会被拒。
 */
import sharp from "sharp";
import { ImageRecognitionPlugin } from "../../src/modules/plugins/builtins/image-recognition.plugin";

/// <reference types="jest" />

/** 1x1 透明 PNG（sharp 可解析的最小合法图） */
const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

const VISUAL_MODEL = {
  id: "inst-v:vision-1",
  modelName: "vision-1",
  provider: { id: "inst-v", type: "custom", protocol: "openai" },
};

function buildPlugin(chunks: any[]) {
  const requests: any[] = [];
  const llmService = {
    completions: jest.fn(async (params: any) => {
      requests.push(params);
      return (async function* () {
        for (const chunk of chunks) yield chunk;
      })();
    }),
  };
  const providerStore = { findModel: jest.fn(() => VISUAL_MODEL) };
  const settingsStorage = {
    getSettingValue: jest.fn(async () => VISUAL_MODEL.id),
  };
  const plugin = new ImageRecognitionPlugin(
    llmService as any,
    providerStore as any,
    settingsStorage as any,
    {} as any,
  );
  return { plugin, llmService, requests };
}

/** 视觉助手收到的请求里的图片块（content[1]） */
function sentImage(requests: any[]) {
  return requests[0].messages[0].content[1];
}

describe("图像识别（视觉模型路径）", () => {
  it("text_delta 增量累积为识别结果", async () => {
    const { plugin } = buildPlugin([
      { type: "block_start", index: 0, blockType: "text" },
      { type: "text_delta", index: 0, text: "一只" },
      { type: "text_delta", index: 0, text: "猫" },
      { type: "block_end", index: 0, block: { type: "text", text: "一只猫" } },
      { type: "finish", finishReason: "stop" },
    ]);

    const result = await (plugin as any).recognizeImageViaVisionModel(PNG_1PX);

    expect(result).toBe("一只猫");
  });

  it("仅思考内容（无 text_delta）→ 回退提示语", async () => {
    const { plugin } = buildPlugin([
      { type: "reasoning_delta", index: 0, text: "分析中……" },
      { type: "finish", finishReason: "stop" },
    ]);

    const result = await (plugin as any).recognizeImageViaVisionModel(PNG_1PX);

    expect(result).toBe("Unable to recognize image content");
  });

  it("发给视觉模型的是转码后的 JPEG（不再原样发原始格式、按扩展名猜 MIME）", async () => {
    const png = await sharp({
      create: { width: 64, height: 32, channels: 3, background: "#c8501e" },
    })
      .png()
      .toBuffer();
    const { plugin, requests } = buildPlugin([{ type: "text_delta", index: 0, text: "ok" }]);

    await (plugin as any).recognizeImageViaVisionModel(png);

    const image = sentImage(requests).attachment;
    expect(image.mediaType).toBe("image/jpeg");
    // base64 的 "/9j/" 即 JPEG 魔数 FF D8 FF：字节确实被重新编码，不是换了个声明
    expect(image.url).toMatch(/^data:image\/jpeg;base64,\/9j\//);
  });

  it("大图最长边收到 1024（沿用该路径原有的约 100 万像素上限）", async () => {
    const big = await sharp({
      create: { width: 2048, height: 1024, channels: 3, background: "#336699" },
    })
      .png()
      .toBuffer();
    const { plugin, requests } = buildPlugin([]);

    await (plugin as any).recognizeImageViaVisionModel(big);

    const b64 = sentImage(requests).attachment.url.split(",")[1];
    const meta = await sharp(Buffer.from(b64, "base64")).metadata();
    expect(meta.width).toBe(1024);
    expect(meta.height).toBe(512);
  });
});
