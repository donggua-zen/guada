/// <reference types="jest" />
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import sharp from "sharp";
import { ImageRecognitionPlugin } from "../../src/modules/plugins/builtins/image-recognition.plugin";
import {
  VIEWABLE_IMAGE_EXTENSIONS,
  assertDecodableImage,
  assertViewableImageExtension,
  assertViewableImageFile,
  isViewableImageExtension,
} from "../../src/modules/plugins/utils/image-viewable.util";

/**
 * image_view 的可查看性前置拦截。
 *
 * 事故回归（2026-12，网关 400）：image_view 只 stat 文件存在就回传引用并告诉模型
 * 「Image loaded successfully」，解不了的图要到引擎物化时才失败。前置拦截让这类图
 * 在插件层直接失败，模型立刻拿到「不可用 + 支持哪些格式 + 怎么办」。
 *
 * 白名单以实测为准（sharp 0.34.5 / libvips 8.17.3）：能解码并转 JPEG 的才列入。
 * 本文件同时是白名单的「实测契约」——升级 sharp 后如果某格式的解码能力变了，
 * 对应用例会先失败，提示更新 VIEWABLE_IMAGE_EXTENSIONS。
 */

const SOLID = { r: 200, g: 80, b: 30 };
const solid = () => sharp({ create: { width: 8, height: 8, channels: 3, background: SOLID } });

