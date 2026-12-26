// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { useBrowserWebviewStore } from '@/stores/browserWebview'
import WorkspaceHtmlPreview from './WorkspaceHtmlPreview.vue'

const mock = vi.hoisted(() => ({ ticket: vi.fn(), load: vi.fn(), open: vi.fn(), edit: vi.fn(), off: vi.fn() }))
vi.mock('@/services/ApiService', () => ({ apiService: { getWorkspaceHtmlPreviewUrl: mock.ticket } }))
vi.mock('@/utils/workspacePreview', () => ({ previewUrl: mock.open, previewFile: mock.edit }))
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }), createI18n: () => ({}) }))
vi.mock('@/locales', () => ({ t: (key: string) => key }))

let wrapper: VueWrapper
let link: (id: number, url: string) => void
beforeEach(() => {
    setActivePinia(createPinia())
    mock.ticket.mockReset().mockResolvedValue('guada-preview://app/private-ticket')
    mock.load.mockReset().mockResolvedValue(true)
    vi.stubGlobal('electronAPI', {
        loadWorkspaceHtmlPreview: mock.load,
        onWorkspaceHtmlLink: (handler: typeof link) => { link = handler; return mock.off },
    })
})
afterEach(() => {
    wrapper?.unmount()
    vi.useRealTimers()
    vi.clearAllMocks()
    vi.unstubAllGlobals()
})

function render() {
    const store = useBrowserWebviewStore()
    store.setCurrentSession('s1')
    store.addWebview({
        windowId: 'local', partition: 'guada-html-preview', title: 'index.html', url: 'site/index.html',
        preloadUrl: '', isVisible: false, metadata: { sessionId: 's1' },
        html: { entry: 'site/index.html', sessionId: 's1', path: 'site/index.html', suffix: '?q=1#part', revision: 0 },
    })
    store.setActive('local')
    const tab = store.activeWebview!.html!
    wrapper = mount(WorkspaceHtmlPreview, { props: { windowId: 'local', tab } })
    const view = wrapper.get('webview')
    Object.assign(view.element, { getWebContentsId: () => 42, setAudioMuted: vi.fn() })
    return { view, store, tab }
}

describe('HTML 浏览器标签', () => {
    it('初次挂载不写入票据，导航后刷新沿用入口授权，保留当前子页参数与片段', async () => {
        const { view, store, tab } = render()
        expect(view.attributes('partition')).toBe('guada-html-preview')
        expect(view.attributes('src')).toBe('about:blank')
        expect(view.attributes('preload')).toBeUndefined()
        expect(mock.ticket).not.toHaveBeenCalled()
        await view.trigger('dom-ready')
        await flushPromises()
        await view.trigger('dom-ready')
        expect(mock.ticket).toHaveBeenCalledWith('s1', 'site/index.html', 'desktop')
        expect(mock.load).toHaveBeenCalledTimes(1)
        expect(mock.load).toHaveBeenCalledWith(42, 'guada-preview://app/private-ticket', '/index.html?q=1#part')
        await view.trigger('did-navigate', { url: 'guada-preview://dir-test/sub/a%20b.htm?q=2#two' })
        expect(store.activeWebview).toMatchObject({ title: 'a b.htm', url: 'site/sub/a b.htm?q=2#two' })
        vi.useFakeTimers()
        tab.revision++
        tab.revision++
        await vi.advanceTimersByTimeAsync(201)
        expect(mock.load).toHaveBeenCalledTimes(2)
        expect(mock.load).toHaveBeenLastCalledWith(42, 'guada-preview://app/private-ticket', '/sub/a%20b.htm?q=2#two')
        expect(wrapper.get('webview').element).toBe(view.element)
    })

    it('仅当前会话的活跃 guest 可打开 http(s) 外链', async () => {
        const { view, store } = render()
        await view.trigger('dom-ready')
        const url = 'https://example.test/'
        link(0, url)
        link(42, 'file:///x/test.html')
        link(42, 'javascript:alert(1)')
        expect(mock.open).not.toHaveBeenCalled()
        link(42, url)
        store.setCurrentSession('s2')
        link(42, url)
        expect(mock.open).toHaveBeenCalledTimes(1)
        expect(mock.open).toHaveBeenCalledWith(url)
    })

    it('票据申请未返回就关掉标签时不再导航', async () => {
        let finish!: (url: string) => void
        mock.ticket.mockReturnValueOnce(new Promise<string>(resolve => { finish = resolve }))
        const { view } = render()
        await view.trigger('dom-ready')
        wrapper.unmount()
        finish('late')
        await flushPromises()
        expect(mock.load).not.toHaveBeenCalled()
        expect(mock.off).toHaveBeenCalledOnce()
    })

    it('加载失败可重试或编辑，不降级到普通浏览器', async () => {
        mock.load.mockResolvedValueOnce(false)
        const { view } = render()
        await view.trigger('dom-ready')
        await flushPromises()
        expect(wrapper.text()).toContain('chat.workspace.htmlOpenFailed')
        expect(wrapper.find('iframe').exists()).toBe(false)
        await wrapper.get('.html-error button:last-child').trigger('click')
        expect(mock.edit).toHaveBeenCalledWith('site/index.html', 's1')
        expect(mock.open).not.toHaveBeenCalled()
    })
})
