/**
 * 懒挂载分批的纯决策层。
 *
 * 背景：一次 IntersectionObserver 回调或 80ms 几何扫描可能同时命中多个占位。
 * 旧实现把它们一次性写进 mountedTurnIds，一个 Vue patch 里同步挂载全部回合
 * （实测 2 个回合 = 52ms 长任务；到顶兜底 mountNextUnmountedBatch(8) 更差）。
 *
 * 这里只决定「这一轮挂哪些」：按传入顺序取前 maxPerChunk 个，其余留给下一轮。
 * 调度（setTimeout 让出）、锚点补偿、会话切换取消都由调用方（ChatPanel）负责。
 */

export interface MountChunk {
  /** 本轮可以提交挂载的 id（保序、去重、已挂载的已剔除） */
  chunk: string[]
  /** 仍需等下一轮的 id（同样保序、去重） */
  rest: string[]
}

/**
 * 从待挂队列里切出本轮预算。
 *
 * @param pending 待挂 id 列表（可能含重复、可能含已挂载的旧 id）
 * @param mounted 当前已挂载集合
 * @param maxPerChunk 本轮最多提交几个；非有限值按 1 处理，保证总能前进
 */
export function takeMountChunk(
  pending: readonly string[],
  mounted: ReadonlySet<string>,
  maxPerChunk: number,
): MountChunk {
  const limit = Number.isFinite(maxPerChunk) ? Math.max(1, Math.floor(maxPerChunk)) : 1
  const chunk: string[] = []
  const rest: string[] = []
  const seen = new Set<string>()
  for (const id of pending) {
    if (!id || seen.has(id) || mounted.has(id)) continue
    seen.add(id)
    if (chunk.length < limit) chunk.push(id)
    else rest.push(id)
  }
  return { chunk, rest }
}

/**
 * 入队：保序去重，跳过已挂载项。返回新数组（不修改入参），便于单测与不可变更新。
 */
export function appendMountQueue(
  queue: readonly string[],
  ids: readonly string[],
  mounted: ReadonlySet<string>,
): string[] {
  const next = [...queue]
  const seen = new Set(queue)
  for (const id of ids) {
    if (!id || seen.has(id) || mounted.has(id)) continue
    seen.add(id)
    next.push(id)
  }
  return next
}
