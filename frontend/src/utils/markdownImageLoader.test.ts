import { describe, it, expect, beforeEach, vi } from 'vitest'

/**
 * 会话图片 blob 加载器
 *
 * 重点不是"能把字节变成 URL"，而是：
 * - 同一张图并发/多次渲染只请求一次（长会话里同一图片可能出现在多处）
 * - 生命周期绑**会话**：卡片卸载不释放，切会话才整批回收
 *   （per-card 引用计数会让打开中的大图查看器失效，已废弃）
 * - 后端返回 JSON 错误体时不能当成图片渲染
 */

const requestMock = vi.fn()
vi.mock('@/services/ApiService', () => ({
  apiService: {
    _request: (...args: unknown[]) => requestMock(...args),
  },
}))

import {
  loadImageObjectUrl,
  peekImageObjectUrl,
  releaseSessionImageUrls,
  invalidateImageObjectUrl,
  __resetImageObjectUrlCache,
  MAX_IMAGE_BYTES,
  type ImageFetchTarget,
} from './markdownImageLoader'

const TARGET: ImageFetchTarget = {
  // 相对路径：apiService 的 baseURL 已含 /api/v1，这里不能再带前缀
  url: '/sessions/s1/attachments/raw-file?path=images%2Fa.jpg',
  sessionId: 's1',
  fileKey: 'images/a.jpg',
}

function imageBlob(bytes = 1024, type = 'image/jpeg'): Blob {
  return new Blob([new Uint8Array(bytes)], { type })
}

