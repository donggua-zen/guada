import { describe, it, expect } from 'vitest'
import { createSSRApp } from 'vue'
import { renderToString } from '@vue/server-renderer'
import MarkdownText from './MarkdownText.vue'

/**
 * 组件化渲染的结构契约。
 *
 * 目的是钉住「输出的 DOM 结构与旧 marked 链路一致」——CSS 有几百行绑定在
 * 这些选择器上，结构一变样式就全崩。这里用 SSR 渲染（不需要 jsdom）：
 * 拿到的是真实组件产出，而不是手写的期望字符串。
 */

async function render(markdown: string, streaming = false): Promise<string> {
  const app = createSSRApp(MarkdownText, {
    text: markdown,
    sessionId: 's1',
    streaming,
  })
  // pnpm 依赖树里 vue 与 @vue/server-renderer 各自解析到一份 runtime-core 类型，
  // 结构完全相同但类型身份不同；这里断言为同一形状，避免为了类型统一去动依赖树。
  return await (renderToString as (input: unknown) => Promise<string>)(app)
}

describe('MarkdownText 基础结构', () => {
  it('段落、标题、强调', async () => {
    const html = await render('# 标题\n\n一段**加粗**文字')
    expect(html).toContain('<h1>标题</h1>')
    expect(html).toContain('<p>')
    expect(html).toContain('<strong>加粗</strong>')
  })

  it('根节点带 markdown-content 类（消费方 CSS 依赖）', async () => {
    const html = await render('文本')
    expect(html).toContain('class="markdown-content md-component-root"')
  })

  it('无序列表与有序列表', async () => {
    const ul = await render('- a\n- b')
    expect(ul).toContain('<ul>')
    expect(ul).toContain('<li>')

    const ol = await render('1. a\n2. b')
    expect(ol).toContain('<ol>')
  })

  it('引用块', async () => {
    const html = await render('> 引用内容')
    expect(html).toContain('<blockquote>')
  })

  it('行内代码与删除线', async () => {
    const html = await render('`code` 与 ~~删除~~')
    expect(html).toContain('<code>code</code>')
    expect(html).toContain('<del>删除</del>')
  })

  it('段落内的单个换行渲染成 <br>（对齐 marked 的 breaks:true）', async () => {
    const html = await render('第一行\n第二行')
    // 同一个段落，但软换行必须是 <br>——否则图片会跟在文字右侧不换行
    expect(html.match(/<p>/g)?.length).toBe(1)
    expect(html).toContain('<br>')
  })

  it('文字后紧跟图片时，图片被 <br> 推到下一行', async () => {
    const html = await render('A | 说明文字\n![图](generated/a.png)')
    expect(html).toContain('<br>')
    // br 必须在图片卡片之前
    const brIndex = html.indexOf('<br>')
    const cardIndex = html.indexOf('markdown-image-card')
    expect(brIndex).toBeGreaterThan(-1)
    expect(cardIndex).toBeGreaterThan(brIndex)
  })

  it('代码块内的换行不受 breaks 影响', async () => {
    const html = await render('```js\nconst a = 1\nconst b = 2\n```')
    // 代码块里不能出现 <br>（应该是原样的换行字符）
    expect(html).not.toContain('<br>')
    // 高亮后 token 被 span 包裹，按关键字与符号分别断言
    expect(html).toContain('hljs-keyword')
    expect(html).toContain('a = ')
  })
})

describe('MarkdownText 代码块（CSS 契约）', () => {
  it('产出 .custom-code-block 结构', async () => {
    const html = await render('```js\nconst a = 1\n```')
    expect(html).toContain('class="custom-code-block"')
    expect(html).toContain('class="code-header"')
    expect(html).toContain('class="code-language"')
    expect(html).toContain('class="code-scroll"')
    expect(html).toContain('copy-code-button')
    expect(html).toContain('code-wrap-button')
  })

  it('长代码块带 is-collapsible 与展开按钮', async () => {
    const lines = Array.from({ length: 20 }, (_, i) => `line${i}`).join('\n')
    const html = await render('```js\n' + lines + '\n```')
    expect(html).toContain('is-collapsible')
    expect(html).toContain('code-expand')
  })

  it('短代码块不带折叠控件', async () => {
    const html = await render('```js\nconst a = 1\n```')
    expect(html).not.toContain('is-collapsible')
    expect(html).not.toContain('code-expand')
  })

  it('语言标识被清洗（防属性逃逸）', async () => {
    const html = await render('```js" onload="x\ncode\n```')
    expect(html).not.toContain('onload')
  })
})

