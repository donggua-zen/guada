/**
 * 图片查看准入 —— `image_view` 能不能看这张图。
 *
 * 背景（2026-12 网关 400 事故）：`image_view` 只 stat 文件存在就回传引用并告诉模型
 * 「Image loaded successfully」，解码失败要等引擎物化时才暴露。模型收到自相矛盾的
 * 文案，得自己推断要转格式；界面上这一步也可能显示为成功。
 *
 * 越早拦截越好：在插件层就判定「这张图能不能看」，不能看就直接让这次调用失败。
 *
 * 判定是**双重**的，两道都要过：
 *  1. 扩展名在 VIEWABLE_IMAGE_EXTENSIONS 里（「已知格式」）——不在表里的连文件都不读；
 *  2. sharp 实际探测能解码（「可以转换」）——扩展名会说谎，字节才是真相。
 *
 * 为什么不直接复用 media-type.util 的 RASTER_IMAGE_EXTENSIONS：那张表是「上传转码分支
 * 的准入」，里面有 bmp；而本项目的 sharp 构建**没有编入 BMP 解码器**（实测：未压缩的
 * 24bpp BMP 同样解不了，与压缩方式无关），复用会把必败的格式放进来。
 *
 * 白名单以实测为准（sharp 0.34.5 / libvips 8.17.3），不是查文档：
 *   能解码并完整转 JPEG：png jpeg webp gif tiff avif/heif svg
 *   解不了：bmp（任何变种）ico ppm pgm tga pcx
 * 升级 sharp 后如有变化，以 image-viewable.util.spec 的实测用例为准更新本表。
 */

import sharp from "sharp";
import { IMAGE_LIMIT_INPUT_PIXELS } from "../../../common/utils/image-transcode.util";

/**
 * 可查看的图片扩展名（不带点、小写）。
 *
 * heic / heif 列入的依据：sharp 能解 AV1 编码的 HEIF（实测通过）；HEVC 编码的 HEIC
 * （iPhone 照片的常见形态）**本机无样本、未实测**——它能否通过取决于运行环境 libvips
 * 是否编入 HEVC 解码器，由第 2 道探测如实判定，这里不替它下结论。
 */
export const VIEWABLE_IMAGE_EXTENSIONS = [
  "png",
  "apng",
  "jpg",
  "jpeg",
  "jfif",
  "webp",
  "gif",
  "tif",
  "tiff",
  "avif",
  "heic",
  "heif",
  "svg",
] as const;

const VIEWABLE_EXTENSION_SET: ReadonlySet<string> = new Set<string>(
  VIEWABLE_IMAGE_EXTENSIONS,
);

/** sharp 探测出的格式名 → MIME（sharp 的 format 名与扩展名不是一一对应：avif/heic 都报 heif） */
const FORMAT_TO_MIME: Readonly<Record<string, string>> = {
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  tiff: "image/tiff",
  heif: "image/heif",
  svg: "image/svg+xml",
};

/** 探测用的 sharp 输入选项：与 image-transcode.util 的 INPUT_OPTS 保持同一套防护，
 *  保证「探测通过 ⇒ 引擎的 transcodeImage 也能通过」（它第一步就是 metadata()） */
const PROBE_OPTS = {
  failOn: "error" as const,
  limitInputPixels: IMAGE_LIMIT_INPUT_PIXELS,
  sequentialRead: true,
};

/** sharp metadata() 在像素总量超限时的报错文案（实测 0.34.5） */
const PIXEL_LIMIT_ERROR_MESSAGE = "Input image exceeds pixel limit";

export interface ViewableImageProbe {
  /** 按字节探测出的 MIME（不是按扩展名猜的） */
  mimeType: string;
  width: number;
  height: number;
}

export function isViewableImageExtension(ext?: string | null): boolean {
  return VIEWABLE_EXTENSION_SET.has((ext ?? "").replace(/^\./, "").toLowerCase());
}

