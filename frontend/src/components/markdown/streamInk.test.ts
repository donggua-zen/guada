// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, mount } from '@vue/test-utils'
import MarkdownText from './MarkdownText.vue'

vi.mock('@/services/ApiService', () => ({ apiService: {} }))

// jsdom 没有绘制层。使用真实 Markdown DOM，记录提交给 CSS Highlight 的范围和时刻。
const highlights = new Map<string, Set<StaticRange>>()
const motion = Object.assign(new EventTarget(), { matches: false })
const frames = new Map<number, FrameRequestCallback>()
let clock = 0
let nextId = 1
function step(ms: number) {
  clock += ms
  const callbacks = [...frames.values()]
  frames.clear()
  callbacks.forEach(cb => cb(clock))
}
function ink() {
  return [...highlights].flatMap(([key, ranges]) => [...ranges].map(range => ({
    key,
    node: range.startContainer,
    text: (range.startContainer as Text).data.slice(range.startOffset, range.endOffset),
  })))
}
function body(text: string, source: object = {}) {
  return mount(MarkdownText, {
    props: { text, sessionId: 'stream', streaming: true, streamInkSource: source },
    attachTo: document.body,
  })
}

beforeAll(() => {
  vi.stubGlobal('CSS', { highlights, supports: () => true })
  vi.stubGlobal('Highlight', class extends Set<StaticRange> {
    constructor(...ranges: StaticRange[]) { super(ranges) }
  })
  vi.stubGlobal('matchMedia', () => motion)
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    frames.set(nextId, cb)
    return nextId++
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  vi.spyOn(window.performance, 'now').mockImplementation(() => clock)
})
enableAutoUnmount(afterEach)
afterEach(() => {
  motion.matches = false
  document.getSelection()?.removeAllRanges()
  highlights.clear()
  frames.clear()
})
afterAll(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('助手流式正文渐次显现', () => {
  it('只着色新字，不拆 DOM；每组 180ms，字素间错开 24ms，结束后不留帧', async () => {
    const wrapper = body('原文')
    step(400)
    const leaf = wrapper.get('p').element.firstChild
    await wrapper.setProps({ text: '原文春👩‍💻风' })
    expect(wrapper.get('p').element.firstChild).toBe(leaf)
    expect(wrapper.get('p').element.childNodes).toHaveLength(1)
    expect(ink().map(g => g.text)).toEqual(['春', '👩‍💻', '风'])
    expect(wrapper.text()).toBe('原文春👩‍💻风')
    step(90)
    expect(new Set(ink().map(g => g.key)).size).toBe(3)
    step(90)
    expect(ink().map(g => g.text)).toEqual(['👩‍💻', '风'])
    step(48)
    expect(highlights.size).toBe(0)
    expect(frames.size).toBe(0)
  })

  it('新批次不重启动画，快速重复输出最多八组、300ms 内全部显现', async () => {
    const base = '重复'.repeat(200)
    const wrapper = body(base)
    expect(ink()).toHaveLength(0)
    await wrapper.setProps({ text: base + '重复' })
    step(150)
    await wrapper.setProps({ text: base + '重复'.repeat(25) })
    step(55)
    expect(ink()).toHaveLength(8)
    expect(ink().map(g => g.text).join('')).toBe('重复'.repeat(24))
    step(245)
    expect(ink()).toHaveLength(0)
    await wrapper.setProps({ text: base + '重复'.repeat(125) })
    expect(ink()).toHaveLength(0)
  })

  it('跨加粗节点只处理新增文字，代码与表格不参与', async () => {
    const wrapper = body('已有正文')
    step(400)
    await wrapper.setProps({ text: '已有正文**新字**和`代码`' })
    expect(ink().map(g => g.text).join('')).toBe('新字和')
    step(400)
    await wrapper.setProps({ text: '已有正文**新字**和`代码`\n\n```js\nconst a = 1\n```\n\n| A |\n|---|\n| B |' })
    expect(wrapper.find('table').exists()).toBe(true)
    expect(wrapper.find('pre').exists()).toBe(true)
    expect(ink()).toHaveLength(0)
  })

  it('未闭合的表头改为表格时，当次更新就撤销已卸载文字的范围', async () => {
    const wrapper = body('| 场景 | 结果 |')
    expect(ink().length).toBeGreaterThan(0)
    await wrapper.setProps({ text: '| 场景 | 结果 |\n| --- | --- |\n| 示例 | 1 |' })
    expect(wrapper.find('table').exists()).toBe(true)
    expect(ink()).toHaveLength(0)
    expect(frames.size).toBe(0)
  })

  it('同一正文重挂、非追加改写与流结束都直接显示，不重播旧字', async () => {
    const source = {}
    const first = body('小段', source)
    expect(ink()).toHaveLength(2)
    first.unmount()
    expect(ink()).toHaveLength(0)
    const second = body('小段', source)
    expect(ink()).toHaveLength(0)
    await second.setProps({ text: '小段追加' })
    expect(ink()).toHaveLength(2)
    await second.setProps({ text: '改成另一段' })
    expect(ink()).toHaveLength(0)
    await second.setProps({ text: '改成另一段。' })
    await second.setProps({ text: '改成另一段。完整正文', streaming: false })
    expect(second.text()).toBe('改成另一段。完整正文')
    expect(ink()).toHaveLength(0)
    expect(frames.size).toBe(0)
  })

  it('并行面板独立清理，不覆盖其他高亮或非助手 Markdown', async () => {
    const other = new Set<StaticRange>()
    highlights.set('search-result', other)
    const a = body('甲')
    const b = body('乙')
    mount(MarkdownText, { props: { sessionId: 's', text: '普通文档', streaming: true }, attachTo: document.body })
    expect(ink().map(g => g.text)).toEqual(['甲', '乙'])
    expect(frames.size).toBe(1)
    await a.setProps({ streaming: false })
    expect(ink().map(g => g.text)).toEqual(['乙'])
    b.unmount()
    expect(highlights.get('search-result')).toBe(other)
    expect(frames.size).toBe(0)
  })

  it('系统减少动态效果时立即清除，之后的新文字才重新参与', async () => {
    const wrapper = body('开始')
    motion.matches = true
    motion.dispatchEvent(new Event('change'))
    expect(ink()).toHaveLength(0)
    await wrapper.setProps({ text: '开始输出' })
    expect(frames.size).toBe(0)
    motion.matches = false
    await wrapper.setProps({ text: '开始输出后续' })
    expect(ink().map(g => g.text)).toEqual(['后', '续'])
    const range = document.createRange()
    range.selectNodeContents(wrapper.get('p').element)
    document.getSelection()?.addRange(range)
    step(10)
    expect(ink()).toHaveLength(0)
  })
})
