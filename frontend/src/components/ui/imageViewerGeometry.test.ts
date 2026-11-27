import { describe, expect, it } from 'vitest'
import {
  clamp,
  constrainImageOffset,
  fitImageScale,
  imageDisplayName,
  normalizeImageIndex,
  zoomImageAt,
} from './imageViewerGeometry'
import type { Point, Size } from './imageViewerGeometry'

describe('clamp', () => {
  it('保留区间内的值，将越界值限制到对应边界', () => {
    expect(clamp(12.5, -20, 20)).toBe(12.5)
    expect(clamp(-21, -20, 20)).toBe(-20)
    expect(clamp(21, -20, 20)).toBe(20)
    expect(clamp(7, 3, 3)).toBe(3)
  })
})

describe('fitImageScale', () => {
  const image: Size = { width: 1000, height: 500 }
  const viewport: Size = { width: 600, height: 400 }

  it('默认从视口宽高各扣 40，按较小的比例完整适应', () => {
    expect(fitImageScale(image, viewport, 0)).toBeCloseTo(0.56)
    expect(fitImageScale(image, viewport, 180)).toBeCloseTo(0.56)
    expect(fitImageScale({ width: 500, height: 1000 }, viewport, 0)).toBeCloseTo(0.36)
  })

  it.each([90, 270, -90, -270, 450])('旋转 %s 度后交换宽高再计算', (rotation) => {
    expect(fitImageScale(image, viewport, rotation)).toBeCloseTo(0.36)
  })

  it('小图保持原尺寸，不随宽大视口放大', () => {
    expect(fitImageScale({ width: 100, height: 80 }, viewport, 0)).toBe(1)
    expect(fitImageScale({ width: 100, height: 80 }, viewport, 90)).toBe(1)
  })

  it('支持自定义和零留白', () => {
    expect(fitImageScale(image, viewport, 0, 0)).toBeCloseTo(0.6)
    expect(fitImageScale(image, viewport, 0, 100)).toBeCloseTo(0.5)
  })

  it.each([
    { width: 0, height: 0 },
    { width: 20, height: 20 },
    { width: -1, height: -1 },
    { width: Number.NaN, height: Number.POSITIVE_INFINITY },
  ])('视口过小或尚未测量时仍返回有限正比例：%o', (size) => {
    const scale = fitImageScale(image, size, 0)
    expect(Number.isFinite(scale)).toBe(true)
    expect(scale).toBeGreaterThan(0)
    expect(scale).toBeLessThanOrEqual(1)
  })

  it('图片尺寸未加载时保持有效比例', () => {
    expect(fitImageScale({ width: 0, height: 0 }, viewport, 0)).toBe(1)
    expect(fitImageScale({ width: Number.NaN, height: 100 }, viewport, 0)).toBe(1)
  })
})

describe('constrainImageOffset', () => {
  const viewport: Size = { width: 600, height: 400 }

  it('两轴图像均不足时回到中心，不修改传入偏移', () => {
    const offset: Point = { x: 120, y: -90 }
    expect(constrainImageOffset(offset, { width: 200, height: 100 }, viewport, 1, 0))
      .toEqual({ x: 0, y: 0 })
    expect(offset).toEqual({ x: 120, y: -90 })
  })

  it('超出方向限制在尺寸差的一半，保留范围内的偏移', () => {
    const image: Size = { width: 1000, height: 800 }
    expect(constrainImageOffset({ x: 300, y: -500 }, image, viewport, 1, 0))
      .toEqual({ x: 200, y: -200 })
    expect(constrainImageOffset({ x: -300, y: 500 }, image, viewport, 1, 0))
      .toEqual({ x: -200, y: 200 })
    expect(constrainImageOffset({ x: -25, y: 50 }, image, viewport, 1, 0))
      .toEqual({ x: -25, y: 50 })
  })

  it('每轴独立计算，包含恰好等于视口尺寸的情况', () => {
    expect(constrainImageOffset({ x: 500, y: 100 }, { width: 1000, height: 300 }, viewport, 1, 0))
      .toEqual({ x: 200, y: 0 })
    expect(constrainImageOffset({ x: 10, y: -10 }, viewport, viewport, 1, 0))
      .toEqual({ x: 0, y: 0 })
  })

  it('使用缩放后的实际尺寸计算边界', () => {
    const image: Size = { width: 1000, height: 600 }
    expect(constrainImageOffset({ x: 300, y: -300 }, image, viewport, 0.5, 0))
      .toEqual({ x: 0, y: 0 })
    expect(constrainImageOffset({ x: 300, y: -300 }, image, viewport, 2, 0))
      .toEqual({ x: 300, y: -300 })
  })

  it.each([90, 270, -90, 450])('旋转 %s 度后的长边改为纵向边界', (rotation) => {
    expect(constrainImageOffset({ x: 300, y: -500 }, { width: 1000, height: 300 }, viewport, 1, rotation))
      .toEqual({ x: 0, y: -300 })
  })
})

