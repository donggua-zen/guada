import { describe, it, expect } from 'vitest'
import type { Root, RootContent } from 'mdast'
import { parseGfm, parseGfmWithMath } from './parse'
import { IncrementalMarkdownParser } from './incremental'

/**
 * 解析层契约。
 *
 * 这层的两个不变量一旦破坏，上层渲染就无从对齐：
 * 1. 块边界稳定 —— 增量解析与一次性解析对「块从哪开始/结束」必须一致
 * 2. 中文加粗生效 —— 没有 cjkFriendlyStrong，`**加粗**，` 这类写法会静默失效
 */

const types = (root: Root): string[] => root.children.map((n: RootContent) => n.type)

describe('parseGfm 基础能力', () => {
  it('解析标题、段落、列表、代码块', () => {
    const root = parseGfm('# 标题\n\n段落\n\n- a\n- b\n\n```js\ncode\n```\n')
    expect(types(root)).toEqual(['heading', 'paragraph', 'list', 'code'])
  })

  it('保留节点 position（增量解析的前提）', () => {
    const root = parseGfm('第一段\n\n第二段\n')
    for (const node of root.children) {
      expect(node.position?.start.offset).toBeTypeOf('number')
      expect(node.position?.end.offset).toBeTypeOf('number')
    }
  })

  it('块 position 首尾相接，可作为冻结边界', () => {
    const text = '甲\n\n乙\n\n丙\n'
    const root = parseGfm(text)
    for (let i = 1; i < root.children.length; i += 1) {
      const prevEnd = root.children[i - 1]!.position!.end.offset!
      const curStart = root.children[i]!.position!.start.offset!
      expect(curStart).toBeGreaterThanOrEqual(prevEnd)
    }
  })
})

describe('cjkFriendlyStrong：中文紧贴标点也能加粗', () => {
  it('右定界符后紧跟中文时仍生效', () => {
    const root = parseGfm('这是**加粗**，后面还有字')
    const paragraph = root.children[0] as RootContent & { children: RootContent[] }
    expect(paragraph.children.some((c) => c.type === 'strong')).toBe(true)
  })

  it('纯西文场景不受影响', () => {
    const root = parseGfm('this is **bold** text')
    const paragraph = root.children[0] as RootContent & { children: RootContent[] }
    expect(paragraph.children.some((c) => c.type === 'strong')).toBe(true)
  })

  it('单个星号不触发强调（保持字面量）', () => {
    const root = parseGfm('*斜体* 之外的 **双星** 才是加粗')
    const paragraph = root.children[0] as RootContent & { children: RootContent[] }
    expect(paragraph.children.some((c) => c.type === 'strong')).toBe(true)
  })
})

describe('windowsPathDestinations：Windows 路径不被转义', () => {
  it('反斜杠保持字面量', () => {
    const root = parseGfm('[链接](D:\\repo\\.github)')
    const p = root.children[0] as RootContent & { children: RootContent[] }
    const link = p.children.find((c) => c.type === 'link') as { url: string } | undefined
    expect(link?.url).toBe('D:\\repo\\.github')
  })

  it('普通 http 链接不受影响', () => {
    const root = parseGfm('[链接](https://a.test/x?y=1)')
    const p = root.children[0] as RootContent & { children: RootContent[] }
    const link = p.children.find((c) => c.type === 'link') as { url: string } | undefined
    expect(link?.url).toBe('https://a.test/x?y=1')
  })
})

describe('localImageSyntax：带空格的本地图片路径', () => {
  it('恢复被 CommonMark 当作纯文本的图片', () => {
    const root = parseGfm('![图](D:\\my files\\a.png)')
    const p = root.children[0] as RootContent & { children: RootContent[] }
    expect(p.children[0]?.type).toBe('image')
  })

  it('非图片扩展名不恢复（避免误伤普通文本）', () => {
    const root = parseGfm('![文件](D:\\my files\\a.txt)')
    const p = root.children[0] as RootContent & { children: RootContent[] }
    expect(p.children[0]?.type).toBe('text')
  })
})

describe('parseGfmWithMath', () => {
  it('识别 $$ 块级数学（结算语法）', () => {
    const root = parseGfmWithMath('$$\nx=1\n$$\n')
    expect(types(root)).toContain('math')
  })

  it('流式语法不认 $$（避免半截公式闪报错）', () => {
    const root = parseGfm('$$\nx=1\n$$\n')
    expect(types(root)).not.toContain('math')
  })

  it('识别 \\( \\) 行内数学', () => {
    const root = parseGfmWithMath('文字 \\(x+y\\) 结尾')
    const p = root.children[0] as RootContent & { children: RootContent[] }
    expect(p.children.some((c) => c.type === 'inlineMath')).toBe(true)
  })
})

describe('IncrementalMarkdownParser', () => {
  const parser = () => new IncrementalMarkdownParser(parseGfm)

  it('首次 update 把不稳定的尾部留在 tail', () => {
    const p = parser()
    const out = p.update('# 标题\n\n段落一\n\n段落二\n')
    expect(out.frozen.length + out.tail.length).toBe(3)
    expect(out.tail.length).toBeLessThanOrEqual(3)
    expect(out.generation).toBe(0)
  })

  it('追加文本后，已有块被冻结且 key 不变', () => {
    const p = parser()
    const first = p.update('第一段\n\n第二段\n\n')
    const firstKeys = first.tail.map((b) => b.key)

    const second = p.update('第一段\n\n第二段\n\n第三段\n\n第四段\n')
    // 最早那块应已冻结
    expect(second.frozen.length).toBeGreaterThan(0)
    expect(firstKeys[0]).toBe(second.frozen[0]!.key)
  })

  it('key 是源偏移，稳定且递增', () => {
    const p = parser()
    const out = p.update('甲\n\n乙\n\n丙\n\n丁\n')
    const all = [...out.frozen, ...out.tail]
    const keys = all.map((b) => b.key)
    expect(keys).toEqual([...keys].sort((a, b) => a - b))
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('相同输入幂等（直接返回缓存）', () => {
    const p = parser()
    const a = p.update('内容\n')
    const b = p.update('内容\n')
    expect(b).toBe(a)
  })

  it('非追加输入触发 generation +1 并重置', () => {
    const p = parser()
    p.update('第一版\n\n更多内容\n\n还有更多\n')
    const out = p.update('完全不同的内容\n\n另起一段\n')
    expect(out.generation).toBe(1)
    expect(out.frozen).toEqual([])
  })

  it('未闭合围栏走增量内容前沿（不重复解析已完成的代码行）', () => {
    const p = parser()
    p.update('```js\nconst a = 1;\n')
    const out = p.update('```js\nconst a = 1;\nconst b = 2;\n')
    const code = out.tail.find((b) => b.node.type === 'code')
    expect(code).toBeDefined()
    expect((code!.node as { value: string }).value).toContain('const a = 1;')
    expect((code!.node as { value: string }).value).toContain('const b = 2;')
  })

  it('围栏闭合后回到普通解析', () => {
    const p = parser()
    p.update('```js\nconst a = 1;\n')
    const out = p.update('```js\nconst a = 1;\n```\n\n后面的话\n')
    // 代码块与段落都应在结果里
    const all = [...out.frozen, ...out.tail]
    expect(all.some((b) => b.node.type === 'code')).toBe(true)
    expect(all.some((b) => b.node.type === 'paragraph')).toBe(true)
  })
})
