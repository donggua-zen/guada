// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import CustomTitlebar from './CustomTitlebar.vue'
import BackendWaitingOverlay from './BackendWaitingOverlay.vue'
import { backendError } from '@/composables/useBackendStatus'

const platform = vi.hoisted(() => ({ windows: true }))
vi.mock('@/composables/useWindowsTitlebar', () => ({
  get isWindowsTitlebar() { return platform.windows },
}))
vi.mock('@/composables/useFullscreen', () => ({ useFullscreen: () => ({ isFullscreen: false }) }))
vi.mock('@/composables/useWindowControlsTheme', () => ({ useWindowControlsTheme: vi.fn() }))
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
vi.mock('@/utils/url', () => ({ fixFrontendAssetUrl: (url: string) => url }))
// 独立标题栏默认不显示插件入口，避免其间接加载真实 API 和 i18n 实例。
vi.mock('./plugins/TitlebarPluginIcons.vue', () => ({ default: {} }))
vi.mock('./TitlebarLeftPanel.vue', () => ({
  default: { props: ['compact'], template: '<div data-left :data-compact="compact" />' },
}))

let wrapper: VueWrapper | undefined
beforeEach(() => {
  platform.windows = true
  backendError.value = null
  vi.useFakeTimers()
  vi.stubGlobal('electronAPI', {
    platform: 'win32',
    getAppInfo: vi.fn().mockResolvedValue({ version: 'test' }),
    isMaximized: vi.fn().mockResolvedValue(false),
    onMaximizedChange: vi.fn(() => vi.fn()),
    minimizeWindow: vi.fn(), maximizeWindow: vi.fn(), closeWindow: vi.fn(),
  })
})
afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  backendError.value = null
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('standalone Windows titlebars', () => {
  it('enables the 40px Windows bar and compact left tools for login/callback', () => {
    wrapper = mount(CustomTitlebar)
    expect(wrapper.classes()).toContain('custom-titlebar--win')
    expect(wrapper.get('[data-left]').attributes('data-compact')).toBe('true')
    expect(wrapper.findAll('.window-controls button')).toHaveLength(3)
  })

  it('keeps the previous platform layout outside Windows', () => {
    platform.windows = false
    vi.stubGlobal('electronAPI', { platform: 'linux' })
    wrapper = mount(CustomTitlebar)
    expect(wrapper.classes()).not.toContain('custom-titlebar--win')
    expect(wrapper.get('[data-left]').attributes('data-compact')).toBe('false')
    expect(wrapper.find('.window-controls').exists()).toBe(false)
  })

  it('does not add a titlebar in the browser', () => {
    vi.stubGlobal('electronAPI', undefined)
    wrapper = mount(CustomTitlebar)
    expect(wrapper.find('.custom-titlebar').exists()).toBe(false)
  })

  it('keeps startup controls mounted in both loading and failure states', async () => {
    wrapper = mount(BackendWaitingOverlay)
    expect(wrapper.get('.startup-dragbar').classes()).toContain('startup-dragbar--win')
    expect(wrapper.findAll('.window-controls button')).toHaveLength(3)
    backendError.value = 'test startup failure'
    await wrapper.vm.$nextTick()
    expect(wrapper.get('.error-text').text()).toBe('test startup failure')
    expect(wrapper.findAll('.window-controls button')).toHaveLength(3)
    expect(wrapper.find('.retry-button').exists()).toBe(true)
    await wrapper.get('.window-close').trigger('click')
    expect(window.electronAPI?.closeWindow).toHaveBeenCalledOnce()
  })
})
