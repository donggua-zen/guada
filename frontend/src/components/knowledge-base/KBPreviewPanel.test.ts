// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createI18n } from 'vue-i18n'
import KBPreviewPanel from './KBPreviewPanel.vue'
import KBPreviewBody from './KBPreviewBody.vue'
import GdViewSwitch from '@/components/ui/GdViewSwitch.vue'
import { useKbTreeStore } from '@/stores/kbTree'
import type { KBFile } from '@/stores/knowledgeBase'

/**
 * 视图状态机回归
 *
 * 曾经的 bug：在「分块」下切换文件会掉成空态（"未选择文件或知识库"）。
 * 根因是外壳重置视图后立刻调 `open()`，而子组件的 props 要到父级重新渲染才更新，
 * 子组件按**旧的** `tab='chunks'` 走分块分支、正文却没加载。
 *
 * 修法有两条，这里各钉一个断言：
 * 1. `open(chunkIndex, tab)` 显式接收目标 tab（不再读 props）；
 * 2. 切文件时**分块视图保持**、源码回落原文。
 *
 * 断言方式是读传给内容组件的 props（等价于"子组件最终看到的视图"），
 * 不依赖内部方法调用，也不 mock 网络——真实 body 在 jsdom 里取数失败只会进错误态。
 */

// `useTheme` 在**模块导入时**就会读 matchMedia 与 localStorage（深色模式判定），
// 而 jsdom 两样都缺。必须用 vi.hoisted —— 它在 import 之前执行；写在 beforeAll 里来不及。
vi.hoisted(() => {
  if (typeof window === 'undefined') return

  if (typeof window.matchMedia !== 'function') {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia
  }

  let usable = false
  try {
    usable = typeof window.localStorage?.getItem === 'function'
  } catch {
    usable = false // 不透明源下访问会抛 SecurityError
  }
  if (!usable) {
    const store = new Map<string, string>()
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => void store.set(key, String(value)),
        removeItem: (key: string) => void store.delete(key),
        clear: () => store.clear(),
        key: (index: number) => [...store.keys()][index] ?? null,
        get length() {
          return store.size
        },
      },
    })
  }
})

const i18n = createI18n({
  legacy: false,
  locale: 'zh-CN',
  missingWarn: false,
  fallbackWarn: false,
  messages: { 'zh-CN': {} },
})

const makeFile = (id: string, ext: string, isDirectory = false): KBFile => ({
  id,
  knowledgeBaseId: 'kb1',
  fileName: `${id}.${ext}`,
  displayName: `${id}.${ext}`,
  fileSize: 1,
  fileType: isDirectory ? 'directory' : 'text',
  fileExtension: ext,
  contentHash: '',
  relativePath: `${id}.${ext}`,
  parentFolderId: null,
  isDirectory,
  processingStatus: 'completed',
  progressPercentage: 100,
  currentStep: null,
  errorMessage: null,
  totalChunks: 3,
  totalTokens: 30,
  uploadedAt: '2026-01-01T00:00:00.000Z',
  processedAt: null,
})

function mountPanel() {
  const pinia = createPinia()
  setActivePinia(pinia)

  const store = useKbTreeStore()
  store.kbId = 'kb1'
  store.treeData = [
    { id: 'f-md', file: makeFile('f-md', 'md'), children: [], loaded: true, truncated: false },
    { id: 'f-txt', file: makeFile('f-txt', 'txt'), children: [], loaded: true, truncated: false },
  ]
  store.rootLoaded = true

  const wrapper = mount(KBPreviewPanel, {
    props: { kbId: 'kb1' },
    global: { plugins: [pinia, i18n] },
  })
  return { wrapper, store }
}

const bodyProps = (wrapper: ReturnType<typeof mountPanel>['wrapper']) =>
  wrapper.findComponent(KBPreviewBody).props()

describe('KBPreviewPanel 视图与文件切换', () => {
  beforeEach(() => {
    // 每个用例独立 pinia（store 是单例）
    setActivePinia(createPinia())
    // 内容组件在 jsdom 里没有 baseURL，fetch 必然失败；它会把错误吞进 UI 状态并打印一行，
    // 这里静音掉，避免测试输出被预期内的噪声淹没。
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('分块视图下切换文件：仍按分块渲染，不回落到原文', async () => {
    const { wrapper, store } = mountPanel()

    store.selectFileById('f-md')
    await flushPromises()
    expect(bodyProps(wrapper).tab).toBe('original')

    wrapper.findComponent(GdViewSwitch).vm.$emit('update:modelValue', 'chunks')
    await flushPromises()
    expect(bodyProps(wrapper).tab).toBe('chunks')

    // 关键：换成另一个文件，视图必须保持分块（曾经这里会掉成原文空态）
    store.selectFileById('f-txt')
    await flushPromises()

    expect(bodyProps(wrapper).tab).toBe('chunks')
    expect(bodyProps(wrapper).file?.id).toBe('f-txt')
    expect(wrapper.findComponent(GdViewSwitch).props('modelValue')).toBe('chunks')
  })

  it('源码视图下切换文件：回落原文（新文件可能不是 md）', async () => {
    const { wrapper, store } = mountPanel()

    store.selectFileById('f-md')
    await flushPromises()

    wrapper.findComponent(GdViewSwitch).vm.$emit('update:modelValue', 'source')
    await flushPromises()
    expect(bodyProps(wrapper).renderMode).toBe('source')

    store.selectFileById('f-txt')
    await flushPromises()

    expect(bodyProps(wrapper).renderMode).toBe('rendered')
    expect(bodyProps(wrapper).tab).toBe('original')
    expect(wrapper.findComponent(GdViewSwitch).props('modelValue')).toBe('original')
  })

  it('md 文件是三段开关，其它文件两段', async () => {
    const { wrapper, store } = mountPanel()

    store.selectFileById('f-md')
    await flushPromises()
    expect(wrapper.findComponent(GdViewSwitch).props('items')).toHaveLength(3)

    store.selectFileById('f-txt')
    await flushPromises()
    expect(wrapper.findComponent(GdViewSwitch).props('items')).toHaveLength(2)
  })
})
