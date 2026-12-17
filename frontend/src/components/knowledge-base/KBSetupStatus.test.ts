// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import KBSetupStatus from './KBSetupStatus.vue'

/**
 * 使用准备面板：仅关键词不能显示成"未配置"
 *
 * 「仅关键词」是可用稳态（分块已入库、FTS 可搜），用中性色徽标 + "可启用语义"的措辞；
 * 「模型不可用」才是需要警告的状态。两者混用会让人以为库坏了。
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
        setup: {
          title: '使用准备',
          embedding: '嵌入模型',
          ocr: 'OCR',
          badgeReady: '已配置',
          badgeKeywordOnly: '仅关键词',
          badgeUnavailable: '不可用',
          badgeMissing: '未配置',
          ocrDisabled: '未启用',
          badgeIncomplete: '不完整',
          loading: '读取中…',
          loadFailed: '读取失败',
          keywordOnlyHint: '未选择嵌入模型：检索只走关键词。',
          modelUnavailableHint: '模型已删除或停用。',
          noEmbeddingHint: '暂无可选择的嵌入模型。',
          modelsLoadFailed: '无法读取模型配置。',
          ocrHint: 'OCR 提示',
          ocrLoadFailed: 'OCR 读取失败',
          addEmbedding: '添加嵌入模型',
          manageEmbedding: '模型服务设置',
          selectAnotherModel: '更换模型',
          configureOcr: '配置 OCR',
          refresh: '刷新',
          scopeHint: '模型服务与 OCR 为全局配置。',
          embeddingMissing: '嵌入模型未配置',
          embeddingUnavailable: '嵌入模型不可用',
          ocrMissing: 'OCR 未配置',
          ocrIncompleteShort: 'OCR 配置不完整',
          goConfigure: '前往配置',
          keywordOnlyOption: '仅关键词检索（不启用语义）',
          degradedNoModel: '仅关键词',
          degradedEmbeddingFailed: '已退回关键词',
          backfillRunning: '补向量 {done}/{total}',
          backfillDone: '补齐完成',
          backfillFailed: '未完成',
        },
      },
    },
  },
})

function render(props: Record<string, unknown>) {
  return mount(KBSetupStatus, {
    props: {
      embeddingState: 'loaded',
      ocrState: 'loaded',
      ocrStatus: 'configured',
      ocrProvider: 'deepseek',
      hasCurrentKb: true,
      ...props,
    } as never,
    global: { plugins: [i18n] },
  })
}

const text = (w: ReturnType<typeof render>) => w.text().replace(/\s+/g, '')

describe('KBSetupStatus：仅关键词', () => {
  it('inline 形态显示「仅关键词」而不是「未配置」', () => {
    const wrapper = render({ variant: 'inline', embeddingStatus: 'keyword-only' })
    const body = text(wrapper)
    expect(body).toContain('仅关键词')
    expect(body).not.toContain('嵌入模型未配置')
    wrapper.unmount()
  })

  it('panel 形态的徽标是「仅关键词」且提示"可启用语义"', () => {
    const wrapper = render({ variant: 'panel', embeddingStatus: 'keyword-only' })
    const body = text(wrapper)
    expect(body).toContain('仅关键词')
    expect(body).toContain('检索只走关键词')
    wrapper.unmount()
  })

  it('模型不可用仍用「不可用」文案（与仅关键词区分开）', () => {
    const wrapper = render({ variant: 'panel', embeddingStatus: 'unavailable' })
    expect(text(wrapper)).toContain('不可用')
    wrapper.unmount()
  })

  it('已配置时不显示任何嵌入提示', () => {
    const wrapper = render({ variant: 'inline', embeddingStatus: 'configured', modelName: 'embed-a' })
    const body = text(wrapper)
    expect(body).not.toContain('仅关键词')
    expect(body).not.toContain('前往配置')
    wrapper.unmount()
  })
})
