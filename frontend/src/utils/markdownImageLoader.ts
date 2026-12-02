/**
 * 会话图片字节加载器（blob URL）
 *
 * 为什么需要：此前正文 Markdown 图片的地址里带 `?token=<JWT>`，浏览器 `<img>`
 * 带不上 Authorization 头，只能把登录凭证塞进 URL。这会让 JWT 出现在
 * 消息文本、浏览器历史、日志与截图里——泄漏一张图的地址等于泄漏登录态。
 *
 * 改为「运行时取字节 → blob URL」后：
 * - JWT 只走 Authorization 头，永不进 URL
 * - 刷新页面会重新取一次字节（blob 随生命周期），不会失效
 * - 代价：blob URL 只在本进程有效，不能复制地址分享（已与产品确认接受）
 *
 * ## 生命周期：绑会话，不绑组件
 *
 * 缓存的存活范围是**会话**，
 * 不是某个组件或某张卡片。
 *
 * 曾经的做法是 per-card 引用计数（卡片挂载 +1 / 卸载 -1，归零 revoke），
 * 它有个致命问题：卡片被 diff 移除时引用归零，blob 立即失效，而大图查看器
 * 还拿着同一个 URL —— 表现为「点开预览就报图片加载失败」。
 *
 * 现在的约定：
 * - 加载：同会话同路径只取一次字节，之后命中缓存
 * - 释放：**只在切换会话时**整会话回收（见 releaseSessionImageUrls）
 * - 卡片/查看器卸载：什么都不做
 *
 * 内存上限 = 当前会话出现过的图片总量（几十张 × 几百 KB，可接受）。
 */

import { apiService } from '@/services/ApiService'

/** 单张图片字节上限（与后端 attachments/raw-file 的 10MB 对齐，留一点余量） */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024

/** 一次下载的目标：由 markdownImages.resolveMarkdownImageTarget 产出 */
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
}

const entries = new Map<string, CacheEntry>()

function keyOf(target: ImageFetchTarget, retry = 0): string {
  const suffix = retry > 0 ? `#r${retry}` : ''
  return `${target.sessionId}|${target.fileKey}${suffix}`
}

/**
 * 取一张图片的 blob URL（带 in-flight 去重与缓存）。
 *
 * 不返回引用计数：释放粒度是会话，调用方无需配对 release。
 *
 * @throws 请求失败、返回非图片、或超过体积上限时抛出（调用方负责展示失败态）
 */
export async function loadImageObjectUrl(
  target: ImageFetchTarget,
  options: { retry?: number; signal?: AbortSignal } = {},
): Promise<string> {
  const key = keyOf(target, options.retry ?? 0)
  const existing = entries.get(key)

  if (existing?.url) return existing.url
  if (existing?.pending) return existing.pending

  const entry: CacheEntry = existing ?? {}
  if (!existing) entries.set(key, entry)

  const pending = fetchAsObjectUrl(target, options.signal)
    .then((url) => {
      // 请求期间被释放（会话已切走）：直接回收，不写入缓存
      if (entries.get(key) !== entry) {
        revokeQuietly(url)
        throw new Error('image load superseded')
      }
      entry.url = url
      entry.pending = undefined
      return url
    })
    .catch((error) => {
      // 失败不缓存，允许下次重试
      if (entries.get(key) === entry) entries.delete(key)
      throw error
    })

  entry.pending = pending
  return pending
}

/** 同步取已缓存的 URL（diff 后重新水合时避免闪烁） */
export function peekImageObjectUrl(target: ImageFetchTarget, retry = 0): string | undefined {
  return entries.get(keyOf(target, retry))?.url
}

/**
 * 释放整个会话的图片缓存。
 *
 * **调用时机：切换到别的会话时**（旧的会话图片缓存随之整体退役）。
 * 不要在组件卸载时调用——同一会话可能有多个 MarkdownContent 实例，
 * 整会话清空会把其它实例正在显示的图（含打开中的大图查看器）一起 revoke。
 */
export function releaseSessionImageUrls(sessionId: string): void {
  const prefix = `${sessionId}|`
  for (const [key, entry] of [...entries]) {
    if (!key.startsWith(prefix)) continue
    entries.delete(key)
    if (entry.url) revokeQuietly(entry.url)
  }
}

/** 清掉某个目标的缓存并重新取（单张图重试用） */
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
