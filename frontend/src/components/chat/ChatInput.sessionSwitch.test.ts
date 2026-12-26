// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { h, nextTick } from 'vue'
import { i18n } from '@/locales'
import type { UploadResponse } from '@/types/service'
import ChatInput from './ChatInput.vue'

// 保留真实 ChatInput 和 Tiptap 键盘事件，不加载弹层、文件预览或整个图标库。
const stub = vi.hoisted(() => ({ default: { render: () => null } }))
vi.mock('./chat-input/VoiceInputButton.vue', () => stub)
vi.mock('./chat-input/AttachmentPopover.vue', () => stub)
vi.mock('./chat-input/SandboxModePopover.vue', () => stub)
vi.mock('./chat-input/MaxTokensPopover.vue', () => stub)
vi.mock('./chat-input/CommandPicker.vue', () => stub)
vi.mock('../ui/GdDialog.vue', () => stub)
vi.mock('../ui/FileItem.vue', () => stub)
vi.mock('./chat-input/ModelSelectorPanel.vue', () => ({
  default: { name: 'ModelSelectorPanel', props: ['visible'], render: () => null },
}))
vi.mock('@vicons/fluent', () => Object.fromEntries([
  'Send24Filled', 'Stop24Filled', 'BookSearch24Regular', 'Cloud24Regular', 'ClipboardTask24Regular',
  'ShieldLock24Regular', 'ShieldError16Regular', 'Add16Filled', 'Lightbulb24Regular', 'Dismiss16Regular',
].map(name => [name, { name, render: () => h('svg') }])))
vi.mock('@/services/ApiService', () => ({ apiService: { onSessionEvent: () => () => {} } }))
vi.mock('@/stores/capabilities', () => ({
  useCapabilitiesStore: () => ({ ensureLoaded: vi.fn(), normalize: () => 'workspace-write' }),
}))
vi.mock('@/composables/useSpeechCatalog', () => ({ useSpeechCatalog: () => ({ ensureLoaded: vi.fn() }) }))
vi.mock('@/composables/useModelCatalog', () => ({
  useModelCatalog: () => ({
    models: { value: [{ id: 'm1', modelName: 'deepseek-v4.1-flash', thinkingEfforts: ['high'] }] },
    providers: { value: [] },
    ensureLoaded: async () => {},
  }),
}))

const config = { modelId: 'm1', thinkingEffort: 'high' }
const onSend = vi.fn()
let wrapper: VueWrapper

async function render(value = '') {
  onSend.mockClear()
  wrapper = mount(ChatInput, {
    props: { sessionId: 'A', config, value, onSend },
    attachTo: document.body,
    global: { plugins: [i18n], directives: { tooltip: () => {} } },
  })
  await nextTick()
}

afterEach(() => {
  wrapper?.unmount()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('ChatInput 会话切换', () => {
  it('同配置切换不测量或固定模型按钮宽度，空输入不切换成发送动画', async () => {
    await render()
    const model = wrapper.get<HTMLButtonElement>('.model-selector-btn').element
    const clone = vi.spyOn(model, 'cloneNode')
    const send = wrapper.get('.send-btn')
    const arrow = send.get('svg').element
    await wrapper.setProps({ sessionId: 'B', config: { ...config }, syncLocked: true })
    expect(clone).not.toHaveBeenCalled()
    expect(model.style.width).toBe('')
    expect(model.textContent).toContain('deepseek-v4.1-flash')
    expect(send.get('svg').element).toBe(arrow)
    expect(send.classes()).toEqual(['send-btn'])
    expect(send.attributes('aria-busy')).toBeUndefined()
    await wrapper.setProps({ syncLocked: false })
    expect(send.attributes('disabled')).toBeDefined()
  })

  it('有草稿时同步锁仍阻止点击和 Enter，解锁后可发送，等确认时才转圈', async () => {
    await render('draft')
    const send = wrapper.get<HTMLButtonElement>('.send-btn')
    const editor = wrapper.get('.ProseMirror')
    expect(send.element.disabled).toBe(false)
    await wrapper.setProps({ sessionId: 'B', syncLocked: true })
    expect(send.element.disabled).toBe(true)
    expect(send.find('.animate-spin').exists()).toBe(false)
    send.element.click()
    await editor.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(onSend).not.toHaveBeenCalled()
    await wrapper.setProps({ syncLocked: false })
    expect(send.element.disabled).toBe(false)
    await editor.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(onSend).toHaveBeenCalledOnce()
    await wrapper.setProps({ sendPending: true })
    expect(send.attributes('aria-busy')).toBe('true')
    expect(send.find('.animate-spin').exists()).toBe(true)
    expect(send.element.disabled).toBe(true)
  })

  it('仅有附件时，同步期间不能上传，实际上传时保留转圈', async () => {
    await render()
    let done!: (value: UploadResponse) => void
    const upload = vi.fn(() => new Promise<UploadResponse>(resolve => { done = resolve }))
    const file = new File(['x'], 'note.txt')
    await wrapper.setProps({ files: [{ id: 1, file, fileType: 'file', name: file.name }], uploader: { upload }, syncLocked: true })
    const send = wrapper.get<HTMLButtonElement>('.send-btn')
    await wrapper.get('.ProseMirror').trigger('keydown', { key: 'Enter' })
    expect(upload).not.toHaveBeenCalled()
    await wrapper.setProps({ syncLocked: false })
    await send.trigger('click')
    expect(upload).toHaveBeenCalledOnce()
    expect(send.find('.animate-spin').exists()).toBe(true)
    done({ mediaType: 'text/plain', name: file.name, bytes: 1, url: 'uploads/note.txt' })
    await flushPromises()
    expect(onSend).toHaveBeenCalledOnce()
    expect(send.find('.animate-spin').exists()).toBe(false)
  })

  it('展开途中切会话，旧动画和定时器不能再写入宽度或打开面板', async () => {
    await render()
    vi.useFakeTimers()
    const model = wrapper.get<HTMLButtonElement>('.model-selector-btn')
    const panel = wrapper.getComponent({ name: 'ModelSelectorPanel' })
    vi.spyOn(model.element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 189.422, 28))
    await model.trigger('click')
    expect(model.element.style.width).toBe('190px')
    await wrapper.setProps({ sessionId: 'B' })
    expect(model.element.style.width).toBe('')
    await vi.advanceTimersByTimeAsync(250)
    expect(model.element.style.width).toBe('')
    expect(panel.props('visible')).toBe(false)
    await model.trigger('click')
    await vi.advanceTimersByTimeAsync(250)
    expect(panel.props('visible')).toBe(true)
    await wrapper.setProps({ sessionId: 'C' })
    expect(panel.props('visible')).toBe(false)
    expect(model.element.style.width).toBe('')
  })
})
