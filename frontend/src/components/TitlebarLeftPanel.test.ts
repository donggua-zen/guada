// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import TitlebarLeftPanel from './TitlebarLeftPanel.vue'

const updateState = vi.hoisted(() => ({
  current: null as null | {
    status: string
    info: { version: string } | null
    progress: null
    init: ReturnType<typeof vi.fn>
  },
}))

vi.mock('@/stores/update', async () => {
  const { reactive } = await import('vue')
  const state = reactive({
    status: 'idle',
    info: null as { version: string } | null,
    progress: null,
    init: vi.fn(),
  })
  updateState.current = state
  return {
    useUpdateStore: () => ({
      get status() {
        return state.status
      },
      get info() {
        return state.info
      },
      get progress() {
        return state.progress
      },
      get hasUpdate() {
        return ['available', 'downloading', 'downloaded', 'installing'].includes(state.status)
      },
      init: state.init,
    }),
  }
})

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({ isAuthenticated: false }),
}))

vi.mock('./UpdateDialog.vue', () => ({
  default: {
    props: ['visible'],
    template: '<div data-update-dialog v-if="visible" />',
  },
}))

vi.mock('./SessionSearchDialog.vue', () => ({
  default: { template: '<div />' },
}))

vi.mock('vue-i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}))

vi.mock('@/utils/url', () => ({ fixFrontendAssetUrl: (url: string) => url }))
vi.mock('@/utils/browserUtils', () => ({ openInExternalBrowser: vi.fn() }))
vi.mock('@/composables/useDevice', () => ({ isMobileDevice: false }))

let wrapper: VueWrapper | undefined

beforeEach(() => {
  vi.stubGlobal('electronAPI', { platform: 'win32' })
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  vi.unstubAllGlobals()
})

describe('TitlebarLeftPanel update entry', () => {
  it('悬浮时移除整个品牌区且保留工具按钮，固定后恢复', async () => {
    const panel = mount(TitlebarLeftPanel, {
      props: { hideBrand: true },
      global: { directives: { tooltip: {} } },
    })
    wrapper = panel
    expect(panel.find('img').exists()).toBe(false)
    expect(panel.text()).not.toContain('GuaDa AI')
    const tool = panel.get('.titlebar-menu-btn').element
    expect(tool.previousElementSibling).toBeNull()
    await panel.setProps({ hideBrand: false })
    expect(panel.get('img').attributes('src')).toContain('guada_logo_small.png')
    expect(panel.text()).toContain('GuaDa AI')
    expect(panel.get('.titlebar-menu-btn').element).toBe(tool)
  })
  it('shows only the update badge when a new version is detected, and opens the dialog on click', async () => {
    const state = updateState.current!
    // 模拟检查结果在组件挂载前就已到达：不应自动弹窗。
    state.status = 'available'
    state.info = { version: '9.9.9' }

    wrapper = mount(TitlebarLeftPanel, {
      global: { directives: { tooltip: {} } },
    })
    await nextTick()

    expect(wrapper.find('.update-badge').exists()).toBe(true)
    expect(wrapper.find('[data-update-dialog]').exists()).toBe(false)

    await wrapper.get('.update-badge').trigger('click')
    await nextTick()

    expect(wrapper.find('[data-update-dialog]').exists()).toBe(true)
  })
})
