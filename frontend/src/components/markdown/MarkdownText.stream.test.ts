// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import MarkdownText from './MarkdownText.vue'

/**
 * 核心验证：**流式追加时不触碰已渲染图片的 src**。
 *
 * 这是整次重构的目的。旧实现（marked → HTML 字符串 → DiffDOM）每轮都会
 * 把「渲染产物（无 src）」与「真实 DOM（有 src）」对比，摘掉 src 再补回，
 * 用户看到的就是闪烁。
 *
 * 组件化后：块由稳定的源偏移 key 标识，Vue 复用组件实例；图片 URL 存在
 * 组件内部 ref 里，父级重渲染不会重新执行 setup，因此 `<img src>` 只被
 * 设置一次，之后不再变化。
 */

const SESSION = 's1'

/** 让图片组件认为已经取到字节（绕过真实网络） */
vi.mock('@/utils/markdownImageLoader', () => {
  const urls = new Map<string, string>()
  let seq = 0
  return {
    MAX_IMAGE_BYTES: 10 * 1024 * 1024,
    loadImageObjectUrl: vi.fn(async (target: { sessionId: string; fileKey: string }) => {
      const key = `${target.sessionId}|${target.fileKey}`
      if (!urls.has(key)) urls.set(key, `blob:test-${++seq}`)
      return urls.get(key)!
    }),
    peekImageObjectUrl: vi.fn((target: { sessionId: string; fileKey: string }) => {
      return urls.get(`${target.sessionId}|${target.fileKey}`)
    }),
    invalidateImageObjectUrl: vi.fn(),
    releaseSessionImageUrls: vi.fn(),
    __resetImageObjectUrlCache: () => urls.clear(),
  }
})

function mountMd(text: string, streaming = true) {
  return mount(MarkdownText, {
    props: { text, sessionId: SESSION, streaming },
    attachTo: document.body,
  })
}

describe('流式渲染：图片不闪烁', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  it('追加文本后，图片的 DOM 节点与 src 都保持不变', async () => {
    const base = '![示例图](generated/a.png)\n\n第一段'
    const wrapper = mountMd(base)
    await nextTick()
    await new Promise((r) => setTimeout(r, 50))

    const imgBefore = wrapper.find('.markdown-image-card img')
    expect(imgBefore.exists()).toBe(true)
    const srcBefore = imgBefore.attributes('src')
    const elBefore = imgBefore.element

    // 模拟流式：连续追加尾部文本
    for (let i = 1; i <= 5; i += 1) {
      await wrapper.setProps({ text: `${base}\n\n追加的第 ${i} 段` })
      await nextTick()
    }
    await new Promise((r) => setTimeout(r, 50))

    const imgAfter = wrapper.find('.markdown-image-card img')
    expect(imgAfter.exists()).toBe(true)
    // 同一个 DOM 元素（Vue 复用了节点，没有重建）
    expect(imgAfter.element).toBe(elBefore)
    // src 未被重新设置
    expect(imgAfter.attributes('src')).toBe(srcBefore)

    wrapper.unmount()
  })

  it('src 属性在整个流式过程中只被写入一次', async () => {
    const base = '![图](generated/b.png)'
    const wrapper = mountMd(base)
    await nextTick()
    await new Promise((r) => setTimeout(r, 50))

    const img = wrapper.find('.markdown-image-card img').element as HTMLImageElement
    const setter = vi.fn()
    // 拦截 src 写入：Vue 设置属性会走 setAttribute，这里监听属性变化
    const observer = new MutationObserver((records) => {
      for (const r of records) {
        if (r.type === 'attributes' && r.attributeName === 'src') setter()
      }
    })
    observer.observe(img, { attributes: true, attributeFilter: ['src'] })

    for (let i = 1; i <= 6; i += 1) {
      await wrapper.setProps({ text: `${base}\n\n段落 ${i}` })
      await nextTick()
    }
    await new Promise((r) => setTimeout(r, 80))
    observer.disconnect()

    // 关键断言：流式追加期间 src 没有被改动过
    expect(setter).not.toHaveBeenCalled()

    wrapper.unmount()
  })

  it('新增块不会导致已有图片重建', async () => {
    const wrapper = mountMd('![图](generated/c.png)')
    await nextTick()
    await new Promise((r) => setTimeout(r, 50))
    const before = wrapper.findAll('.markdown-image-card')
    expect(before.length).toBe(1)
    const el = before[0]!.element

    await wrapper.setProps({ text: '![图](generated/c.png)\n\n新的段落\n\n## 新标题' })
    await nextTick()
    await new Promise((r) => setTimeout(r, 50))

    const after = wrapper.findAll('.markdown-image-card')
    expect(after.length).toBe(1)
    expect(after[0]!.element).toBe(el)

    wrapper.unmount()
  })

  it('对照：整体替换文本（非追加）时图片会重建', async () => {
    const wrapper = mountMd('![图](generated/d.png)')
    await nextTick()
    await new Promise((r) => setTimeout(r, 50))
    const elBefore = wrapper.find('.markdown-image-card').element

    // 非追加：完全换一篇内容
    await wrapper.setProps({ text: '完全不同的内容\n\n![图](generated/d.png)' })
    await nextTick()
    await new Promise((r) => setTimeout(r, 50))

    const elAfter = wrapper.find('.markdown-image-card').element
    // 位置变了 → key 变了 → 允许重建（这是预期行为）
    expect(elAfter).not.toBe(elBefore)

    wrapper.unmount()
  })
})
