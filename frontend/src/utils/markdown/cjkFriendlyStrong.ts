/**
 * `这是**“重点”**示例` 的两对星号都夹在汉字和标点之间，CommonMark
 * 默认不能按预期配对。聊天（micromark）与预览（Marked）对双星号放宽这两处边界。
 */
import { Tokenizer as MarkedTokenizer, type MarkedExtension } from 'marked'
import { attention } from 'micromark-core-commonmark'
import { unicodePunctuation } from 'micromark-util-character'
import { classifyCharacter } from 'micromark-util-classify-character'
import { codes, constants } from 'micromark-util-symbol'
import type { Construct, Extension, State, Tokenizer } from 'micromark-util-types'

const cjkCharacter = new RegExp([
  '\\p{Script_Extensions=Han}',
  '\\p{Script_Extensions=Hiragana}',
  '\\p{Script_Extensions=Katakana}',
  '\\p{Script_Extensions=Hangul}',
  '\\p{Script_Extensions=Bopomofo}',
].join('|'), 'u')

function isCjkCharacter(code: number | null): boolean {
  return code !== null && code >= 0 && cjkCharacter.test(String.fromCodePoint(code))
}

const tokenizeCjkFriendlyAttention: Tokenizer = function (effects, ok, nok) {
  const configuredAttentionMarkers = this.parser.constructs.attentionMarkers.null
  if (configuredAttentionMarkers === undefined) {
    throw new Error('micromark CommonMark attention markers are unavailable')
  }
  const attentionMarkers = configuredAttentionMarkers
  const previous = this.previous
  const before = classifyCharacter(previous)
  let marker: number | null = codes.eof

  return start

  function start(code: number | null): State | undefined {
    if (code !== codes.asterisk) return nok(code)
    marker = code
    effects.enter('attentionSequence')
    return inside(code)
  }

  function inside(code: number | null): State | undefined {
    if (code === marker) {
      effects.consume(code)
      return inside
    }

    const token = effects.exit('attentionSequence')
    const after = classifyCharacter(code)
    const commonMarkOpen = !after || (after === constants.characterGroupPunctuation && Boolean(before))
      || attentionMarkers.includes(code)
    const commonMarkClose = !before
      || (before === constants.characterGroupPunctuation && Boolean(after))
      || attentionMarkers.includes(previous)
    const markerCount = token.end.offset - token.start.offset
    const cjkStrongOpen = markerCount >= 2
      && isCjkCharacter(previous)
      && unicodePunctuation(code)
    const cjkStrongClose = markerCount >= 2
      && unicodePunctuation(previous)
      && isCjkCharacter(code)
    const open = commonMarkOpen || cjkStrongOpen
    const close = commonMarkClose || cjkStrongClose

    token._open = open
    token._close = close
    return ok(code)
  }
}

const cjkFriendlyAttention: Construct = {
  name: 'cjkFriendlyAttention',
  resolveAll: attention.resolveAll,
  tokenize: tokenizeCjkFriendlyAttention,
}

const cjkFriendlyStrongExtension: Extension = {
  text: { [codes.asterisk]: cjkFriendlyAttention },
}

/**
 * 为 `fromMarkdown` 提供「标点定界的 CJK 加粗」语法扩展。
 * @returns micromark 语法扩展。
 */
export function cjkFriendlyStrong(): Extension {
  return cjkFriendlyStrongExtension
}

/** 只调整 Marked 判断星号边界的上下文，配对、嵌套和取原文仍由它处理。 */
export const markedCjkFriendlyStrong: MarkedExtension = {
  tokenizer: {
    emStrong(src, maskedSrc, prevChar) {
      // `是**“`：允许标点作为加粗内容的首字符，其他情况按默认规则。
      if (!src.startsWith('**') || !prevChar || !cjkCharacter.test(prevChar)) return false
      return MarkedTokenizer.prototype.emStrong.call(this, src, maskedSrc)
    },
  },
  hooks: {
    emStrongMask(maskedSrc) {
      if (!maskedSrc.includes('**')) return maskedSrc
      // `”**示`：在匹配闭合星号的掩码里把标点视为普通文字。不要覆盖 * / _
      // 定界符；按 UTF-16 等长替换，确保 emoji 后的 token 偏移仍能正确切回原文。
      return maskedSrc.replace(/(?![*_])[\p{P}\p{S}](?=\*{2,}([^*\s]))/gu, (mark, next: string) =>
        cjkCharacter.test(next) ? 'a'.repeat(mark.length) : mark,
      )
    },
  },
}
