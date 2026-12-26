import type { DomainEvent } from '@/types/stream/domain-event.types'
import type { ProjectorChunk } from './streamProjector'

export interface OlderEventPage {
  events: readonly DomainEvent[]
  nextBeforeSeq: number | null
  hasMore: boolean
}

/**
 * 一个事件页通常从 turn/start 开始，末端止于下一页的 turn/start 之前。
 * 旧页可以单独投影，但新日志中的删除、唯一提示以及迟到的工具结果等可能指向旧页。
 * 只检查事件头、关联 ID，不扫描已加载的消息树，也不保存第二套长期索引。
 */
export function planHistoryPrepend(older: readonly DomainEvent[], newer: readonly ProjectorChunk[]) {
  const turns = new Set<string>()
  const calls = new Set<string>()
  const summaries = new Set<string>()
  const deleted = new Set<string>()
  let hasNotice = false
  let hasError = false
  let fallback: 'turn' | 'tool' | 'summary' | 'segment' | undefined
  for (const event of older) {
    switch (event.type) {
      case 'turn/start':
      case 'turn/resume':
        turns.add(event.data.turnId)
        break
      case 'assistant/message':
        for (const block of event.data.content ?? []) {
          if (block.type === 'tool-call') calls.add(block.toolCallId)
        }
        break
      case 'compaction/summary':
        // 旧日志无稳定标识，不能判定是否需要富化同一张摘要卡。
        if (!event.data.summaryMessageId && newer.length) fallback = 'summary'
        else if (event.data.summaryMessageId) summaries.add(event.data.summaryMessageId)
        break
      case 'assistant/segment':
        turns.add(`__assistant_segment_${event.data.segmentId}`)
        break
    }
  }

  for (const event of newer) {
    switch (event.type) {
      case 'turn/delete':
        deleted.add(event.data.turnId)
        break
      case 'turn_delete':
        deleted.add(event.turnId)
        break
      case 'turn/start':
      case 'turn/resume':
      case 'turn/finish':
      case 'turn/retry':
        if (turns.has(event.data.turnId)) fallback = 'turn'
        break
      case 'turn_start':
      case 'turn_end':
      case 'retry':
        if (event.turnId && turns.has(event.turnId)) fallback = 'turn'
        break
      case 'tool/result':
        if (calls.has(event.data.toolCallId)) fallback = 'tool'
        break
      case 'tool_call_result':
        if (calls.has(event.toolCallId)) fallback = 'tool'
        break
      case 'tool_calls_response':
        if (calls.size && event.toolCallsResponse?.some(r => calls.has(r.toolCallId))) fallback = 'tool'
        break
      case 'compaction/summary':
        if (event.data.summaryMessageId && summaries.has(event.data.summaryMessageId)) fallback = 'summary'
        break
      case 'compaction_summary':
        if (event.messageId && summaries.has(event.messageId)) fallback = 'summary'
        break
      case 'context/window_changed':
      case 'context_window_changed':
        hasNotice = true
        break
      case 'compaction/error':
        hasError = true
        break
      case 'compression_error':
        if (typeof event.seq === 'number') hasError = true
        break
      case 'assistant/segment':
        if (turns.has(`__assistant_segment_${event.data.segmentId}`)) fallback = 'segment'
        break
    }
  }
  return { turns, deleted, hasNotice, hasError, fallback }
}
