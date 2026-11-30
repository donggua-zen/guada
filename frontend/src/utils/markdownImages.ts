/**
 * Markdown 正文图片：地址解析 + 卡片标记。
 *
 * 背景：模型输出的图片常写成相对路径（`./outputs/a.png`、`images/b.png`），
 * 浏览器会按「页面文档基址」解析，落到程序运行目录而不是会话工作目录。
 * 这里把地址统一换算成「会话工作区取图端点」，由后端按该会话的工作目录解析并做越界检查。
 *
 * 之所以不预先读字节再转 blob：本仓库已有带 Range/ETag/鉴权的取图端点，
 * 直接复用可以让大图按块加载，也不必把 base64 常驻内存。
 */

import { apiService } from '@/services/ApiService'
import { baseNameOf, fileUrlToPath, isAbsoluteLocalPath, toSessionAttachmentStoragePath } from '@/utils/localPath'
import { toResourceUrl } from '@/utils/url'

/** 视作「小图」的原始尺寸上限：不放大、不套宽卡片说明条 */
export const IMAGE_SMALL_MAX_WIDTH = 240
export const IMAGE_SMALL_MAX_HEIGHT = 160

/** 单图卡片的最大显示宽度（正文宽度的 50% 由 CSS 兜底，这里是像素上限） */
const IMAGE_MAX_DISPLAY_WIDTH = 600
/** 单图卡片的最大显示高度（超出则按比例收窄容器，长图不撑满一屏） */
const IMAGE_MAX_DISPLAY_HEIGHT = 340

export interface MarkdownImageResolution {
  /** 可直接放进 `<img src>` 的地址；被拒绝时为空串 */
  url: string
  /** 落盘文件名，作为卡片角标（也是无障碍文案的兜底） */
  fileName: string
  /** 被拒绝的原因（渲染成占位提示） */
  rejectedReason?: string
}

/**
 * 图片应如何被加载。
 *
 * - `blob`  ：自家端点，运行时取字节转 blob URL（JWT 走请求头，不进 URL）
 * - `direct`：外部图（http/https/data/blob），浏览器直连——第三方图床无 CORS，
 *             不能盲目 fetch，否则一张都显示不出来
 * - `blocked`：路径越界/协议非法，渲染占位说明
 */
export type MarkdownImageTarget =
  | { kind: 'blob'; url: string; sessionId: string; fileKey: string }
  | { kind: 'direct'; url: string }
  | { kind: 'blocked'; reason: string }

export interface MarkdownImagePlan {
  target: MarkdownImageTarget
  /** 落盘文件名，作为卡片角标（也是无障碍文案的兜底） */
  fileName: string
  /** 已知的原始像素尺寸（用于加载前预留空间，避免跳版） */
  width?: number
  height?: number
}

