/**
 * Append-only incremental block parser for streaming Markdown.
 *
 * 零运行时依赖，仅 `import type` mdast。
 *
 * 背景：每个 chunk 都对累积全文重新解析，代价是最终长度的平方级。CommonMark
 * 的块解析是行级的，追加文本只可能重塑解析前沿（最后一块）——更早的块已经定稿。
 * 因此这里冻结除尾部 {@link UNSTABLE_TAIL_BLOCKS} 块之外的所有块，只重新解析尾部。
 * 末尾未闭合的围栏无法作为块冻结，于是用第二级前沿：已完成的代码行不再重解析，
 * 只有最后一个完整行加当前半行回到语法里。
 *
 * 冻结边界取自解析器自己吐出的 `position` 偏移。切点选在最后一个被冻结块的
 * **end offset**（而不是下一块的 start）：后者会跳过最多三个空格的有效缩进，
 * 丢掉无害，但用前者的 end 能把块间空行留在尾部，切片源保持原样。
 *
 * 已知偏差（任何前缀冻结方案共有）：micromark 在解析时文档级解析引用式链接与
 * 脚注定义，定义落在冻结边界另一侧时，链接会暂时按字面渲染，直到结算时的全量
 * 解析自愈。
 */

import type { Code, Root, RootContent } from 'mdast'

/**
 * 保持不稳定的尾部块数。追加文本最多重塑最后一块；保留倒数第二块作安全余量，
 * 让冻结决策不必推理解析前沿本身。
 */
const UNSTABLE_TAIL_BLOCKS = 2

/** 一个顶层 mdast 块 + 跨 chunk 稳定的渲染 key。 */
export interface PositionedBlock {
  /** 解析出的块。其内部 position 相对于它所在的解析切片。 */
  readonly node: RootContent
  /**
   * 该块在完整源文本中的起始偏移。从块首次出现到被冻结始终保持不变，
   * 因此框架按 key 复用实例而不是重建——这正是图片不闪烁的基础。
   */
  readonly key: number
}

/** 一次 {@link IncrementalMarkdownParser.update} 的结果。 */
export interface IncrementalBlocks {
  /** 不会再变化的块；每代内单调增长。 */
  readonly frozen: readonly PositionedBlock[]
  /** 被重新解析的不稳定尾部（最多 {@link UNSTABLE_TAIL_BLOCKS} 块，流式时可能更多）。 */
  readonly tail: readonly PositionedBlock[]
  /** 非追加输入丢弃冻结前缀时 +1；调用方据此丢弃按它做键的缓存。 */
  readonly generation: number
}

/**
 * 块的渲染 key：它在源文本中的绝对起始偏移。
 * 无 position 的节点退化为负序号——只可能出现在尾部（冻结必须有 position），
 * 真实语法总会吐 position，走不到这条分支。
 */
function blockKey(node: RootContent, base: number, index: number): number {
  const offset = node.position?.start.offset
  return offset === undefined ? -(index + 1) : base + offset
}

interface OpenFenceState {
  readonly marker: '`' | '~'
  readonly markerLength: number
  readonly syntheticPrefix: string
  readonly codeIndex: number
  readonly frozen: readonly PositionedBlock[]
  readonly tail: readonly PositionedBlock[]
  readonly pendingStart: number
  readonly valuePrefix: string
  readonly end: { readonly line: number; readonly column: number; readonly offset: number }
  readonly endedWithCarriageReturn: boolean
}

/** 返回 `start` 之后（含）第一个行终止符的位置，CRLF 算一对。 */
function lineTerminatorEnd(text: string, start: number): number | undefined {
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]
    if (char === '\n') return index + 1
    if (char === '\r') return text[index + 1] === '\n' ? index + 2 : index + 1
  }
  return undefined
}

/**
 * 最后一个完整行之前的源前缀长度。把那一行留在当前半行旁边，
 * 语法才能保持它「以换行结尾」的语义。
 */
function committableLinePrefixLength(text: string): number {
  let previousEnd = 0
  let end = 0
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (char === '\n') {
      previousEnd = end
      end = index + 1
      continue
    }
    if (char !== '\r' || index + 1 >= text.length) continue
    if (text[index + 1] === '\n') index += 1
    previousEnd = end
    end = index + 1
  }
  return previousEnd
}

/** 结束非空可提交前缀的确切源终止符。 */
function trailingLineTerminator(text: string): '\n' | '\r' | '\r\n' {
  return text.endsWith('\r\n') ? '\r\n' : text.endsWith('\r') ? '\r' : '\n'
}

