// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import ReadOnlyCodeView from './ReadOnlyCodeView.vue'

/**
 * 只读代码视图
 *
 * 只锁两件事：短文本逐行渲染、超出行数上限时给出截断提示。
 * 高亮本身属于 hljs 的职责，不在这里断言颜色。
 */

const i18n = createI18n({
  legacy: false,
  locale: 'zh-CN',
  messages: { 'zh-CN': { knowledge: { preview: { sourceTruncated: '已截断，仅显示前 {n} 行' } } } },
})

function render(props: { content: string; extension?: string }) {
  return mount(ReadOnlyCodeView, {
    props,
    global: { plugins: [i18n] },
  })
}

describe('ReadOnlyCodeView', () => {
  it('短文本：逐行渲染，不显示截断提示', () => {
    const wrapper = render({ content: '# 标题\n\n正文', extension: 'md' })
    const lines = wrapper.findAll('.ro-code-line')
    expect(lines).toHaveLength(3)
    expect(lines[0].text()).toContain('标题')
    expect(wrapper.find('.ro-code-truncated').exists()).toBe(false)
  })

  it('超过行数上限：只渲染前 400 行并给出截断提示', () => {
    const content = Array.from({ length: 500 }, (_, i) => `line ${i}`).join('\n')
    const wrapper = render({ content, extension: 'txt' })

    expect(wrapper.findAll('.ro-code-line')).toHaveLength(400)
    expect(wrapper.find('.ro-code-truncated').text()).toContain('400')
  })

  it('空内容不渲染任何行', () => {
    const wrapper = render({ content: '', extension: '' })
    expect(wrapper.findAll('.ro-code-line')).toHaveLength(0)
  })

  it('扩展名带不带点都能识别（不因漏补点而崩）', () => {
    const wrapper = render({ content: 'const a = 1', extension: '.ts' })
    expect(wrapper.find('.ro-code-line').exists()).toBe(true)
  })
})
