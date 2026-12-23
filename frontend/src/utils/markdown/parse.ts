/**
 * 对话正文 Markdown 的两种 mdast 语法。
 *
 * 两套语法必须各自内部一致——增量尾部解析、一次性解析、
 * 纯文本投影，对「块从哪里开始、到哪里结束」的判断要完全一致。
 * 结算语法 = 流式语法 + 数学扩展，两者只可能在 TeX 定界符处不同：
 * 流式时不认 `$$` 块（避免半截公式闪 KaTeX 报错），结算后才认。
 */

import type { Root } from 'mdast'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { mathFromMarkdown } from 'mdast-util-math'
import { gfm } from 'micromark-extension-gfm'
import { math } from 'micromark-extension-math'
import { cjkFriendlyStrong } from './cjkFriendlyStrong'
import { mathCompatibility } from './mathCompatibility'
import { recoverLocalImages } from './localImageSyntax'
import { windowsPathDestinations } from './windowsPathDestinations'
import { cjkFriendlyAutolinks } from './autolinkBoundaries'

/** GFM 删除线要求 `~~`；单个 `~` 保持字面量（如区间 `10~20`）。 */
const gfmOptions = { singleTilde: false }

/**
 * 解析 GFM（流式语法：不含数学，避免半截 TeX 在流式中闪 KaTeX 报错）。
 * @param text - Markdown 源。
 * @returns mdast 根节点。
 */
export function parseGfm(text: string): Root {
  const gfmSyntax = gfm(gfmOptions)
  const autolinks = cjkFriendlyAutolinks(text, gfmSyntax)
  return recoverLocalImages(fromMarkdown(text, {
    extensions: [gfmSyntax, autolinks.syntax, cjkFriendlyStrong()],
    mdastExtensions: [autolinks.mdast, gfmFromMarkdown(), windowsPathDestinations()],
  }), text)
}

/**
 * 解析 GFM + TeX 数学（含兼容定界符，结算语法）。
 * @param text - Markdown 源。
 * @returns mdast 根节点。
 */
export function parseGfmWithMath(text: string): Root {
  const gfmSyntax = gfm(gfmOptions)
  const autolinks = cjkFriendlyAutolinks(text, gfmSyntax)
  return recoverLocalImages(fromMarkdown(text, {
    extensions: [gfmSyntax, autolinks.syntax, cjkFriendlyStrong(), mathCompatibility(), math()],
    mdastExtensions: [autolinks.mdast, gfmFromMarkdown(), mathFromMarkdown(), windowsPathDestinations()],
  }), text)
}