/** 词法归一：拒绝上跳越出工作目录的引用（跨平台，不依赖后端返回 403 再报错） */
export function normalizeWorkspaceRelativePath(raw: string): string | null {
  const segments: string[] = []
  for (const segment of raw.replace(/\\/g, '/').split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      if (!segments.length) return null
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  return segments.join('/')
}

/** 外部地址（http/https/data/blob）不参与工作区解析 */
function isExternalImageSource(src: string): boolean {
  return /^(https?:\/\/|data:|blob:)/i.test(src)
}

/**
 * Markdown 图片地址 → 会话工作区取图 URL。
 *
 * @param src Markdown 里的原始地址
 * @param sessionId 该消息所属会话（**不是**当前激活会话，避免切换会话时串图）
 */
export function resolveMarkdownImage(src: string, sessionId: string): MarkdownImageResolution {
  const raw = src.trim()
  const fileNameOf = (value: string) => baseNameOf(value) || value

  if (!raw) {
    return { url: '', fileName: '图片', rejectedReason: '图片地址为空' }
  }

  if (isExternalImageSource(raw)) {
    return { url: raw, fileName: fileNameOf(raw), }
  }

  // 非 http/https 的协议头（vscode:、mailto: 等）不是图片，保持原样不外泄到工作区接口
  const scheme = raw.match(/^([A-Za-z][A-Za-z0-9+.-]*):/)
  const isDriveLetter = Boolean(scheme && scheme[1]!.length === 1)
  if (scheme && !isDriveLetter && !/^file:/i.test(raw)) {
    return { url: '', fileName: fileNameOf(raw), rejectedReason: `不支持的图片协议：${scheme[1]}:` }
  }

  // 会话附件自包含引用（sessions/<id>/images/...）走鉴权取图端点
  if (raw.startsWith('sessions/')) {
    return { url: toResourceUrl(raw), fileName: fileNameOf(raw) }
  }

  // file:// 与「本机绝对路径」都交给后端：工作区内的绝对路径能被正确服务，
  // 工作区外的会被路径牢笼拒绝（前端不做猜测，避免把路径拼坏）。
  const localAbsolute = fileUrlToPath(raw) ?? (isAbsoluteLocalPath(raw) ? raw.replace(/\\/g, '/') : null)
  if (localAbsolute) {
    const attachment = toSessionAttachmentStoragePath(localAbsolute, sessionId)
    if (attachment) return { url: toResourceUrl(attachment), fileName: fileNameOf(localAbsolute) }
    return { url: apiService.getWorkspaceRawFileUrl(sessionId, localAbsolute), fileName: fileNameOf(localAbsolute) }
  }

  // 工作区相对引用：先做词法归一，上跳越界直接拒绝（不必等后端 403）
  const relative = normalizeWorkspaceRelativePath(raw)
  if (!relative) {
    return { url: '', fileName: fileNameOf(raw), rejectedReason: '图片路径越出工作目录' }
  }
  return { url: apiService.getWorkspaceRawFileUrl(sessionId, relative), fileName: fileNameOf(relative) }
}

/**
 * 解析图片地址 → 加载计划（含加载方式、文件名、可选尺寸）。
 *
 * 与 {@link resolveMarkdownImage} 的差别：这里**不产出带 token 的成品 URL**，
 * 而是说明"该用哪种方式加载"。自家端点走 `blob`（取字节时用 Authorization 头），
 * 外部图保持 `direct`，这样登录凭证不会出现在消息文本里。
 *
 * @param src Markdown 里的原始地址
 * @param sessionId 该消息所属会话（不是当前激活会话）
 * @param meta 可选的已知尺寸（来自 FileRef / 插件 imageRefs），用于加载前预留空间
 */
export function resolveMarkdownImageTarget(
  src: string,
  sessionId: string,
  meta?: { width?: number; height?: number },
): MarkdownImagePlan {
  const raw = src.trim()
  const fileNameOf = (value: string) => baseNameOf(value) || value
  const size = {
    ...(Number.isFinite(meta?.width) && (meta?.width ?? 0) > 0 ? { width: meta!.width } : {}),
    ...(Number.isFinite(meta?.height) && (meta?.height ?? 0) > 0 ? { height: meta!.height } : {}),
  }

  if (!raw) {
    return { target: { kind: 'blocked', reason: '图片地址为空' }, fileName: '图片' }
  }

  // 外部地址直连：第三方图床没有 CORS，fetch 会整片失败
  if (isExternalImageSource(raw)) {
    return { target: { kind: 'direct', url: raw }, fileName: fileNameOf(raw), ...size }
  }

  const scheme = raw.match(/^([A-Za-z][A-Za-z0-9+.-]*):/)
  const isDriveLetter = Boolean(scheme && scheme[1]!.length === 1)
  if (scheme && !isDriveLetter && !/^file:/i.test(raw)) {
    return {
      target: { kind: 'blocked', reason: `不支持的图片协议：${scheme[1]}:` },
      fileName: fileNameOf(raw),
    }
  }

  // sessions/<id>/... 自包含引用：直接拼附件端点（不带 token）
  if (raw.startsWith('sessions/')) {
    const match = raw.match(/^sessions\/([^/]+)\/(.+)$/)
    if (!match) {
      return { target: { kind: 'blocked', reason: '会话图片引用格式不正确' }, fileName: fileNameOf(raw) }
    }
    const [, ownerId, rel] = match
    return {
      target: {
        kind: 'blob',
        // 注意：不带 `/api/v1` 前缀——这份 URL 交给 apiService._request，
        // axios 实例的 baseURL 已经含 `/api/v1`，重复拼接会得到 /api/v1/api/v1/... 而 404。
        url: `/sessions/${encodeURIComponent(ownerId)}/attachments/raw-file?path=${encodeURIComponent(rel)}`,
        sessionId: ownerId,
        fileKey: rel,
      },
      fileName: fileNameOf(rel),
      ...size,
    }
  }

  // file:// 与绝对路径：会话目录内的走附件端点，其余交给工作区端点
  const localAbsolute = fileUrlToPath(raw) ?? (isAbsoluteLocalPath(raw) ? raw.replace(/\\/g, '/') : null)
  if (localAbsolute) {
    const attachment = toSessionAttachmentStoragePath(localAbsolute, sessionId)
    if (attachment) {
      const plan = resolveMarkdownImageTarget(attachment, sessionId, meta)
      return { ...plan, fileName: fileNameOf(localAbsolute) }
    }
    return {
      target: {
        kind: 'blob',
        // 同上：交给 apiService 时不要再带 /api/v1
        url: `/sessions/${encodeURIComponent(sessionId)}/workspace/raw-file?path=${encodeURIComponent(localAbsolute)}`,
        sessionId,
        fileKey: `workspace:${localAbsolute}`,
      },
      fileName: fileNameOf(localAbsolute),
      ...size,
    }
  }

  const relative = normalizeWorkspaceRelativePath(raw)
  if (!relative) {
    return { target: { kind: 'blocked', reason: '图片路径越出工作目录' }, fileName: fileNameOf(raw) }
  }
  return {
    target: {
      kind: 'blob',
      // 同上：交给 apiService 时不要再带 /api/v1
      url: `/sessions/${encodeURIComponent(sessionId)}/workspace/raw-file?path=${encodeURIComponent(relative)}`,
      sessionId,
      fileKey: `workspace:${relative}`,
    },
    fileName: fileNameOf(relative),
    ...size,
  }
}

/** 重试计数追加到查询串（`raw-file` 忽略未知参数，值变化即触发浏览器重新请求） */
export function withRetryParam(url: string, retry: number): string {
  if (!retry) return url
  const separator = url.includes('?') ? '&' : '?'
  return `${url}${separator}_mdRetry=${retry}`
}

/** HTML 属性转义：alt/title/src 都来自模型输出，必须逐项转义 */
export function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

export interface MarkdownImageRenderInput {
  src: string
  alt: string
  title?: string
  sessionId: string
  /** 该图片的重试次数（0 表示首次） */
  retry: number
  /** 已知原始尺寸（用于加载前预留空间，避免跳版） */
  width?: number
  height?: number
  /**
   * 地址解析器覆盖：默认按会话工作目录解析（生产路径）。
   * 临时预览页用它注入演示图片，从而与正式实现共用同一套卡片/分组/交互代码。
   * 返回旧形态（MarkdownImageResolution）时走「直连 src」路径，保持预览页兼容。
   */
  resolveImage?: (src: string) => MarkdownImageResolution
}

/** 被拦截/不可用图片的占位图标（内联 SVG，不依赖外部资源与图标库） */
const BLOCKED_IMAGE_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m4 17 4.5-4.5 3 3 2.5-2.5L20 18"/><path d="M3 3l18 18"/></svg>`

/**
 * 单张图片的卡片标记。行为由 MarkdownContent 的事件委托承担：
 * - 点击卡片 → 预览（同组内左右切换）
 * - 点击重试 → 丢弃缓存重新取字节
 * 尺寸（原尺寸 / 单图半宽 / 长图收窄）由图片 load 事件后的 DOM 同步补上。
 *
 * 两种渲染路径：
 * - `resolveImage` 覆盖（预览页）：直接写 `src`，行为与改造前一致
 * - 默认（生产）：自家端点**不写 src**，只留 `data-md-image-blob="pending"`，
 *   由 MarkdownContent 水合时取字节转 blob URL 再赋值。这样登录 token 不会
 *   进入消息文本/浏览器缓存；外部图仍直连（第三方图床无 CORS）。
 */
export function renderMarkdownImageCard(input: MarkdownImageRenderInput): string {
  const plan = resolvePlan(input)
  const label = input.alt.trim() || plan.fileName
  const blockedTarget = plan.target.kind === 'blocked' ? plan.target : null
  const blocked = blockedTarget !== null
  const state = blocked ? 'blocked' : 'loading'
  const titleAttr = input.title ? ` title="${escapeHtmlAttribute(input.title)}"` : ''
  const reason = blockedTarget?.reason ?? ''
  const labelAttr = escapeHtmlAttribute(label)

  // 已知尺寸时先按比例占位，避免图片加载完成后撑开导致整段跳动。
  // 用 CSS 变量而不是 attr()：attr() 的数值类型支持在浏览器间不稳定。
  const ratioAttrs = plan.width && plan.height
    ? ` data-md-image-ratio="true" style="--md-image-ratio:${plan.width} / ${plan.height}"`
    : ''

  // 被拦截的卡片不可点击、不可聚焦：它不是「可预览的图片」，只是说明为什么没有图
  const interactiveAttrs = blocked
    ? `role="img" aria-label="图片不可用：${escapeHtmlAttribute(reason)}"`
    : `tabindex="0" role="button" aria-label="查看图片：${labelAttr}" title="${labelAttr}"`

  const imgTag = blocked ? '' : renderImageTag(plan, labelAttr, titleAttr)

  return `<span class="markdown-image-card" data-md-image-src="${escapeHtmlAttribute(input.src)}" data-md-image-state="${state}"${ratioAttrs} ${interactiveAttrs}>
  <span class="markdown-image-card__body">
    ${blocked ? `<span class="markdown-image-card__blocked">${BLOCKED_IMAGE_ICON}<span class="markdown-image-card__blocked-title">图片不可用</span><span class="markdown-image-card__blocked-reason">${escapeHtmlAttribute(reason)}</span></span>` : ''}
    ${imgTag}
    ${blocked ? '' : `<span class="markdown-image-card__placeholder">
      <span class="markdown-image-card__spinner" aria-hidden="true"></span>
      <span class="markdown-image-card__message">正在加载图片…</span>
      <button type="button" class="markdown-image-card__retry" data-md-image-retry>重试</button>
    </span>`}
    <span class="markdown-image-card__expand" aria-hidden="true">↗</span>
  </span>
  <span class="markdown-image-card__caption"><span>${labelAttr}</span><span class="markdown-image-card__file">${escapeHtmlAttribute(plan.fileName)}</span></span>
</span>`
}

/** 统一入口：既支持「预览页注入旧形态」，也支持新 target 计划 */
function resolvePlan(input: MarkdownImageRenderInput): MarkdownImagePlan {
  if (!input.resolveImage) return resolveMarkdownImageTarget(input.src, input.sessionId, input)

  const legacy = input.resolveImage(input.src)
  if (!legacy.url) {
    return { target: { kind: 'blocked', reason: legacy.rejectedReason ?? '图片不可用' }, fileName: legacy.fileName }
  }
  return {
    target: { kind: 'direct', url: withRetryParam(legacy.url, input.retry) },
    fileName: legacy.fileName,
    ...(input.width ? { width: input.width } : {}),
    ...(input.height ? { height: input.height } : {}),
  }
}

function renderImageTag(plan: MarkdownImagePlan, labelAttr: string, titleAttr: string): string {
  if (plan.target.kind === 'direct') {
    return `<img src="${escapeHtmlAttribute(plan.target.url)}" alt="${labelAttr}"${titleAttr} loading="lazy" decoding="async" />`
  }
  if (plan.target.kind === 'blob') {
    // 关键：不写 src。水合时才取字节并赋 blob URL，
    // 这样 token 不会出现在 HTML/消息文本里。
    return `<img data-md-image-blob="pending" data-md-image-url="${escapeHtmlAttribute(plan.target.url)}" data-md-image-session="${escapeHtmlAttribute(plan.target.sessionId)}" data-md-image-key="${escapeHtmlAttribute(plan.target.fileKey)}" alt="${labelAttr}"${titleAttr} decoding="async" />`
  }
  return ''
}

/** 画廊卡片宽度：按缩略图高度反推比例，宽图占得宽、竖图占得窄，避免整行空出一大片 */
const GALLERY_HEIGHT = 176
const GALLERY_MIN_WIDTH = 140
const GALLERY_MAX_WIDTH = 360

/**
 * 卡片在图片 load 后按原始尺寸决定显示宽度：
 * - 单图：`--md-image-width`（小图不放大、长图收窄容器）
 * - 画廊：`--md-gallery-width`（按缩略图高度反推，图片不变形且不浪费横向空间）
 */
export function applyImageNaturalSize(card: HTMLElement, naturalWidth: number, naturalHeight: number): void {
  const ratio = naturalWidth / Math.max(1, naturalHeight)
  const width = Math.min(naturalWidth, IMAGE_MAX_DISPLAY_WIDTH, IMAGE_MAX_DISPLAY_HEIGHT * ratio)
  card.style.setProperty('--md-image-width', `${Math.round(width)}px`)

  const galleryWidth = Math.min(GALLERY_MAX_WIDTH, Math.max(GALLERY_MIN_WIDTH, GALLERY_HEIGHT * ratio))
  card.style.setProperty('--md-gallery-width', `${Math.round(galleryWidth)}px`)

  card.dataset.mdImageSmall = String(naturalWidth <= IMAGE_SMALL_MAX_WIDTH && naturalHeight <= IMAGE_SMALL_MAX_HEIGHT)
}
