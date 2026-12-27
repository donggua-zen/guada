// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { h, nextTick, ref } from 'vue'
import { mount, type VueWrapper } from '@vue/test-utils'
import { isResizeActivityActive, resetResizeActivity } from '@/composables/useResizeActivity'
import { lockBodyScroll, unlockBodyScroll } from './gdOverlayState'
import DropdownMenu from './DropdownMenu.vue'
import SidebarLayout from './SidebarLayout.vue'
import PageHeader from '../PageHeader.vue'

const device = vi.hoisted(() => ({ mobile: false }))
const toggleSidebar = vi.hoisted(() => vi.fn())
vi.mock('@/stores/layout', () => ({ useLayoutStore: () => ({ toggleSidebar }) }))
vi.mock('@/stores/pluginSlots', () => ({ usePluginSlots: () => ({ rawOf: () => [] }) }))
vi.mock('../plugins/TitlebarPluginIcons.vue', () => ({ default: {} }))
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
vi.mock('@vicons/fluent', () => ({ ChevronLeft16Regular: {}, ChevronRight16Regular: {} }))
vi.mock('@/composables/useDevice', () => ({ get isMobileDevice() { return device.mobile } }))

let wrapper: VueWrapper
function render(props: Record<string, unknown> = {}) {
  const held = ref(false)
  const visible = ref(false)
  wrapper = mount({
    setup: () => () => h(SidebarLayout, {
      sidebarVisible: visible.value, sidebarWidth: 340, hoverPreview: true, resizable: true,
      previewHeld: held.value, ...props,
    }, {
      sidebar: ({ dismiss }: { dismiss: () => void }) => [
        h('button', { class: 'session', onClick: dismiss }, 'session'),
        h(DropdownMenu, { onVisibleChange: (open: boolean) => { held.value = open } }, {
          default: () => h('button', { class: 'more' }, 'more'),
          dropdown: () => 'menu',
        }),
      ],
      content: () => h('main', [h(PageHeader, { title: 'test' })]),
    }),
  }, { attachTo: document.body, global: { directives: { tooltip: () => {} } } })
  return visible
}

function pointer(type: string, target = 'main', init: PointerEventInit = {}) {
  wrapper.get(target).element.dispatchEvent(new window.PointerEvent(type, {
    bubbles: !['pointerenter', 'pointerleave'].includes(type),
    pointerType: 'mouse', clientX: 5, clientY: 180, ...init,
  }))
}
const opened = () => wrapper.find('.sidebar-previewing').exists()
const escape = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
async function advance(ms: number) {
  await nextTick()
  vi.advanceTimersByTime(ms)
  await nextTick()
}
async function hover() {
  pointer('pointerenter', '.sidebar-toggle', { clientX: 26, clientY: 20 })
  await advance(400)
}

beforeEach(() => {
  device.mobile = false
  toggleSidebar.mockReset()
  vi.useFakeTimers()
})
afterEach(() => {
  wrapper.unmount()
  resetResizeActivity()
  vi.useRealTimers()
})

