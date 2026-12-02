/**
 * 目录分组拖拽排序的完整排列合并。
 *
 * 侧栏只渲染「有可见会话」的目录分组，而 `POST /project-groups/reorder`
 * 要求提交完整的 id 集合（缺项直接 400，避免部分写入产生 position 并列）。
 * 因此拖拽后先把可见分组的新顺序合并回完整排列：
 *
 * - 完整排列中属于 `orderedVisibleIds` 的槽位，按新顺序依次填充；
 * - 未展示（隐藏）的分组保留原槽位与相对顺序。
 *
 * 例：`full=[h1,a,h2,b,c]`、可见新顺序 `[c,a,b]` → `[h1,c,h2,a,b]`。
 *
 * @returns 完整排列；`orderedVisibleIds` 含 `fullIds` 之外的 id（本地投影过期）时返回 null。
 */
export function mergeProjectGroupOrder(
  fullIds: readonly string[],
  orderedVisibleIds: readonly string[],
): string[] | null {
  const known = new Set(fullIds)
  if (orderedVisibleIds.some((id) => !known.has(id))) return null

  const visible = new Set(orderedVisibleIds)
  const pending = [...orderedVisibleIds]
  let cursor = 0

  return fullIds.map((id) => (visible.has(id) ? pending[cursor++] : id))
}