describe('zoomImageAt', () => {
  it('以非中心锚点放大时补偿偏移', () => {
    expect(zoomImageAt({ x: 10, y: -20 }, { x: 110, y: 80 }, 1, 2))
      .toEqual({ x: -90, y: -120 })
  })

  it.each([[0.5, 3], [3, 0.75], [2, 2]])('比例 %s → %s 时锚点下的图像坐标不变', (oldScale, newScale) => {
    const offset: Point = { x: 23, y: -41 }
    const anchor: Point = { x: -137, y: 89 }
    const next = zoomImageAt(offset, anchor, oldScale, newScale)
    expect((anchor.x - next.x) / newScale).toBeCloseTo((anchor.x - offset.x) / oldScale)
    expect((anchor.y - next.y) / newScale).toBeCloseTo((anchor.y - offset.y) / oldScale)
    expect(offset).toEqual({ x: 23, y: -41 })
  })

  it('围绕视口中心缩放并反向缩回时恢复原偏移', () => {
    const offset: Point = { x: 40, y: -30 }
    const anchor: Point = { x: 0, y: 0 }
    const next = zoomImageAt(offset, anchor, 1, 2)
    expect(next).toEqual({ x: 80, y: -60 })
    expect(zoomImageAt(next, anchor, 2, 1)).toEqual(offset)
  })

  it.each([[0, 2], [1, 0], [-1, 2], [1, Number.NaN], [Number.POSITIVE_INFINITY, 1]])(
    '无效比例 %s → %s 不产生无效偏移', (oldScale, newScale) => {
      expect(zoomImageAt({ x: 10, y: 20 }, { x: 30, y: 40 }, oldScale, newScale))
        .toEqual({ x: 10, y: 20 })
    },
  )
})

describe('normalizeImageIndex', () => {
  it.each([
    [0, 4, 0], [3, 4, 3], [4, 4, 0], [9, 4, 1],
    [-1, 4, 3], [-9, 4, 3], [2.9, 4, 2], [-2.9, 4, 2],
    [-0.9, 4, 0], [-4, 4, 0], [20, 1, 0], [5, 3.9, 2],
    [3, 0, 0], [3, -4, 0], [3, 0.5, 0],
    [Number.NaN, 4, 0], [Number.POSITIVE_INFINITY, 4, 0],
    [Number.NEGATIVE_INFINITY, 4, 0], [2, Number.NaN, 0], [2, Number.POSITIVE_INFINITY, 0],
  ])('索引 %s、集合长度 %s 返回 %s', (index, length, expected) => {
    expect(normalizeImageIndex(index, length)).toBe(expected)
  })
})

describe('imageDisplayName', () => {
  it.each([
    ['https://cdn.example.com/images/photo.png?token=private#secret', 'photo.png'],
    ['https://alice:private@example.com/images/photo.jpg?auth=private', 'photo.jpg'],
    ['/images/%E9%A3%8E%E6%99%AF%20%E5%9B%BE.PNG?key=private', '风景 图.PNG'],
    ['images/a%20b.webp', 'a b.webp'],
    ['photo.jpeg', 'photo.jpeg'],
    ['//cdn.example.com/gallery/photo.avif#private', 'photo.avif'],
    ['file:///C:/Pictures/photo.gif', 'photo.gif'],
    ['https://example.com/token/private/photo.png', 'photo.png'],
  ])('只从 %s 提取末级名称', (url, expected) => {
    expect(imageDisplayName(url)).toBe(expected)
  })

  it.each([
    '', 'https://example.com', 'https://example.com/images/',
    'https://alice:private@example.com?filename=photo.png',
    'data:image/png;base64,cHJpdmF0ZQ==',
    'blob:https://example.com/private-id',
    'javascript:alert("private.png")',
    '/api/images?token=private&filename=photo.png',
    '/api/images/photo.png?token=private',
    '/API/photo.png', '/%61pi/photo.png',
    '/download?filename=photo.png&token=private',
    '/images/private-token', '/images/token-private.png',
    '/images/access_key-private.jpg', '/images/bearer-private.gif',
    '/images/photo.png%3Ftoken%3Dprivate',
    '/images/photo%23private.png', '/images/alice%40private.png',
    '/images/https%3A%2F%2Fprivate.png',
    '/images/folder%2Fprivate.png', '/images/folder%5Cprivate.png',
    '/images/private%252Fphoto.png', '/images/private%00photo.png',
    '/images/private%0Aphoto.png', '/images/private%E2%80%AEphoto.png',
    '/images/%E0%A4%A.png', '/images/private%ZZ.png',
    'https://[invalid]/photo.png',
  ])('地址或文件名含不明确或敏感内容时安全返回空：%s', (url) => {
    expect(imageDisplayName(url)).toBe('')
  })
})
