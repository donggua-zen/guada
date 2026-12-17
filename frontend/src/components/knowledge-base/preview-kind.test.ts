import { describe, expect, it } from 'vitest'
import {
  isMarkdownFile,
  isUnplayableMedia,
  normalizeExt,
  resolveKbPreviewKind,
} from './preview-kind'

/**
 * 知识库预览分流
 *
 * 重点锁两件事：
 * 1. **不带点的扩展名**（`KBFile.fileExtension` 就是这个形态）必须与带点同结果——
 *    `getPreviewKind` 内部按 `'.mp4'` 匹配，漏补点会让所有文件落 fallback；
 * 2. md 必须是独立一类（`getPreviewKind` 里它归在 text），否则知识库不会渲染它。
 */

const file = (fileExtension: string) => ({ fileExtension } as never)

describe('normalizeExt', () => {
  it('去点、转小写、去空白', () => {
    expect(normalizeExt('MD')).toBe('md')
    expect(normalizeExt('.Mp4')).toBe('mp4')
    expect(normalizeExt('  .Json ')).toBe('json')
    expect(normalizeExt(null)).toBe('')
  })
})

describe('resolveKbPreviewKind', () => {
  it.each([
    ['md', 'markdown'],
    ['.md', 'markdown'],
    ['MARKDOWN', 'markdown'],
    ['png', 'image'],
    ['jpg', 'image'],
    ['jpeg', 'image'],
    ['gif', 'image'],
    ['webp', 'image'],
    ['mp4', 'video'],
    ['webm', 'video'],
    ['mov', 'video'],
    ['mkv', 'video'],
    ['mp3', 'audio'],
    ['wav', 'audio'],
    ['pdf', 'pdf'],
    ['txt', 'text'],
    ['ts', 'text'],
    ['json', 'text'],
    ['svg', 'text'],
    ['html', 'text'],
    ['zip', 'unsupported'],
    ['exe', 'unsupported'],
    ['avi', 'unsupported'],
    ['docx', 'fallback'],
    ['xlsx', 'fallback'],
    ['', 'fallback'],
  ])('%s → %s', (ext, expected) => {
    expect(resolveKbPreviewKind(file(ext))).toBe(expected)
  })

  it('不带点与带点结果一致（锁住 getPreviewKind 需要补点这个坑）', () => {
    for (const ext of ['mp4', 'png', 'mp3', 'pdf', 'zip', 'ts']) {
      expect(resolveKbPreviewKind(file(ext))).toBe(resolveKbPreviewKind(file(`.${ext}`)))
    }
  })

  it('空文件/空后缀落 fallback（交给 preview-text）', () => {
    expect(resolveKbPreviewKind(null)).toBe('fallback')
    expect(resolveKbPreviewKind(file(''))).toBe('fallback')
  })
})

describe('isMarkdownFile', () => {
  it('md / markdown 大小写与点号都认', () => {
    expect(isMarkdownFile(file('md'))).toBe(true)
    expect(isMarkdownFile(file('.MD'))).toBe(true)
    expect(isMarkdownFile(file('markdown'))).toBe(true)
    expect(isMarkdownFile(file('txt'))).toBe(false)
    expect(isMarkdownFile(null)).toBe(false)
  })
})

describe('isUnplayableMedia', () => {
  it('只有浏览器解不了的容器才为真', () => {
    expect(isUnplayableMedia(file('avi'))).toBe(true)
    expect(isUnplayableMedia(file('wmv'))).toBe(true)
    expect(isUnplayableMedia(file('mp4'))).toBe(false)
    expect(isUnplayableMedia(file(''))).toBe(false)
  })
})
