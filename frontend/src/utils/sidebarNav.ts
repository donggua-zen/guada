/**
 * 主侧边栏导航的显隐与排序偏好。
 *
 * 只按稳定 key 记录（内置项 key / `plugin:<pluginId>:<component>`），不存数组下标：
 * 插件启停或新增入口时，旧配置仍然能对应到原来的入口。
 */
export interface SidebarNavPreference {
  /** 可自定义入口的完整顺序（含暂时未出现的 key） */
  order: string[]
  /** 不直接显示在侧边栏、收进「更多」的入口 key */
  hidden: string[]
}

export interface SidebarNavDraft {
  order: string[]
  hidden: string[]
}

export interface ResolvedSidebarNav<T> {
  ordered: T[]
  visible: T[]
  more: T[]
}

const MAX_KEYS = 500
const MAX_KEY_LENGTH = 200

/** 首次使用（尚无自定义配置）时默认收进「更多」的入口 */
export const DEFAULT_HIDDEN_SIDEBAR_NAV_KEYS = ['bots', 'scheduler'] as const

export function createDefaultSidebarNavPreference(): SidebarNavPreference {
  return { order: [], hidden: [...DEFAULT_HIDDEN_SIDEBAR_NAV_KEYS] }
}

function normalizeKeyList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const key = entry.trim()
    if (!key || key.length > MAX_KEY_LENGTH || seen.has(key)) continue
    seen.add(key)
    result.push(key)
    if (result.length >= MAX_KEYS) break
  }
  return result
}

/** 后端 JSON 可能被手工改坏或来自旧版本：逐项校验并去重，非法输入退回默认值。 */
export function normalizeSidebarNavPreference(raw: unknown): SidebarNavPreference {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return createDefaultSidebarNavPreference()
  }
  const record = raw as Record<string, unknown>
  return {
    order: normalizeKeyList(record.order),
    // 旧/不完整配置未声明 hidden 时采用默认收起项；显式空数组表示用户选择了全部直接显示
    hidden: Array.isArray(record.hidden)
      ? normalizeKeyList(record.hidden)
      : [...DEFAULT_HIDDEN_SIDEBAR_NAV_KEYS],
  }
}

/**
 * 将保存的偏应用到当前入口列表：
 * - 已保存的 key 按保存顺序排列；
 * - 新出现的 key 追加到末尾且默认可见（不在 hidden 中）；
 * - 暂时不存在的旧 key 被忽略，但仍保留在保存的偏好里。
 */
export function resolveSidebarNav<T extends { key: string }>(
  items: T[],
  rawPreference: unknown,
): ResolvedSidebarNav<T> {
  const preference = normalizeSidebarNavPreference(rawPreference)
  const byKey = new Map(items.map((item) => [item.key, item]))
  const ordered: T[] = []
  const emitted = new Set<string>()

  for (const key of preference.order) {
    const item = byKey.get(key)
    if (!item || emitted.has(key)) continue
    emitted.add(key)
    ordered.push(item)
  }
  for (const item of items) {
    if (emitted.has(item.key)) continue
    emitted.add(item.key)
    ordered.push(item)
  }

  const hidden = new Set(preference.hidden)
  return {
    ordered,
    visible: ordered.filter((item) => !hidden.has(item.key)),
    more: ordered.filter((item) => hidden.has(item.key)),
  }
}

/**
 * 把编辑草稿合并回保存形态。
 *
 * 当前仍存在的入口以草稿为准；草稿里遗漏的当前入口追加到末尾（新入口默认可见）。
 * 暂时不存在的旧 key（例如被禁用的插件）保留原有顺序与 hidden 状态，
 * 重新启用后不会丢掉此前的自定义。
 */
export function mergeSidebarNavPreference(
  currentKeys: string[],
  draft: SidebarNavDraft,
  previous: unknown,
): SidebarNavPreference {
  const currentOrder = normalizeKeyList(currentKeys)
  const currentSet = new Set(currentOrder)
  const normalizedPrevious = normalizeSidebarNavPreference(previous)
  const normalizedDraft = normalizeSidebarNavPreference(draft)

  const order: string[] = []
  const ordered = new Set<string>()
  const append = (key: string) => {
    if (ordered.has(key)) return
    ordered.add(key)
    order.push(key)
  }

  for (const key of normalizedDraft.order) {
    if (currentSet.has(key)) append(key)
  }
  for (const key of currentOrder) {
    if (!ordered.has(key)) append(key)
  }
  for (const key of normalizedPrevious.order) {
    if (!currentSet.has(key)) append(key)
  }

  const hidden: string[] = []
  const hiddenSet = new Set<string>()
  const hide = (key: string) => {
    if (hiddenSet.has(key)) return
    hiddenSet.add(key)
    hidden.push(key)
  }

  for (const key of normalizedDraft.hidden) {
    if (currentSet.has(key)) hide(key)
  }
  for (const key of normalizedPrevious.hidden) {
    if (!currentSet.has(key)) hide(key)
  }

  return { order, hidden }
}
