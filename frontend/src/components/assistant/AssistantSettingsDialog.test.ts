// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import AssistantSettingsDialog from './AssistantSettingsDialog.vue'

const api = vi.hoisted(() => ({
  fetchAssistantProactiveSettings: vi.fn(),
  updateAssistantProactiveSettings: vi.fn(),
  fetchAssistantAgent: vi.fn(),
  updateAgent: vi.fn(),
  uploadAvatar: vi.fn(),
}))

vi.mock('vue-i18n', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vue-i18n')>()
  return { ...actual, useI18n: () => ({ t: (key: string) => key }) }
})
vi.mock('@/services/ApiService', () => ({ apiService: api }))
vi.mock('@/components/ui/toastService', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}))

const stubs = {
  GdDialog: defineComponent({
    props: ['modelValue'],
    emits: ['update:modelValue'],
    setup(_, { slots }) {
      return () =>
        h('div', { class: 'dialog' }, [
          slots.header?.(),
          slots.default?.(),
          slots.footer?.(),
        ])
    },
  }),
  GdButton: defineComponent({
    emits: ['click'],
    setup(_, { emit, slots }) {
      return () =>
        h('button', { onClick: () => emit('click') }, slots.default?.())
    },
  }),
}

describe('AssistantSettingsDialog 仅保留豆豆消息设置', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    api.fetchAssistantProactiveSettings.mockResolvedValue({
      enabled: true,
      desktopNotifications: false,
      channels: { wechat: true, feishu: false },
    })
    api.updateAssistantProactiveSettings.mockResolvedValue({
      enabled: true,
      desktopNotifications: false,
      channels: { wechat: true, feishu: false },
    })
  })

  it('只加载并保存主动消息设置，不加载/渲染智能体编辑面板', async () => {
    const wrapper = mount(AssistantSettingsDialog, {
      props: { show: false },
      global: { stubs },
    })
    await wrapper.setProps({ show: true })
    await flushPromises()

    expect(api.fetchAssistantProactiveSettings).toHaveBeenCalledTimes(1)
    expect(api.fetchAssistantAgent).not.toHaveBeenCalled()
    expect(api.updateAgent).not.toHaveBeenCalled()
    expect(wrapper.find('.agent-setting-panel-root').exists()).toBe(false)
    expect(wrapper.find('.agent-nav').exists()).toBe(false)

    const buttons = wrapper.findAll('button')
    await buttons[buttons.length - 1].trigger('click')
    await flushPromises()

    expect(api.updateAgent).not.toHaveBeenCalled()
    expect(api.uploadAvatar).not.toHaveBeenCalled()
    expect(api.updateAssistantProactiveSettings).toHaveBeenCalledWith({
      enabled: true,
      desktopNotifications: false,
      channels: { wechat: true, feishu: false },
    })
    expect(wrapper.emitted('saved')).toBeUndefined()
  })
})
