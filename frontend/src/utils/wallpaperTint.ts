/**
 * 壁纸取色与侧栏自动配色。
 *
 * 与 Codex 的 wallpaper tint 思路一致：从壁纸采样平均色，结合当前主题
 * 遮罩（暗色 40% 黑罩 / 浅色 15% 白罩）与侧栏透明度，计算侧栏实际
 * 合成底色，再选出对比度更高的前景文字色，并给出轻微 tint 侧栏底色。
 */

export interface Rgb {
  r: number
  g: number
  b: number
}

export interface WallpaperTintInput {
  /** 壁纸平均色 */
  average: Rgb
  /** 主题原始侧栏底色 */
  sidebarSurface: Rgb
  /** 侧栏不透明度 0..1 */
  sidebarOpacity: number
  /** 当前是否为暗色主题（决定 body::after 遮罩） */
  isDarkTheme: boolean
}

export interface WallpaperTintResult {
  average: Rgb
  /** 侧栏合成后的实际底色（用于对比度计算） */
  effectiveBackground: Rgb
  /** 应用 wallpaper tint 后的侧栏底色 */
  sidebarBackground: Rgb
  text: Rgb
  textMuted: Rgb
  activeBackground: string
  hoverBackground: string
}

const WHITE: Rgb = { r: 255, g: 255, b: 255 }
const BLACK: Rgb = { r: 0, g: 0, b: 0 }
const DARK_TEXT: Rgb = { r: 13, g: 13, b: 13 }
const LIGHT_TEXT: Rgb = { r: 255, g: 255, b: 255 }

export function clampChannel(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)))
}

export function clampOpacity(value: number): number {
  if (!Number.isFinite(value)) return 1
  return Math.max(0, Math.min(1, value))
}

export function rgbToHex(color: Rgb): string {
  const hex = (v: number) => clampChannel(v).toString(16).padStart(2, '0')
  return `#${hex(color.r)}${hex(color.g)}${hex(color.b)}`
}

export function rgbToRgba(color: Rgb, alpha: number): string {
  return `rgba(${clampChannel(color.r)}, ${clampChannel(color.g)}, ${clampChannel(color.b)}, ${alpha})`
}

/** 以 (1 - amount) 的 base + amount 的 overlay 在 sRGB 空间混合。 */
export function mixRgb(base: Rgb, overlay: Rgb, amount: number): Rgb {
  const t = clampOpacity(amount)
  return {
    r: clampChannel(base.r * (1 - t) + overlay.r * t),
    g: clampChannel(base.g * (1 - t) + overlay.g * t),
    b: clampChannel(base.b * (1 - t) + overlay.b * t),
  }
}

function srgbToLinear(channel: number): number {
  const c = clampChannel(channel) / 255
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
}

/** WCAG 相对亮度 0..1 */
export function relativeLuminance(color: Rgb): number {
  return (
    0.2126 * srgbToLinear(color.r) +
    0.7152 * srgbToLinear(color.g) +
    0.0722 * srgbToLinear(color.b)
  )
}

export function contrastRatio(a: Rgb, b: Rgb): number {
  const la = relativeLuminance(a)
  const lb = relativeLuminance(b)
  const lighter = Math.max(la, lb)
  const darker = Math.min(la, lb)
  return (lighter + 0.05) / (darker + 0.05)
}

export function computeWallpaperTint(input: WallpaperTintInput): WallpaperTintResult {
  const average = {
    r: clampChannel(input.average.r),
    g: clampChannel(input.average.g),
    b: clampChannel(input.average.b),
  }
  const opacity = clampOpacity(input.sidebarOpacity)

  // 与 style.css 的 body::after 保持一致：暗色 40% 黑罩，浅色 15% 白罩。
  const wallpaperUnderVeil = input.isDarkTheme
    ? mixRgb(average, BLACK, 0.4)
    : mixRgb(average, WHITE, 0.15)

  // 壁纸平均色轻微染入侧栏底色，避免透明后仍是完全中性的灰。
  const tintSurface = mixRgb(
    input.sidebarSurface,
    average,
    input.isDarkTheme ? 0.16 : 0.12,
  )
  const effectiveBackground = mixRgb(wallpaperUnderVeil, tintSurface, opacity)

  const darkContrast = contrastRatio(DARK_TEXT, effectiveBackground)
  const lightContrast = contrastRatio(LIGHT_TEXT, effectiveBackground)
  const text = lightContrast >= darkContrast ? LIGHT_TEXT : DARK_TEXT
  const textMuted = mixRgb(effectiveBackground, text, 0.72)

  return {
    average,
    effectiveBackground,
    sidebarBackground: tintSurface,
    text,
    textMuted,
    activeBackground: rgbToRgba(text, 0.14),
    hoverBackground: rgbToRgba(text, 0.09),
  }
}