/** `text` 的某个逻辑行上是否存在 CommonMark 闭合围栏。 */
function containsClosingFence(text: string, marker: '`' | '~', markerLength: number): boolean {
  let start = 0
  while (start <= text.length) {
    let end = start
    while (end < text.length && text[end] !== '\n' && text[end] !== '\r') end += 1
    const line = text.slice(start, end)
    let indent = 0
    while (indent < 3 && line[indent] === ' ') indent += 1
    let run = indent
    while (line[run] === marker) run += 1
    if (run - indent >= markerLength && /^[ \t]*$/.test(line.slice(run))) return true
    if (end === text.length) return false
    start = text[end] === '\r' && text[end + 1] === '\n' ? end + 2 : end + 1
  }
  return false
}

/** 推进一个 mdast point，把被 chunk 切开的 CRLF 当作一个换行。 */
function advancePoint(
  point: OpenFenceState['end'],
  appended: string,
  precededByCarriageReturn: boolean,
): OpenFenceState['end'] {
  let line = point.line
  let column = point.column
  let afterCarriageReturn = precededByCarriageReturn
  for (const char of appended) {
    if (char === '\n') {
      if (!afterCarriageReturn) line += 1
      column = 1
      afterCarriageReturn = false
      continue
    }
    if (char === '\r') {
      line += 1
      column = 1
      afterCarriageReturn = true
      continue
    }
    column += 1
    afterCarriageReturn = false
  }
  return { line, column, offset: point.offset + appended.length }
}

/**
 * 只追加语义的增量解析器。一个实例累积一个流式文档；非追加输入会重置它。
 */
export class IncrementalMarkdownParser {
  private prevText = ''
  private tailStart = 0
  private frozen: PositionedBlock[] = []
  private generation = 0
  private cached: IncrementalBlocks | null = null
  private openFence: OpenFenceState | null = null

  /** @param parse - 与渲染方共享的语法，保证边界判断一致。 */
  constructor(private readonly parse: (text: string) => Root) {}

  /** 用调用方语法解析一段未闭合围栏的内容。 */
  private fenceValue(state: Pick<OpenFenceState, 'syntheticPrefix'>, text: string): string | undefined {
    const root = this.parse(`${state.syntheticPrefix}${text}`)
    if (root.children.length !== 1) return undefined
    const node = root.children[0] as RootContent
    return node.type === 'code' ? node.value : undefined
  }

