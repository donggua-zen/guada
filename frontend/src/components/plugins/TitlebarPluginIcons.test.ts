// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'

import { tooltipDirective } from '@/directives/tooltip'
import TitlebarPluginIcons from './TitlebarPluginIcons.vue'

const state = vi.hoisted(() => ({
  items: [] as Array<Record<string, unknown>>,
  trigger: vi.fn(),
}))

vi.mock('@/stores/pluginSlots', () => ({
  usePluginSlots: () => ({ rawOf: () => state.items }),
}))
vi.mock('@/services/plugin-titlebar-actions', () => ({
  triggerPluginTitlebarAction: state.trigger,
}))
vi.mock('@/utils/pluginIcon', () => ({
  resolvePluginIconUrl: () => null,
}))
vi.mock('vue-i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}))

function item(pluginId: string, label: string): Record<string, unknown> {
  return {
    pluginId,
    component: 'Overlay',
    order: 100,
    loadMode: 'lazy',
    meta: { label },
  }
}

let wrapper: VueWrapper | undefined

function mountBar(maxWidth: number) {
  wrapper = mount(TitlebarPluginIcons, {
    props: { maxWidth },
    global: { directives: { tooltip: tooltipDirective } },
  })
  return wrapper
}

beforeEach(() => {
  state.items = []
  state.trigger.mockClear()
  document.body.innerHTML = ''
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
})

describe('TitlebarPluginIcons', () => {
  it('足够宽时渲染全部图标，点击触发插件标题栏动作', async () => {
    state.items = [item('bilibili', '哔哩哔哩'), item('netease-music', '网易云音乐')]
    const bar = mountBar(500)

    const buttons = bar.findAll('button')
    expect(buttons).toHaveLength(2)
    expect(buttons[0].attributes('aria-label')).toBe('哔哩哔哩')

    await buttons[0].trigger('click')
    expect(state.trigger).toHaveBeenCalledWith('bilibili')
  })

  it('放不下时折叠为“更多”菜单，菜单项显示名称并可触发', async () => {
    state.items = Array.from({ length: 10 }, (_, index) =>
      item(`plugin-${index}`, `插件 ${index}`),
    )
    const bar = mountBar(100)

    const buttons = bar.findAll('button')
    expect(buttons).toHaveLength(3)
    const more = buttons[2]
    expect(more.attributes('aria-label')).toBe('ui.titlebar.pluginMore')

    await more.trigger('click')
    await nextTick()

    const menuItems = document.querySelectorAll('.gd-dropdown-menu__item')
    expect(menuItems).toHaveLength(8)

    menuItems[0].dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await nextTick()
    expect(state.trigger).toHaveBeenCalledWith('plugin-2')
  })
})