/** 解析浏览器 computed color 或 hex 字符串为 RGB。 */
export function parseCssColor(value: string): Rgb | null {
  const raw = String(value || '').trim()
  if (!raw) return null
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(raw)
  if (hex) {
    const h = hex[1]
    if (h.length === 3) {
      return {
        r: parseInt(h[0] + h[0], 16),
        g: parseInt(h[1] + h[1], 16),
        b: parseInt(h[2] + h[2], 16),
      }
    }
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
    }
  }
  const rgb = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(raw)
  if (rgb) {
    return {
      r: clampChannel(Number(rgb[1])),
      g: clampChannel(Number(rgb[2])),
      b: clampChannel(Number(rgb[3])),
    }
  }
  // 现代 Chromium 计算 color-mix() 时可能返回 color(srgb r g b)
  const srgb = /^color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/i.exec(raw)
  if (srgb) {
    return {
      r: clampChannel(Number(srgb[1]) * 255),
      g: clampChannel(Number(srgb[2]) * 255),
      b: clampChannel(Number(srgb[3]) * 255),
    }
  }
  return null
}

/** 通过临时探针解析 CSS 变量最终颜色（可处理 var()/color-mix()）。 */
export function resolveCssColor(
  varName: string,
  fallback: Rgb,
): Rgb {
  if (typeof document === 'undefined' || !document.body?.appendChild) {
    return fallback
  }
  try {
    const probe = document.createElement('span')
    probe.style.cssText =
      'position:absolute;visibility:hidden;pointer-events:none;left:-9999px;top:-9999px'
    probe.style.color = `var(${varName})`
    document.body.appendChild(probe)
    const resolved = getComputedStyle(probe).color
    probe.remove()
    return parseCssColor(resolved) ?? fallback
  } catch {
    return fallback
  }
}

/** 从已加载的图片采样平均色（缩略到 32x32，按 alpha 加权）。 */
export function sampleImageAverage(
  image: CanvasImageSource & { naturalWidth?: number; naturalHeight?: number },
  width?: number,
  height?: number,
): Rgb | null {
  if (typeof document === 'undefined' || !document.createElement) return null
  const w = Math.max(1, Math.floor(width || image.naturalWidth || 32))
  const h = Math.max(1, Math.floor(height || image.naturalHeight || 32))
  try {
    const size = 32
    const canvas = document.createElement('canvas')
    canvas.width = size
    canvas.height = size
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return null
    ctx.drawImage(image, 0, 0, w, h, 0, 0, size, size)
    const data = ctx.getImageData(0, 0, size, size).data
    let r = 0
    let g = 0
    let b = 0
    let weight = 0
    for (let i = 0; i < data.length; i += 4) {
      const alpha = data[i + 3] / 255
      if (alpha <= 0.02) continue
      r += data[i] * alpha
      g += data[i + 1] * alpha
      b += data[i + 2] * alpha
      weight += alpha
    }
    if (weight <= 0) return null
    return {
      r: clampChannel(r / weight),
      g: clampChannel(g / weight),
      b: clampChannel(b / weight),
    }
  } catch {
    // 跨域图片会污染 canvas；退回主题配色即可
    return null
  }
}

export function setWallpaperTintCss(
  root: HTMLElement,
  result: WallpaperTintResult,
): void {
  root.style.setProperty('--wallpaper-average-color', rgbToHex(result.average))
  root.style.setProperty(
    '--wallpaper-sidebar-bg',
    rgbToHex(result.sidebarBackground),
  )
  root.style.setProperty(
    '--wallpaper-sidebar-bg-active',
    result.activeBackground,
  )
  root.style.setProperty(
    '--wallpaper-sidebar-bg-hover',
    result.hoverBackground,
  )
  root.style.setProperty(
    '--wallpaper-sidebar-text',
    rgbToHex(result.text),
  )
  root.style.setProperty(
    '--wallpaper-sidebar-text-muted',
    rgbToHex(result.textMuted),
  )
  root.classList.add('wallpaper-tint-active')
}

export function clearWallpaperTintCss(root: HTMLElement): void {
  for (const name of [
    '--wallpaper-average-color',
    '--wallpaper-sidebar-bg',
    '--wallpaper-sidebar-bg-active',
    '--wallpaper-sidebar-bg-hover',
    '--wallpaper-sidebar-text',
    '--wallpaper-sidebar-text-muted',
  ]) {
    root.style.removeProperty(name)
  }
  root.classList.remove('wallpaper-tint-active')
}
