import { describe, it, expect } from 'vitest'
import { distributeToColumns, waterfallColumnCount } from './waterfall'

describe('waterfall 列分配（行优先）', () => {
  it('三列时按 左→中→右 依次落位，而不是先填满第一列', () => {
    const items = [1, 2, 3, 4, 5, 6, 7]
    expect(distributeToColumns(items, 3)).toEqual([
      [1, 4, 7],
      [2, 5],
      [3, 6],
    ])
  })

  it('两列 / 一列', () => {
    expect(distributeToColumns([1, 2, 3, 4], 2)).toEqual([
      [1, 3],
      [2, 4],
    ])
    expect(distributeToColumns([1, 2, 3], 1)).toEqual([[1, 2, 3]])
  })

  it('空列表 / 非法列数回退一列', () => {
    expect(distributeToColumns([], 3)).toEqual([[], [], []])
    expect(distributeToColumns([1, 2], 0)).toEqual([[1, 2]])
    expect(distributeToColumns([1, 2], Number.NaN)).toEqual([[1, 2]])
  })

  it('断点：<1024 一列、≥1024 两列、≥1536 三列', () => {
    expect(waterfallColumnCount(800)).toBe(1)
    expect(waterfallColumnCount(1024)).toBe(2)
    expect(waterfallColumnCount(1400)).toBe(2)
    expect(waterfallColumnCount(1536)).toBe(3)
  })
})