/** 手工拼一张 8bpp + BI_RLE8 压缩的 BMP（事故文件的真实形态） */
function makeRle8Bmp(width: number, height: number): Buffer {
  const dataOffset = 14 + 40 + 256 * 4;
  const body = Buffer.alloc(width * height * 2 + 4, 0);
  let p = 0;
  for (let y = 0; y < height; y++) {
    let x = 0;
    while (x < width) {
      const run = Math.min(254, width - x);
      body[p++] = run;
      body[p++] = 0;
      x += run;
    }
    body[p++] = 0;
    body[p++] = 0;
  }
  body[p++] = 0;
  body[p++] = 1;
  const data = body.subarray(0, p);
  const buf = Buffer.alloc(dataOffset + data.length);
  buf.write("BM");
  buf.writeUInt32LE(buf.length, 2);
  buf.writeUInt32LE(dataOffset, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(8, 28);
  buf.writeUInt32LE(1, 30); // BI_RLE8
  buf.writeUInt32LE(data.length, 34);
  data.copy(buf, dataOffset);
  return buf;
}

/** 手工拼一张未压缩的 24bpp BMP（BI_RGB） */
function makePlainBmp(width: number, height: number): Buffer {
  const rowSize = Math.floor((24 * width + 31) / 32) * 4;
  const pixels = Buffer.alloc(rowSize * height, 0x40);
  const dataOffset = 14 + 40;
  const buf = Buffer.alloc(dataOffset + pixels.length);
  buf.write("BM");
  buf.writeUInt32LE(buf.length, 2);
  buf.writeUInt32LE(dataOffset, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(0, 30); // BI_RGB
  buf.writeUInt32LE(pixels.length, 34);
  pixels.copy(buf, dataOffset);
  return buf;
}

/** 各白名单格式的合法样本（全部由 sharp 标准编码路径生成，样本可信） */
async function buildSamples(): Promise<Array<[string, Buffer]>> {
  const flat = await solid().jpeg().toBuffer();
  return [
    ["png", await solid().png().toBuffer()],
    ["apng", await solid().png().toBuffer()],
    ["jpg", flat],
    ["jpeg", flat],
    ["jfif", flat],
    ["webp", await solid().webp().toBuffer()],
    ["gif", await solid().gif().toBuffer()],
    ["tif", await solid().tiff().toBuffer()],
    ["tiff", await solid().tiff().toBuffer()],
    ["avif", await solid().avif().toBuffer()],
    // heic/heif：本机只能生成 AV1 编码的 HEIF（HEVC 编码器未编入），用它代表这一族
    ["heic", await solid().heif({ compression: "av1" }).toBuffer()],
    ["heif", await solid().heif({ compression: "av1" }).toBuffer()],
    [
      "svg",
      Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#c8501e"/></svg>',
      ),
    ],
  ];
}

const VISUAL_MODEL = {
  id: "vision-1",
  modelName: "vision-1",
  provider: { id: "p1", type: "custom", protocol: "openai" },
};

/** 会话上下文替身：acceptsImage 决定模型能否直接收图（与 L1 管线同一判据） */
function makeSession(tmpDir: string, acceptsImage: boolean) {
  return {
    workspacePath: tmpDir,
    getModelConfig: () => ({
      config: { inputCapabilities: acceptsImage ? ["text", "image"] : ["text"] },
    }),
    // 轨迹写入面：识别路径会留 step 括号，这里给空实现
    appendEnvelopeIfNeeded: async () => undefined,
    appendStepStart: async () => 1,
    appendStepEnd: async () => 2,
  };
}

/** 视觉助手依赖替身：completions 产出给定分片，并记录收到的请求参数 */
function makeVisionDeps(chunks: any[] = [{ type: "finish", finishReason: "stop" }]) {
  // 显式声明入参类型：否则 TS 把 mock 推断成零参数元组，mock.calls[0][0] 无法取值
  const completions = jest.fn(
    async (_params: any) =>
      (async function* () {
        for (const chunk of chunks) yield chunk;
      })(),
  );
  return {
    deps: {
      llmService: { completions } as any,
      providerStore: { findModel: () => VISUAL_MODEL } as any,
      settingsStorage: { getSettingValue: async () => VISUAL_MODEL.id } as any,
    },
    completions,
  };
}

/** 加载插件：取回全部工具包定义、按 kit id 归组的工具（两个工具包都注册 image_view） */
async function loadPlugin(tmpDir: string, deps: Record<string, any> = {}) {
  const toolkitDefs: any[] = [];
  const tools: any[] = [];
  const toolsByKit: Record<string, any[]> = {};
  const plugin = new ImageRecognitionPlugin(
    deps.llmService ?? ({} as any),
    deps.providerStore ?? ({} as any),
    deps.settingsStorage ?? ({} as any),
    {
      resolveFilePath: (p: string) => (path.isAbsolute(p) ? p : path.join(tmpDir, p)),
    } as any,
  );
  await (plugin as any).onLoad({
    registerNls: () => undefined,
    registerToolKit: (def: any) => {
      const kitTools: any[] = [];
      def.onLoad({
        registerTool: (tool: any) => {
          kitTools.push(tool);
          tools.push(tool);
        },
      });
      toolsByKit[def.id] = kitTools;
      toolkitDefs.push(def);
      return {};
    },
  } as any);
  return {
    toolkitDefs,
    tools,
    toolsByKit,
    tool: toolsByKit.image_view[0],
  };
}

describe("image-viewable.util 白名单", () => {
  it("不含 bmp / ico / tga 等本构建解不了的格式", () => {
    // 这是白名单与 RASTER_IMAGE_EXTENSIONS（含 bmp）的关键区别
    for (const ext of ["bmp", "ico", "tga", "psd", "ai", "eps", "pdf"]) {
      expect(isViewableImageExtension(ext)).toBe(false);
    }
  });

  it("扩展名判定：大小写不敏感、容忍前导点", () => {
    expect(isViewableImageExtension("PNG")).toBe(true);
    expect(isViewableImageExtension(".Jpg")).toBe(true);
    expect(isViewableImageExtension("")).toBe(false);
    expect(isViewableImageExtension(null)).toBe(false);
  });

  it("白名单每一项都有合法样本且能通过探测（实测契约）", async () => {
    const samples = await buildSamples();
    // 保证样本表没有漏掉白名单里的任何一项
    const covered = new Set(samples.map(([ext]) => ext));
    for (const ext of VIEWABLE_IMAGE_EXTENSIONS) {
      expect(covered.has(ext)).toBe(true);
    }
    for (const [ext, bytes] of samples) {
      const probe = await assertViewableImageFile(`a.${ext}`, bytes);
      expect(probe.mimeType).toMatch(/^image\//);
      expect(probe.width).toBe(8);
      expect(probe.height).toBe(8);
    }
  });

  it("按字节探测出的 MIME 取代扩展名猜测（avif/heic 都报 heif）", async () => {
    const avif = await solid().avif().toBuffer();
    expect((await assertViewableImageFile("a.avif", avif)).mimeType).toBe("image/heif");
    const tiff = await solid().tiff().toBuffer();
    expect((await assertViewableImageFile("a.tif", tiff)).mimeType).toBe("image/tiff");
  });

  it("两道关可分开调用：扩展名判定零 IO，字节探测单独可用", async () => {
    expect(assertViewableImageExtension("a.png")).toBeUndefined();
    expect(() => assertViewableImageExtension("a.bmp")).toThrow(/unsupported image format \.bmp/);

    const png = await solid().png().toBuffer();
    expect((await assertDecodableImage("a.png", png)).mimeType).toBe("image/png");
    await expect(
      assertDecodableImage("a.png", Buffer.from("junk")),
    ).rejects.toThrow(/not a valid PNG image/);
  });

  describe("被拒绝的情况", () => {
    it("扩展名不在白名单：RLE8 BMP（事故文件）→ 直接拒，错误里列出支持的格式", async () => {
      const bmp = makeRle8Bmp(1920, 1080);
      await expect(assertViewableImageFile("logo.bmp", bmp)).rejects.toThrow(
        /unsupported image format \.bmp/,
      );
      // 错误里列出支持的格式，模型知道该转成什么
      await expect(assertViewableImageFile("logo.bmp", bmp)).rejects.toThrow(
        /supports:.*\.png.*\.jpeg.*\.webp/,
      );
      await expect(assertViewableImageFile("logo.bmp", bmp)).rejects.toThrow(
        /Convert the file to PNG or JPEG/,
      );
    });

    it("扩展名不在白名单：未压缩 BMP 同样拒（与压缩方式无关）", async () => {
      await expect(
        assertViewableImageFile("plain.bmp", makePlainBmp(8, 8)),
      ).rejects.toThrow(/unsupported image format \.bmp/);
    });

    it("无扩展名 / 非图片扩展名 → 拒", async () => {
      await expect(
        assertViewableImageFile("Makefile", Buffer.from("x")),
      ).rejects.toThrow(/no extension/);
      await expect(
        assertViewableImageFile("a.pdf", Buffer.from("%PDF-1.4")),
      ).rejects.toThrow(/unsupported image format \.pdf/);
    });

    it("扩展名在白名单但内容不是图（改了后缀）→ 第 2 道探测拒", async () => {
      await expect(
        assertViewableImageFile("fake.png", Buffer.from("just some text, not an image")),
      ).rejects.toThrow(/not a valid PNG image/);
    });

    it("扩展名在白名单但字节是 BMP → 第 2 道探测拒（扩展名说谎拦不住的由字节拦）", async () => {
      await expect(
        assertViewableImageFile("sneaky.png", makeRle8Bmp(64, 48)),
      ).rejects.toThrow(/not a valid PNG image/);
    });

    it("像素总量超限（解压炸弹防护）→ 单独说明原因", async () => {
      // 声明 20000x20000（=400MP > 64MP 上限）的 PNG 头
      const zlib = await import("zlib");
      const crc32 = (buf: Buffer) => {
        let crc = 0xffffffff;
        for (let n = 0; n < buf.length; n++) {
          let c = (crc ^ buf[n]) & 0xff;
          for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
          crc = (crc >>> 8) ^ c;
        }
        return (crc ^ 0xffffffff) >>> 0;
      };
      const chunk = (type: string, data: Buffer) => {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length);
        const td = Buffer.concat([Buffer.from(type), data]);
        const crc = Buffer.alloc(4);
        crc.writeUInt32BE(crc32(td));
        return Buffer.concat([len, td, crc]);
      };
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(20000, 0);
      ihdr.writeUInt32BE(20000, 4);
      ihdr[8] = 8;
      ihdr[9] = 2;
      const bomb = Buffer.concat([
        Buffer.from("89504e470d0a1a0a", "hex"),
        chunk("IHDR", ihdr),
        chunk("IDAT", zlib.deflateSync(Buffer.alloc(20000 * 3 + 20000))),
        chunk("IEND", Buffer.alloc(0)),
      ]);
      await expect(assertViewableImageFile("huge.png", bomb)).rejects.toThrow(
        /total pixels exceed the limit/,
      );
    });
  });
});

describe("image_view 工具（唯一看图入口）", () => {
  let tmpDir: string;
  let tool: {
    name: string;
    inputSchema: any;
    readOnly?: boolean;
    execute: (args: any, ctx: any) => Promise<any>;
  };

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "image-view-guard-"));
    tool = (await loadPlugin(tmpDir)).tool;
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  /** 视觉助手收到的请求里的图片块 */
  function sentImageBlock(completions: jest.Mock) {
    const sent = completions.mock.calls[0][0];
    return sent.messages[0].content.find((b: any) => b.type === "image");
  }

  it("注册两个互斥工具包（image_recognition / image_view），工具名统一为 image_view，参数按模型能力区分", async () => {
    const { toolkitDefs, tools, toolsByKit } = await loadPlugin(tmpDir);
    expect(toolkitDefs.map((d) => d.id).sort()).toEqual(["image_recognition", "image_view"]);
    expect(tools).toHaveLength(2);
    expect(tools.map((t) => t.name)).toEqual(["image_view", "image_view"]);
    expect(tools.every((t) => t.readOnly === true)).toBe(true);

    const visionTool = toolsByKit.image_view[0];
    const recognizeTool = toolsByKit.image_recognition[0];

    // 多模态工具包：只暴露 image_path，没有 prompt
    expect(Object.keys(visionTool.inputSchema.shape)).toEqual(["image_path"]);
    expect(visionTool.inputSchema.safeParse({ image_path: "a.png" }).success).toBe(true);
    expect(visionTool.inputSchema.safeParse({}).success).toBe(false);

    // 纯文本工具包：image_path + 可选 prompt
    expect(Object.keys(recognizeTool.inputSchema.shape).sort()).toEqual(["image_path", "prompt"]);
    expect(recognizeTool.inputSchema.safeParse({ image_path: "a.png" }).success).toBe(true);
    expect(
      recognizeTool.inputSchema.safeParse({ image_path: "a.png", prompt: "读出文字" }).success,
    ).toBe(true);
    expect(recognizeTool.inputSchema.safeParse({}).success).toBe(false);

    // 两个工具包的 handler 按模型能力互斥切换
    const visionKit = toolkitDefs.find((d) => d.id === "image_view")!;
    const recognizeKit = toolkitDefs.find((d) => d.id === "image_recognition")!;
    expect(visionKit.handler({ session: makeSession(tmpDir, true) })).toEqual({ loadMode: "eager" });
    expect(visionKit.handler({ session: makeSession(tmpDir, false) })).toEqual({ loadMode: "none" });
    expect(recognizeKit.handler({ session: makeSession(tmpDir, true) })).toEqual({ loadMode: "none" });
    expect(recognizeKit.handler({ session: makeSession(tmpDir, false) })).toEqual({ loadMode: "eager" });
  });

  it("合法 PNG → 放行，回传引用且 media_type 取真实格式", async () => {
    const png = await solid().png().toBuffer();
    await fs.writeFile(path.join(tmpDir, "a.png"), png);

    const result = await tool.execute({ image_path: "a.png" }, { session: makeSession(tmpDir, true) });

    expect(result.content).toMatch(/^Image loaded successfully\./);
    expect(result.content).not.toContain("subsequent user message");
    expect(result.imageRefs).toHaveLength(1);
    expect(result.imageRefs[0]).toMatchObject({
      refType: "local",
      media_type: "image/png",
      bytes: png.length,
      name: "a.png",
    });
  });

  it("扩展名说谎（JPEG 存成 .png）→ 放行，但 media_type 按字节给 image/jpeg", async () => {
    const jpg = await solid().jpeg().toBuffer();
    await fs.writeFile(path.join(tmpDir, "actually-jpeg.png"), jpg);

    const result = await tool.execute(
      { image_path: "actually-jpeg.png" },
      { session: makeSession(tmpDir, true) },
    );

    // 拦截前按扩展名猜成 image/png；声明与字节不一致会让下游转码/校验出问题
    expect(result.imageRefs[0].media_type).toBe("image/jpeg");
  });

  it("TIFF（能解码、但不在网关内联白名单）→ 放行：判据是「能否解码」而非网关格式", async () => {
    // 引擎会把 TIFF 转码成 JPEG 再送模型，所以它能看。
    // 若误用 inline-image 的魔数白名单（只收 png/jpeg/gif/webp）会把这类图误杀。
    const tiff = await solid().tiff().toBuffer();
    await fs.writeFile(path.join(tmpDir, "scan.tiff"), tiff);

    const result = await tool.execute({ image_path: "scan.tiff" }, { session: makeSession(tmpDir, true) });

    expect(result.imageRefs[0].media_type).toBe("image/tiff");
  });

  it("RLE8 BMP（事故文件）→ 直接失败，不回传引用，错误带支持的格式与建议", async () => {
    await fs.writeFile(path.join(tmpDir, "logo.bmp"), makeRle8Bmp(1920, 1080));

    let caught: any = null;
    try {
      await tool.execute({ image_path: "logo.bmp" }, { session: makeSession(tmpDir, true) });
    } catch (error) {
      caught = error;
    }

    // 拦截前：这里不抛错，返回「Image loaded successfully」+ 引用，失败要等引擎物化才暴露
    expect(caught).toBeInstanceOf(Error);
    expect(caught.message).toContain("logo.bmp");
    expect(caught.message).toContain(".bmp");
    expect(caught.message).toContain("Convert the file to PNG or JPEG");
    // 不透出 sharp 的原始英文错给模型
    expect(caught.message).not.toContain("Input buffer contains unsupported");
  });

  it("改了后缀的坏图（.png 里是 BMP）→ 同样失败", async () => {
    await fs.writeFile(path.join(tmpDir, "sneaky.png"), makeRle8Bmp(64, 48));

    await expect(
      tool.execute({ image_path: "sneaky.png" }, { session: makeSession(tmpDir, true) }),
    ).rejects.toThrow(/not a valid PNG image/);
  });

  it("文件不存在（白名单扩展名）→ 仍然抛错（存在性校验未被拦截取代）", async () => {
    await expect(
      tool.execute({ image_path: "missing.png" }, { session: makeSession(tmpDir, true) }),
    ).rejects.toThrow(/ENOENT|no such file/);
  });

  it("非白名单扩展名：不读文件就拒（文件不存在也报格式不支持，而不是 ENOENT）", async () => {
    // 第 1 道必须零 IO：否则模型把大视频、压缩包误当图片调用时，
    // 会先把整个文件读进内存才拒绝
    await expect(
      tool.execute({ image_path: "missing.mp4" }, { session: makeSession(tmpDir, true) }),
    ).rejects.toThrow(/unsupported image format \.mp4/);
  });

  it("纯文本模型 → 走视觉助手：返回描述文字，发出的是转码后的 JPEG", async () => {
    const png = await solid().resize(64, 64).png().toBuffer();
    await fs.writeFile(path.join(tmpDir, "a.png"), png);
    const { deps, completions } = makeVisionDeps([
      { type: "text_delta", index: 0, text: "一只" },
      { type: "text_delta", index: 0, text: "猫" },
      { type: "finish", finishReason: "stop" },
    ]);
    tool = (await loadPlugin(tmpDir, deps)).toolsByKit.image_recognition[0];

    const result = await tool.execute(
      { image_path: "a.png" },
      { session: makeSession(tmpDir, false) },
    );

    expect(result).toBe("一只猫");
    expect(completions).toHaveBeenCalledTimes(1);
    // 统一转 JPEG（此前原样发 PNG，MIME 按扩展名猜）：视觉助手网关普遍只收 png/jpeg/gif/webp
    const block = sentImageBlock(completions);
    expect(block.attachment.mediaType).toBe("image/jpeg");
    // base64 的 "/9j/" 即 JPEG 魔数 FF D8 FF：字节确实被重新编码，不是换了个声明
    expect(block.attachment.url).toMatch(/^data:image\/jpeg;base64,\/9j\//);
    expect(completions.mock.calls[0][0]).toMatchObject({
      model: "vision-1",
      purpose: "image_recognition",
    });
  });

  it("纯文本模型 + TIFF（能解码，但视觉助手网关多半不收）→ 转成 JPEG 再发", async () => {
    const tiff = await solid().tiff().toBuffer();
    await fs.writeFile(path.join(tmpDir, "scan.tiff"), tiff);
    const { deps, completions } = makeVisionDeps();
    tool = (await loadPlugin(tmpDir, deps)).toolsByKit.image_recognition[0];

    await tool.execute({ image_path: "scan.tiff" }, { session: makeSession(tmpDir, false) });

    expect(sentImageBlock(completions).attachment.url).toMatch(
      /^data:image\/jpeg;base64,\/9j\//,
    );
  });

  it("拦截对识别路径同样生效：RLE8 BMP → 抛错，视觉助手未被调用", async () => {
    await fs.writeFile(path.join(tmpDir, "logo.bmp"), makeRle8Bmp(1920, 1080));
    const { deps, completions } = makeVisionDeps();
    tool = (await loadPlugin(tmpDir, deps)).toolsByKit.image_recognition[0];

    await expect(
      tool.execute({ image_path: "logo.bmp" }, { session: makeSession(tmpDir, false) }),
    ).rejects.toThrow(/unsupported image format \.bmp/);
    expect(completions).not.toHaveBeenCalled();
  });

  it("prompt 透传：自定义 prompt 出现在发给视觉助手的消息里；缺省用内置提示词", async () => {
    const png = await solid().png().toBuffer();
    await fs.writeFile(path.join(tmpDir, "a.png"), png);
    const { deps, completions } = makeVisionDeps();
    tool = (await loadPlugin(tmpDir, deps)).toolsByKit.image_recognition[0];

    await tool.execute(
      { image_path: "a.png", prompt: "  图里写了什么字？ " },
      { session: makeSession(tmpDir, false) },
    );
    expect(completions.mock.calls[0][0].messages[0].content[0].text).toBe("图里写了什么字？");

    await tool.execute({ image_path: "a.png" }, { session: makeSession(tmpDir, false) });
    expect(completions.mock.calls[1][0].messages[0].content[0].text).toMatch(
      /^Describe the content of this image in detail/,
    );
  });

  it("门槛判据只认 inputCapabilities：features.vision 不再让模型启用多模态工具包", async () => {
    // L1 管线按 inputCapabilities 决定图片块是原样送出还是投影成文本；插件若额外认
    // features.vision，会出现「回图 → 模型其实收不到 → 占位文案再调一次工具」的循环
    const png = await solid().png().toBuffer();
    await fs.writeFile(path.join(tmpDir, "a.png"), png);
    const { deps, completions } = makeVisionDeps([{ type: "text_delta", index: 0, text: "描述" }]);
    const loaded = await loadPlugin(tmpDir, deps);

    const session = {
      ...makeSession(tmpDir, false),
      getModelConfig: () => ({
        config: { inputCapabilities: ["text"], features: ["vision"] },
      }),
      supportsFeature: () => true,
    };
    const visionKit = loaded.toolkitDefs.find((d) => d.id === "image_view")!;
    const recognizeKit = loaded.toolkitDefs.find((d) => d.id === "image_recognition")!;
    expect(visionKit.handler({ session })).toEqual({ loadMode: "none" });
    expect(recognizeKit.handler({ session })).toEqual({ loadMode: "eager" });

    const result = await loaded.toolsByKit.image_recognition[0].execute(
      { image_path: "a.png" },
      { session },
    );

    expect(typeof result).toBe("string");
    expect(completions).toHaveBeenCalledTimes(1);
  });
});
