import { describe, expect, it } from 'vitest'
import { appendMountQueue, takeMountChunk } from './mountChunk'

const mounted = (...ids: string[]) => new Set(ids)

describe('takeMountChunk', () => {
  it('按顺序取前 maxPerChunk 个，其余留在 rest', () => {
    const r = takeMountChunk(['a', 'b', 'c', 'd'], mounted(), 2)
    expect(r.chunk).toEqual(['a', 'b'])
    expect(r.rest).toEqual(['c', 'd'])
  })

  it('跳过已挂载的 id，不占本轮预算', () => {
    const r = takeMountChunk(['a', 'b', 'c'], mounted('a'), 2)
    expect(r.chunk).toEqual(['b', 'c'])
    expect(r.rest).toEqual([])
  })

  it('去重：重复 id 只出现一次，且不占两轮预算', () => {
    const r = takeMountChunk(['a', 'a', 'b', 'b'], mounted(), 2)
    expect(r.chunk).toEqual(['a', 'b'])
    expect(r.rest).toEqual([])
  })

  it('预算大于待挂数量时全部进 chunk', () => {
    const r = takeMountChunk(['a', 'b'], mounted(), 8)
    expect(r.chunk).toEqual(['a', 'b'])
    expect(r.rest).toEqual([])
  })

  it('非法预算（0 / 负数 / NaN）按 1 处理，保证队列能前进', () => {
    for (const max of [0, -3, Number.NaN]) {
      const r = takeMountChunk(['a', 'b'], mounted(), max)
      expect(r.chunk).toEqual(['a'])
      expect(r.rest).toEqual(['b'])
    }
  })

  it('空队列与空 id 不产生条目', () => {
    expect(takeMountChunk([], mounted(), 2)).toEqual({ chunk: [], rest: [] })
    expect(takeMountChunk(['', 'a'], mounted(), 2)).toEqual({ chunk: ['a'], rest: [] })
  })
})

describe('appendMountQueue', () => {
  it('保序追加并跳过已挂载项', () => {
    const q = appendMountQueue(['a'], ['b', 'c'], mounted('b'))
    expect(q).toEqual(['a', 'c'])
  })

  it('队列内已有的 id 不重复入队', () => {
    const q = appendMountQueue(['a', 'b'], ['b', 'c', 'c'], mounted())
    expect(q).toEqual(['a', 'b', 'c'])
  })

  it('不修改入参数组', () => {
    const base = ['a']
    const add = ['b']
    appendMountQueue(base, add, mounted())
    expect(base).toEqual(['a'])
    expect(add).toEqual(['b'])
  })
})
