// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, mount } from '@vue/test-utils'
import GdTooltip from './GdTooltip.vue'
import GdSlider from './GdSlider.vue'
import { hideTooltip, showTooltip } from './tooltip'

vi.mock('./tooltip', () => ({
  showTooltip: vi.fn(), hideTooltip: vi.fn(), refreshTooltip: vi.fn(),
}))

enableAutoUnmount(afterEach)
afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('Tooltip 的触发方式', () => {
  it('GdTooltip 忽略焦点变化，保留悬停显示、点击和移出收起', async () => {
    const trigger = mount(GdTooltip, { props: { content: '提示' } })
    await trigger.trigger('focus')
    expect(showTooltip).not.toHaveBeenCalled()
    await trigger.trigger('mouseenter')
    expect(showTooltip).toHaveBeenCalledOnce()
    await trigger.trigger('blur')
    expect(hideTooltip).not.toHaveBeenCalled()
    await trigger.trigger('click')
    expect(hideTooltip).toHaveBeenCalledOnce()
    await trigger.trigger('mouseleave')
    expect(hideTooltip).toHaveBeenCalledTimes(2)
  })

  it('滑块只在悬停或拖动时显示数值提示', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    const slider = mount(GdSlider, { props: { modelValue: 42 } })
    const input = slider.get('input[type="range"]')
    const track = slider.get('.gd-slider > div')
    await input.trigger('focus')
    expect(slider.text()).toBe('')
    await track.trigger('mouseenter')
    expect(slider.text()).toBe('42')
    await input.trigger('pointerdown')
    await track.trigger('mouseleave')
    expect(slider.text()).toBe('42')
    await input.trigger('pointerup')
    expect(slider.text()).toBe('')
  })
})