describe('markdownImageLoader', () => {
  let createdUrls: string[]
  let revokedUrls: string[]
  let seq = 0

  beforeEach(() => {
    __resetImageObjectUrlCache()
    requestMock.mockReset()
    createdUrls = []
    revokedUrls = []
    seq = 0

    globalThis.URL.createObjectURL = vi.fn((_blob: Blob) => {
      const url = `blob:test-${++seq}`
      createdUrls.push(url)
      return url
    }) as unknown as typeof URL.createObjectURL

    globalThis.URL.revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url)
    }) as unknown as typeof URL.revokeObjectURL
  })

  it('正常取图，返回 blob URL 且只请求一次', async () => {
    requestMock.mockResolvedValue(imageBlob())

    const url = await loadImageObjectUrl(TARGET)

    expect(url).toMatch(/^blob:/)
    expect(requestMock).toHaveBeenCalledTimes(1)
    expect(requestMock.mock.calls[0][0]).toBe(TARGET.url)
    expect(requestMock.mock.calls[0][1]).toMatchObject({ responseType: 'blob' })
  })

  it('并发请求同一张图只发一次（in-flight 去重）', async () => {
    let resolveFetch: (v: Blob) => void = () => {}
    requestMock.mockReturnValue(
      new Promise<Blob>((resolve) => {
        resolveFetch = resolve
      }),
    )

    const p1 = loadImageObjectUrl(TARGET)
    const p2 = loadImageObjectUrl(TARGET)
    const p3 = loadImageObjectUrl(TARGET)

    resolveFetch(imageBlob())
    const urls = await Promise.all([p1, p2, p3])

    expect(requestMock).toHaveBeenCalledTimes(1)
    expect(new Set(urls).size).toBe(1)
  })

  it('已缓存时再次获取不再请求', async () => {
    requestMock.mockResolvedValue(imageBlob())

    const first = await loadImageObjectUrl(TARGET)
    const second = await loadImageObjectUrl(TARGET)

    expect(second).toBe(first)
    expect(requestMock).toHaveBeenCalledTimes(1)
  })

  it('peek 在未加载时返回 undefined，加载后同步返回', async () => {
    requestMock.mockResolvedValue(imageBlob())

    expect(peekImageObjectUrl(TARGET)).toBeUndefined()
    const url = await loadImageObjectUrl(TARGET)
    expect(peekImageObjectUrl(TARGET)).toBe(url)
  })

  it('后端返回 JSON 错误体（非图片）时抛错，不产生坏图', async () => {
    requestMock.mockResolvedValue(
      new Blob([JSON.stringify({ message: 'File not found' })], { type: 'application/json' }),
    )

    await expect(loadImageObjectUrl(TARGET)).rejects.toThrow(/不是图片/)
    expect(createdUrls).toEqual([])
  })

  it('超过体积上限时抛错', async () => {
    requestMock.mockResolvedValue(imageBlob(MAX_IMAGE_BYTES + 1))

    await expect(loadImageObjectUrl(TARGET)).rejects.toThrow(/图片过大/)
    expect(createdUrls).toEqual([])
  })

  it('非 Blob 响应抛错', async () => {
    requestMock.mockResolvedValue({ not: 'a blob' })

    await expect(loadImageObjectUrl(TARGET)).rejects.toThrow(/不是二进制/)
  })

  it('失败不写缓存，重试可以再次请求', async () => {
    requestMock.mockRejectedValueOnce(new Error('network down'))
    await expect(loadImageObjectUrl(TARGET)).rejects.toThrow('network down')

    requestMock.mockResolvedValueOnce(imageBlob())
    const url = await loadImageObjectUrl(TARGET)
    expect(url).toMatch(/^blob:/)
    expect(requestMock).toHaveBeenCalledTimes(2)
  })

  it('不同会话的同名路径不会串图', async () => {
    requestMock.mockResolvedValue(imageBlob())

    const a = await loadImageObjectUrl(TARGET)
    const b = await loadImageObjectUrl({ ...TARGET, sessionId: 's2' })

    expect(a).not.toBe(b)
    expect(requestMock).toHaveBeenCalledTimes(2)
  })

  it('切换会话时整批释放该会话的 blob', async () => {
    requestMock.mockResolvedValue(imageBlob())
    const a = await loadImageObjectUrl(TARGET)
    const b = await loadImageObjectUrl({ ...TARGET, fileKey: 'images/b.jpg' })
    const other = await loadImageObjectUrl({ ...TARGET, sessionId: 's2' })

    releaseSessionImageUrls('s1')

    expect(revokedUrls.sort()).toEqual([a, b].sort())
    expect(peekImageObjectUrl(TARGET)).toBeUndefined()
    // 其它会话不受影响
    expect(revokedUrls).not.toContain(other)
    expect(peekImageObjectUrl({ ...TARGET, sessionId: 's2' })).toBe(other)
  })

  it('释放会话后再次加载会重新请求（不残留失效 URL）', async () => {
    requestMock.mockResolvedValue(imageBlob())
    const first = await loadImageObjectUrl(TARGET)

    releaseSessionImageUrls('s1')
    expect(revokedUrls).toEqual([first])

    const second = await loadImageObjectUrl(TARGET)
    expect(second).not.toBe(first)
    expect(requestMock).toHaveBeenCalledTimes(2)
  })

  it('invalidate 后可重新取（单张重试路径）', async () => {
    requestMock.mockResolvedValue(imageBlob())
    const first = await loadImageObjectUrl(TARGET)

    invalidateImageObjectUrl(TARGET)
    expect(revokedUrls).toEqual([first])

    const second = await loadImageObjectUrl(TARGET)
    expect(second).not.toBe(first)
    expect(requestMock).toHaveBeenCalledTimes(2)
  })

  it('重试计数会作为独立缓存项存在', async () => {
    requestMock.mockResolvedValue(imageBlob())

    const a = await loadImageObjectUrl(TARGET, { retry: 0 })
    const b = await loadImageObjectUrl(TARGET, { retry: 1 })

    expect(a).not.toBe(b)
    expect(requestMock).toHaveBeenCalledTimes(2)
  })

  it('重复 load 同一张图不会重复创建 blob（会话级复用）', async () => {
    requestMock.mockResolvedValue(imageBlob())

    const a = await loadImageObjectUrl(TARGET)
    // 模拟多张卡片/查看器同时取同一张图：都拿到同一个 URL
    const b = await loadImageObjectUrl(TARGET)
    const c = await loadImageObjectUrl(TARGET)

    expect(new Set([a, b, c]).size).toBe(1)
    expect(createdUrls).toHaveLength(1)
  })
})
