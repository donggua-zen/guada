import { disclosureKey } from './disclosureState'

/** 保持 turnId 在最外层，clearDisclosureForTurn 仍能按前缀清理整轮。 */
export function turnPartKey(turnId: string, sessionId: string, part: string, id = ''): string {
  return disclosureKey(turnId, JSON.stringify([sessionId, part, id]))
}

/** 只把固定长度的版本标识放进展开态表，不留正文、文件名或 diff。 */
export function interactionVersion(text: string): string {
  let a = 2166136261
  let b = 5381
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    a = Math.imul(a ^ c, 16777619)
    b = Math.imul(b, 33) ^ c
  }
  return `${text.length}:${a >>> 0}:${b >>> 0}`
}

// 内层滚动位置不是布尔展开态。以面板为生命周期（同会话双面板不串位置），
// 只在离底的组卸载时写入；重挂即取走，面板销毁后整表可回收。
const positions = new WeakMap<HTMLElement, Map<string, number>>()
const MAX_GROUP_POSITIONS = 128

export function takeGroupPosition(el: HTMLElement, key: string) {
  // 在挂载时确定宿主，卸载钩子触发时所在行可能已离开面板 DOM。
  const panel = el.closest<HTMLElement>('[data-gd-slot="conversation"]')
  if (!panel) return
  let saved = positions.get(panel)
  if (!saved) {
    saved = new Map<string, number>()
    positions.set(panel, saved)
  }
  const top = saved.get(key)
  saved.delete(key)
  return {
    key,
    top,
    remember: (value: number) => {
      saved.delete(key)
      saved.set(key, Math.max(0, value))
      if (saved.size > MAX_GROUP_POSITIONS) saved.delete(saved.keys().next().value!)
    },
  }
}
