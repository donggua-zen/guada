/**
 * 会话图片字节加载器（blob URL）
 *
 * 为什么需要：此前正文 Markdown 图片的地址里带 `?token=<JWT>`，浏览器 `<img>`
 * 带不上 Authorization 头，只能把登录凭证塞进 URL。这会让 JWT 出现在
 * 消息文本、浏览器历史、日志与截图里——泄漏一张图的地址等于泄漏登录态。
 *
 * 改为「运行时取字节 → blob URL」后：
 * - JWT 只走 Authorization 头，永不进 URL
 * - 刷新页面会重新取一次字节（blob 随组件生命周期），不会失效
 * - 代价：blob URL 只在本进程有效，不能复制地址分享（已与产品确认接受）
 *
 * 设计参照 deepseek-harness 的 HistoricalImageCache：
 * - `pending` Map 做 in-flight 去重（同一张图并发只发一次请求）
 * - `refs` 引用计数（多卡片/查看器共享同一 URL，归零才 revoke）
 * - 作用域释放时统一回收，避免泄漏
 */

import { apiService } from '@/services/ApiService'

/** 单张图片字节上限（与后端 attachments/raw-file 的 10MB 对齐，留一点余量） */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024

/** 一次下载的目标：由 markdownImages.resolveMarkdownImage 产出 */
export interface ImageFetchTarget {
  /** 取字节的接口地址（不含 token，鉴权走请求头） */
  url: string
  /** 缓存键组成部分：会话 + 路径，避免不同会话同路径串图 */
  sessionId: string
  /** 归一化后的文件标识（用于缓存键与诊断） */
  fileKey: string
}

interface CacheEntry {
  /** 已就绪的 blob URL */
  url?: string
  /** 进行中的请求（去重） */
  pending?: Promise<string>
  /** 引用计数：每张卡片 +1，卸载 -1，归零后 revoke */
  refs: number
}

const entries = new Map<string, CacheEntry>()

function keyOf(target: ImageFetchTarget, retry = 0): string {
  const suffix = retry > 0 ? `#r${retry}` : ''
  return `${target.sessionId}|${target.fileKey}${suffix}`
}

/** 会话级作用域键：切换会话/卸载时批量释放 */
function scopeOf(target: ImageFetchTarget): string {
  return target.sessionId
}

/**
 * 取一张图片的 blob URL（带 in-flight 去重与缓存）。
 *
 * @throws 请求失败、返回非图片、或超过体积上限时抛出（调用方负责展示失败态）
 */
export async function loadImageObjectUrl(
  target: ImageFetchTarget,
  options: { retry?: number; signal?: AbortSignal } = {},
): Promise<string> {
  const key = keyOf(target, options.retry ?? 0)
  const existing = entries.get(key)

  // 命中缓存/在途请求也要计入引用：约定「每次 load 都必须配对一次 release」，
  // 否则多张卡片共享同一 URL 时，先卸载的那张会把计数减到 0 而提前 revoke。
  if (existing) {
    existing.refs += 1
    if (existing.url) return existing.url
    if (existing.pending) return existing.pending
  }

  const entry: CacheEntry = existing ?? { refs: 1 }
  if (!existing) entries.set(key, entry)

  const pending = fetchAsObjectUrl(target, options.signal)
    .then((url) => {
      // 请求期间被释放/重置：直接回收，不写入缓存
      const current = entries.get(key)
      if (current !== entry) {
        revokeQuietly(url)
        throw new Error('image load superseded')
      }
      entry.url = url
      entry.pending = undefined
      return url
    })
    .catch((error) => {
      const current = entries.get(key)
      if (current === entry) {
        // 失败不缓存，允许下次重试
        entries.delete(key)
      }
      throw error
    })

  entry.pending = pending
  return pending
}

/** 同步取已缓存的 URL（用于 diff 后重新水合，避免闪烁） */
export function peekImageObjectUrl(target: ImageFetchTarget, retry = 0): string | undefined {
  return entries.get(keyOf(target, retry))?.url
}

/**
 * 释放一次引用。归零时 revoke blob URL。
 *
 * 注意：查看器打开期间会额外持有引用（见 GdImageViewer 调用方），
 * 所以卡片卸载不一定意味着 URL 立刻失效。
 */
export function releaseImageObjectUrl(target: ImageFetchTarget, retry = 0): void {
  const key = keyOf(target, retry)
  const entry = entries.get(key)
  if (!entry) return

  entry.refs -= 1
  if (entry.refs > 0) return

  entries.delete(key)
  if (entry.url) revokeQuietly(entry.url)
}

/** 释放整个会话的图片缓存（切换会话 / 组件卸载时调用） */
export function releaseSessionImageUrls(sessionId: string): void {
  const prefix = `${sessionId}|`
  for (const [key, entry] of [...entries]) {
    if (!key.startsWith(prefix)) continue
    entries.delete(key)
    if (entry.url) revokeQuietly(entry.url)
  }
}

/** 清掉某个目标的缓存并重新取（重试用） */
export function invalidateImageObjectUrl(target: ImageFetchTarget): void {
  const prefix = `${target.sessionId}|${target.fileKey}`
  for (const [key, entry] of [...entries]) {
    if (key !== prefix && !key.startsWith(`${prefix}#r`)) continue
    entries.delete(key)
    if (entry.url) revokeQuietly(entry.url)
  }
}

/** 仅供测试：清空全部缓存 */
export function __resetImageObjectUrlCache(): void {
  for (const entry of entries.values()) {
    if (entry.url) revokeQuietly(entry.url)
  }
  entries.clear()
}

// ── 内部实现 ──

async function fetchAsObjectUrl(
  target: ImageFetchTarget,
  signal?: AbortSignal,
): Promise<string> {
  // responseType:'blob'：axios 原生支持，响应拦截器的 parseJsonBody 对非字符串原样返回
  const blob = await apiService._request<Blob>(target.url, {
    responseType: 'blob',
    signal,
  })

  if (!(blob instanceof Blob)) {
    throw new Error('图片加载失败：响应不是二进制')
  }

  // 关键：raw-file 在越界/不存在时返回 **JSON 错误体**，
  // responseType:'blob' 会把它当成成功响应（type=application/json），
  // 不校验就会渲染成一张坏图。
  if (!blob.type.startsWith('image/')) {
    throw new Error(`图片加载失败：返回了 ${blob.type || '未知类型'}，不是图片`)
  }

  if (blob.size > MAX_IMAGE_BYTES) {
    throw new Error(
      `图片过大：${(blob.size / 1024 / 1024).toFixed(1)}MB，上限 ${MAX_IMAGE_BYTES / 1024 / 1024}MB`,
    )
  }

  if (typeof URL.createObjectURL !== 'function') {
    // 非浏览器环境（测试/SSR）：退化为 data URL
    return await blobToDataUrl(blob)
  }
  return URL.createObjectURL(blob)
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(new Error('图片加载失败：无法读取字节'))
    reader.readAsDataURL(blob)
  })
}

function revokeQuietly(url: string): void {
  if (!url.startsWith('blob:')) return
  try {
    URL.revokeObjectURL?.(url)
  } catch {
    /* 环境不支持或已释放：忽略 */
  }
}

export { scopeOf as __scopeOfForTest }
