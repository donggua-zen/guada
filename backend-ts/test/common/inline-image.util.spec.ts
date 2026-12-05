/// <reference types="jest" />
import {
  detectInlineImageMime,
  isInlineableImageBytes,
  parseInlineDataImage,
} from "../../src/common/utils/inline-image.util";

/**
 * 内联图片字节准入：魔数判定「原字节能否不经转码直接送给模型」。
 *
 * 只放行网关普遍接受的位图格式（png/jpeg/gif/webp）；bmp/tiff/heic 等能被 sharp
 * 解码的早已走转码变 JPEG，轮不到原样内联——收进来等于把转码失败的图原样发给网关。
 */
describe("inline-image.util", () => {
  describe("detectInlineImageMime", () => {
    it("PNG / JPEG / GIF / WebP：按魔数识别", () => {
      const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
      const jpg = Buffer.from("ffd8ffe000104a464946", "hex");
      const gif87 = Buffer.from("474946383761", "hex");
      const gif89 = Buffer.from("474946383961", "hex");
      // RIFF????WEBP
      const webp = Buffer.concat([
        Buffer.from("RIFF", "latin1"),
        Buffer.from([0x10, 0x00, 0x00, 0x00]),
        Buffer.from("WEBPVP8 ", "latin1"),
      ]);

      expect(detectInlineImageMime(png)).toBe("image/png");
      expect(detectInlineImageMime(jpg)).toBe("image/jpeg");
      expect(detectInlineImageMime(gif87)).toBe("image/gif");
      expect(detectInlineImageMime(gif89)).toBe("image/gif");
      expect(detectInlineImageMime(webp)).toBe("image/webp");
    });

    it("BMP / TIFF / 文本 / 空：认不出（不在内联白名单）", () => {
      // BMP 的 'BM' 是 2 字节弱签名，刻意不收（文本也可能以 BM 开头）
      expect(detectInlineImageMime(Buffer.from("BM", "latin1"))).toBeNull();
      expect(
        detectInlineImageMime(Buffer.from("424d8c19", "hex")),
      ).toBeNull();
      expect(
        detectInlineImageMime(Buffer.from("49492a00", "hex")),
      ).toBeNull();
      expect(
        detectInlineImageMime(Buffer.from("not-an-image-at-all")),
      ).toBeNull();
      expect(detectInlineImageMime(Buffer.alloc(0))).toBeNull();
    });

    it("RIFF 容器但不是 WEBP（如 WAVE）：认不出", () => {
      const wav = Buffer.concat([
        Buffer.from("RIFF", "latin1"),
        Buffer.from([0x10, 0x00, 0x00, 0x00]),
        Buffer.from("WAVEfmt ", "latin1"),
      ]);
      expect(detectInlineImageMime(wav)).toBeNull();
    });

    it("JPEG 前两字节对但第三字节不是 FF：不认（排除裸 SOI 的损坏文件）", () => {
      expect(
        detectInlineImageMime(Buffer.from("ffd800", "hex")),
      ).toBeNull();
    });

    it("过短字节（<3）：安全返回 null，不抛错", () => {
      expect(detectInlineImageMime(Buffer.from([0xff, 0xd8]))).toBeNull();
    });
  });

  describe("isInlineableImageBytes", () => {
    it("与 detectInlineImageMime 同口径", () => {
      expect(
        isInlineableImageBytes(Buffer.from("89504e470d0a1a0a", "hex")),
      ).toBe(true);
      expect(
        isInlineableImageBytes(Buffer.from("424d", "hex")),
      ).toBe(false);
    });

    it("null/undefined 输入不抛错", () => {
      expect(isInlineableImageBytes(null as any)).toBe(false);
      expect(isInlineableImageBytes(undefined as any)).toBe(false);
    });
  });

  describe("parseInlineDataImage", () => {
    it("base64 data URL → 声明 MIME + 解码字节", () => {
      const parsed = parseInlineDataImage(
        "data:image/png;base64,iVBORw0KGgo=",
      );
      expect(parsed!.declaredMime).toBe("image/png");
      expect(parsed!.bytes).toEqual(
        Buffer.from("89504e470d0a1a0a", "hex"),
      );
    });

    it("非 base64 / 非 data URL → null", () => {
      expect(parseInlineDataImage("data:image/png,raw")).toBeNull();
      expect(parseInlineDataImage("https://example.com/a.png")).toBeNull();
      expect(parseInlineDataImage("")).toBeNull();
    });
  });
});
