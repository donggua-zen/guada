/**
 * 标题栏插件图标的溢出计算（纯函数，便于单测）。
 *
 * 容量按“固定图标宽度 + 间距”计算；需要折叠时额外预留一个“更多”按钮的位置。
 * 最多直接展示 MAX_VISIBLE 个，避免标题栏被插件图标占满。
 */

export const TITLEBAR_PLUGIN_ITEM_SIZE = 28
export const TITLEBAR_PLUGIN_GAP = 4
export const TITLEBAR_PLUGIN_MAX_VISIBLE = 8

export interface TitlebarOverflowResult {
  /** 直接显示在标题栏上的图标数 */
  visibleCount: number
  /** 收进“更多”菜单的条目数 */
  overflowCount: number
  hasOverflow: boolean
}

export function computeTitlebarOverflow(
  total: number,
  maxWidth: number,
): TitlebarOverflowResult {
  const count = Math.max(0, Math.floor(Number(total) || 0))
  if (count === 0) {
    return { visibleCount: 0, overflowCount: 0, hasOverflow: false }
  }

  const width = Math.max(0, Number(maxWidth) || 0)
  const rawCapacity = Math.floor(
    (width + TITLEBAR_PLUGIN_GAP) / (TITLEBAR_PLUGIN_ITEM_SIZE + TITLEBAR_PLUGIN_GAP),
  )
  const capacity = Math.min(
    TITLEBAR_PLUGIN_MAX_VISIBLE,
    Math.max(1, rawCapacity),
  )
  const hasOverflow = count > capacity
  const visibleCount = hasOverflow ? Math.max(0, capacity - 1) : count

  return {
    visibleCount,
    overflowCount: count - visibleCount,
    hasOverflow,
  }
}
