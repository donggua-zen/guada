/**
 * 瀑布流列分配（行优先）。
 *
 * 卡片按「先左→右，再下一行」的阅读顺序摆放：第 i 张进第 i % 列。
 * 不能用 CSS `column-count` —— 它会先把第一列填满再填第二列，
 * 视觉顺序变成「先左下、再中下」（用户反馈的问题）。
 */

/** 视口宽度 → 列数（与原 CSS 多列断点一致：<1024 一列、≥1024 两列、≥1536 三列） */
export function waterfallColumnCount(viewportWidth: number): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth < 1024) return 1
  return viewportWidth >= 1536 ? 3 : 2
}

/** 把 items 按行优先分到 columnCount 列（列数非法时按 1 列） */
export function distributeToColumns<T>(items: readonly T[], columnCount: number): T[][] {
  const n = Number.isFinite(columnCount) && columnCount >= 1 ? Math.floor(columnCount) : 1
  const columns: T[][] = Array.from({ length: n }, () => [])
  items.forEach((item, index) => columns[index % n].push(item))
  return columns
}
