// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import ProcessGroupView from '@/components/chat/ProcessGroupView.vue'
import FileChangesBar from '@/components/chat/message-item/FileChangesBar.vue'
import MarkdownContent from '@/components/ui/MarkdownContent.vue'
import MarkdownText from '@/components/markdown/MarkdownText.vue'
import type { DisplayGroup } from './messageUtils'
import { clearDisclosureForTurn, disclosureSize, resetDisclosureState } from './disclosureState'
import * as state from './turnInteractionState'

vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
vi.mock('@vicons/fluent', () => ({ ChevronDown12Regular: { render: () => null } }))
vi.mock('@/services/ApiService', () => ({ apiService: {} }))
vi.mock('@/utils/htmlBrowser', () => ({ resolveHtmlLink: () => null, openHtmlInBrowser: vi.fn() }))
vi.mock('@/components/ui/toastService', () => ({ toast: {} }))
vi.mock('@/utils/toolDisplay', () => ({}))
vi.mock('@/composables/useFileIcon', () => ({}))
vi.mock('@/components/icons/toolIcons', () => ({ ToolGenericIcon: { render: () => null } }))
vi.mock('@/components/chat/EventCard.vue', () => ({ default: { render: () => null } }))
vi.mock('@/components/chat/message-item/MessageThinkingSection.vue', () => ({ default: { render: () => null } }))
vi.mock('@/components/chat/message-item/MessageToolCalls.vue', () => ({ default: { render: () => null } }))

const session = { sessionId: 's', turnId: 't' }
const global = { directives: { tooltip: () => {} } }
const source = { id: 'block', content: null, state: { isStreaming: false } }
const fence = '```text\n' + 'abc\n'.repeat(16) + '```'
const body = `${fence}\n\n${fence}`

