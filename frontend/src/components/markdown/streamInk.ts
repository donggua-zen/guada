/// <reference lib="es2022.intl" />
import type { ObjectDirective } from 'vue'

// 只改变文字的绘制颜色，不拆 Text 节点、不延迟 Markdown 提交或触碰布局。
const FADE_MS = 180
const STAGGER_MS = 24
const MAX_SPREAD_MS = 120
const LEVELS = 20 // 对应 MarkdownText.vue 的 ::highlight 色阶
const TAIL_LIMIT = 180
const SKIP = 'br,pre,code,table,.custom-code-block,.custom-table-block,.katex,.markdown-image-card,img,svg,video,button,textarea'

type Input = { source: object; text: string; generation: number }
type Slice = { node: Text; after: number }
type Glyph = { node: Text; start: number; end: number }
type Ink = { root: HTMLElement; range: StaticRange; at: number }

/** 只读末尾一小段；复杂块作为分界符，不遍历高亮代码、表格或媒体子树。 */
function readTail(root: HTMLElement) {
  const slices: Slice[] = []
  let text = ''
  function visit(node: Node) {
    if (node.nodeType === Node.TEXT_NODE) {
      const leaf = node as Text
      const offset = Math.max(0, leaf.length + text.length - TAIL_LIMIT)
      slices.push({ node: leaf, after: text.length })
      text = leaf.data.slice(offset) + text
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      if ((node as Element).matches(SKIP)) {
        text = '\ufffc' + text
        return
      }
      for (let child = node.lastChild; child && text.length < TAIL_LIMIT; child = child.previousSibling) visit(child)
    }
  }
  visit(root)
  return { text, slices: slices.reverse() }
}

/** 源码增量和可见增量不总等长（换行、强调标记等）。无法确认旧前缀时直接显示。 */
function appendedLength(before: string, after: string, added: string): number {
  // 纯追加优先，避免长串重复文字被误判成没有变化。
  if (after.endsWith(added) && before.endsWith(after.slice(0, -added.length))) return added.length
  if (!before) return Math.min(after.length, added.length)
  const limit = Math.min(added.length, after.length - Math.min(6, before.length))
  for (let n = 0; n <= limit; n++) {
    if (before.endsWith(after.slice(0, after.length - n))) return n
  }
  return 0
}

// 从右侧记录的长度映射回各 Text 的局部偏移；按字素切分，不拆开 emoji 和组合字符。
function newGlyphs(slices: Slice[], count: number, segmenter: Intl.Segmenter): Glyph[] {
  const glyphs: Glyph[] = []
  for (const { node, after } of slices) {
    if (after >= count) continue
    const offset = Math.max(0, node.length - TAIL_LIMIT)
    const from = node.length - (count - after)
    for (const { index, segment } of segmenter.segment(node.data.slice(offset))) {
      const start = offset + index
      if (start >= from && segment.trim()) glyphs.push({ node, start, end: start + segment.length })
    }
  }
  return glyphs
}

