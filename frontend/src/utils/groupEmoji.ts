import { GROUP_EMOJI_DATA } from './groupEmojiData'

export type EmojiCategory = keyof typeof GROUP_EMOJI_DATA
export interface GroupEmoji {
  key: string
  glyph: string
  zh: string
  en: string
  keywords: string
}

const byKey = new Map<string, GroupEmoji>()

// 按 Unicode 码点生成稳定 key，保留变体选择符和 ZWJ。只渲染本地表内的字形，
// 不把接口或 localStorage 中的未知 key 当作任意文本或码点解释。
function makeEmoji([glyph, zh, en, aliases = '']: readonly [string, string, string, string?]): GroupEmoji {
  const key = 'e-' + Array.from(glyph, char => char.codePointAt(0)!.toString(16)).join('-')
  const item = { key, glyph, zh, en, keywords: `${zh} ${en} ${aliases}`.toLowerCase() }
  byKey.set(key, item)
  return item
}

export const GROUP_EMOJI_SECTIONS = (Object.keys(GROUP_EMOJI_DATA) as EmojiCategory[]).map(category => ({
  category,
  items: GROUP_EMOJI_DATA[category].map(makeEmoji),
}))

export function getGroupEmoji(value?: string | null): GroupEmoji | undefined {
  return value ? byKey.get(value) : undefined
}

const RECENT_KEY = 'guada:recent-group-emojis'
const RECENT_LIMIT = 8

export function recentGroupEmojis(): GroupEmoji[] {
  try {
    const keys: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]')
    if (!Array.isArray(keys)) return []
    return Array.from(new Set(keys), getGroupEmoji)
      .filter((item): item is GroupEmoji => !!item)
      .slice(0, RECENT_LIMIT)
  } catch {
    return []
  }
}

/** 只在项目/分组保存成功后记入；取消编辑时不改变历史。 */
export function rememberGroupEmoji(value: string | null) {
  if (!value || !getGroupEmoji(value)) return
  const keys = recentGroupEmojis().map(item => item.key).filter(key => key !== value)
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify([value, ...keys].slice(0, RECENT_LIMIT)))
  } catch {
    // 禁用本地存储时不影响编辑和保存。
  }
}