afterEach(() => {
  resetDisclosureState()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

describe('回合卸载与重挂', () => {
  it('正文内相同围栏按位置区分；同长度替换、跨会话和删除回合不复用', async () => {
    const group: DisplayGroup = {
      id: 'g', type: 'content', isCollapsible: false, isExpanded: true,
      items: [{ id: 'body', type: 'content', content: body, source }],
    }
    const open = () => mount(ProcessGroupView, { global, props: { ...session, group, isStreaming: false, isActive: false } })
    const first = open()
    await first.findAll('.code-wrap-button')[0]!.trigger('click')
    await first.findAll('.code-expand')[1]!.trigger('click')
    first.unmount()
    const next = open()
    expect(next.findAll('.code-wrap-button').map(b => b.attributes('aria-pressed'))).toEqual(['true', 'false'])
    expect(next.findAll('.code-expand').map(b => b.attributes('aria-expanded'))).toEqual(['false', 'true'])
    expect(next.findAll('.custom-code-block')[1]!.classes()).toContain('is-expanded')
    await next.setProps({ sessionId: 'other' })
    expect(next.find('.is-expanded, .is-wrap').exists()).toBe(false)
    await next.setProps({ ...session, group: { ...group, items: [{ ...group.items[0]!, content: body.replace('abc', 'xyz') }] } })
    expect(next.find('.is-expanded, .is-wrap').exists()).toBe(false)
    next.unmount()
    clearDisclosureForTurn('t')
    expect(disclosureSize()).toBe(0)
  })

  it('增量切片中的代码块在结算、重挂后仍命中绝对偏移，追加不重复计算正文版本', async () => {
    const version = vi.spyOn(state, 'interactionVersion')
    const props = { sessionId: 's', codeStateKey: state.turnPartKey('t', 's', 'body', 'id') }
    const first = mount(MarkdownText, { props: { ...props, text: 'A\n\nB\n\nC', streaming: true } })
    let text = `A\n\nB\n\nC\n\n> ${fence.replace(/\n/g, '\n> ')}`
    await first.setProps({ text })
    await first.get('.code-expand').trigger('click')
    version.mockClear()
    for (const piece of ['\n\n尾', '部', '\n\n段落']) {
      text += piece
      await first.setProps({ text })
    }
    expect(version).not.toHaveBeenCalled()
    await first.setProps({ streaming: false })
    expect(first.get('.custom-code-block').classes()).toContain('is-expanded')
    first.unmount()
    const next = mount(MarkdownText, { props: { ...props, text } })
    expect(next.get('.custom-code-block').classes()).toContain('is-expanded')
    next.unmount()
  })

  it('流式期间重挂保留选择，但结算时整篇替换不得迁移旧选择', async () => {
    const props = { sessionId: 's', codeStateKey: state.turnPartKey('t', 's', 'body', 'id'), text: fence, streaming: true }
    const first = mount(MarkdownText, { props })
    await first.get('.code-wrap-button').trigger('click')
    first.unmount()
    const next = mount(MarkdownText, { props })
    expect(next.get('.custom-code-block').classes()).toContain('is-wrap')
    await next.setProps({ text: fence.replace('abc', 'xyz'), streaming: false })
    expect(next.get('.custom-code-block').classes()).not.toContain('is-wrap')
    next.unmount()
  })

  it('未指定正文键的 Markdown 沿用事件委托，不写跨挂载表', async () => {
    const plain = mount(MarkdownContent, { props: { content: fence, sessionId: 's' } })
    await plain.get('.code-wrap-button').trigger('click')
    expect(plain.get('.custom-code-block').classes()).toContain('is-wrap')
    plain.unmount()
    expect(disclosureSize()).toBe(0)
  })

  it.each([124, 0])('组内离底位置 %i 按面板保存，在跟随前恢复，主动收起后重置', async (readingTop) => {
    let resize!: () => void
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: () => void) { resize = cb }
      observe() {}
      disconnect() {}
    })
    const panel = document.createElement('div')
    panel.dataset.gdSlot = 'conversation'
    const group: DisplayGroup = {
      id: 'g', type: 'process', isCollapsible: true, isExpanded: false,
      items: [{ id: 'step', type: 'think', reasoningContent: 'x'.repeat(4000), source }],
    }
    const open = async (attachTo: HTMLElement = panel) => {
      const view = mount(ProcessGroupView, { attachTo, global, props: { ...session, group, isActive: true, isStreaming: true } })
      const el = view.get('.process-group__body-scroll').element as HTMLElement
      let top = 0
      Object.defineProperties(el, {
        scrollHeight: { value: 1000 }, clientHeight: { value: 400 },
        scrollTop: { get: () => top, set: (value: number) => { top = Math.min(600, value) } },
      })
      await nextTick()
      return { view, el }
    }
    const first = await open()
    expect(first.el.scrollTop).toBe(600)
    first.el.scrollTop = readingTop
    first.el.dispatchEvent(new Event('scroll'))
    first.view.unmount()
    const other = await open(panel.cloneNode() as HTMLElement)
    expect(other.el.scrollTop).toBe(600)
    other.view.unmount()
    const next = await open()
    expect(next.el).not.toBe(first.el)
    expect(next.el.scrollTop).toBe(readingTop)
    resize()
    expect(next.el.scrollTop).toBe(readingTop)
    await next.view.get('.process-group__header').trigger('click')
    next.view.unmount()
    const reopened = mount(ProcessGroupView, { attachTo: panel, global, props: { ...session, group, isActive: true, isStreaming: true } })
    expect(reopened.find('.process-group__body-scroll').exists()).toBe(false)
    await reopened.get('.process-group__header').trigger('click')
    reopened.unmount()
    const reset = await open()
    expect(reset.el.scrollTop).toBe(600)
    reset.view.unmount()
  })

  it('文件摘要条按会话、回合与调用身份恢复', async () => {
    const open = (sessionId = 's', toolCallId = 'edit1') => mount(FileChangesBar, { global, props: {
      sessionId, turnId: 't', changes: [{ fileName: 'a', filePath: 'dir/a', totalAdded: 1, totalRemoved: 0,
        operations: [{ toolCallId, toolName: 'write', newText: 'x', oldText: '', addedLines: 1, removedLines: 0 }] }],
    } })
    const first = open()
    await first.get('.fcb__header').trigger('click')
    first.unmount()
    for (const view of [open('other'), open('s', 'edit2')]) {
      expect(view.find('.fcb__list').exists()).toBe(false)
      view.unmount()
    }
    const next = open()
    expect(next.find('.fcb__list').exists()).toBe(true)
    next.unmount()
  })
})
