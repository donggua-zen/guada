import { h, nextTick } from 'vue'
import { t } from '@/locales'
import { openModal } from '@/components/ui/modalService'
import { useBrowserWebviewStore, type WebviewState } from '@/stores/browserWebview'
import {
  baseNameOf, isAbsoluteLocalPath, localPathFromHref, normalizeWorkspaceRelativePath,
  toWorkspaceRelative, workspacePathFromHref,
} from './localPath'

export interface HtmlLink { path: string; suffix: string }
export type HtmlTab = NonNullable<WebviewState['html']>
const htmlFile = /\.html?$/i
const parent = (file: string) => file.slice(0, file.lastIndexOf('/') + 1)

/** 只识别工作区文件链接。先拆 ? 和 # 再解码，文件名里的 %23 不能变成锚点。 */
export function resolveHtmlLink(href: string, relativeToFile = ''): HtmlLink | null {
  const raw = href.trim()
  if (!raw || raw.startsWith('//') || /^[?#]/.test(raw)) return null
  const absolute = localPathFromHref(raw)
  if (!absolute && (/^[a-z][\w+.-]*:/i.test(raw) || /^[/\\]/.test(raw))) return null
  const dir = parent(relativeToFile.replace(/\\/g, '/'))
  const path = absolute ?? workspacePathFromHref(dir.split('/').map(encodeURIComponent).join('/') + raw)
  return path && htmlFile.test(path) ? { path, suffix: raw.match(/[?#].*$/s)?.[0] ?? '' } : null
}

/** 文档 URL 从不含真实会话或票据。把已提交的导航还原成编辑器和文件监听使用的工作区路径。 */
export function htmlPageFromUrl(entry: string, url: string): HtmlLink | null {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'guada-preview:' || !parsed.host.startsWith('dir-')) return null
    const parts = parsed.pathname.slice(1).split('/').map(decodeURIComponent)
    if (parts.some(p => !p || p.startsWith('.') || /[\\/:\0]/.test(p))) return null
    return { path: parent(entry) + parts.join('/'), suffix: parsed.search + parsed.hash }
  } catch { return null }
}

export function htmlPageAddress(tab: HtmlTab): string {
  const root = parent(tab.entry)
  if (!tab.path.startsWith(root)) throw new Error('Invalid HTML page')
  return '/' + tab.path.slice(root.length).split('/').map(encodeURIComponent).join('/') + tab.suffix
}

let nextHtmlId = 0

/** HTML 标签参加正常侧栏、导航和视口管理，不登记成可被 AI 复用的浏览器窗口。 */
export async function openDesktopHtmlTab(sessionId: string, target: HtmlLink, popupEntry?: string): Promise<void> {
  const [{ useLayoutStore }, { useTabStore }] = await Promise.all([import('@/stores/layout'), import('@/stores/tab')])
  const browser = useBrowserWebviewStore()
  const tabs = useTabStore()
  if (browser.currentSessionId !== sessionId) return
  const layout = useLayoutStore()
  layout.workspaceVisible = true
  await nextTick()
  if (browser.currentSessionId !== sessionId) return

  // 显式新窗口链接遵循 _blank，其余重复点击显示当前文件已有的页面，保留交互状态。
  const existing = !popupEntry && browser.sessionWebviews.find(w => w.html?.path === target.path)
  let windowId: string
  if (existing && existing.html) {
    windowId = existing.windowId
    if (existing.html.suffix !== target.suffix) {
      existing.html.suffix = target.suffix
      existing.html.revision++
    }
  } else {
    windowId = `html_${++nextHtmlId}`
    browser.addWebview({
      windowId, title: baseNameOf(target.path), url: target.path + target.suffix,
      partition: 'guada-html-preview', preloadUrl: '', isVisible: false,
      metadata: { sessionId, openedBy: 'user' },
      html: { sessionId, entry: popupEntry ?? target.path, ...target, revision: 0 },
    })
    browser.setWebviewAdaptive(windowId, true)
    // BrowserWebviewLayer 将本会话窗口投影为 browser:* 标签。
    await nextTick()
  }
  if (browser.currentSessionId === sessionId && browser.webviews.has(windowId)) tabs.selectTab(`browser:${windowId}`)
}

/** 保存成功和文件监视器都可能通知同一次写入，具体刷新由各 guest 合并。 */
export function notifyHtmlSaved(sessionId: string, path: string): void {
  if (!window.electronAPI?.loadWorkspaceHtmlPreview || !htmlFile.test(path)) return
  const normalized = path.replace(/\\/g, '/')
  for (const { html } of useBrowserWebviewStore().allWebviews) {
    if (html?.sessionId === sessionId && html.path === normalized) html.revision++
  }
}

/** 点击当下先占用一个空白中转标签，异步保存/取票后 replace，不让不可信页面接触 opener。 */
function reserveWebPage(): Window | null {
  const page = window.open('about:blank', '_blank')
  if (page) {
    page.opener = null
    page.document.title = t('chat.workspace.htmlOpening')
    page.document.body.textContent = page.document.title
  }
  return page
}

/** 聊天链接、文件树菜单和编辑器工具栏的唯一浏览器入口；普通文件入口始终保留源码语义。 */
export async function openHtmlInBrowser(
  path: string, sourceSessionId = '', suffix = '', beforeOpen?: () => Promise<boolean>,
): Promise<void> {
  if (!htmlFile.test(path) || (suffix && !/^[?#]/.test(suffix))) return
  const desktop = !!window.electronAPI
  let page: Window | null = null
  let sessionId = ''
  let fallbackUrl = ''
  try {
    if (!desktop) page = reserveWebPage()
    const [{ useSessionStore }, { isPreviewSourceAllowed, previewExternalFile }] = await Promise.all([
      import('@/stores/session'), import('./workspacePreview'),
    ])
    const sessions = useSessionStore()
    sessionId = sessions.activeSessionId ?? ''
    const current = () => !!sessionId && sessions.activeSessionId === sessionId && isPreviewSourceAllowed(sourceSessionId, sessionId)
    if (!current()) return
    if (isAbsoluteLocalPath(path)) {
      const { useWorkspaceTreeStore } = await import('@/stores/workspaceTree')
      const root = await useWorkspaceTreeStore().ensureWorkspacePath(sessionId)
      if (!current()) return
      const relative = root && toWorkspaceRelative(path, root)
      if (!relative) return await previewExternalFile(path)
      path = relative
    }
    const file = normalizeWorkspaceRelativePath(path)
    if (!file || !current()) return
    if (beforeOpen && !(await beforeOpen())) return
    if (!current()) return
    if (desktop) {
      if (!window.electronAPI?.loadWorkspaceHtmlPreview) throw new Error('HTML guest unavailable')
      return await openDesktopHtmlTab(sessionId, { path: file, suffix })
    }
    const { apiService } = await import('@/services/ApiService')
    const url = await apiService.getWorkspaceHtmlPreviewUrl(sessionId, file, 'web')
    if (!current()) return
    const target = new URL(url + suffix, window.location.origin)
    if (target.origin !== window.location.origin) throw new Error('Unexpected preview origin')
    if (page) {
      if (!page.closed && page.location.href === 'about:blank') page.location.replace(target.href)
      page = null
      return
    }
    fallbackUrl = target.href
  } catch {
    // 不传播含票据的网络错误或地址；回到编辑器让用户检查文件。
  } finally {
    page?.close()
  }
  const result = await openModal({
    title: t(fallbackUrl ? 'chat.workspace.htmlPopupBlocked' : 'chat.workspace.htmlOpenFailed'),
    content: fallbackUrl
      ? h('a', { href: fallbackUrl, target: '_blank', rel: 'noopener noreferrer', class: 'underline' }, t('chat.workspace.openHtmlInBrowser'))
      : baseNameOf(path),
    showCancel: true,
    confirmText: t('chat.workspace.editHtml'),
  })
  if (result.action === 'confirm' && sessionId) {
    const { previewFile } = await import('./workspacePreview')
    await previewFile(path, sessionId)
  }
}
