// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h, type Component } from 'vue'
import { createPinia, setActivePinia } from 'pinia'

const { updateGroupSettingsMock, toastErrorMock } = vi.hoisted(() => ({
  updateGroupSettingsMock: vi.fn(),
  toastErrorMock: vi.fn(),
}))

vi.mock('vue-i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}))
vi.mock('@/services/ApiService', () => ({
  apiService: { updateGroupSettings: updateGroupSettingsMock },
}))
vi.mock('@/components/ui/toastService', () => ({
  toast: { success: vi.fn(), error: toastErrorMock },
}))
vi.mock('@/components/ui/GdPopover.vue', () => ({
  default: defineComponent({
    props: [
      'show',
      'anchorEl',
      'width',
      'maxHeight',
      'align',
      'preferBelow',
      'spacing',
      'popperClass',
      'pauseAutoClose',
    ],
    emits: ['update:show'],
    setup(props, { slots }) {
      return () => (props.show ? h('div', { class: 'popover-stub' }, slots.default?.()) : null)
    },
  }),
}))
vi.mock('vuedraggable', () => ({
  default: defineComponent({
    props: ['modelValue', 'itemKey', 'handle', 'animation'],
    emits: ['update:modelValue'],
    setup(props, { slots }) {
      return () =>
        h(
          'div',
          { class: 'draggable-stub' },
          (props.modelValue as unknown[]).map((element) => slots.item?.({ element })),
        )
    },
  }),
}))

import SidebarNavMorePanel from './SidebarNavMorePanel.vue'
import { useSidebarNavStore } from '@/stores/sidebarNav'
import type { SidebarNavItem } from '@/composables/useSidebarNavItems'

const storage = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, value),
  removeItem: (key: string) => void storage.delete(key),
  clear: () => storage.clear(),
})

const Icon: Component = () => h('i', { class: 'nav-icon' })
const items: SidebarNavItem[] = [
  { key: 'plugins', label: '插件', icon: Icon },
  { key: 'agents', label: '智能体', icon: Icon },
]

let wrapper: VueWrapper | undefined

function mountPanel(overrides: Record<string, unknown> = {}) {
  return mount(SidebarNavMorePanel, {
    props: {
      show: true,
      mode: 'more',
      anchorEl: null,
      items,
      moreItems: [],
      prefs: { order: ['plugins', 'agents'], hidden: [] },
      activeKey: '',
      'onUpdate:show': vi.fn(),
      'onUpdate:mode': vi.fn(),
      onSelect: vi.fn(),
      ...overrides,
    },
    global: {
      stubs: {
        SettingsIcon: true,
        ReOrderDotsVertical20Regular: true,
      },
    },
  })
}

describe('SidebarNavMorePanel', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    updateGroupSettingsMock.mockReset()
    toastErrorMock.mockReset()
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = undefined
  })

  it('「更多」模式展示隐藏入口，点击后通知导航并关闭弹层', async () => {
    const onSelect = vi.fn()
    const onUpdateShow = vi.fn()
    wrapper = mountPanel({
      moreItems: [items[1]],
      activeKey: 'agents',
      onSelect,
      'onUpdate:show': onUpdateShow,
    })

    const buttons = wrapper.findAll('button')
    expect(buttons[0].text()).toContain('智能体')
    await buttons[0].trigger('click')

    expect(onSelect).toHaveBeenCalledWith('agents')
    expect(onUpdateShow).toHaveBeenCalledWith(false)
  })

  it('「更多」模式提供自定义入口', async () => {
    const onUpdateMode = vi.fn()
    wrapper = mountPanel({ 'onUpdate:mode': onUpdateMode })

    const customize = wrapper.findAll('button').find((b) => b.text().includes('customizeSidebar'))
    expect(customize).toBeTruthy()
    await customize!.trigger('click')

    expect(onUpdateMode).toHaveBeenCalledWith('customize')
  })

  it('自定义模式勾选后点击「完成」提交完整偏好并关闭', async () => {
    updateGroupSettingsMock.mockResolvedValue({})
    const onUpdateShow = vi.fn()
    wrapper = mountPanel({
      mode: 'customize',
      items: [items[0], items[1]],
      moreItems: [items[1]],
      prefs: { order: ['plugins', 'agents'], hidden: ['agents'] },
      'onUpdate:show': onUpdateShow,
    })

    const checkboxes = wrapper.findAll('input[type="checkbox"]')
    expect(checkboxes.map((box) => (box.element as HTMLInputElement).checked)).toEqual([true, false])
    expect(checkboxes[1].attributes('aria-label')).toBe('ui.sidebar.showInSidebar')
    await checkboxes[1].setValue(true)
    expect(
      (wrapper.findAll('input[type="checkbox"]')[1].element as HTMLInputElement).checked,
    ).toBe(true)

    await wrapper.find('.sidebar-nav-done').trigger('click')
    await flushPromises()

    expect(updateGroupSettingsMock).toHaveBeenCalledWith('appearance', {
      sidebarNav: { order: ['plugins', 'agents'], hidden: [] },
    })
    expect(useSidebarNavStore().prefs).toEqual({
      order: ['plugins', 'agents'],
      hidden: [],
    })
    expect(onUpdateShow).toHaveBeenCalledWith(false)
  })

  it('保存失败时保留面板并回滚偏好', async () => {
    updateGroupSettingsMock.mockRejectedValueOnce(new Error('network'))
    const onUpdateShow = vi.fn()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    useSidebarNavStore().applyServerPrefs({
      order: ['plugins', 'agents'],
      hidden: ['agents'],
    })
    wrapper = mountPanel({
      mode: 'customize',
      moreItems: [items[1]],
      prefs: { order: ['plugins', 'agents'], hidden: ['agents'] },
      'onUpdate:show': onUpdateShow,
    })

    await wrapper.find('.sidebar-nav-done').trigger('click')
    await flushPromises()

    expect(toastErrorMock).toHaveBeenCalled()
    expect(onUpdateShow).not.toHaveBeenCalled()
    expect(useSidebarNavStore().prefs).toEqual({
      order: ['plugins', 'agents'],
      hidden: ['agents'],
    })
    expect(wrapper.find('.sidebar-nav-done').exists()).toBe(true)
  })

  it('自定义模式按 Esc 取消并关闭，不提交草稿', async () => {
    const onUpdateShow = vi.fn()
    const onUpdateMode = vi.fn()
    wrapper = mountPanel({
      mode: 'customize',
      'onUpdate:show': onUpdateShow,
      'onUpdate:mode': onUpdateMode,
    })

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))

    expect(updateGroupSettingsMock).not.toHaveBeenCalled()
    expect(onUpdateMode).toHaveBeenCalledWith('more')
    expect(onUpdateShow).toHaveBeenCalledWith(false)
  })
})
