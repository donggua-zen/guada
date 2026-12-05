/**
 * URL 工具函数
 *
 * 页面与 API/资源恒为同源：
 * - Web：前端由 nginx 或后端同源 serve；
 * - 桌面：页面 `guada-app://app/`，主进程协议把 `/api`、`/uploads`、`/static`、
 *   `/agents` 代理到 127.0.0.1:<动态端口> 并注入会话 Cookie。
 *
 * 因此资源地址一律用相对路径：不拼后端 origin，也不把任何令牌塞进 URL。
 */

/**
 * 修正前端资源 URL。
 *
 * 相对路径在 Web 与桌面协议下都能按页面源解析，无需再区分环境；
 * 绝对 URL（http/https/data/blob）原样返回。
 */
export function fixFrontendAssetUrl(url: string): string {
  return url
}

/**
 * 修正静态资源 URL。
 *
 * `/static/...` 由页面同源解析（桌面由主进程代理到后端），保持相对路径即可。
 */
export function fixStaticUrl(url: string): string {
  return url
}

/**
 * 会话附件（refType='session'，随会话数据目录存储、不经 /uploads 静态挂载）
 * 走鉴权取图端点：`/api/v1/sessions/<id>/attachments/raw-file?path=..`。
 * 浏览器自动携带 HttpOnly 会话 Cookie，URL 里没有令牌。
 * url 自包含（内嵌 sessionId），此处无需调用方传会话上下文。
 */
function buildSessionAttachmentUrl(storagePath: string): string | null {
  const match = storagePath.match(/^sessions\/([^/]+)\/(.+)$/)
  if (!match) return null
  const [, id, rel] = match
  return (
    `/api/v1/sessions/${encodeURIComponent(id)}/attachments/raw-file` +
    `?path=${encodeURIComponent(rel)}`
  )
}

export function toResourceUrl(storagePath?: string | null): string {
  if (!storagePath) return ''
  if (/^(https?:\/\/|data:|blob:)/i.test(storagePath)) return storagePath

  // 会话附件自包含引用 → 鉴权取图端点（Cookie 通道）
  const sessionUrl = buildSessionAttachmentUrl(storagePath)
  if (sessionUrl) return sessionUrl

  return storagePath.startsWith('/') ? storagePath : `/${storagePath}`
}

/**
 * WebSocket 连接用的后端源。
 *
 * - 打包桌面（页面协议 `guada-app:`）：后端端口是动态的，页面源不可用作 WS 目标，
 *   从主进程同步 IPC 取端口，连 `ws://127.0.0.1:<port>`（主进程负责注入 Cookie
 *   并改写 Origin）。
 * - 其它形态（Web 同源、桌面开发走 Vite 代理、USE_STATIC_FRONTEND 同源静态）：
 *   直接用页面源；开发时 Vite 的 `/api` WS 代理与页面同源，Cookie 天然携带。
 */
export function backendWsOrigin(): string {
  if (typeof window === 'undefined') return 'ws://localhost'
  const secure = window.location.protocol === 'https:'
  if (window.location.protocol === 'guada-app:') {
    try {
      const port = window.electronAPI?.getBackendStatusSync?.().port
      if (port) return `ws://127.0.0.1:${port}`
    } catch {
      /* 主进程尚未就绪：退回页面源（会失败并走重连，不静默降级到空端口） */
    }
  }
  return `${secure ? 'wss:' : 'ws:'}//${window.location.host}`
}

/** 后端 WS 绝对地址：`<backendWsOrigin>/api/v1<path>` */
export function backendWsUrl(path: string): string {
  const normalized = path.startsWith('/') ? path : `/${path}`
  return `${backendWsOrigin()}/api/v1${normalized}`
}
