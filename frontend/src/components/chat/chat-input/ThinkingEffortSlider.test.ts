// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import ThinkingEffortSlider from './ThinkingEffortSlider.vue'

vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
vi.mock('@/utils/modelUtils', () => ({ getThinkingEffortLabel: (value: string) => `label:${value}` }))

const wrappers: VueWrapper[] = []
function render(options = ['low', 'high', 'max'], modelValue = 'high') {
  const onChange = vi.fn()
  const onInteractionStart = vi.fn()
  const wrapper = mount(ThinkingEffortSlider, { props: { options, modelValue, onChange, onInteractionStart } })
  wrappers.push(wrapper)
  return Object.assign(wrapper, { onChange, onInteractionStart })
}
async function input(wrapper: VueWrapper, value: number) {
  const range = wrapper.get('input')
  ;(range.element as HTMLInputElement).value = String(value)
  await range.trigger('input')
}
afterEach(() => wrappers.splice(0).forEach(wrapper => wrapper.unmount()))

describe('ThinkingEffortSlider', () => {
  it('动态档位映射原生整数索引，初始化不提交', () => {
    const wrapper = render()
    const range = wrapper.get('input')
    expect(range.attributes()).toMatchObject({ min: '0', max: '2', step: '1', 'aria-valuetext': 'label:high' })
    expect((range.element as HTMLInputElement).value).toBe('1')
    expect(wrapper.onChange.mock.calls).toEqual([])
  })

  it('拖动只预览，松手提交一次且不发索引；重复结束事件不重复提交', async () => {
    const wrapper = render()
    await wrapper.get('input').trigger('pointerdown')
    await input(wrapper, 0)
    await input(wrapper, 2)
    expect(wrapper.text()).toContain('label:max')
    expect(wrapper.onChange.mock.calls).toEqual([])
    await wrapper.get('input').trigger('pointerup')
    await wrapper.get('input').trigger('change')
    expect(wrapper.onChange.mock.calls).toEqual([['max']])
    expect(wrapper.onInteractionStart.mock.calls).toHaveLength(1)
  })

  it('在控件外松手，由原生 change 兜底提交', async () => {
    const wrapper = render()
    await wrapper.get('input').trigger('pointerdown')
    await input(wrapper, 0)
    await wrapper.get('input').trigger('change')
    expect(wrapper.onChange.mock.calls).toEqual([['low']])
  })

  it('拖回原档位或单击原档位不保存', async () => {
    const wrapper = render()
    await wrapper.get('input').trigger('pointerdown')
    await input(wrapper, 2)
    await input(wrapper, 1)
    await wrapper.get('input').trigger('change')
    expect(wrapper.onChange.mock.calls).toEqual([])
  })

  it('键盘连续步进在松键时才提交，Home/End 沿用原生索引', async () => {
    const wrapper = render()
    const range = wrapper.get('input')
    await range.trigger('keydown', { key: 'Home' })
    await input(wrapper, 0)
    await range.trigger('change')
    expect(wrapper.onChange.mock.calls).toEqual([])
    await range.trigger('keyup', { key: 'Home' })
    expect(wrapper.onChange.mock.calls).toEqual([['low']])
  })

  it('失焦提交已预览值，卸载/关闭则丢弃未结束的预览', async () => {
    const wrapper = render()
    await input(wrapper, 2)
    await wrapper.get('input').trigger('blur')
    expect(wrapper.onChange.mock.calls).toEqual([['max']])
    const closing = render()
    await input(closing, 0)
    closing.unmount()
    expect(closing.onChange.mock.calls).toEqual([])
  })

  it('Escape 或触摸取消恢复当前配置、不提交', async () => {
    const wrapper = render()
    await input(wrapper, 2)
    await wrapper.get('input').trigger('keydown', { key: 'Escape' })
    expect((wrapper.get('input').element as HTMLInputElement).value).toBe('1')
    await wrapper.get('input').trigger('blur')
    await input(wrapper, 0)
    await wrapper.get('input').trigger('pointercancel')
    await wrapper.get('input').trigger('blur')
    expect(wrapper.onChange.mock.calls).toEqual([])
  })

  it('能力/外部值更新丢弃旧预览，不能把旧索引提交给新模型', async () => {
    const wrapper = render()
    await input(wrapper, 2)
    await wrapper.setProps({ options: ['none', 'on'], modelValue: 'on' })
    expect((wrapper.get('input').element as HTMLInputElement).value).toBe('1')
    await wrapper.get('input').trigger('pointerup')
    await wrapper.get('input').trigger('blur')
    expect(wrapper.onChange.mock.calls).toEqual([])
    await wrapper.get('input').trigger('pointerdown')
    await input(wrapper, 0)
    await wrapper.get('input').trigger('change')
    expect(wrapper.onChange.mock.calls).toEqual([['none']])
  })

  it('空档隐藏，单档只显示文字，关闭档没有填充', () => {
    expect(render([], '').find('section').exists()).toBe(false)
    const single = render(['on'], 'on')
    expect(single.text()).toContain('label:on')
    expect(single.find('input').exists()).toBe(false)
    const off = render(['none', 'on'], 'none')
    expect(off.get('.effort-fill').attributes('style')).toContain('width: 0px')
  })

  it('未显式选择时，完成同档手势可固定默认值且不重复提交', async () => {
    const wrapper = render()
    await wrapper.setProps({ explicit: false })
    const range = wrapper.get('input')
    await range.trigger('pointerdown')
    await range.trigger('pointerup')
    await range.trigger('change')
    expect(wrapper.onChange.mock.calls).toEqual([['high']])
    await range.trigger('pointerdown')
    await range.trigger('pointerup')
    expect(wrapper.onChange.mock.calls).toEqual([['high']])
  })

  it('取消后迟到的 change 不恢复已取消的预览', async () => {
    const wrapper = render()
    await input(wrapper, 2)
    await wrapper.get('input').trigger('pointercancel')
    ;(wrapper.get('input').element as HTMLInputElement).value = '2'
    await wrapper.get('input').trigger('change')
    expect(wrapper.onChange.mock.calls).toEqual([])
    expect(wrapper.text()).toContain('label:high')
  })

  it('所有开启档位都有气泡，档位越高越快、越明显，预览不提交', async () => {
    const wrapper = render(['none', 'low', 'high', 'max'], 'low')
    const activity = () => {
      const style = (wrapper.get('.effort-control').element as HTMLElement).style
      return {
        duration: parseFloat(style.getPropertyValue('--effort-activity-duration')),
        opacity: parseFloat(style.getPropertyValue('--effort-bubble-opacity')),
        size: parseFloat(style.getPropertyValue('--effort-bubble-size')),
        travel: parseFloat(style.getPropertyValue('--effort-bubble-travel')),
        count: wrapper.findAll('.effort-bubbles i').length,
      }
    }
    const low = activity()
    expect(low.count).toBe(4)
    await input(wrapper, 2)
    const high = activity()
    await input(wrapper, 3)
    const max = activity()
    expect(low.duration).toBeGreaterThan(high.duration)
    expect(high.duration).toBeGreaterThan(max.duration)
    for (const key of ['opacity', 'size', 'travel', 'count'] as const) {
      expect(low[key]).toBeLessThan(high[key])
      expect(high[key]).toBeLessThan(max[key])
    }
    expect(wrapper.onChange.mock.calls).toEqual([])
    await input(wrapper, 0)
    expect(wrapper.find('.effort-bubbles').exists()).toBe(false)
  })

  it('粒子呼吸周期与相位错开，最高档亮度和尺寸保持克制', () => {
    const wrapper = render(['low', 'high', 'max'], 'max')
    const particles = wrapper.findAll('.effort-bubbles i')
    const values = (name: string) => particles.map(p => (p.element as HTMLElement).style.getPropertyValue(name))
    expect(new Set(values('--effort-breath-delay')).size).toBe(particles.length)
    expect(new Set(values('--effort-breath-duration')).size).toBeGreaterThan(1)
    const style = (wrapper.get('.effort-control').element as HTMLElement).style
    expect(parseFloat(style.getPropertyValue('--effort-bubble-opacity'))).toBe(0.8)
    expect(parseFloat(style.getPropertyValue('--effort-bubble-size'))).toBe(3.5)
    expect(parseFloat(style.getPropertyValue('--effort-activity-duration'))).toBe(2.3)
  })

  it('最低档动效不依赖关闭档的存在，纯开关开启时也有动效', () => {
    const low = render(['low', 'high', 'max'], 'low')
    const withOff = render(['none', 'low', 'high', 'max'], 'low')
    expect(low.get('.effort-control').attributes('style')).toBe(withOff.get('.effort-control').attributes('style'))
    expect(low.findAll('.effort-bubbles i')).toHaveLength(4)
    expect(render(['none', 'on'], 'on').findAll('.effort-bubbles i')).toHaveLength(7)
  })

  it('缩小后的滑块行程和填充端点统一使用 24px thumb 与 12px 半径', async () => {
    const wrapper = render(['low', 'high', 'max'], 'low')
    // CSSOM 会化简 calc，先用同一解析器归一化预期，避免依赖序列化格式。
    const normalized = (property: string, value: string) => {
      const style = document.createElement('div').style
      style.setProperty(property, value)
      return style.getPropertyValue(property)
    }
    const thumb = () => (wrapper.get('.effort-thumb').element as HTMLElement).style.left
    const fill = () => (wrapper.get('.effort-fill').element as HTMLElement).style.width
    expect(thumb()).toBe(normalized('left', 'calc((100% - 24px) * 0)'))
    expect(fill()).toBe(normalized('width', 'calc(12px + (100% - 24px) * 0)'))
    await input(wrapper, 2)
    expect(thumb()).toBe(normalized('left', 'calc((100% - 24px) * 1)'))
    expect(fill()).toBe(normalized('width', 'calc(12px + (100% - 24px) * 1)'))
  })

  it('锁定时不允许预览或提交', async () => {
    const wrapper = render()
    await input(wrapper, 2)
    await wrapper.setProps({ disabled: true })
    expect((wrapper.get('input').element as HTMLInputElement).value).toBe('1')
    await input(wrapper, 0)
    await wrapper.get('input').trigger('change')
    expect(wrapper.onChange.mock.calls).toEqual([])
  })
})
