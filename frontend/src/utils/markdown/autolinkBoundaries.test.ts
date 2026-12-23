import { describe, expect, it } from 'vitest'
import type { Link, Root, RootContent } from 'mdast'
import { parseGfm, parseGfmWithMath } from './parse'
import { IncrementalMarkdownParser } from './incremental'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { gfm } from 'micromark-extension-gfm'

const nativeGfm = (source: string): Root => fromMarkdown(source, {
  extensions: [gfm({ singleTilde: false })],
  mdastExtensions: [gfmFromMarkdown()],
})

function linksOf(root: Root | RootContent): Link[] {
  if (root.type === 'link') return [root]
  return 'children' in root ? root.children.flatMap(child => linksOf(child)) : []
}

function textOf(node: Root | RootContent): string {
  if ('value' in node) return node.value
  return 'children' in node ? node.children.map(child => textOf(child)).join('') : ''
}

const url = 'http://127.0.0.1:8905/'

describe.each([
  ['流式语法', parseGfm],
  ['结算语法', parseGfmWithMath],
] as const)('%s：裸 URL 中文边界', (_name, parse) => {
  it.each([
    `挑选平台已经重启（${url}），正在使用新数据。`,
    `挑选平台已经重启 (${url})，正在使用新数据。`,
    `挑选平台已经重启（${url}）， 正在使用新数据。`,
    `访问 ${url}，正在使用新数据。`,
    `访问 ${url}。下一句。`,
    `访问 ${url})正在使用新数据。`,
    `访问 ${url}】正在使用新数据。`,
  ])('不将标点和后续正文纳入链接：%s', source => {
    const root = parse(source)
    expect(linksOf(root).map(link => link.url)).toEqual([url])
    expect(linksOf(root).map(link => textOf(link))).toEqual([url])
    expect(textOf(root)).toBe(source)
  })

  it.each(['，', '。', '！', '？', '；', '：', '、', '“', '”', '‘', '’', '《', '》', '「', '」'])('将中文句读 %s 作为边界', punctuation => {
    expect(linksOf(parse(`${url}${punctuation}说明文字`)).map(link => link.url)).toEqual([url])
  })

  it('同样修正 www 裸链接，保留默认协议', () => {
    const root = parse('查看 www.example.com/中文，后面是正文。')
    expect(linksOf(root).map(link => link.url)).toEqual(['http://www.example.com/中文'])
    expect(textOf(root)).toBe('查看 www.example.com/中文，后面是正文。')
  })

  it.each([
    'https://example.com/中文目录/测试?q=中文&name=张三#结果',
    'https://example.com/wiki/示例_(测试)',
    'https://example.com/中文（测试）',
    'https://example.com/中文%EF%BC%8C参数%E3%80%82',
    'https://example.com/中文[测试]',
    'https://example.com/中文((测试))',
    'https://example.com/中文😀',
    'https://localhost:3000/中文',
  ])('保留合法中文内容、配对括号及编码标点：%s', target => {
    expect(linksOf(parse(`访问 ${target}，后面正文。`)).map(link => link.url)).toEqual([target])
  })

  it.each([
    '[查看](https://example.com/中文，参数。)',
    '[https://example.com/中文，参数。](https://example.com/中文，参数。)',
    '<https://example.com/中文，参数。>',
  ])('显式链接的地址和文字不被裁剪：%s', source => {
    expect(linksOf(parse(source)).map(link => link.url)).toEqual(['https://example.com/中文，参数。'])
  })

  it('不改变引用链接、邮箱、行内代码或围栏代码', () => {
    const root = parse('[查看][目标]\n\n[目标]: https://example.com/中文，参数。\n\n邮箱 a@example.com\n\n`https://example.com/，正文`\n\n```text\nhttps://example.com/，正文\n```')
    expect(linksOf(root).map(link => link.url)).toEqual(['mailto:a@example.com'])
    expect(root.children.some(node => node.type === 'code' && node.value === 'https://example.com/，正文')).toBe(true)
  })

  it('从被误吞的后缀恢复 Markdown 和第二条裸链接', () => {
    const root = parse(`${url}，**说明**，https://other.test/中文。`)
    expect(linksOf(root).map(link => link.url)).toEqual([url, 'https://other.test/中文'])
    const paragraph = root.children[0]
    expect(paragraph?.type).toBe('paragraph')
    if (paragraph?.type !== 'paragraph') throw new Error('expected paragraph')
    expect(paragraph.children.some(node => node.type === 'strong' && textOf(node) === '说明')).toBe(true)
    expect(textOf(root)).toBe(`${url}，说明，https://other.test/中文。`)
  })

  it('保持 URL 中的字符引用语义，并正确解析后缀实体', () => {
    const root = parse('https://example.com/?a=1&amp;b=2，正文&amp;amp;。')
    expect(linksOf(root).map(link => link.url)).toEqual(['https://example.com/?a=1&amp;b=2'])
    expect(textOf(root)).toBe('https://example.com/?a=1&amp;b=2，正文&amp;。')
  })

  it.each([
    'https\\://example.com/中文，正文&amp;amp;。',
    'http&#x73;://example.com/中文，正文&amp;amp;。',
    'https:\\/\\/example.com/中文，正文&amp;amp;。',
    '[https://example.com/中文，正文&amp;amp;。]',
  ])('修正 GFM transform 的无 position 链接，不重复解码：%s', source => {
    const root = parse(source)
    expect(linksOf(root).map(link => link.url)).toEqual(['https://example.com/中文'])
    const label = source.startsWith('[') ? '[https://example.com/中文，正文&amp;。]' : 'https://example.com/中文，正文&amp;。'
    expect(textOf(root)).toBe(label)
  })

  it('兜底 transform 不将同段第二个 URL 吞回第一个链接', () => {
    const root = parse('[https://a.test/a，https://b.test/b。正文]')
    expect(linksOf(root).map(link => link.url)).toEqual(['https://a.test/a', 'https://b.test/b'])
    expect(textOf(root)).toBe('[https://a.test/a，https://b.test/b。正文]')
  })

  it('后缀的闭合加粗符仍交回原行内语法解析', () => {
    const root = parse(`${url}，**粗体**`)
    const paragraph = root.children[0]
    if (paragraph?.type !== 'paragraph') throw new Error('expected paragraph')
    expect(paragraph.children.some(node => node.type === 'strong' && textOf(node) === '粗体')).toBe(true)
    expect(textOf(root)).toBe(`${url}，粗体`)
  })

  it('后缀里的显式链接仍保留自己的地址和中文标点', () => {
    const root = parse(`${url}，[说明](https://b.test/中文，参数)`)
    expect(linksOf(root).map(link => link.url)).toEqual([url, 'https://b.test/中文，参数'])
    expect(textOf(root)).toBe(`${url}，说明`)
  })

  it.each([
    ['HTTPS://EXAMPLE.COM/中文，后文', 'HTTPS://EXAMPLE.COM/中文'],
    ['WWW.EXAMPLE.COM/中文，后文', 'http://WWW.EXAMPLE.COM/中文'],
  ])('大写协议或 WWW：%s', (source, target) => {
    expect(linksOf(parse(source)).map(link => link.url)).toEqual([target])
  })

  it.each([
    'http://a.test/path?x=1#abc',
    'www.example.com/中文',
    'https://example.com/中文（测试）',
    'https://a.test/a%EF%BC%8Cb',
    '<https://example.com/中文，正文>',
    '[网址](https://a.test/中文，正文)',
    '`https://a.test/，正文`',
    'a@example.com',
    'www.，正文',
  ])('正常链接及显式语法与原生 AST/position 一致：%s', source => {
    expect(parse(source)).toEqual(nativeGfm(source))
  })

  it('不扩展原生未支持的 IPv6 裸链接（尖括号链接仍可用）', () => {
    const bare = 'http://[::1]:8905/中文'
    expect(linksOf(parse(`${bare}，正文`))).toEqual(linksOf(nativeGfm(`${bare}，正文`)))
    expect(linksOf(parse(`<${bare}>，正文`)).map(link => link.url)).toEqual([bare])
  })

  it('修正后的节点 position 与源偏移一致（含 CRLF、列表缩进和 emoji）', () => {
    const source = `前言\r\n\r\n- 😀（${url}），**说明**，https://other.test/中文。`
    const root = parse(source)
    const visit = (node: Root | RootContent) => {
      if (node.type === 'link' || node.type === 'text') {
        expect(node.position).toBeDefined()
        const { start, end } = node.position!
        expect(source.slice(start.offset, end.offset)).toBe(node.type === 'link' ? textOf(node) : node.value)
        expect(start.line).toBe(3)
        expect(start.column).toBe(start.offset! - source.lastIndexOf('\n', start.offset!))
      }
      if ('children' in node) node.children.forEach(child => visit(child))
    }
    // 只检查第三行的列表，第一段不属于修正范围。
    visit(root.children[1]!)
  })
})

it('流式追加、冻结与结算后得到相同链接范围', () => {
  const parser = new IncrementalMarkdownParser(parseGfm)
  const source = `第一段\n\n挑选平台已经重启（${url}），正在使用新数据。\n\n第三段\n\n第四段\n`
  for (let length = 1; length <= source.length; length += 1) {
    const out = parser.update(source.slice(0, length))
    const incremental = [...out.frozen, ...out.tail].flatMap(block => linksOf(block.node).map(link => link.url))
    expect(incremental).toEqual(linksOf(parseGfm(source.slice(0, length))).map(link => link.url))
  }
  expect(linksOf(parseGfmWithMath(source)).map(link => link.url)).toEqual([url])
})
