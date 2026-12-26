// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { isVNode } from 'vue'
import { useBrowserWebviewStore } from '@/stores/browserWebview'
import { useTabStore } from '@/stores/tab'
import { htmlPageAddress, htmlPageFromUrl, notifyHtmlSaved, openHtmlInBrowser, resolveHtmlLink } from './htmlBrowser'

const mocks = vi.hoisted(() => ({
  session: { activeSessionId: 's1' }, layout: { workspaceVisible: false },
  ticket: vi.fn(), modal: vi.fn(), external: vi.fn(), edit: vi.fn(),
}))
vi.mock('@/stores/session', () => ({ useSessionStore: () => mocks.session }))
vi.mock('@/stores/layout', () => ({ useLayoutStore: () => mocks.layout }))
vi.mock('@/stores/workspaceTree', () => ({ useWorkspaceTreeStore: () => ({ ensureWorkspacePath: async () => 'D:/ws' }) }))
vi.mock('@/services/ApiService', () => ({ apiService: { getWorkspaceHtmlPreviewUrl: mocks.ticket } }))
vi.mock('@/components/ui/modalService', () => ({ openModal: mocks.modal }))
vi.mock('./workspacePreview', () => ({
  isPreviewSourceAllowed: (source: string, sid: string) => !source || source === sid || source === 'child',
  previewExternalFile: mocks.external, previewFile: mocks.edit,
}))

beforeEach(() => {
  setActivePinia(createPinia())
  mocks.session.activeSessionId = 's1'
  mocks.layout.workspaceVisible = false
  mocks.ticket.mockResolvedValue('/api/v1/sessions/s1/workspace/html-preview/test/dir/a%20%231.html')
  mocks.modal.mockResolvedValue({ action: 'cancel' })
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

describe('HTML file targets', () => {
  it('保留查询和片段，按 Markdown 所在目录定位，兼容绝对路径与编码过的 #', () => {
    expect(resolveHtmlLink('./dir/a%20%231.HTML?mode=1#top')).toEqual({ path: 'dir/a #1.HTML', suffix: '?mode=1#top' })
    expect(resolveHtmlLink('../p.htm#part', '文档 #1/src/README.md')).toEqual({ path: '文档 #1/p.htm', suffix: '#part' })
    expect(resolveHtmlLink('file:///D:/ws/a.html#x')?.path).toMatch(/D:\/ws\/a\.html$/)
    expect(resolveHtmlLink('D:\\ws\\a.html')?.path).toBe('D:/ws/a.html')
  })
  it.each(['https://a/b.html', '//example.org/a.html', '#p.html', 'b.md', 'a.html.png', 'javascript:foo.html', '../outside.html'])('不截获 %s', raw => {
    expect(resolveHtmlLink(raw)).toBeNull()
  })
  it('从导航落点还原源码路径，内部地址不泄漏到文件地址栏', () => {
    const entry = 'dir/index.html'
    const page = htmlPageFromUrl(entry, 'guada-preview://dir-test/sub/a%20%23.htm?a=1#here')!
    expect(page).toEqual({ path: 'dir/sub/a #.htm', suffix: '?a=1#here' })
    expect(htmlPageAddress({ sessionId: 's1', entry, ...page, revision: 0 })).toBe('/sub/a%20%23.htm?a=1#here')
    expect(htmlPageFromUrl(entry, 'guada-preview://dir-test/a%2Fb')).toBeNull()
    expect(htmlPageFromUrl(entry, 'https://example.org/index.html')).toBeNull()
  })
})

describe('HTML 浏览器入口', () => {
  it('桌面同会话同页复用浏览器标签，修改文件只刷新匹配的页面', async () => {
    vi.stubGlobal('electronAPI', { loadWorkspaceHtmlPreview: vi.fn() })
    const browser = useBrowserWebviewStore()
    browser.setCurrentSession('s1')
    await openHtmlInBrowser('./dir/a.html', 'child', '?x=1#here')
    await openHtmlInBrowser('dir/a.html', 's1', '?x=1#here')
    expect(mocks.layout.workspaceVisible).toBe(true)
    expect(browser.sessionWebviews).toHaveLength(1)
    const page = browser.sessionWebviews[0]!
    expect(useTabStore().activeTabKey).toBe(`browser:${page.windowId}`)
    expect(page).toMatchObject({ partition: 'guada-html-preview', preloadUrl: '', url: 'dir/a.html?x=1#here' })
    notifyHtmlSaved('s2', 'dir/a.html')
    notifyHtmlSaved('s1', 'dir/b.html')
    expect(page.html?.revision).toBe(0)
    notifyHtmlSaved('s1', 'dir\\a.html')
    expect(page.html?.revision).toBe(1)
    await openHtmlInBrowser('dir/a.html', 's1', '#two')
    expect(page.html?.suffix).toBe('#two')
    expect(browser.sessionWebviews).toHaveLength(1)
    mocks.session.activeSessionId = 's2'
    browser.setCurrentSession('s2')
    await openHtmlInBrowser('dir/a.html', 's1')
    expect(browser.sessionWebviews).toHaveLength(0)
    await openHtmlInBrowser('dir/a.html', 's2')
    expect(browser.allWebviews).toHaveLength(2)
  })
  it('Web 同步预开无 opener 的标签，待保存后才签发地址，不改动源页面', async () => {
    const page = blank()
    const before = vi.fn(async () => true)
    const opening = openHtmlInBrowser('dir/a #1.html', 's1', '?a=1#part', before)
    expect(page.opener).toBeNull()
    expect(mocks.ticket).not.toHaveBeenCalled()
    await opening
    expect(before).toHaveBeenCalledBefore(mocks.ticket)
    expect(mocks.ticket).toHaveBeenCalledWith('s1', 'dir/a #1.html', 'web')
    expect(page.location.replace).toHaveBeenCalledWith(`${location.origin}/api/v1/sessions/s1/workspace/html-preview/test/dir/a%20%231.html?a=1#part`)
    expect(page.close).not.toHaveBeenCalled()
  })
  it('保存失败或会话已切换时关闭待用页，不请求票据', async () => {
    const page = blank()
    await openHtmlInBrowser('dir/a.html', 's1', '', async () => false)
    await openHtmlInBrowser('dir/a.html', 's1', '', async () => { mocks.session.activeSessionId = 's2'; return true })
    expect(page.close).toHaveBeenCalledTimes(2)
    expect(mocks.ticket).not.toHaveBeenCalled()
  })
  it('弹窗被拦截时提供可直接点击的链接和编辑入口', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null)
    mocks.modal.mockResolvedValueOnce({ action: 'confirm' })
    await openHtmlInBrowser('dir/a #1.html', 's1')
    const { content } = mocks.modal.mock.calls[0]![0]
    expect(isVNode(content)).toBe(true)
    expect(content.props).toMatchObject({ target: '_blank', rel: 'noopener noreferrer' })
    expect(mocks.edit).toHaveBeenCalledWith('dir/a #1.html', 's1')
  })
})

function blank() {
  const page = { opener: window, document: { body: {}, title: '' }, location: { href: 'about:blank', replace: vi.fn() }, close: vi.fn() }
  vi.spyOn(window, 'open').mockReturnValue(page as unknown as Window)
  return page
}
