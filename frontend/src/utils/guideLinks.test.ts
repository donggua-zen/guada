import { afterEach, describe, expect, it, vi } from 'vitest'
import { getLocale } from '@/locales'
import { botGuideUrl, guideUrl } from './guideLinks'

vi.mock('@/locales', () => ({ getLocale: vi.fn(() => 'zh-CN') }))

afterEach(() => vi.resetAllMocks())

describe('guide links', () => {
  it('reads the interface language when opening a guide', () => {
    for (const section of ['agents', 'knowledge', 'knowledge--ocr', 'skills', 'bots'] as const) {
      vi.mocked(getLocale).mockReturnValue('zh-CN')
      expect(guideUrl(section)).toBe(`https://ai.dingd.cn/wiki/#${section}`)
      vi.mocked(getLocale).mockReturnValue('en-US')
      expect(guideUrl(section)).toBe(`https://ai.dingd.cn/en/wiki/#${section}`)
    }
  })

  it.each([
    ['wechat-personal', 'bots--1'],
    ['wechat', 'bots--3'],
    ['wecom', 'bots--3'],
    ['lark', 'bots--3'],
    ['qq', 'bots--3'],
    ['discord', 'bots--3'],
    ['', 'bots'],
    ['unknown', 'bots'],
  ])('opens the configured section for platform "%s"', (platform, section) => {
    expect(botGuideUrl(platform)).toBe(`https://ai.dingd.cn/wiki/#${section}`)
    vi.mocked(getLocale).mockReturnValue('en-US')
    expect(botGuideUrl(platform)).toBe(`https://ai.dingd.cn/en/wiki/#${section}`)
  })
})
