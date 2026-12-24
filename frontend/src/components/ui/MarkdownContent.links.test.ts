// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import FilePreviewPanel from '@/components/chat/workspace/FilePreviewPanel.vue'
import { createPinia, setActivePinia } from 'pinia'
import { i18n } from '@/locales'
import { getPreviewKind } from '@/composables/useHighlight'
import { useTabStore } from '@/stores/tab'
import MarkdownContent from './MarkdownContent.vue'

const layout = vi.hoisted(() => ({ workspaceVisible: false }))
const openExternal = vi.hoisted(() => vi.fn())
vi.mock('@/composables/useTheme', () => ({ useTheme: () => ({ isDark: { value: false } }) }))
vi.mock('@/components/chat/workspace/WorkspaceTreePanel.vue', () => ({ default: {} }))
vi.mock('@/components/chat/workspace/CodeMirrorEditor.vue', () => ({ default: {} }))
vi.mock('@/stores/layout', () => ({ useLayoutStore: () => layout }))
vi.mock('@/stores/session', () => ({ useSessionStore: () => ({ activeSessionId: 's1' }) }))
vi.mock('@/stores/workspaceTree', () => ({ useWorkspaceTreeStore: () => ({}) }))
vi.mock('@/utils/browserUtils', () => ({ openInExternalBrowser: openExternal }))

const video = '雨夜肖像_绘制过程.mp4'
const message = `[打开《雨夜肖像》绘制过程（MP4）](./${video})`

beforeEach(() => {
  setActivePinia(createPinia())
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() })
  layout.workspaceVisible = false
  openExternal.mockClear()
})
afterEach(() => {
  vi.unstubAllGlobals()
})

async function click(content: string, renderMode: 'component' | 'html', sessionId = 's1') {
  const wrapper = mount(MarkdownContent, {
    attachTo: document.body,
    props: { content, renderMode, sessionId },
    global: { plugins: [i18n] },
  })
  try {
    const e = new Event('click', { bubbles: true, cancelable: true })
    const anchor = wrapper.get('a').element
    const target = anchor.querySelector('strong') ?? anchor
    target.dispatchEvent(e)
    await vi.dynamicImportSettled()
    return e.defaultPrevented
  } finally {
    wrapper.unmount()
  }
}

describe.each(['Web', 'Electron'])('裸 URL 中文边界（%s）', platform => {
  it.each([true, false])('默认组件渲染：streaming=%s 时正文不进入链接', streaming => {
    if (platform === 'Electron') vi.stubGlobal('electronAPI', {})
    const url = 'http://127.0.0.1:8905/'
    const content = `挑选平台已经重启（${url}），正在使用新数据。`
    const wrapper = mount(MarkdownContent, {
      props: { content, sessionId: 's1', streaming },
      global: { plugins: [i18n] },
    })
    try {
      const anchor = wrapper.get('a')
      expect(anchor.text()).toBe(url)
      expect(anchor.attributes(platform === 'Electron' ? 'data-url' : 'href')).toBe(url)
      expect(wrapper.text()).toBe(content)
    } finally {
      wrapper.unmount()
    }
  })
})

describe.each(['component', 'html'] as const)('聊天文件链接（%s）', mode => {
  it.each(['Electron', 'Web'])('%s：点击中文 MP4 打开工作区视频预览，不走外链', async platform => {
    if (platform === 'Electron') vi.stubGlobal('electronAPI', {})
    const prevented = await click(message, mode)
    expect(openExternal).not.toHaveBeenCalled()
    expect(prevented).toBe(true)
    expect(layout.workspaceVisible).toBe(true)
    const tabs = useTabStore()
    expect(tabs.activeTabKey).toBe(`file:${video}`)
    expect(tabs.tabs[0]).toMatchObject({ name: video, path: video, isPreview: true, outsideWorkspace: false })
    expect(getPreviewKind(tabs.tabs[0]!.extension!)).toBe('video')
  })

  it('预览面板挂载播放器，视频源指向消息所属工作区', async () => {
    await click(message, mode)
    const panel = mount(FilePreviewPanel, {
      props: { sessionId: 's1', tab: useTabStore().tabs[0]!, isActive: true, contentVersion: 0, workspacePath: null },
      global: { plugins: [i18n], directives: { tooltip: () => {} }, stubs: { WorkspaceTreePanel: true, ContextMenu: true } },
    })
    try {
      await flushPromises()
      const player = panel.get('video[controls]').element as HTMLVideoElement
      const src = new URL(player.src, document.baseURI)
      expect(src.pathname).toMatch(/\/sessions\/s1\/workspace\/raw-file$/)
      expect(src.searchParams.get('path')).toBe(video)
    } finally {
      panel.unmount()
    }
  })

  it('不将旧消息中的文件开到另一会话', async () => {
    expect(await click(message, mode, 'old-session')).toBe(true)
    expect(layout.workspaceVisible).toBe(false)
    expect(useTabStore().tabs).toHaveLength(0)
  })

  it('辅助对话中的相对文件链接打开当前主会话工作区预览', async () => {
    const tabs = useTabStore()
    tabs.openSideChatTab('side-1', 's1')
    expect(await click(message, mode, 'side-1')).toBe(true)
    expect(layout.workspaceVisible).toBe(true)
    expect(tabs.activeTabKey).toBe(`file:${video}`)
    expect(tabs.tabs.find(tab => tab.key === `file:${video}`)).toMatchObject({
      name: video,
      path: video,
      isPreview: true,
      outsideWorkspace: false,
    })
  })

  it('其它主会话的辅助对话标签链接仍被拒绝', async () => {
    const tabs = useTabStore()
    tabs.openSideChatTab('side-1', 'other')
    expect(await click(message, mode, 'side-1')).toBe(true)
    expect(layout.workspaceVisible).toBe(false)
    expect(tabs.tabs.some(tab => tab.type === 'file')).toBe(false)
  })

  it('子代理标签中的相对文件链接打开当前主会话工作区预览', async () => {
    const tabs = useTabStore()
    tabs.tabs.push({ type: 'subagent', key: 'subagent:sub-1', name: '子代理' })
    expect(await click(message, mode, 'sub-1')).toBe(true)
    expect(layout.workspaceVisible).toBe(true)
    expect(tabs.activeTabKey).toBe(`file:${video}`)
  })

  it('读取子节点点击，解码后按文件树路径复用标签', async () => {
    const tabs = useTabStore()
    const path = '视频/测试 #1.mp4'
    tabs.openFilePreview({ path, name: '测试 #1.mp4', extension: '.mp4' })
    await click(`[**视频**](${encodeURI('视频/子目录/../测试 ')}%231.mp4?v=2#t=5)`, mode)
    expect(layout.workspaceVisible).toBe(true)
    expect(tabs.tabs).toHaveLength(1)
    expect(tabs.activeTabKey).toBe(`file:${path}`)
  })

  it('Web 非会话文档和普通网页链接保留默认行为', async () => {
    expect(await click(message, mode, '')).toBe(false)
    expect(await click('[视频](https://example.org/movie.mp4)', mode)).toBe(false)
    expect(layout.workspaceVisible).toBe(false)
  })
})
