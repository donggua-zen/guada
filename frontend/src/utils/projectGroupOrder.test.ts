import { describe, expect, it } from 'vitest'
import { mergeProjectGroupOrder } from './projectGroupOrder'

/**
 * 目录分组排序的完整排列合并。
 *
 * 回归场景：侧栏只渲染有可见会话的目录分组，而排序接口要求完整 id 集合。
 * 若直接把可见子集发给后端，只要存在一个空项目 / 会话全归档的分组就会 400。
 */
describe('mergeProjectGroupOrder', () => {
  it('隐藏分组保留原槽位，可见分组按新顺序填充', () => {
    expect(
      mergeProjectGroupOrder(['h1', 'a', 'h2', 'b', 'c'], ['c', 'a', 'b']),
    ).toEqual(['h1', 'c', 'h2', 'a', 'b'])
  })

  it('无隐藏分组时就是一次普通重排', () => {
    expect(mergeProjectGroupOrder(['a', 'b', 'c'], ['c', 'b', 'a'])).toEqual([
      'c',
      'b',
      'a',
    ])
  })

  it('全部隐藏 / 空可见顺序保持原排列', () => {
    expect(mergeProjectGroupOrder(['a', 'b'], [])).toEqual(['a', 'b'])
    expect(mergeProjectGroupOrder([], [])).toEqual([])
  })

  it('可见顺序含未知 id（本地投影过期）返回 null', () => {
    expect(mergeProjectGroupOrder(['a', 'b'], ['b', 'ghost'])).toBeNull()
  })
})
