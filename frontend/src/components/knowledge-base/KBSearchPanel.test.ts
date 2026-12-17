// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'

/**
 * 检索面板：降级提示
 *
 * 后端在「库没配模型」或「取向量失败」时会返回 `degraded: true`。
 * 前端必须把这件事显式告诉用户，否则"只命中关键词"会被误解成"语义检索很差"。
 */

vi.hoisted(() => {
  if (typeof window === 'undefined') return
  if (typeof window.matchMedia !== 'function') {
    window.matchMedia = ((q: string) => ({
      matches: false, media: q, onchange: null,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia
  }
  // jsdom 没有 ResizeObserver，而面板里的 GdSlider/GdSelect 会在 onMounted 用它
  if (typeof (window as any).ResizeObserver !== 'function') {
    (window as any).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  }
})

const searchMock = vi.fn()
vi.mock('@/services/ApiService', () => ({
  apiService: {
    searchKnowledgeBase: (...args: unknown[]) => searchMock(...args),
  },
}))
vi.mock('@/components/ui/toastService', () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn() },
  notify: vi.fn(),
}))

import KBSearchPanel from './KBSearchPanel.vue'

const i18n = createI18n({
  legacy: false,
  locale: 'zh-CN',
  missingWarn: false,
  fallbackWarn: false,
  messages: {
    'zh-CN': {
      knowledge: {
        search: {
          contentLabel: '查询内容',
          contentPlaceholder: '输入',
          searchBtn: '搜索',
          searching: '搜索中',
          foundResults: '找到 {count} 条',
          clearResults: '清空',
          notFound: '没有结果',
          selectKbWarning: '请选库',
          selectKbFirst: '请先选库',
          searchFailed: '搜索失败',
          semantic: '语义',
          keyword: '关键词',
          comprehensive: '综合',
          similarity: '相似度',
        },
        setup: {
          degradedNoModel: '当前为仅关键词检索（知识库未配置嵌入模型）',
          degradedEmbeddingFailed: '语义检索暂时不可用，已退回关键词检索',
        },
      },
    },
  },
})

function render() {
  return mount(KBSearchPanel, {
    props: { knowledgeBases: [], defaultKbId: 'kb1' },
    global: { plugins: [i18n] },
  })
}

async function search(wrapper: ReturnType<typeof render>, query = '测试') {
  await wrapper.find('textarea').setValue(query)
  const btn = wrapper.findAll('button').find((b) => (b.text() || '').includes('搜索'))
  await btn!.trigger('click')
  await flushPromises()
}

describe('KBSearchPanel 降级提示', () => {
  beforeEach(() => searchMock.mockReset())

  it('degraded=true（无模型）时显示仅关键词提示', async () => {
    searchMock.mockResolvedValue({
      results: [{ content: '命中正文', finalScore: 1 }],
      degraded: true,
      degradedReason: 'no-model',
    })
    const wrapper = render()
    await search(wrapper)
    expect(wrapper.text()).toContain('未配置嵌入模型')
    wrapper.unmount()
  })

  it('degraded=true（取向量失败）时提示"已退回关键词"', async () => {
    searchMock.mockResolvedValue({
      results: [{ content: '命中正文', finalScore: 1 }],
      degraded: true,
      degradedReason: 'embedding-failed',
    })
    const wrapper = render()
    await search(wrapper)
    expect(wrapper.text()).toContain('已退回关键词检索')
    wrapper.unmount()
  })

  it('正常混合检索不显示提示条', async () => {
    searchMock.mockResolvedValue({
      results: [{ content: '命中正文', finalScore: 1 }],
      degraded: false,
      degradedReason: null,
    })
    const wrapper = render()
    await search(wrapper)
    expect(wrapper.text()).not.toContain('未配置嵌入模型')
    expect(wrapper.text()).not.toContain('已退回关键词检索')
    wrapper.unmount()
  })
})
