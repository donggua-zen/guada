import { describe, expect, it } from 'vitest'

import {
  TITLEBAR_PLUGIN_ITEM_SIZE,
  TITLEBAR_PLUGIN_MAX_VISIBLE,
  computeTitlebarOverflow,
} from './titlebarOverflow'

const widthFor = (count: number, gap = 4) =>
  count * TITLEBAR_PLUGIN_ITEM_SIZE + Math.max(0, count - 1) * gap

describe('computeTitlebarOverflow', () => {
  it('0 个插件时没有图标也没有更多', () => {
    expect(computeTitlebarOverflow(0, 500)).toEqual({
      visibleCount: 0,
      overflowCount: 0,
      hasOverflow: false,
    })
  })

  it('2 个图标在足够宽度下全部显示', () => {
    expect(computeTitlebarOverflow(2, widthFor(2))).toEqual({
      visibleCount: 2,
      overflowCount: 0,
      hasOverflow: false,
    })
  })

  it('2 个图标放不下时只留“更多”按钮', () => {
    expect(computeTitlebarOverflow(2, widthFor(2) - 1)).toEqual({
      visibleCount: 0,
      overflowCount: 2,
      hasOverflow: true,
    })
  })

  it(`最多直接显示 ${TITLEBAR_PLUGIN_MAX_VISIBLE} 个`, () => {
    expect(computeTitlebarOverflow(TITLEBAR_PLUGIN_MAX_VISIBLE, 9999)).toEqual({
      visibleCount: TITLEBAR_PLUGIN_MAX_VISIBLE,
      overflowCount: 0,
      hasOverflow: false,
    })
    expect(computeTitlebarOverflow(TITLEBAR_PLUGIN_MAX_VISIBLE + 2, 9999)).toEqual({
      visibleCount: TITLEBAR_PLUGIN_MAX_VISIBLE - 1,
      overflowCount: 3,
      hasOverflow: true,
    })
  })

  it('窄宽度下至少有“更多”按钮入口', () => {
    const result = computeTitlebarOverflow(10, 0)
    expect(result.visibleCount).toBe(0)
    expect(result.overflowCount).toBe(10)
    expect(result.hasOverflow).toBe(true)
  })
})
