// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import KBUploadDialog from './KBUploadDialog.vue'

/**
 * 添加资料弹窗
 *
 * 回归点：**左下角要显示本次上传的落点**（未选中目录时给"知识库根目录"）。
 * 落点由外壳按"当前选中目录"算好传进来，这里只负责展示。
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
        upload: {
          dialogTitle: '添加本地文件',
          dropHint: '点击选择 或 拖拽文件上传',
          dropNote: '说明',
          addFiles: '添加文件',
          targetPath: '上传到',
          rootPath: '知识库根目录',
        },
      },
      common: { close: '关闭' },
    },
  },
})

function render(targetPath?: string | null) {
  return mount(KBUploadDialog, {
    props: { modelValue: true, mode: 'file', targetPath },
    global: { plugins: [i18n] },
  })
}

const footerText = (): string => {
  const footer = document.querySelector('.l-dialog__footer')
  // 模板空白会被编译器折叠，断言时统一去掉所有空白再比对
  return (footer?.textContent || '').replace(/\s+/g, '')
}

describe('KBUploadDialog', () => {
  afterEach(() => {
    // GdDialog 走 Teleport，断言失败时也要清干净，避免污染下一个用例
    document.body.innerHTML = ''
  })

  it('未选中目录时显示知识库根目录', () => {
    const wrapper = render(null)
    expect(footerText()).toContain('上传到知识库根目录')
    wrapper.unmount()
  })

  it('选中目录时显示该目录路径', () => {
    const wrapper = render('docs/api')
    expect(footerText()).toContain('上传到/docs/api')
    wrapper.unmount()
  })
})
