// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import KBNodePropertiesDialog from './KBNodePropertiesDialog.vue'
import type { KBFile } from '@/stores/knowledgeBase'
import type { KbTreeNode } from '@/stores/kbTree'

/**
 * 条目属性弹窗
 *
 * 只看"该显示什么"：文件给大小/分块/Tokens，文件夹给子项（未展开时说明"展开后统计"），
 * 路径统一带前导 /，空值给破折号而不是 undefined。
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
})

const i18n = createI18n({
  legacy: false,
  locale: 'zh-CN',
  missingWarn: false,
  fallbackWarn: false,
  messages: {
    'zh-CN': {
      knowledge: {
        status: { completed: '已完成', processing: '处理中' },
        upload: { rootPath: '知识库根目录' },
        file: { outdatedChunkStrategyShort: '旧分块方案' },
        props: {
          title: '属性', menu: '属性', name: '名称', type: '类型', typeFolder: '文件夹',
          typeUnknown: '未知', path: '路径', size: '大小', chunks: '分块数', tokens: 'Tokens',
          children: '子项', childCount: '{n} 项（已加载）', childCountUnknown: '展开后统计',
          status: '状态', strategy: '分块方案', error: '错误', uploadedAt: '创建时间',
          processedAt: '处理完成', id: '条目 ID',
        },
      },
      common: { close: '关闭' },
    },
  },
})

const file = (over: Partial<KBFile>): KBFile =>
  ({
    id: 'kbf-1', knowledgeBaseId: 'kb1', fileName: 'a.md', displayName: 'a.md',
    fileSize: 11468, fileType: 'text', fileExtension: 'md', contentHash: '',
    relativePath: 'docs/a.md', parentFolderId: null, isDirectory: false,
    processingStatus: 'completed', progressPercentage: 100, currentStep: null,
    errorMessage: null, totalChunks: 16, totalTokens: 4923,
    uploadedAt: '2026-12-17T09:05:04.000Z', processedAt: '2026-12-17T09:05:06.000Z',
    ...over,
  }) as KBFile

const node = (over: Partial<KBFile>, extra: Partial<KbTreeNode> = {}): KbTreeNode => ({
  id: over.id ?? 'n1',
  file: file(over),
  children: [],
  loaded: false,
  truncated: false,
  ...extra,
})

const bodyText = (): string => (document.querySelector('.l-dialog__body')?.textContent || '').replace(/\s+/g, '')

describe('KBNodePropertiesDialog', () => {
  it('文件：显示名称/类型/路径/大小/分块/Tokens/状态', () => {
    const wrapper = mount(KBNodePropertiesDialog, {
      props: { modelValue: true, node: node({}) },
      global: { plugins: [i18n] },
    })
    const text = bodyText()
    expect(text).toContain('a.md')
    expect(text).toContain('MD')
    expect(text).toContain('/docs/a.md')
    expect(text).toContain('11.2KB')
    expect(text).toContain('分块数16')
    expect(text).toContain('Tokens4923')
    expect(text).toContain('已完成')
    wrapper.unmount()
  })

  it('文件夹：类型为文件夹，未展开时子项给"展开后统计"', () => {
    const wrapper = mount(KBNodePropertiesDialog, {
      props: {
        modelValue: true,
        node: node({ id: 'd1', displayName: '123', isDirectory: true, relativePath: '123', totalChunks: 0, totalTokens: 0, processedAt: null }, { loaded: false }),
      },
      global: { plugins: [i18n] },
    })
    const text = bodyText()
    expect(text).toContain('文件夹')
    expect(text).toContain('/123')
    expect(text).toContain('展开后统计')
    expect(text).toContain('处理完成—')
    wrapper.unmount()
  })

  it('根目录条目的路径显示为"知识库根目录"', () => {
    const wrapper = mount(KBNodePropertiesDialog, {
      props: { modelValue: true, node: node({ relativePath: null }) },
      global: { plugins: [i18n] },
    })
    expect(bodyText()).toContain('知识库根目录')
    wrapper.unmount()
  })
})