/** CSS.highlights 是文档级的。各面板共享一条帧循环，结束时只撤销属于该正文的范围。 */
function createPainter(doc: Document) {
  const win = doc.defaultView
  if (!win?.CSS?.highlights || !win.Highlight || !win.StaticRange || !win.Intl?.Segmenter ||
      !win.matchMedia || !win.requestAnimationFrame ||
      !win.CSS.supports?.('color', 'color-mix(in srgb, currentColor 40%, transparent)')) return

  const registry = win.CSS.highlights
  const reduce = win.matchMedia('(prefers-reduced-motion: reduce), (forced-colors: active)')
  const segmenter = new win.Intl.Segmenter(undefined, { granularity: 'grapheme' })
  const enabled = () => !reduce.matches && !doc.hidden && doc.getSelection()?.isCollapsed !== false
  let pending: Ink[] = []
  let active = new Set<string>()
  let frame: number | undefined

  const paint = () => {
    const now = win.performance.now()
    const levels = new Map<string, StaticRange[]>()
    if (!enabled()) pending = []
    pending = pending.filter(({ range, at }) => {
      const age = (now - at) / FADE_MS
      const leaf = range.startContainer as Text
      if (age >= 1 || !leaf.isConnected || range.endOffset > leaf.length) return false
      const u = Math.max(0, age)
      const key = `gd-stream-ink-${Math.floor(LEVELS * u * u * (3 - 2 * u))}`
      const group = levels.get(key)
      if (group) group.push(range)
      else levels.set(key, [range])
      return true
    })
    for (const key of active) if (!levels.has(key)) registry.delete(key)
    for (const [key, ranges] of levels) registry.set(key, new win.Highlight(...ranges))
    active = new Set(levels.keys())
    if (pending.length && frame === undefined) {
      frame = win.requestAnimationFrame(() => { frame = undefined; paint() })
    } else if (!pending.length) {
      if (frame !== undefined) win.cancelAnimationFrame(frame)
      frame = undefined
      doc.removeEventListener('visibilitychange', paint)
      reduce.removeEventListener('change', paint)
    }
  }

  function clear(root: HTMLElement) {
    if (!pending.some(item => item.root === root)) return
    pending = pending.filter(item => item.root !== root)
    paint()
  }

  const reveal = (root: HTMLElement, glyphs: Glyph[]) => {
    // 例如半截表头转成 table：旧 Text 此刻已经卸载，即使本批没有可渐显的字也要清理。
    if (!glyphs.length) {
      if (pending.length) paint()
      return
    }
    const now = win.performance.now()
    // 快速输出最多分成八组，整批错峰不超过 120ms，不排打字机队列。
    const width = Math.ceil(glyphs.length / 8)
    const groups = Math.ceil(glyphs.length / width)
    const spread = Math.min(MAX_SPREAD_MS, (glyphs.length - 1) * STAGGER_MS)
    for (let i = 0; i < glyphs.length;) {
      const first = glyphs[i]!
      const group = Math.floor(i / width)
      let last = i
      while (last + 1 < (group + 1) * width && glyphs[last + 1]?.node === first.node) last++
      const range = new win.StaticRange({
        startContainer: first.node, startOffset: first.start,
        endContainer: first.node, endOffset: glyphs[last]!.end,
      })
      pending.push({ root, range, at: now + spread * group / Math.max(1, groups - 1) })
      i = last + 1
    }
    if (frame === undefined) {
      doc.addEventListener('visibilitychange', paint)
      reduce.addEventListener('change', paint)
    }
    paint()
  }
  return { segmenter, enabled, reveal, clear }
}

const painters = new WeakMap<Document, ReturnType<typeof createPainter>>()
const tails = new WeakMap<HTMLElement, string>()
const seen = new WeakSet<object>()

function update(root: HTMLElement, { value, oldValue }: { value: Input | null; oldValue: Input | null }) {
  const doc = root.ownerDocument
  if (!value) {
    if (oldValue) clear(root)
    return
  }
  if (!painters.has(doc)) painters.set(doc, createPainter(doc))
  const painter = painters.get(doc)
  if (!painter) return
  const same = oldValue?.source === value.source && oldValue.generation === value.generation
  const previous = same ? oldValue.text.length : 0
  const length = value.text.length - previous
  if (same && !length) return
  const before = tails.get(root) ?? ''
  const tail = readTail(root)
  tails.set(root, tail.text)
  const replay = seen.has(value.source)
  seen.add(value.source)
  // 复用解析器已有的 generation 判定整篇替换，不在这里再次比较全部正文。
  if ((!same && (oldValue || replay || length > 20)) || length <= 0 || length > 96 || !painter.enabled()) {
    painter.clear(root)
    return
  }
  const count = appendedLength(before, tail.text, value.text.slice(previous))
  painter.reveal(root, newGlyphs(tail.slices, count, painter.segmenter))
}

function clear(root: HTMLElement) {
  if (!tails.delete(root)) return
  painters.get(root.ownerDocument)?.clear(root)
}

export const vStreamInk: ObjectDirective<HTMLElement, Input | null> = {
  mounted: update,
  updated: update,
  beforeUnmount: clear,
}
