import { describe, it, expect, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useImageViewerStore } from './imageViewer'

/**
 * 全局图片查看器状态。
 *
 * 这层替代了原先散在 TurnItem / ToolImageGrid 里的可见性状态。它存在的理由是
 * 「查看器不能隶属任何对话容器」——容器一被折叠/重建，预览就会消失。
 * 因此这里的契约很窄：只负责「打开哪一组、从第几张开始、何时关闭」。
 */

describe('useImageViewerStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('open 设置地址、下标并打开', () => {
    const store = useImageViewerStore()
    expect(store.visible).toBe(false)

    store.open(['blob:a', 'blob:b'], 1)

    expect(store.visible).toBe(true)
    expect(store.urls).toEqual(['blob:a', 'blob:b'])
    expect(store.index).toBe(1)
  })

  it('空列表被忽略（不会闪一下空壳）', () => {
    const store = useImageViewerStore()
    store.open([], 0)
    expect(store.visible).toBe(false)
  })

  it('过滤空串后再定位，下标跟着前移', () => {
    const store = useImageViewerStore()
    // 第 0、2 项无效（取字节失败的图），实际第 1 项才是第一张可显示的
    store.open(['', 'blob:ok', ''], 1)
    expect(store.urls).toEqual(['blob:ok'])
    expect(store.index).toBe(0)
  })

  it('下标越界时收敛到合法范围', () => {
    const store = useImageViewerStore()

    store.open(['blob:a'], 99)
    expect(store.index).toBe(0)

    store.open(['blob:a', 'blob:b'], -5)
    expect(store.index).toBe(0)
  })

  it('close 只关可见性，保留上次的地址（重开时可复用）', () => {
    const store = useImageViewerStore()
    store.open(['blob:a'], 0)
    store.close()

    expect(store.visible).toBe(false)
    expect(store.urls).toEqual(['blob:a'])
  })

  it('后一次 open 覆盖前一次（同一时刻只有一个预览）', () => {
    const store = useImageViewerStore()
    store.open(['blob:a', 'blob:b'], 0)
    store.open(['blob:c'], 0)

    expect(store.urls).toEqual(['blob:c'])
    expect(store.index).toBe(0)
    expect(store.visible).toBe(true)
  })
})
