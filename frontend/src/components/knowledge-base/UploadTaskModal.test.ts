// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import UploadTaskModal from './UploadTaskModal.vue'
import type { KBFile } from '@/stores/knowledgeBase'

/**
 * 上传任务弹窗
 *
 * 回归点：**上传完成（uploaded）的任务也要显示进度条并停在 100%**。
 * 之前完成项被立刻从列表里剔除，上传快的时候弹窗会"空一下就消失"，
 * 观感像弹了个空窗口。
 */

vi.hoisted(() => {
  if (typeof window === 'undefined') return
  if (typeof window.matchMedia !== 'function') {
    window.matchMedia = ((q: string) => ({
      matches: false,
      media: q,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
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
        uploadTask: { title: '上传任务', empty: '暂无上传任务' },
        status: { uploading: '上传中', processing: '处理中', uploaded: '已上传', failed: '失败', pending: '等待处理' },
      },
      common: { retry: '重试', delete: '删除', close: '关闭' },
    },
  },
})

const task = (over: Partial<KBFile>): KBFile =>
  ({
    id: 't1',
    knowledgeBaseId: 'kb1',
    fileName: 'a.md',
    displayName: 'a.md',
    fileSize: 100,
    fileType: 'text',
    fileExtension: 'md',
    contentHash: '',
    relativePath: 'a.md',
    parentFolderId: null,
    isDirectory: false,
    processingStatus: 'uploading',
    progressPercentage: 42,
    currentStep: null,
    errorMessage: null,
    totalChunks: 0,
    totalTokens: 0,
    uploadedAt: '2026-01-01T00:00:00.000Z',
    processedAt: null,
    ...over,
  }) as KBFile

function render(tasks: KBFile[]) {
  return mount(UploadTaskModal, {
    props: { modelValue: true, uploadTasks: tasks },
    global: { plugins: [i18n] },
  })
}

const progressValues = (wrapper: ReturnType<typeof render>): number[] =>
  wrapper.findAllComponents({ name: 'GdProgress' }).map((c) => c.props('percentage') as number)

/** GdDialog 用 Teleport 到 body，断言空状态要看真实 DOM */
const bodyText = (): string => document.body.textContent || ''

describe('UploadTaskModal', () => {
  it('上传中的任务按实时进度显示', () => {
    const wrapper = render([task({ processingStatus: 'uploading', progressPercentage: 42 })])
    expect(progressValues(wrapper)).toEqual([42])
    wrapper.unmount()
  })

  it('已完成（uploaded）的任务保留进度条并停在 100%', () => {
    const wrapper = render([task({ processingStatus: 'uploaded', progressPercentage: 87 })])
    expect(progressValues(wrapper)).toEqual([100])
    expect(bodyText()).not.toContain('暂无上传任务')
    wrapper.unmount()
  })

  it('真的没有任务时才显示空状态', () => {
    const wrapper = render([])
    expect(bodyText()).toContain('暂无上传任务')
    wrapper.unmount()
  })
})
