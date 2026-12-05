/**
 * 内联图片字节准入 —— 「这串原字节能不能不经转码直接送给模型」。
 *
 * 背景（2026-12 网关 400 事故）：工具图片物化失败时有一条 data: URL 降级路径——
 * 字节在手就原样内联。但「物化失败」本身往往就意味着**字节不是声明的格式**
 * （例：8bpp RLE8 压缩的 BMP，sharp 解不了，降级后 image/bmp 原样发出，
 * 网关只收 png/jpeg/gif/webp → 整个会话每轮 400）。
 *
 * 所以这条降级路径不能信 `media_type`（它只是按扩展名猜的），必须看字节本身：
 * 魔数认得出的、且属于模型网关普遍接受的格式，才允许原样内联。
 *
 * 与 file-sniff.util 的分工：那边是「读文件头判文本/二进制」(异步 IO，刻意不收 BM 弱签名，
 * 因为无后缀文本才是它的场景)；这里是「内存里已有的字节能不能当图片发出去」(纯函数，
 * 误判代价只是多一次转码失败，可以放宽到 2 字节签名)。
 *
 * 本文件不 import sharp：降级路径本身就是 sharp 抛错后才走到的地方。
 */

/**
 * 魔数 → 内联 MIME。只收**模型网关普遍接受**的位图格式。
 *
 * 刻意不收 bmp / tiff / heic / avif / svg：
 * - 它们不在多数网关的图片白名单里（事故网关：仅 png/jpeg/gif/webp）；
 * - 能被 sharp 解码的这些格式早就走转码变 JPEG 了，轮不到这里原样内联；
 * - 收进来等于把「转码失败」的图原样发给网关，正是本次要堵的洞。
 */
const INLINE_MAGIC: ReadonlyArray<readonly [number[], string]> = [
  // PNG：8 字节强签名
  [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'image/png'],
  // JPEG：FF D8 FF（第三字节 FF 排除除 JPEG 外的裸 SOI）
  [[0xff, 0xd8, 0xff], 'image/jpeg'],
  // GIF：'GIF8'（GIF87a / GIF89a）
  [[0x47, 0x49, 0x46, 0x38], 'image/gif'],
];

/** RIFF 容器里 form 类型所在的偏移（RIFF????WEBP） */
const RIFF_FORM_OFFSET = 8;

/** 原字节可内联 ⇒ 这串字节是魔数可识别的、网关普遍接受的位图格式 */
export function isInlineableImageBytes(buf: Buffer): boolean {
  return detectInlineImageMime(buf) !== null;
}

/** 原字节可内联 ⇒ 返回按魔数判定的 MIME（用于修正被声明错的 mediaType）；否则 null */
export function detectInlineImageMime(buf: Buffer): string | null {
  if (!buf || buf.length < 3) return null;

  for (const [magic, mime] of INLINE_MAGIC) {
    if (buf.length >= magic.length && buf.subarray(0, magic.length).equals(Buffer.from(magic))) {
      return mime;
    }
  }

  // RIFF????WEBP：12 字节头，第 8..12 字节是 form 类型
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('latin1') === 'RIFF' &&
    buf.subarray(RIFF_FORM_OFFSET, RIFF_FORM_OFFSET + 4).toString('latin1') === 'WEBP'
  ) {
    return 'image/webp';
  }

  return null;
}

/** data URL 解析结果：声明 MIME + 解码后的字节 */
export interface ParsedInlineDataImage {
  /** data URL 里声明的 MIME（可能是错的——按扩展名猜的） */
  declaredMime: string;
  /** base64 解码后的原字节 */
  bytes: Buffer;
}

/**
 * 解析 base64 形态的 data URL 图片（非该形态返回 null）。
 * 供「出站前校验内联图」的调用方使用：拿到字节后交给 detectInlineImageMime 判定。
 */
export function parseInlineDataImage(
  dataUrl: string,
): ParsedInlineDataImage | null {
  const match = dataUrl.match(/^data:([^;,]+);base64,(.*)$/s);
  if (!match) return null;
  return { declaredMime: match[1], bytes: Buffer.from(match[2], 'base64') };
}
