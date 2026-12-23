/**
 * GFM 裸 URL 的中文边界兼容。
 *
 * 必须同时覆盖 tokenizer 和 mdast 的兜底 linkify transform：前者可能把后面的
 * Markdown 一起吞进 URL，后者还会给 `[https://…，正文]` 这类文本补链接。
 * 不改源文本，也不事后截 <a>：正文继续由原来的行内语法解析，position 保持真实。
 */
import type { Root, RootContent, Text } from 'mdast'
import type { Extension as MdastExtension } from 'mdast-util-from-markdown'
import type { Construct, Extension as SyntaxExtension, State, Tokenizer } from 'micromark-util-types'

// micromark-extension-gfm 的聚合类型没有导入 autolink 子包的 token 扩展。
// 与上游 TokenTypeMap 同名同类型声明，避免把原生 token 强制断言成其它类型。
declare module 'micromark-util-types' {
  interface TokenTypeMap {
    literalAutolink: 'literalAutolink'
    literalAutolinkHttp: 'literalAutolinkHttp'
    literalAutolinkWww: 'literalAutolinkWww'
  }
}

// 只列出自然语言句读，不以 Unicode 标点类别或「所有汉字」截断 URL。
// 这些字符确实属于地址时，可用百分号编码、<URL> 或 [文字](URL) 消除歧义。
const SENTENCE_BOUNDARY = /[，。！？；：、“”‘’《》〈〉「」『』]/u
const PAIRS: Readonly<Record<string, string>> = {
  '(': ')', '[': ']', '{': '}',
  '（': '）', '【': '】', '〔': '〕', '［': '］', '｛': '｝',
}
const CLOSERS = new Set(Object.values(PAIRS))

/** 配对括号可以属于路径；只有未配对闭括号才结束链接。未闭合开括号沿用 GFM。 */
function boundaryOf(value: string): number {
  const closing: string[] = []
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]!
    if (SENTENCE_BOUNDARY.test(char)) return index
    const close = PAIRS[char]
    if (close !== undefined) closing.push(close)
    else if (CLOSERS.has(char)) {
      if (closing.pop() !== char) return index
    }
  }
  return value.length
}

/** 在新边界前同样剥掉 GFM 不链接的 ASCII 尾部句读，不剥配对的闭括号。 */
function prefixLength(value: string): number {
  const boundary = boundaryOf(value)
  return boundary === value.length
    ? boundary
    : value.slice(0, boundary).replace(/(?:[!"'*,.:;?_~]|&[a-z]+;)+$/iu, '').length
}

/**
 * 用原生构造做非消费探测，复用其域名、前置字符、标签上下文等校验。
 * 只有原生 URL 确实跨过中文边界时才接管；其余情况交回原生构造。
 */
function boundedAutolink(source: string, original: Construct, kind: 'literalAutolinkHttp' | 'literalAutolinkWww'): Construct {
  const tokenize: Tokenizer = function (effects, ok, nok) {
    let endOffset = 0

    const start: State = code => {
      effects.enter('literalAutolink')
      effects.enter(kind)
      return inside(code)
    }
    const inside: State = code => {
      if (this.now().offset === endOffset) {
        effects.exit(kind)
        effects.exit('literalAutolink')
        return ok(code)
      }
      effects.consume(code)
      return inside
    }

    return code => {
      const offset = this.now().offset
      const candidate = /^(?:https?:\/\/|www\.)[^\s]*/iu.exec(source.slice(offset))?.[0]
      // 先检查前缀，避免普通正文每个 h/w 都扫描到词尾；普通 URL 仍走原生状态机。
      if (candidate === undefined || prefixLength(candidate) === candidate.length) return nok(code)
      return effects.check({
        partial: true,
        tokenize(probeEffects, probeOk, probeNok) {
          return original.tokenize.call(this, probeEffects, next => {
            const last = this.events[this.events.length - 1]
            if (last?.[0] !== 'exit' || last[1].type !== 'literalAutolink') return probeNok(next)
            const raw = this.sliceSerialize(last[1])
            const length = prefixLength(raw)
            const schemeLength = /^(?:https?:\/\/|www\.)/iu.exec(raw)?.[0].length ?? raw.length
            // 原生会接受 `www.，正文`，但不能因此制造没有主机的 `www` 链接。
            if (length === raw.length || length <= schemeLength) return probeNok(next)
            endOffset = offset + length
            return probeOk(next)
          }, probeNok)
        },
      }, start, nok)(code)
    }
  }
  return { previous: original.previous, tokenize }
}

/**
 * 提前分开兜底 transform 会处理的 text；不重新 parse 已解码的文本，避免实体双解码。
 * 兜底 linkify 本来就会生成无 position 的 link/text，因此不为拆分文本捏造位置。
 * 显式链接（包括 <URL>、引用链接）的子树完全跳过。
 */
function splitFallbackText(root: Root): Root {
  const split = (node: Text): Text[] => {
    const pattern = /https?:\/\/|www\./giu
    const cuts: number[] = []
    let match: RegExpExecArray | null
    while ((match = pattern.exec(node.value)) !== null) {
      const candidate = /^[^\s]+/u.exec(node.value.slice(match.index))?.[0]
      if (candidate === undefined) continue
      const length = prefixLength(candidate)
      if (length < candidate.length && length > 0) cuts.push(match.index + length)
      // 在后缀里继续找下一条 URL，不让第一条的贪婪匹配遮住它。
      pattern.lastIndex = match.index + Math.max(length, match[0].length)
    }
    if (cuts.length === 0) return [node]
    const parts: Text[] = []
    let start = 0
    for (const end of [...cuts, node.value.length]) {
      if (end > start) parts.push({ type: 'text', value: node.value.slice(start, end) })
      start = end
    }
    return parts
  }

  const visit = (node: Root | RootContent): void => {
    if (node.type === 'link' || node.type === 'linkReference' || !('children' in node)) return
    const children = node.children as RootContent[]
    for (let index = 0; index < children.length; index += 1) {
      const child = children[index]!
      if (child.type === 'text') {
        const parts = split(child)
        children.splice(index, 1, ...parts)
        index += parts.length - 1
      } else visit(child)
    }
  }
  visit(root)
  return root
}

/** syntax 放在 gfm() 后，mdast 放在 gfmFromMarkdown() 前，覆盖两条自动链接路径。 */
export function cjkFriendlyAutolinks(source: string, gfmSyntax: SyntaxExtension): {
  syntax: SyntaxExtension
  mdast: MdastExtension
} {
  const text: NonNullable<SyntaxExtension['text']> = {}
  for (const code of [72, 104, 87, 119]) {
    const entry = gfmSyntax.text?.[code]
    const constructs = Array.isArray(entry) ? entry : entry === undefined ? [] : [entry]
    const http = code === 72 || code === 104
    const original = constructs.find(construct => construct.name === (http ? 'protocolAutolink' : 'wwwAutolink'))
    if (original !== undefined) {
      text[code] = boundedAutolink(source, original, http ? 'literalAutolinkHttp' : 'literalAutolinkWww')
    }
  }
  return { syntax: { text }, mdast: { transforms: [splitFallbackText] } }
}
