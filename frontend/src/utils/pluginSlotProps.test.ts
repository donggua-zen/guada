import { describe, expect, it } from 'vitest'
import { buildSlotProps } from './pluginSlotProps'

describe('buildSlotProps', () => {
  it('无声明时返回注入项', () => {
    expect(buildSlotProps(undefined, { pluginId: 'p' })).toEqual({ pluginId: 'p' })
  })

  it('合并静态 props 与注入 props', () => {
    expect(
      buildSlotProps({ props: { label: 'hi', order: 1 } }, { pluginId: 'p', order: 2 }),
    ).toEqual({ label: 'hi', pluginId: 'p', order: 2 })
  })

  it('注入项覆盖同名静态 props', () => {
    expect(
      buildSlotProps({ props: { pluginId: 'fake', host: 'fake' } }, { pluginId: 'real' }),
    ).toEqual({ pluginId: 'real', host: 'fake' })
  })

  it('不修改原对象', () => {
    const item = { props: { a: 1 } }
    const merged = buildSlotProps(item, { b: 2 })
    merged.a = 9
    expect(item.props.a).toBe(1)
  })
})
