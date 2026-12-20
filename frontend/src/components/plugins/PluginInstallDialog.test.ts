// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import PluginInstallDialog from './PluginInstallDialog.vue'
import { i18n } from '@/locales'

function render(props: Record<string, unknown>) {
  return mount(PluginInstallDialog, {
    props: {
      modelValue: true,
      title: '安装插件',
      status: 'idle',
      ...props,
    },
    global: { plugins: [i18n] },
    attachTo: document.body,
  })
}

function terminalEl(): HTMLElement {
  const el = document.querySelector('.pid-terminal') as HTMLElement | null
  if (!el) throw new Error('terminal not rendered')
  return el
}

function mockScrollable(el: HTMLElement) {
  let scrollTopValue = 0
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => 500 })
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 220 })
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => scrollTopValue,
    set: (value: number) => { scrollTopValue = value },
  })
}

describe('PluginInstallDialog', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
  })

  it('运行中展示当前源/序号，内容更新后自动滚到底部', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    const wrapper = render({
      status: 'running',
      progress: {
        code: 'trying_source',
        attempt: { index: 2, total: 4, kind: 'git', label: 'gh-proxy.com', viaMirror: true, timeoutMs: 120000 },
        attemptStartedAt: Date.now(),
      },
      events: [{ level: 'info', text: '[git] 克隆' }],
    })
    await nextTick()
    const el = terminalEl()
    mockScrollable(el)

    expect(document.body.textContent).toContain('gh-proxy.com')
    expect(document.body.textContent).toContain('2/4')

    await wrapper.setProps({
      events: [
        { level: 'info', text: '[git] 克隆' },
        { level: 'warn', text: '[warn] ghfast.top 不可用，切换下载源' },
      ],
    })
    await nextTick()
    await nextTick()
    expect(el.scrollTop).toBe(500)
    wrapper.unmount()
  })

  it('用户上滚后暂停跟随并出现回到底部按钮，点击恢复', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    const wrapper = render({
      status: 'running',
      events: [{ level: 'info', text: '[git] 克隆' }],
    })
    await nextTick()
    const el = terminalEl()
    mockScrollable(el)
    el.scrollTop = 100
    el.dispatchEvent(new Event('scroll'))
    await nextTick()

    const backButton = document.querySelector('.pid-back-bottom') as HTMLButtonElement | null
    expect(backButton).not.toBeNull()

    await wrapper.setProps({
      events: [
        { level: 'info', text: '[git] 克隆' },
        { level: 'info', text: '[info] 新日志' },
      ],
    })
    await nextTick()
    await nextTick()
    expect(el.scrollTop).toBe(100)

    backButton!.click()
    await nextTick()
    expect(el.scrollTop).toBe(500)
    wrapper.unmount()
  })

  it('失败时展示原因并可触发重试', async () => {
    const wrapper = render({
      status: 'failed',
      errorMessage: '所有下载源均无法访问',
      events: [{ level: 'error', text: '❌ 安装失败: 所有下载源均无法访问' }],
    })
    await flushPromises()
    expect(document.body.textContent).toContain('所有下载源均无法访问')

    const buttons = Array.from(document.querySelectorAll('.l-dialog__footer button')) as HTMLButtonElement[]
    const retry = buttons.find((b) => b.textContent?.includes('重试'))
    expect(retry).toBeTruthy()
    retry!.click()
    expect(wrapper.emitted('retry')).toHaveLength(1)
    wrapper.unmount()
  })
})
