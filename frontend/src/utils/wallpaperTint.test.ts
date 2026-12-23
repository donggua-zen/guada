import { describe, it, expect } from 'vitest'
import {
  computeWallpaperTint,
  contrastRatio,
  mixRgb,
  parseCssColor,
  relativeLuminance,
  rgbToHex,
} from './wallpaperTint'

describe('wallpaperTint', () => {
  it('解析 hex 与 rgb 颜色', () => {
    expect(parseCssColor('#fff')).toEqual({ r: 255, g: 255, b: 255 })
    expect(parseCssColor('#181818')).toEqual({ r: 24, g: 24, b: 24 })
    expect(parseCssColor('rgb(246, 246, 246)')).toEqual({ r: 246, g: 246, b: 246 })
    expect(parseCssColor('rgba(10 20 30 / 0.5)')).toEqual({ r: 10, g: 20, b: 30 })
    expect(parseCssColor('color(srgb 1 0.5 0)')).toEqual({ r: 255, g: 128, b: 0 })
    expect(rgbToHex({ r: 255, g: 0, b: 16 })).toBe('#ff0010')
  })

  it('亮壁纸选深色文字，暗壁纸选浅色文字', () => {
    const bright = computeWallpaperTint({
      average: { r: 245, g: 240, b: 225 },
      sidebarSurface: { r: 246, g: 246, b: 246 },
      sidebarOpacity: 0.65,
      isDarkTheme: false,
    })
    expect(relativeLuminance(bright.text)).toBeLessThan(
      relativeLuminance(bright.textMuted),
    )
    expect(contrastRatio(bright.text, bright.effectiveBackground)).toBeGreaterThan(4.5)

    const dark = computeWallpaperTint({
      average: { r: 12, g: 18, b: 30 },
      sidebarSurface: { r: 43, g: 43, b: 43 },
      sidebarOpacity: 0.65,
      isDarkTheme: true,
    })
    expect(relativeLuminance(dark.text)).toBeGreaterThan(
      relativeLuminance(dark.textMuted),
    )
    expect(contrastRatio(dark.text, dark.effectiveBackground)).toBeGreaterThan(4.5)
  })

  it('侧栏完全不透明时主要由主题底色决定文字对比', () => {
    const result = computeWallpaperTint({
      average: { r: 10, g: 10, b: 10 },
      sidebarSurface: { r: 246, g: 246, b: 246 },
      sidebarOpacity: 1,
      isDarkTheme: false,
    })
    expect(relativeLuminance(result.text)).toBeLessThan(0.05)
    expect(contrastRatio(result.text, result.effectiveBackground)).toBeGreaterThan(7)
  })

  it('壁纸平均色会给侧栏底色带来轻微 tint', () => {
    const neutral = computeWallpaperTint({
      average: { r: 128, g: 128, b: 128 },
      sidebarSurface: { r: 246, g: 246, b: 246 },
      sidebarOpacity: 0.65,
      isDarkTheme: false,
    })
    const blue = computeWallpaperTint({
      average: { r: 20, g: 60, b: 220 },
      sidebarSurface: { r: 246, g: 246, b: 246 },
      sidebarOpacity: 0.65,
      isDarkTheme: false,
    })
    expect(blue.sidebarBackground.b).toBeGreaterThan(neutral.sidebarBackground.b)
    expect(blue.sidebarBackground.r).toBeLessThan(neutral.sidebarBackground.r)
    expect(mixRgb({ r: 0, g: 0, b: 0 }, { r: 255, g: 255, b: 255 }, 0.5)).toEqual({
      r: 128,
      g: 128,
      b: 128,
    })
  })
})
