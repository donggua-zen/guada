// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import FileItem from './FileItem.vue'

/**
 * 输入框附件卡片的上传进度遮罩。
 *
 * 回归点：缩略图只有 60×60，原来的横向进度条固定 96px 宽，实际会被裁掉一截；
 * 现在进度直接体现为黑色遮罩的覆盖比例（100% → 0%），不再依赖任何横向条。
 */

const i18n = createI18n({
  legacy: false,
  locale: 'zh-CN',
  missingWarn: false,
  fallbackWarn: false,
  messages: {
    'zh-CN': {
      ui: {
        fileItem: {
          waitingUpload: '等待上传',
          uploading: '上传中 {progress}%',
        },
      },
    },
  },
})

function mountItem(
  uploadProgress: number | undefined,
  uploadStatus: 'queued' | 'uploading' | 'uploaded' | 'failed' = 'uploading',
) {
  return mount(FileItem, {
    props: {
      name: 'a.png',
      type: 'image',
      previewUrl: 'blob:preview',
      uploadProgress,
      uploadStatus,
    },
    global: { plugins: [i18n] },
  })
}

function maskStyle(wrapper: ReturnType<typeof mountItem>): string {
  return wrapper.find('.upload-progress-mask').attributes('style') ?? ''
}

describe('FileItem 上传进度遮罩', () => {
  it('遮罩高度 = 剩余进度（100 - 上传进度）', () => {
    expect(maskStyle(mountItem(40))).toContain('height: 60%')
    expect(maskStyle(mountItem(75))).toContain('height: 25%')
  })

  it('0% 时盖满缩略图，100% 时完全收起', () => {
    expect(maskStyle(mountItem(0))).toContain('height: 100%')
    expect(maskStyle(mountItem(100))).toContain('height: 0%')
  })

  it('异常进度夹在 0–100，不会把遮罩撑出边界', () => {
    expect(maskStyle(mountItem(-30))).toContain('height: 100%')
    expect(maskStyle(mountItem(140))).toContain('height: 0%')
  })

  it('不再渲染横向进度条和进度百分比文本', () => {
    const wrapper = mountItem(40)
    expect(wrapper.find('.upload-progress-mask').exists()).toBe(true)
    expect(wrapper.find('.w-24').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('上传中')
  })

  it('上传结束或没有进度时不显示遮罩', () => {
    expect(mountItem(100, 'uploaded').find('.upload-progress-mask').exists()).toBe(false)
    expect(mountItem(undefined).find('.upload-progress-mask').exists()).toBe(false)
  })
})
