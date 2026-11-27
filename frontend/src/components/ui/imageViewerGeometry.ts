/** 图片查看器的纯几何函数；坐标和偏移量均相对于视口中心。 */
export interface Point {
  x: number
  y: number
}

export interface Size {
  width: number
  height: number
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function rotatedSize(image: Size, rotation: number): Size {
  return Math.abs(rotation % 180) === 90
    ? { width: image.height, height: image.width }
    : image
}

function nonNegative(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0
}

/** padding 是宽、高各自扣除的总留白；尚未加载的图片保持原比例。 */
export function fitImageScale(
  image: Size,
  viewport: Size,
  rotation: number,
  padding = 40,
): number {
  const size = rotatedSize(image, rotation)
  if (!Number.isFinite(size.width) || !Number.isFinite(size.height)
    || size.width <= 0 || size.height <= 0) return 1

  const inset = nonNegative(padding)
  const width = Math.max(1, nonNegative(viewport.width) - inset)
  const height = Math.max(1, nonNegative(viewport.height) - inset)
  return Math.max(Number.MIN_VALUE, Math.min(1, width / size.width, height / size.height))
}

/** 小于视口的轴保持居中，其余轴只允许在图像边界内平移。 */
export function constrainImageOffset(
  offset: Point,
  image: Size,
  viewport: Size,
  scale: number,
  rotation: number,
): Point {
  const size = rotatedSize(image, rotation)
  const factor = nonNegative(scale)
  const maxX = Math.max(0, (nonNegative(size.width) * factor - nonNegative(viewport.width)) / 2)
  const maxY = Math.max(0, (nonNegative(size.height) * factor - nonNegative(viewport.height)) / 2)
  return {
    x: maxX > 0 ? clamp(Number.isFinite(offset.x) ? offset.x : 0, -maxX, maxX) : 0,
    y: maxY > 0 ? clamp(Number.isFinite(offset.y) ? offset.y : 0, -maxY, maxY) : 0,
  }
}

/** anchor 使用视口中心坐标；缩放前后该位置对应同一个图像点。 */
export function zoomImageAt(
  offset: Point,
  anchor: Point,
  oldScale: number,
  newScale: number,
): Point {
  if (!Number.isFinite(oldScale) || !Number.isFinite(newScale)
    || oldScale <= 0 || newScale <= 0) return { ...offset }

  const ratio = newScale / oldScale
  return {
    x: anchor.x - (anchor.x - offset.x) * ratio,
    y: anchor.y - (anchor.y - offset.y) * ratio,
  }
}

export function normalizeImageIndex(index: number, length: number): number {
  if (!Number.isFinite(index) || !Number.isFinite(length)) return 0
  const count = Math.trunc(length)
  if (count <= 0) return 0
  const remainder = Math.trunc(index) % count
  return remainder < 0 ? remainder + count : remainder || 0
}

/**
 * 展示名只取明确的图片文件名，绝不回退到原始 URL。
 * API 路径、无后缀标识符和可疑凭据宁可不显示；不从 query/hash 猜测名称。
 */
export function imageDisplayName(url: string): string {
  try {
    const parsed = new URL(url, 'https://image-viewer.invalid/')
    if (!['http:', 'https:', 'file:'].includes(parsed.protocol)) return ''

    const segments = parsed.pathname.split('/').map(segment => decodeURIComponent(segment))
    if (segments.some(segment => segment.toLowerCase() === 'api')) return ''

    const name = segments[segments.length - 1] ?? ''
    // 拒绝解码后出现的路径、URL、参数分隔符、控制字符及双重编码。
    if (/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069/\\:?#@%=;&]/u.test(name)) return ''
    if (/(?:token|authorization|bearer|password|secret|signature|credential|api[-_]?key|access[-_]?key)/i.test(name)) return ''
    if (!/\.(?:avif|apng|bmp|gif|heic|heif|ico|jpe?g|jxl|png|svg|tiff?|webp)$/i.test(name)) return ''
    return name
  } catch {
    return ''
  }
}
