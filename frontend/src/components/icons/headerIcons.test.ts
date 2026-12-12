// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import HeaderOverview from './HeaderOverview.vue'
import HeaderWorkspacePanel from './HeaderWorkspacePanel.vue'

describe('header line icons', () => {
  it('uses matching grids, strokes and no solid fill', () => {
    for (const component of [HeaderOverview, HeaderWorkspacePanel]) {
      const wrapper = mount(component, { attrs: { class: 'w-4 h-4' } })
      expect(wrapper.attributes('viewBox')).toBe('0 0 24 24')
      expect(wrapper.attributes('stroke-width')).toBe('1.5')
      expect(wrapper.attributes('fill')).toBe('none')
      expect(wrapper.attributes('stroke')).toBe('currentColor')
      expect(wrapper.attributes('aria-hidden')).toBe('true')
      expect(wrapper.classes()).toContain('w-4')
      wrapper.unmount()
    }
  })

  it('changes only the workspace arrow when the panel is toggled', async () => {
    const wrapper = mount(HeaderWorkspacePanel)
    const frame = wrapper.get('rect').attributes()
    expect(wrapper.findAll('path')[1].attributes('d')).toBe('M10 9l-3 3 3 3')
    await wrapper.setProps({ expanded: true })
    expect(wrapper.findAll('path')[1].attributes('d')).toBe('M7 9l3 3-3 3')
    expect(wrapper.get('rect').attributes()).toEqual(frame)
    wrapper.unmount()
  })
})
