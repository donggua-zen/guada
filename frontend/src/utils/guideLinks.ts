import { getLocale } from '@/locales'

// 官网中英文指南共用章节 ID。智能体是 agents，assistant 是个人助手豆豆。
type GuideSection = 'agents' | 'bots' | 'bots--1' | 'bots--3' | 'knowledge' | 'knowledge--ocr' | 'skills'

export function guideUrl(section: GuideSection): string {
  const prefix = getLocale() === 'en-US' ? '/en' : ''
  return `https://ai.dingd.cn${prefix}/wiki/#${section}`
}

export function botGuideUrl(platform: string): string {
  if (platform === 'wechat-personal') return guideUrl('bots--1')
  if (['wechat', 'wecom', 'lark', 'qq', 'discord'].includes(platform)) return guideUrl('bots--3')
  return guideUrl('bots')
}