  /** 识别尾部最后一块是否解析器确认的未闭合围栏，并准备其增量内容前沿。 */
  private openFenceState(
    text: string,
    base: number,
    tail: readonly PositionedBlock[],
    frozen: readonly PositionedBlock[],
  ): OpenFenceState | null {
    const codeIndex = tail.length - 1
    const block = tail[codeIndex]
    if (block?.node.type !== 'code') return null
    const node = block.node
    const startOffset = node.position?.start.offset
    const end = node.position?.end
    if (startOffset === undefined || end?.offset === undefined) return null
    if (base + end.offset !== text.length) return null
    const source = text.slice(base)
    const previousLf = source.lastIndexOf('\n', startOffset - 1)
    const previousCr = source.lastIndexOf('\r', startOffset - 1)
    const lineStart = Math.max(previousLf, previousCr) + 1
    const terminatorEnd = lineTerminatorEnd(source, startOffset)
    if (terminatorEnd === undefined) return null
    if (terminatorEnd === source.length && source.endsWith('\r')) return null
    const openingLine = source.slice(lineStart, terminatorEnd).replace(/[\r\n]+$/, '')
    const opening = /^( {0,3})(`{3,}|~{3,})/.exec(openingLine)
    if (opening === null) return null
    const indent = opening[1] as string
    const run = opening[2] as string
    if (lineStart + indent.length !== startOffset) return null
    const marker = run[0] as '`' | '~'
    const contentStart = base + terminatorEnd
    const content = text.slice(contentStart)
    if (containsClosingFence(content, marker, run.length)) return null
    const syntheticPrefix = `${indent}${run}\n`
    const stableLength = committableLinePrefixLength(content)
    const stableValue = stableLength === 0
      ? ''
      : this.fenceValue({ syntheticPrefix }, content.slice(0, stableLength))
    if (stableValue === undefined) return null
    const pendingStart = contentStart + stableLength
    const stableSource = content.slice(0, stableLength)
    const valuePrefix = stableLength === 0 ? '' : `${stableValue}${trailingLineTerminator(stableSource)}`
    const pendingValue = this.fenceValue({ syntheticPrefix }, text.slice(pendingStart))
    if (pendingValue === undefined || `${valuePrefix}${pendingValue}` !== node.value) return null
    return {
      marker,
      markerLength: run.length,
      syntheticPrefix,
      codeIndex,
      frozen,
      tail,
      pendingStart,
      valuePrefix,
      end: { line: end.line, column: end.column, offset: end.offset },
      endedWithCarriageReturn: text.endsWith('\r'),
    }
  }

  /** 扩展已识别的未闭合围栏，不再解析其已完成的内容前缀。 */
  private updateOpenFence(
    state: OpenFenceState,
    text: string,
    previousText: string,
  ): IncrementalBlocks | undefined {
    const pending = text.slice(state.pendingStart)
    if (containsClosingFence(pending, state.marker, state.markerLength)) return undefined
    const pendingValue = this.fenceValue(state, pending)
    if (pendingValue === undefined) return undefined
    const stableLength = committableLinePrefixLength(pending)
    const stableValue = stableLength === 0
      ? ''
      : this.fenceValue(state, pending.slice(0, stableLength))
    if (stableValue === undefined) return undefined
    const block = state.tail[state.codeIndex] as PositionedBlock
    const previousNode = block.node as Code & { position: NonNullable<Code['position']> }
    const end = advancePoint(
      state.end,
      text.slice(previousText.length),
      state.endedWithCarriageReturn,
    )
    const node: Code = {
      ...previousNode,
      value: `${state.valuePrefix}${pendingValue}`,
      position: { start: previousNode.position.start, end },
    }
    const tail = state.tail.map((entry, index) => index === state.codeIndex ? { ...entry, node } : entry)
    const cached = {
      frozen: state.frozen,
      tail,
      generation: this.generation,
    }
    this.openFence = {
      ...state,
      tail,
      pendingStart: state.pendingStart + stableLength,
      valuePrefix: stableLength === 0
        ? state.valuePrefix
        : `${state.valuePrefix}${stableValue}${trailingLineTerminator(pending.slice(0, stableLength))}`,
      end,
      endedWithCarriageReturn: text.endsWith('\r'),
    }
    return cached
  }

  /**
   * 折叠当前累积文本，返回冻结/尾部拆分。
   * 对相同输入幂等（直接返回上一次结果），因此从渲染路径重复调用是安全的。
   * @param text - 完整的累积 Markdown 源。
   * @returns 带流式稳定 key 的冻结块与尾部块。
   */
  update(text: string): IncrementalBlocks {
    if (this.cached !== null && text === this.prevText) return this.cached
    // 每次 update 做一次 O(前缀) 的 memcmp 是刻意的：可靠的分叉检测必须验证整个
    // 保留前缀，而 startsWith 比解析快两个数量级——正是本类要消除的成本。
    if (!text.startsWith(this.prevText)) {
      this.prevText = ''
      this.tailStart = 0
      this.frozen = []
      this.openFence = null
      this.generation += 1
    }
    const previousText = this.prevText
    if (previousText !== '' && this.openFence !== null) {
      const incremental = this.updateOpenFence(this.openFence, text, previousText)
      if (incremental !== undefined) {
        this.prevText = text
        this.cached = incremental
        return incremental
      }
      this.openFence = null
    }
    this.prevText = text
    const base = this.tailStart
    const blocks = this.parse(text.slice(base)).children
    let firstUnstable = Math.max(0, blocks.length - UNSTABLE_TAIL_BLOCKS)
    if (firstUnstable > 0) {
      const cutEnd = blocks[firstUnstable - 1]?.position?.end.offset
      if (cutEnd === undefined) {
        // 语法不吐 position 就没有可切的边界：整篇留在尾部，不做猜测。
        firstUnstable = 0
      } else {
        for (const node of blocks.slice(0, firstUnstable)) {
          this.frozen.push({ node, key: blockKey(node, base, this.frozen.length) })
        }
        this.tailStart = base + cutEnd
      }
    }
    const tail = blocks.slice(firstUnstable).map((node, index) => ({
      node,
      key: blockKey(node, base, index),
    }))
    this.cached = { frozen: [...this.frozen], tail, generation: this.generation }
    this.openFence = this.openFenceState(text, base, tail, this.cached.frozen)
    return this.cached
  }
}
