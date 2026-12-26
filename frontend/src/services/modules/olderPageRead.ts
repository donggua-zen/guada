import type { OlderEventPage } from './historyPrepend'
import type { ProjectorSessionState } from './streamProjector'

interface PageRead {
  beforeSeq: number
  log: ProjectorSessionState['eventLog']
  controller: AbortController
  result: Promise<OlderEventPage>
  readers: number
  pending: boolean
}

// 会话缓存对象在同会话的多个面板之间共享，清空/快照替换后的旧页不能复用。
const reads = new WeakMap<ProjectorSessionState, PageRead>()

/** 预取和触顶共用一次网络读取。只持有一页原始事件，不提前改树、位置或任何水位。 */
export function acquireOlderPage(
  state: ProjectorSessionState,
  beforeSeq: number,
  fetch: (signal: AbortSignal) => Promise<OlderEventPage>,
) {
  let read = reads.get(state)
  const reused = read?.beforeSeq === beforeSeq && read.log === state.eventLog
  if (!read || !reused) {
    const controller = new AbortController()
    const result = fetch(controller.signal)
    const created: PageRead = { beforeSeq, log: state.eventLog, result, controller, readers: 0, pending: true }
    reads.set(state, created)
    read = created
    // 预取失败不通知用户，也不缓存失败；正式触顶会重新请求并按原路径处理错误。
    result.then(() => { created.pending = false }, () => {
      created.pending = false
      if (reads.get(state) === created) reads.delete(state)
    })
  }
  const entry = read
  entry.readers++
  let released = false
  function release() {
    if (released) return
    released = true
    if (--entry.readers !== 0) return
    if (reads.get(state) === entry) reads.delete(state)
    if (entry.pending) entry.controller.abort()
  }
  return {
    result: entry.result, reused, release, pending: entry.pending,
    matches: (candidate: ProjectorSessionState) =>
      candidate === state && candidate.pageCursor === beforeSeq && candidate.eventLog === entry.log,
  }
}