describe('桌面会话侧栏悬浮预览', () => {
  it('只悬停真实开关 400ms 才展开；保持零占位且不触发调整态', async () => {
    render()
    const layout = wrapper.getComponent(SidebarLayout)
    const panel = wrapper.get('.sidebar-panel').element as HTMLElement
    expect(panel.hasAttribute('inert')).toBe(true)
    pointer('pointermove', 'main', { clientX: 1 })
    await advance(500)
    expect(opened()).toBe(false)
    pointer('pointerenter', '.sidebar-toggle', { clientX: 26, clientY: 20 })
    await advance(399)
    expect(opened()).toBe(false)
    pointer('pointermove', '.sidebar-toggle', { clientX: 27, clientY: 20 })
    await advance(1)
    expect(opened()).toBe(true)
    expect(panel.hasAttribute('inert')).toBe(false)
    expect(panel.style.width).toBe('340px')
    expect(panel.parentElement?.style.width).toBe('0px')
    expect(wrapper.find('.sidebar-resize-handle').exists()).toBe(false)
    expect(isResizeActivityActive()).toBe(false)
    await wrapper.get('.session').trigger('click')
    expect(opened()).toBe(false)
    expect(wrapper.get('.sidebar-panel').element).toBe(panel)
    expect(layout.emitted('update:sidebarVisible')).toBeUndefined()
    expect(layout.emitted('update:sidebarWidth')).toBeUndefined()
  })

  it('快速划过开关、触屏、拖动或离开窗口均不触发；点击仍切换固定态', async () => {
    render()
    for (const init of [{ buttons: 1 }, { pointerType: 'touch' }, { pointerType: 'pen' }]) {
      pointer('pointerenter', '.sidebar-toggle', init)
      await advance(450)
      expect(opened()).toBe(false)
    }
    pointer('pointerenter', '.sidebar-toggle')
    await advance(350)
    expect(opened()).toBe(false)
    pointer('pointerleave', '.sidebar-toggle')
    await advance(450)
    expect(opened()).toBe(false)
    pointer('pointerenter', '.sidebar-toggle')
    pointer('pointerdown', '.sidebar-toggle')
    await wrapper.get('.sidebar-toggle').trigger('click')
    expect(toggleSidebar).toHaveBeenCalledOnce()
    await advance(450)
    expect(opened()).toBe(false)
    pointer('pointerenter', '.sidebar-toggle')
    window.dispatchEvent(new Event('blur'))
    await advance(450)
    expect(opened()).toBe(false)
  })

  it('开关移交给浮层时不收起；后置拖窗排除区与侧栏等宽，Esc 后不自动重开', async () => {
    render()
    expect(wrapper.find('.sidebar-drag-exclusion').exists()).toBe(false)
    await hover()
    const panel = wrapper.get('.sidebar-panel').element as HTMLElement
    const exclusion = wrapper.get('.sidebar-drag-exclusion').element as HTMLElement
    expect(exclusion.style.width).toBe(panel.style.width)
    expect(exclusion.previousElementSibling?.contains(wrapper.get('main').element)).toBe(true)
    pointer('pointerleave', '.sidebar-toggle', { relatedTarget: panel })
    pointer('pointerenter', '.sidebar-panel')
    pointer('pointermove', '.sidebar-panel', { clientX: 160, clientY: 20 })
    await advance(500)
    expect(opened()).toBe(true)
    escape()
    await nextTick()
    pointer('pointerenter', '.sidebar-toggle', { relatedTarget: panel })
    await advance(500)
    expect(opened()).toBe(false)
    expect(wrapper.find('.sidebar-drag-exclusion').exists()).toBe(false)
  })

  it('离开有宽限期，移回取消，Esc 或点击内容立即关闭', async () => {
    render()
    await hover()
    pointer('pointerleave', '.sidebar-panel')
    await advance(179)
    expect(opened()).toBe(true)
    pointer('pointerenter', '.sidebar-panel')
    await advance(200)
    expect(opened()).toBe(true)
    pointer('pointerleave', '.sidebar-panel')
    await advance(180)
    expect(opened()).toBe(false)
    await hover()
    escape()
    await nextTick()
    expect(opened()).toBe(false)
    await hover()
    pointer('pointerdown')
    await nextTick()
    expect(opened()).toBe(false)
  })

  it('真实下拉菜单传送到 body 后仍可操作，Esc 先关菜单；模态框期间也不误收起', async () => {
    render()
    await hover()
    await wrapper.get('.more').trigger('click')
    expect(document.body.querySelector('[data-dropdown-menu]')).toBeTruthy()
    pointer('pointerleave', '.sidebar-panel')
    await advance(500)
    expect(opened()).toBe(true)
    escape()
    // Teleport 内的菜单还有退出动画，等两个 rAF 后再检查 DOM。
    await advance(60)
    expect(document.body.querySelector('[data-dropdown-menu]')).toBeNull()
    expect(opened()).toBe(true)
    lockBodyScroll()
    try {
      await advance(500)
      expect(opened()).toBe(true)
    } finally {
      unlockBodyScroll()
    }
    await advance(180)
    expect(opened()).toBe(false)
  })

  it('固定时切回原来的占位与拖宽逻辑，旧关闭计时不会影响固定状态', async () => {
    const visible = render()
    await hover()
    pointer('pointerleave', '.sidebar-panel')
    visible.value = true
    await nextTick()
    expect(opened()).toBe(false)
    expect(wrapper.find('.sidebar-docking').exists()).toBe(true)
    await advance(500)
    expect(wrapper.find('.sidebar-docking').exists()).toBe(false)
    expect(wrapper.find('.sidebar-resize-handle').exists()).toBe(true)
    expect(wrapper.get('.sidebar-panel').element.parentElement?.style.width).toBe('340px')
    await hover()
    expect(opened()).toBe(false)
  })

  it.each([{ mobile: true, hoverPreview: true }, { mobile: false, hoverPreview: false }])(
    '不接管移动抽屉或未开启预览的页面：%o', async ({ mobile, hoverPreview }) => {
      device.mobile = mobile
      render({ hoverPreview })
      await hover()
      expect(opened()).toBe(false)
      expect(wrapper.classes().includes('mobile-drawer-mode')).toBe(mobile)
    },
  )
})
