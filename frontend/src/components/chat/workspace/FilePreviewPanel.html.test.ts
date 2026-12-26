// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { useTabStore } from '@/stores/tab'
import { i18n } from '@/locales'
import { cancelModal, finishModal, modalStack, submitModal } from '@/components/ui/modalService'
import HtmlLinkMenu from '@/components/ui/HtmlLinkMenu.vue'
import type { UnifiedTab } from '@/composables/usePreviewTabCache'
import FilePreviewPanel from './FilePreviewPanel.vue'

const api = vi.hoisted(() => ({
    getWorkspaceFile: vi.fn(), saveWorkspaceFile: vi.fn(), getWorkspaceHtmlPreviewUrl: vi.fn(),
}))
const browser = vi.hoisted(() => ({ open: vi.fn(), opened: vi.fn(), saved: vi.fn() }))
const openLink = vi.hoisted(() => vi.fn())
vi.mock('@/services/ApiService', () => ({ apiService: api }))
vi.mock('@/utils/htmlBrowser', async importOriginal => ({
    ...await importOriginal<typeof import('@/utils/htmlBrowser')>(),
    openHtmlInBrowser: browser.open,
    notifyHtmlSaved: browser.saved,
}))
vi.mock('@/utils/workspacePreview', () => ({ openLink }))
vi.mock('@/stores/workspaceTree', () => ({ useWorkspaceTreeStore: () => ({
    expandedPaths: new Set(), loadingPaths: new Set(),
    treeData: [
        { name: 'a#1.HTM', path: 'site/a#1.HTM', isDirectory: false },
        { name: 'readme.md', path: 'readme.md', isDirectory: false },
        { name: 'docs.html', path: 'docs.html', isDirectory: true },
    ],
}) }))
vi.mock('@/components/ui/toastService', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/composables/useTheme', () => ({ useTheme: () => ({ isDark: { value: false } }) }))
vi.mock('./CodeMirrorEditor.vue', () => ({ default: {
    name: 'CodeMirrorEditor', props: ['modelValue', 'extension'], emits: ['save', 'update:modelValue'],
    template: '<div class="editor" />',
} }))

const t = i18n.global.t
const openLabel = t('chat.workspace.openHtmlInBrowser')
const button = `button[aria-label="${openLabel}"]`
const path = 'site/index.html'
let panel: VueWrapper

function tab(filePath: string, options: Partial<UnifiedTab> = {}): UnifiedTab {
    return {
        type: 'file', key: `file:${filePath}`, path: filePath, name: filePath.split('/').pop(),
        extension: filePath.slice(filePath.lastIndexOf('.')), ...options,
    }
}

async function mountPanel(file = tab(path)) {
    panel = mount(FilePreviewPanel, {
        attachTo: document.body,
        props: { tab: file, sessionId: 's1', workspacePath: '/work', contentVersion: 0, isActive: true },
        global: {
            plugins: [i18n],
            directives: { tooltip: (el: HTMLElement, binding) => el.setAttribute('data-tooltip', binding.value) },
        },
    })
    await flushPromises()
}

const editor = () => panel.getComponent({ name: 'CodeMirrorEditor' })
function edit(content = 'edited') { editor().vm.$emit('update:modelValue', content) }
function ctrlS(content = 'edited') { editor().vm.$emit('save', content) }

function pendingSave() {
    let done!: () => void
    api.saveWorkspaceFile.mockImplementationOnce(() => new Promise(resolve => {
        done = () => resolve({ success: true, path })
    }))
    return () => done()
}

beforeEach(() => {
    setActivePinia(createPinia())
    const storage = new Map([['filePreviewMode', 'rendered']])
    vi.stubGlobal('localStorage', {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
        clear: () => storage.clear(),
    })
    vi.clearAllMocks()
    api.getWorkspaceFile.mockImplementation(async (_session, filePath) => ({
        content: `disk:${filePath}`, extension: tab(filePath).extension, mimeType: 'text/plain',
    }))
    api.getWorkspaceHtmlPreviewUrl.mockResolvedValue('/preview/private-ticket/docs/readme.md')
    api.saveWorkspaceFile.mockResolvedValue({ success: true, path })
    // 区分用户手势内的同步预开与通过 beforeOpen 校验后的实际导航。
    browser.open.mockImplementation(async (file, session, suffix = '', beforeOpen?: () => Promise<boolean>) => {
        if (!beforeOpen || await beforeOpen()) browser.opened(file, session, suffix)
    })
})
afterEach(() => {
    panel?.unmount()
    for (const entry of [...modalStack]) finishModal(entry)
    localStorage.clear()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

describe('HTML 文件标签', () => {
    it.each([path, 'site/home.HTM'])('%s：只挂源码，不签票、不更改预览偏好，工具栏直接打开', async file => {
        await mountPanel(tab(file))
        expect(editor().props('modelValue')).toBe(`disk:${file}`)
        expect(panel.find('webview, iframe, .preview-mode-btn').exists()).toBe(false)
        expect(api.getWorkspaceHtmlPreviewUrl).not.toHaveBeenCalled()
        expect(panel.get(button).attributes('data-tooltip')).toBe(openLabel)
        panel.get(button).element.dispatchEvent(new MouseEvent('click'))
        expect(browser.open).toHaveBeenCalledWith(file, 's1')
        expect(api.saveWorkspaceFile).not.toHaveBeenCalled()
        await panel.get(`[data-tooltip="${t('chat.workspace.refreshPreview')}"]`).trigger('click')
        await flushPromises()
        expect(api.getWorkspaceFile).toHaveBeenCalledTimes(2)
        expect(localStorage.getItem('filePreviewMode')).toBe('rendered')
    })

    it('首次编辑固定临时 HTML 标签，正文打开另一个文件时保留原标签和草稿', async () => {
        const tabs = useTabStore()
        tabs.openFilePreview({ path, name: 'index.html', extension: '.html' })
        const pin = vi.spyOn(tabs, 'pinTab')
        await mountPanel(tabs.tabs[0]!)
        edit(`disk:${path}`)
        expect(pin).not.toHaveBeenCalled()
        edit('first edit')
        edit('latest draft')
        expect(pin).toHaveBeenCalledExactlyOnceWith(`file:${path}`)
        tabs.openFilePreview({ path: 'other.htm', name: 'other.htm', extension: '.htm' })
        await panel.setProps({ isActive: false })
        expect(tabs.tabs).toMatchObject([{ path, isPreview: false }, { path: 'other.htm', isPreview: true }])
        expect(editor().props('modelValue')).toBe('latest draft')
    })

    it('未保存先询问；取消不写文件，确认时同步预开，保存成功才导航', async () => {
        await mountPanel()
        edit()
        await panel.get(button).trigger('click')
        const dialog = modalStack[0]!
        expect(dialog.options.confirmText).toBe(t('chat.workspace.htmlSaveAndOpen'))
        expect(dialog.options.cancelText).toBe(t('common.cancel'))
        cancelModal(dialog)
        finishModal(dialog)
        expect(api.saveWorkspaceFile).not.toHaveBeenCalled()
        expect(browser.open).not.toHaveBeenCalled()

        const finish = pendingSave()
        await panel.get(button).trigger('click')
        const submitted = submitModal(modalStack[0]!)
        expect(browser.open).toHaveBeenCalledWith(path, 's1', '', expect.any(Function))
        expect(api.saveWorkspaceFile).toHaveBeenCalledWith('s1', path, 'edited')
        expect(browser.opened).not.toHaveBeenCalled()
        await submitted
        finish()
        await flushPromises()
        expect(browser.saved).toHaveBeenCalledWith('s1', path)
        expect(browser.opened).toHaveBeenCalledWith(path, 's1', '')
    })

    it('保存失败保留编辑，不打开；重新 Ctrl+S 成功只通知刷新', async () => {
        api.saveWorkspaceFile.mockResolvedValueOnce({ success: false })
        await mountPanel()
        edit()
        await panel.get(button).trigger('click')
        await submitModal(modalStack[0]!)
        await flushPromises()
        expect(browser.opened).not.toHaveBeenCalled()
        expect(browser.saved).not.toHaveBeenCalled()
        expect(panel.text()).toContain(t('chat.workspace.unsaved'))
        ctrlS()
        await flushPromises()
        expect(browser.saved).toHaveBeenCalledWith('s1', path)
        expect(browser.opened).not.toHaveBeenCalled()
        expect(panel.text()).not.toContain(t('chat.workspace.unsaved'))
    })

    it('询问时发生外部冲突：旧确认与 Ctrl+S 均不能自动覆盖', async () => {
        await mountPanel()
        edit()
        await panel.get(button).trigger('click')
        await panel.setProps({ contentVersion: 1 })
        await submitModal(modalStack[0]!)
        ctrlS()
        expect(panel.get(button).attributes('disabled')).toBeDefined()
        expect(editor().props('modelValue')).toBe('edited')
        expect(api.saveWorkspaceFile).not.toHaveBeenCalled()
        expect(browser.open).not.toHaveBeenCalled()
        await panel.get('.conflict-banner-btn.primary').trigger('click')
        expect(api.saveWorkspaceFile).toHaveBeenCalledTimes(1)
    })

    it('旧确认跨会话、路径切换后失效；工作区外没有 HTML 浏览器入口', async () => {
        await mountPanel()
        edit()
        await panel.get(button).trigger('click')
        await panel.setProps({ sessionId: 's2', tab: tab('other.html') })
        await flushPromises()
        await submitModal(modalStack[0]!)
        expect(editor().props('modelValue')).toBe('disk:other.html')
        expect(api.saveWorkspaceFile).not.toHaveBeenCalled()
        expect(browser.open).not.toHaveBeenCalled()
        await panel.setProps({ tab: tab('/outside.html', { outsideWorkspace: true }) })
        await flushPromises()
        expect(panel.find(button).exists()).toBe(false)
        expect(panel.find('.editor').exists()).toBe(false)
        expect(api.getWorkspaceFile).toHaveBeenCalledTimes(2)
    })

    it.each(['switch', 'type', 'conflict', 'own-sse'])('写入期间 %s：只有自身保存通知可以继续打开', async scenario => {
        await mountPanel()
        const finish = pendingSave()
        edit()
        await panel.get(button).trigger('click')
        await submitModal(modalStack[0]!)
        if (scenario === 'switch') await panel.setProps({ tab: tab('next.html') })
        else if (scenario === 'type') edit('newer')
        else {
            api.getWorkspaceFile.mockResolvedValueOnce({ content: scenario === 'own-sse' ? 'edited' : 'external' })
            await panel.setProps({ contentVersion: 1 })
        }
        finish()
        await flushPromises()
        expect(browser.opened).toHaveBeenCalledTimes(scenario === 'own-sse' ? 1 : 0)
        if (scenario === 'switch') expect(editor().props('modelValue')).toBe('disk:next.html')
        if (scenario === 'type') {
            expect(editor().props('modelValue')).toBe('newer')
            expect(panel.text()).toContain(t('chat.workspace.unsaved'))
        }
        if (scenario === 'conflict') expect(panel.find('.conflict-banner').exists()).toBe(true)
    })
})

describe('Markdown 文件中的链接', () => {
    it('只接收当前文档真实手势的消息，HTML 相对于 md 目录，菜单不含预览票据', async () => {
        const url = './pages/图%20表.html?t=1#view'
        api.getWorkspaceFile.mockResolvedValueOnce({ content: `[示例](${url})`, extension: '.md', mimeType: 'text/markdown' })
        await mountPanel(tab('docs/readme.md'))
        const frame = panel.get('iframe').element as HTMLIFrameElement
        const doc = new DOMParser().parseFromString(frame.srcdoc, 'text/html')
        const nonce = doc.querySelector('script[nonce]')?.getAttribute('nonce')
        expect(nonce).toBeTruthy()
        expect(doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content')).toContain(`'nonce-${nonce}'`)
        expect(doc.querySelector('script')?.textContent).toContain('!e.isTrusted')
        expect(doc.querySelector('a')?.getAttribute('href')).toBe(url)
        const post = (data: object, source = frame.contentWindow) => {
            window.dispatchEvent(new MessageEvent('message', { source, data: { type: 'md-preview-link', url, nonce, ...data } }))
        }
        const activation = { isActive: false }
        Object.defineProperty(navigator, 'userActivation', { value: activation, configurable: true })
        try {
            post({})
            activation.isActive = true
            post({ nonce: 'wrong' })
            post({}, window)
            expect(browser.open).not.toHaveBeenCalled()
            post({})
            expect(browser.open).toHaveBeenCalledWith('docs/pages/图 表.html', 's1', '?t=1#view')
            post({ type: 'md-preview-contextmenu', x: 10, y: 20 })
            await flushPromises()
            expect(panel.getComponent(HtmlLinkMenu).props('target')).toEqual({
                sessionId: 's1', x: 10, y: 20, path: 'docs/pages/图 表.html', suffix: '?t=1#view',
            })
            post({ type: 'md-preview-dismiss-menu' })
            post({ url: 'https://example.org/page.html' })
            await vi.dynamicImportSettled()
            expect(openLink).toHaveBeenCalledWith('https://example.org/page.html')
            expect(panel.findComponent(HtmlLinkMenu).exists()).toBe(false)
            await panel.setProps({ isActive: false })
            post({})
            expect(browser.open).toHaveBeenCalledTimes(1)
        } finally {
            Reflect.deleteProperty(navigator, 'userActivation')
        }
    })
})

it('文件树单击/双击仍打开文件标签，只有 HTML 文件行增加浏览器右键项', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    const openFile = vi.spyOn(useTabStore(), 'openFileInActiveTab').mockReturnValue(true)
    await mountPanel(tab(path, { treeVisible: true }))
    const row = panel.get('[data-row-key="site/a#1.HTM"]')
    await row.trigger('click')
    await row.trigger('dblclick')
    expect(openFile).toHaveBeenNthCalledWith(1, expect.objectContaining({ path: 'site/a#1.HTM' }), {})
    expect(openFile).toHaveBeenNthCalledWith(2, expect.objectContaining({ path: 'site/a#1.HTM' }), { persistent: true })
    expect(browser.open).not.toHaveBeenCalled()
    const item = () => [...document.body.querySelectorAll('span')].find(el => el.textContent === openLabel)
    await row.trigger('contextmenu')
    item()!.click()
    expect(browser.open).toHaveBeenCalledWith('site/a#1.HTM', 's1')
    for (const file of ['docs.html', 'readme.md']) {
        await panel.get(`[data-row-key="${file}"]`).trigger('contextmenu')
        expect(item()).toBeUndefined()
    }
})
