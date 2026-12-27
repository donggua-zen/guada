import { describe, expect, it } from 'vitest'
import { createMarkedInstance, usePreviewMarkdown } from './useMarkdown'

describe('Markdown 预览的中文加粗', () => {
  const { parseMarkdown } = usePreviewMarkdown()

  it.each([
    ['这是**“重点内容”**示例。', '这是<strong>“重点内容”</strong>示例。'],
    ['阅读**《示例》**。', '阅读<strong>《示例》</strong>。'],
    ['**注意：**请保存', '<strong>注意：</strong>请保存'],
    ['先**（保存）**再**“打开”**文件', '先<strong>（保存）</strong>再<strong>“打开”</strong>文件'],
    ['这是**重点**，然后是 **bold**。', '这是<strong>重点</strong>，然后是 <strong>bold</strong>。'],
  ])('保留标点与原始间距：%s', (source, expected) => {
    expect(parseMarkdown(source).trim()).toBe(`<p>${expected}</p>`)
  })

  it('在链接、行内代码和多字节符号周围保留正确的原文边界', () => {
    const html = parseMarkdown('看**[文档](./a.md)**和**“`a**b`”**示例，**成功🎉**继续。')
    expect(html).toMatch(/看<strong><a [^>]*href="\.\/a\.md"[^>]*>文档<\/a><\/strong>和/)
    expect(html).toContain('和<strong>“<code>a**b</code>”</strong>示例，<strong>成功🎉</strong>继续。')
  })

  it('分块渲染同样识别加粗，缓存键仍使用原文', () => {
    const marked = createMarkedInstance({ escapeHtml: true })
    const source = '这是**“重点”**示例。'
    const tokens = marked.lexer(source)
    expect(tokens[0]?.raw).toBe(source)
    expect(marked.parser(tokens)).toContain('这是<strong>“重点”</strong>示例。')
  })

  it.each(['这是*“单星”*示例。', '前** 空格 **后。', 'A**“word”**B。', '这是**“未闭合'])('保持原有字面量：%s', source => {
    expect(parseMarkdown(source).trim()).toBe(`<p>${source}</p>`)
  })

  it('不改写转义、行内代码或围栏代码', () => {
    const html = parseMarkdown('这是\\*\\*“原文”\\*\\*示例。`这是**“代码”**示例`\n\n```text\n这是**“原文”**示例\n```')
    expect(html).not.toContain('<strong>')
    expect(html).toContain('这是**“原文”**示例。<code>这是**“代码”**示例</code>')
    expect(html).toContain('这是**“原文”**示例</code></pre>')
  })
})
