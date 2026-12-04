/**
 * 保留写成 Windows 路径的 Markdown 目标里的反斜杠。
 *
 * CommonMark 会把目标里的 `\.` / `\_` 当成转义字符，
 * 于是 `D:\repo\.github` 会解析成 `D:\repo.github`（丢了反斜杠）。
 * 这里对「看起来是 Windows 路径」的目标，把每个反斜杠都变成字面量，
 * 同时仍解码 `&amp;` 这类字符引用；其它目标不受影响。
 */

import type { Definition, Image, Link } from 'mdast'
import type { CompileContext, Extension, Token } from 'mdast-util-from-markdown'
import { decodeString } from 'micromark-util-decode-string'

/**
 * 原始目标是 Windows 路径的判定：含反斜杠、无 URL scheme，
 * 且要么没有 `/`，要么反斜杠后面紧跟字母或数字（CommonMark 读不出这种转义）。
 * 盘符不算 scheme。
 */
function isWindowsPath(raw: string): boolean {
  return raw.includes('\\') && !/^[a-z][a-z\d+.-]+:/iu.test(raw)
    && (!raw.includes('/') || /\\[\p{L}\p{N}]/u.test(raw))
}

function exitDestination(this: CompileContext, token: Token): void {
  const parsed = this.resume()
  const raw = this.sliceSerialize(token)
  // 不用 `at(-1)` / `replaceAll`：tsconfig 的 lib 是 ES2020（前者属 ES2022、后者属 ES2021）。
  const node = this.stack[this.stack.length - 1] as Link | Image | Definition
  // 把每个反斜杠加倍后全部成为字面量；字符引用仍会正常解码。
  node.url = isWindowsPath(raw) ? decodeString(raw.replace(/\\/g, '\\\\')) : parsed
}

/**
 * @returns mdast 扩展。
 */
export function windowsPathDestinations(): Extension {
  return { exit: { resourceDestinationString: exitDestination, definitionDestinationString: exitDestination } }
}