/** 文件名里的扩展名（小写、不带点）；无扩展名返回空串 */
function extensionOf(fileName: string): string {
  return (fileName.match(/\.([^.]+)$/) ?? [])[1]?.toLowerCase() ?? "";
}

/**
 * 第 1 道：扩展名白名单（**零 IO**）。
 *
 * 调用方必须在读文件**之前**调用：不在表里的连文件都不读——否则模型把一个大视频、
 * 压缩包误当图片调用时，会先把整个文件读进内存再拒绝。
 * 这一道也让「bmp 不能看」在扩展名层面就确定，不依赖 sharp 构建的具体能力。
 * 不在白名单 → 抛出带支持格式清单的错误；通过 → 原样返回。
 */
export function assertViewableImageExtension(fileName: string): void {
  const ext = extensionOf(fileName);
  if (isViewableImageExtension(ext)) return;
  throw new Error(
    `Cannot view image "${fileName}": unsupported image format${ext ? ` .${ext}` : " (no extension)"}. ` +
      `image_view supports: ${[...new Set(VIEWABLE_IMAGE_EXTENSIONS)]
        .map((e) => `.${e}`)
        .join(" / ")}. ` +
      `Convert the file to PNG or JPEG and call again.`,
  );
}

/**
 * 第 2 道：字节探测（sharp metadata()）。扩展名在白名单不代表内容是那个格式
 * （改了后缀、文件损坏、用了本环境解不了的编码如 HEVC 的 HEIC），字节才是真相。
 *
 * 只读头部元数据、不解码像素（实测 4000x3000 的 JPEG：metadata ≈1ms，完整转码 ≈687ms）。
 * 能解码 → 返回按字节判定的真实 MIME 与尺寸；不能 → 抛出带可执行建议的错误。
 */
export async function assertDecodableImage(
  fileName: string,
  bytes: Buffer,
): Promise<ViewableImageProbe> {
  let meta: sharp.Metadata;
  try {
    meta = await sharp(bytes, PROBE_OPTS).metadata();
  } catch (error: any) {
    throw new Error(describeUnviewable(error, fileName, extensionOf(fileName)));
  }
  return {
    mimeType: FORMAT_TO_MIME[meta.format ?? ""] ?? `image/${meta.format}`,
    width: meta.width ?? 0,
    height: meta.height ?? 0,
  };
}

/**
 * 两道关的组合，供**字节已在手**的调用方使用（先零 IO 判扩展名，再按字节探测）。
 * 需要自己读文件的调用方请分开调用两道，把 readFile 夹在中间。
 *
 * 能看 → 返回真实 MIME 与尺寸；不能 → 抛错（模型据以转格式，而不是拿到一句
 * 自相矛盾的成功）。
 */
export async function assertViewableImageFile(
  filePath: string,
  bytes: Buffer,
): Promise<ViewableImageProbe> {
  const fileName = filePath.replace(/^.*[/\\]/, "");
  assertViewableImageExtension(fileName);
  return assertDecodableImage(fileName, bytes);
}

/**
 * 把 sharp 的探测错误翻译成模型能据以行动的说明。
 * 只说「是什么问题、该怎么做」，不拼具体命令：路径里可能含引号等字符，
 * 把它嵌进命令行会产出一条坏命令；模型自己知道怎么转换图片。
 */
function describeUnviewable(error: any, fileName: string, ext: string): string {
  const raw = error instanceof Error ? error.message : String(error);

  // 解压炸弹防护：头部合法但像素总量超限
  if (raw.includes(PIXEL_LIMIT_ERROR_MESSAGE)) {
    return (
      `Cannot view image "${fileName}": total pixels exceed the limit ` +
      `(${IMAGE_LIMIT_INPUT_PIXELS / (1024 * 1024)}MP). Downscale the image and retry.`
    );
  }

  return (
    `Cannot view image "${fileName}": the file content is not a valid ${ext.toUpperCase()} image. ` +
    `Common causes: the file is corrupted, the extension does not match the content, or the encoding is not supported in this environment. ` +
    `Convert it to PNG or JPEG and call again.`
  );
}
