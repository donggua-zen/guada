/// <reference types="jest" />
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import sharp from "sharp";
import { ImageRecognitionPlugin } from "../../src/modules/plugins/builtins/image-recognition.plugin";
import {
  VIEWABLE_IMAGE_EXTENSIONS,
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

/** 取出插件注册的 image_view 工具 */
async function getImageViewExecute(tmpDir: string) {
  let registered: any = null;
  const toolkit = {
    registerTool(def: any) {
      registered = def;
    },
  };
  const plugin = new ImageRecognitionPlugin(
    {} as any,
    {} as any,
    {} as any,
    {
      resolveFilePath: (p: string) => (path.isAbsolute(p) ? p : path.join(tmpDir, p)),
    } as any,
  );
  await (plugin as any).onLoad({
    registerNls: () => undefined,
    registerToolKit: (def: any) => {
      const mode = def.handler({
        session: {
          getModelConfig: () => ({ config: { inputCapabilities: ["image"] } }),
          supportsFeature: () => false,
        },
      });
      if (mode.loadMode === "eager") def.onLoad(toolkit);
      return {};
    },
  } as any);
  expect(registered).not.toBeNull();
  expect(registered.name).toBe("image_view");
  return registered as { execute: (args: any, ctx: any) => Promise<any> };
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

  describe("被拒绝的情况", () => {
    it("扩展名不在白名单：RLE8 BMP（事故文件）→ 直接拒，错误里列出支持的格式", async () => {
      const bmp = makeRle8Bmp(1920, 1080);
      await expect(assertViewableImageFile("logo.bmp", bmp)).rejects.toThrow(
        /无法查看图片「logo\.bmp」：不支持的图片格式 \.bmp/,
      );
      // 错误里列出支持的格式，模型知道该转成什么
      await expect(assertViewableImageFile("logo.bmp", bmp)).rejects.toThrow(
        /支持：.*\.png.*\.jpeg.*\.webp/,
      );
      await expect(assertViewableImageFile("logo.bmp", bmp)).rejects.toThrow(
        /转换为 PNG 或 JPEG/,
      );
    });

    it("扩展名不在白名单：未压缩 BMP 同样拒（与压缩方式无关）", async () => {
      await expect(
        assertViewableImageFile("plain.bmp", makePlainBmp(8, 8)),
      ).rejects.toThrow(/不支持的图片格式 \.bmp/);
    });

    it("无扩展名 / 非图片扩展名 → 拒", async () => {
      await expect(
        assertViewableImageFile("Makefile", Buffer.from("x")),
      ).rejects.toThrow(/无扩展名/);
      await expect(
        assertViewableImageFile("a.pdf", Buffer.from("%PDF-1.4")),
      ).rejects.toThrow(/不支持的图片格式 \.pdf/);
    });

    it("扩展名在白名单但内容不是图（改了后缀）→ 第 2 道探测拒", async () => {
      await expect(
        assertViewableImageFile("fake.png", Buffer.from("just some text, not an image")),
      ).rejects.toThrow(/无法被识别为有效的 PNG 图片/);
    });

    it("扩展名在白名单但字节是 BMP → 第 2 道探测拒（扩展名说谎拦不住的由字节拦）", async () => {
      await expect(
        assertViewableImageFile("sneaky.png", makeRle8Bmp(64, 48)),
      ).rejects.toThrow(/无法被识别为有效的 PNG 图片/);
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
        /像素总量超过上限/,
      );
    });
  });
});

describe("image_view 工具的前置拦截", () => {
  let tmpDir: string;
  let execute: Awaited<ReturnType<typeof getImageViewExecute>>["execute"];

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "image-view-guard-"));
    execute = (await getImageViewExecute(tmpDir)).execute;
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("合法 PNG → 放行，回传引用且 media_type 取真实格式", async () => {
    const png = await solid().png().toBuffer();
    await fs.writeFile(path.join(tmpDir, "a.png"), png);

    const result = await execute({ image_path: "a.png" }, { session: { workspacePath: tmpDir } });

    expect(result.content).toMatch(/^Image loaded successfully\./);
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

    const result = await execute(
      { image_path: "actually-jpeg.png" },
      { session: { workspacePath: tmpDir } },
    );

    // 拦截前按扩展名猜成 image/png；声明与字节不一致会让下游转码/校验出问题
    expect(result.imageRefs[0].media_type).toBe("image/jpeg");
  });

  it("TIFF（能解码、但不在网关内联白名单）→ 放行：判据是「能否解码」而非网关格式", async () => {
    // 引擎会把 TIFF 转码成 JPEG 再送模型，所以它能看。
    // 若误用 inline-image 的魔数白名单（只收 png/jpeg/gif/webp）会把这类图误杀。
    const tiff = await solid().tiff().toBuffer();
    await fs.writeFile(path.join(tmpDir, "scan.tiff"), tiff);

    const result = await execute({ image_path: "scan.tiff" }, { session: { workspacePath: tmpDir } });

    expect(result.imageRefs[0].media_type).toBe("image/tiff");
  });

  it("RLE8 BMP（事故文件）→ 直接失败，不回传引用，错误带支持的格式与建议", async () => {
    await fs.writeFile(path.join(tmpDir, "logo.bmp"), makeRle8Bmp(1920, 1080));

    let caught: any = null;
    try {
      await execute({ image_path: "logo.bmp" }, { session: { workspacePath: tmpDir } });
    } catch (error) {
      caught = error;
    }

    // 拦截前：这里不抛错，返回「Image loaded successfully」+ 引用，失败要等引擎物化才暴露
    expect(caught).toBeInstanceOf(Error);
    expect(caught.message).toContain("无法查看图片「logo.bmp」");
    expect(caught.message).toContain(".bmp");
    expect(caught.message).toContain("转换为 PNG 或 JPEG");
    // 不透出 sharp 的原始英文错给模型
    expect(caught.message).not.toContain("Input buffer contains unsupported");
  });

  it("改了后缀的坏图（.png 里是 BMP）→ 同样失败", async () => {
    await fs.writeFile(path.join(tmpDir, "sneaky.png"), makeRle8Bmp(64, 48));

    await expect(
      execute({ image_path: "sneaky.png" }, { session: { workspacePath: tmpDir } }),
    ).rejects.toThrow(/无法被识别为有效的 PNG 图片/);
  });

  it("文件不存在 → 仍然抛错（存在性校验未被拦截取代）", async () => {
    await expect(
      execute({ image_path: "missing.png" }, { session: { workspacePath: tmpDir } }),
    ).rejects.toThrow(/ENOENT|no such file/);
  });
});