describe('MarkdownText 表格（CSS 契约）', () => {
  it('产出 .custom-table-block 与 _align 属性', async () => {
    const html = await render('| a | b |\n| --- | --- |\n| 1 | 2 |')
    expect(html).toContain('class="custom-table-block"')
    expect(html).toContain('_align')
    expect(html).toContain('<thead>')
    expect(html).toContain('<tbody>')
  })
})

describe('MarkdownText 图片', () => {
  it('图片渲染成卡片结构（不是裸 img），下方不显示说明文字', async () => {
    const html = await render('![说明](generated/a.png)')
    expect(html).toContain('class="markdown-image-card"')
    expect(html).not.toContain('markdown-image-card__caption')
  })

  it('连续两张图合并成画廊', async () => {
    const html = await render('![a](generated/a.png)\n\n![b](generated/b.png)')
    expect(html).toContain('md-image-gallery')
    // 画廊内两张卡片
    expect(html.match(/markdown-image-card"/g)?.length).toBe(2)
  })

  it('越界路径渲染成「图片不可用」占位，不发请求', async () => {
    const html = await render('![x](../../secret.png)')
    expect(html).toContain('markdown-image-card__blocked')
  })
})

describe('MarkdownText 数学公式（KaTeX）', () => {
  it('行内 $...$ 渲染成 KaTeX', async () => {
    const html = await render('质能方程 $E=mc^2$')
    expect(html).toContain('markdown-math-inline')
    expect(html).toContain('class="katex"')
    expect(html).toContain('katex-mathml')
  })

  it('行内 \\(...\\) 渲染成 KaTeX', async () => {
    const html = await render('\\(a^2+b^2=c^2\\)')
    expect(html).toContain('markdown-math-inline')
    expect(html).toContain('class="katex"')
  })

  it('块级 $$...$$ 渲染成 KaTeX display', async () => {
    const html = await render('$$\nx=1\n$$')
    expect(html).toContain('markdown-math-block')
    expect(html).toContain('katex-display')
  })

  it('单行 $$...$$ 渲染成 KaTeX display', async () => {
    const html = await render('$$x=1$$')
    expect(html).toContain('markdown-math-block')
    expect(html).toContain('katex-display')
  })

  it('块级 \\[...\\] 渲染成 KaTeX display', async () => {
    const html = await render('\\[\nx=1\n\\]')
    expect(html).toContain('markdown-math-block')
    expect(html).toContain('katex-display')
  })

  it('```math 围栏结算后按块级公式渲染', async () => {
    const html = await render('```math\n\\frac{1}{2}\n```')
    expect(html).toContain('markdown-math-block')
    expect(html).toContain('katex-display')
    expect(html).not.toContain('custom-code-block')
  })

  it('```math 围栏流式中保持代码块，结算后才排版', async () => {
    const html = await render('```math\n\\frac{1}{2}\n```', true)
    expect(html).toContain('custom-code-block')
    expect(html).not.toContain('katex')
  })

  it('非法 TeX 以红色错误文本降级而不是抛异常', async () => {
    const html = await render('$\\notacommand{x}$')
    // KaTeX 在 throwOnError:false 下把未知命令渲染成红色文本（不是 katex-error 类）
    expect(html).toContain('#cc0000')
    expect(html).toContain('\\notacommand')
  })

  it('KaTeX 不信任 \\href 的 javascript: 目标', async () => {
    const html = await render('$\\href{javascript:alert(1)}{x}$')
    expect(html).not.toContain('href="javascript:')
  })
})

describe('MarkdownText 流式行为', () => {
  it('追加文本只新增节点，已有节点结构不变', async () => {
    const first = await render('第一段', true)
    const second = await render('第一段\n\n第二段', true)
    expect(first).toContain('第一段')
    expect(second).toContain('第一段')
    expect(second).toContain('第二段')
    expect(second.match(/<p>/g)?.length).toBe(2)
  })

  it('流式语法不渲染数学，结算语法渲染', async () => {
    const streaming = await render('$$\nx=1\n$$', true)
    const settled = await render('$$\nx=1\n$$', false)
    expect(streaming).not.toContain('markdown-math-block')
    expect(streaming).not.toContain('class="katex"')
    expect(settled).toContain('markdown-math-block')
    expect(settled).toContain('class="katex"')
    expect(settled).toContain('katex-display')
  })
})
