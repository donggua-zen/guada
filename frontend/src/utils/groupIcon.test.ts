import { describe, expect, it } from 'vitest'
import {
  DEFAULT_GROUP_ICON,
  GROUP_ICON_COLORS,
  GROUP_ICON_OPTIONS,
  decodeGroupIcon,
  encodeGroupIcon,
  isGroupIconKey,
  resolveGroupIcon,
} from './groupIcon'
import { getGroupEmoji, GROUP_EMOJI_SECTIONS } from './groupEmoji'

describe('groupIcon', () => {
  it('null / 未提供 / 未知 key 都回退默认文件夹', () => {
    expect(resolveGroupIcon(null)).toBe(DEFAULT_GROUP_ICON)
    expect(resolveGroupIcon(undefined)).toBe(DEFAULT_GROUP_ICON)
    expect(resolveGroupIcon('')).toBe(DEFAULT_GROUP_ICON)
    expect(resolveGroupIcon('not-a-real-icon')).toBe(DEFAULT_GROUP_ICON)
  })

  it('已知 key 解析到对应组件，且不复用默认组件', () => {
    const code = resolveGroupIcon('code')
    expect(code).not.toBe(DEFAULT_GROUP_ICON)
    expect(resolveGroupIcon('code')).toBe(code)
  })

  it('选项表首项是默认图标，其余 key 唯一且合法', () => {
    expect(GROUP_ICON_OPTIONS[0]).toMatchObject({ key: null })
    const keys = GROUP_ICON_OPTIONS.slice(1).map((o) => o.key)
    expect(new Set(keys).size).toBe(keys.length)
    for (const key of keys) {
      expect(isGroupIconKey(String(key))).toBe(true)
    }
  })

  it('原来的语义 key 保留图形和调用方的主题色', () => {
    for (const key of [
      'code', 'board', 'tool', 'desktop', 'comment', 'document', 'print', 'database',
      'chart', 'trending', 'globe', 'ai', 'puzzle', 'cloud', 'rocket', 'design',
      'wand', 'music', 'play', 'games', 'briefcase', 'book', 'star',
    ]) {
      expect(decodeGroupIcon(key)).toMatchObject({ key, color: 'theme' })
      expect(resolveGroupIcon(key)).not.toBe(DEFAULT_GROUP_ICON)
    }
  })

  it('默认跟随主题，保留中性色，旧粉色只读兼容', () => {
    expect(encodeGroupIcon(null, 'theme')).toBeNull()
    expect(decodeGroupIcon(null).color).toBe('theme')
    expect(GROUP_ICON_COLORS).toEqual(['theme', 'neutral', 'red', 'orange', 'gold', 'green', 'blue', 'purple'])
    expect(decodeGroupIcon('rocket-pink')).toMatchObject({ key: 'rocket', color: 'pink' })
  })

  it('图标 × 色板、表情的 key 都唯一、能往返，且满足后端字符集和长度', () => {
    const keys: (string | null)[] = []
    for (const option of GROUP_ICON_OPTIONS) {
      for (const color of GROUP_ICON_COLORS) {
        const encoded = encodeGroupIcon(option.key, color)
        keys.push(encoded)
        const decoded = decodeGroupIcon(encoded)
        expect(decoded.key).toBe(option.key)
        expect(decoded.color).toBe(color)
        expect(decoded.component).toBe(option.component)
      }
    }
    for (const { items } of GROUP_EMOJI_SECTIONS) {
      for (const item of items) {
        keys.push(item.key)
        expect(getGroupEmoji(item.key)?.glyph).toBe(item.glyph)
      }
    }
    expect(new Set(keys).size).toBe(keys.length)
    for (const key of keys) if (key !== null) expect(key).toMatch(/^[a-z0-9-]{1,32}$/)
    expect(getGroupEmoji('e-1f383')?.glyph).toBe('🎃')
    expect(getGroupEmoji('e-1f3f3-fe0f-200d-1f308')?.glyph).toBe('🏳️‍🌈')
  })

  it('未知码点、非法颜色或原型链属性均回退，不当作样式或组件', () => {
    for (const key of ['e-41', 'e-110000', 'rocket-bad', 'other-red', 'constructor', '__proto__', 'constructor-green']) {
      expect(getGroupEmoji(key)).toBeUndefined()
      expect(decodeGroupIcon(key).color).toBe('theme')
      expect(resolveGroupIcon(key)).toBe(DEFAULT_GROUP_ICON)
    }
  })
})
