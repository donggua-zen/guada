import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { ref, toRaw } from 'vue'
import { clearTokenStats, useSessionTokenStats } from '@/composables/useSessionTokenStats'
import { useSessionStore } from '@/stores/session'
import type { WireStreamEvent } from '@/types/stream'
import type { DomainEvent } from '@/types/stream/domain-event.types'
import type { PendingAsk } from '@/types/session'
import { applyLiveChunk, foldEvents, prependHistoryPage, type ProjectorChunk } from './streamProjector'
import { acquireOlderPage } from './olderPageRead'

vi.mock('@/services/ApiService', () => ({ apiService: {} }))

const sid = 'prepend'
let store: ReturnType<typeof useSessionStore>
beforeEach(() => {
  setActivePinia(createPinia())
  store = useSessionStore()
  clearTokenStats()
})

function turn(id: string, seq: number): DomainEvent[] {
  return [
    { type: 'turn/start', seq, time: 1000 + seq, data: { turnId: id } },
    { type: 'user/message', seq: seq + 1, time: 1001 + seq, data: { messageId: `u${id}`, blocks: [{ type: 'text', text: id }] } },
    { type: 'assistant/message', seq: seq + 2, time: 1002 + seq, data: { messageId: `a${id}`, content: [{ type: 'text', text: `reply ${id}` }] } },
    { type: 'turn/finish', seq: seq + 3, data: { turnId: id, finishReason: 'stop' } },
  ]
}
function seed(events: ProjectorChunk[], cursor: number) {
  foldEvents(store, sid, events, 'test', { eventLog: events, patch: { loaded: true, turnsHasMore: true, pageCursor: cursor } })
  return store.getSessionState(sid)
}
function page(events: DomainEvent[], nextBeforeSeq: number | null = null) {
  return { events, nextBeforeSeq, hasMore: nextBeforeSeq !== null }
}
function live(event: WireStreamEvent) { applyLiveChunk(store, sid, event) }

describe('按回合向前翻页', () => {
  it('600 轮只投影新增的 15 轮；旧对象全部复用、日志有序、游标和树单批提交', () => {
    const older = Array.from({ length: 15 }, (_, i) => turn(`old${i}`, i * 4 + 1)).flat()
    const later = Array.from({ length: 600 }, (_, i) => turn(String(i), i * 4 + 61)).flat()
    const state = seed(later, 60)
    const prev = state.turns.slice()
    const originalLog = state.eventLog!
    const commit = vi.spyOn(store, 'commitSessionProjection')
    const result = prependHistoryPage(store, sid, 60, page(older, 0))
    expect(result).toMatchObject({ events: 60, iterations: 60, turnsBefore: 600, turnsAfter: 615 })
    expect(result?.fallback).toBeUndefined()
    expect(state.turns.slice(15).every((t, i) => t === prev[i])).toBe(true)
    expect(state.turns[15].messages[0].blocks[0]).toBe(prev[0].messages[0].blocks[0])
    expect(state.eventLog![60]).toBe(originalLog[0])
    expect(originalLog).toHaveLength(2400)
    expect(state.pageCursor).toBe(0)
    expect(commit).toHaveBeenCalledOnce()
    expect(prependHistoryPage(store, sid, 60, page(older))).toBeNull()
    expect(commit).toHaveBeenCalledOnce()
    const next = state.turns
    prependHistoryPage(store, sid, 0, page([]))
    expect(state.turns).toBe(next)
    expect(state.pageCursor).toBeNull()
    expect(state.turnsHasMore).toBe(false)
  })

  it('跨多页的持久删除和实时删除均不复活，子代理仅补缺，新关联优先', () => {
    const later: DomainEvent[] = [
      ...turn('current', 18),
      { type: 'turn/delete', seq: 22, data: { turnId: 'deleted' } },
      { type: 'sub_agent/link', seq: 23, data: { toolCallId: 'b', subSessionId: 'latest' } },
    ]
    const middle = turn('middle', 14)
    const earlier: DomainEvent[] = [
      ...turn('deleted', 0), ...turn('live-deleted', 4), ...turn('keep', 8),
      { type: 'sub_agent/link', seq: 12, data: { toolCallId: 'a', subSessionId: 'old' } },
      { type: 'sub_agent/link', seq: 13, data: { toolCallId: 'b', subSessionId: 'outdated' } },
    ]
    const state = seed(later, 17)
    const remove = { type: 'turn_delete', turnId: 'live-deleted' } as const
    live(remove)
    prependHistoryPage(store, sid, 17, page(middle, 13))
    const current = state.turns[1]
    const result = prependHistoryPage(store, sid, 13, page(earlier))
    expect(result?.fallback).toBeUndefined()
    expect(state.turns.map(t => t.id)).toEqual(['keep', 'middle', 'current'])
    expect(state.turns[2]).toBe(current)
    expect(state.subAgentLinks).toEqual({ a: { subSessionId: 'old' }, b: { subSessionId: 'latest' } })
    foldEvents(store, 'oracle', [...earlier, ...middle, ...later, remove])
    expect(state.turns).toEqual(store.getTurns('oracle'))
    expect(state.eventLog).toEqual([...earlier, ...middle, ...later, remove])
  })

  it('流式时保留正文、思考、参数、秒表、待答和实时游标，历史分段不清空当前用量', () => {
    const state = seed(turn('recent', 10), 9)
    state.isStreaming = true
    state.appliedSeq = 13
    live({ type: 'turn_start', turnId: 'active' })
    const active = { turnId: 'active', messageId: 'm' }
    live({ type: 'block_start', ...active, index: 0, blockType: 'reasoning' })
    live({ type: 'reasoning_delta', ...active, index: 0, text: '推理' })
    live({ type: 'block_state', ...active, index: 1, blockType: 'text', text: '前' })
    live({ type: 'text_delta', ...active, index: 1, text: '半' })
    live({ type: 'tool_call_delta', ...active, index: 2, toolCallId: 'tc', name: 'read', argumentsDelta: '{"file":' })
    live({ type: 'context_stats', contextStats: { usedTokens: 100, effectiveContextWindow: 1000 } })
    store.upsertSessionPendingAsk(sid, { requestId: 'r', kind: 'approval', questions: [] } as PendingAsk)
    const working = state.turns[1]
    const startedAt = working.state!.startedAt
    const blocks = working.messages[0].blocks
    const requests = state.pendingAsks
    const refresh = vi.spyOn(store, 'refreshPlans')
    prependHistoryPage(store, sid, 9, page([
      ...turn('older', 1),
      { type: 'assistant/segment', seq: 5, data: { segmentId: 's', createdAt: '2026-01-01' } },
      { type: 'turn/start', seq: 6, data: { turnId: 'interrupted' } },
    ]))
    expect(state.turns[2].state?.isWorking).toBe(false)
    expect(state.turns[4]).toBe(working)
    expect(working.state).toMatchObject({ isWorking: true, startedAt })
    expect(working.messages[0].blocks).toBe(blocks)
    expect(blocks[0].reasoningContent).toBe('推理')
    expect(blocks[1].content).toBe('前半')
    expect(blocks[2].metadata?.toolCalls?.[0].arguments).toBe('{"file":')
    expect(state.pendingAsks).toBe(requests)
    expect(useSessionTokenStats(ref(sid)).tokenStats.value?.usedTokens).toBe(100)
    expect(state.appliedSeq).toBe(13)
    expect(refresh).not.toHaveBeenCalled()
    live({ type: 'text_delta', ...active, index: 1, text: '后半' })
    expect(blocks[1].content).toBe('前半后半')
    live({ type: 'compression_start' })
    expect(working.messages[1].metadata.eventType).toBe('compaction')
  })

  it('跨页压缩摘要逐次保留，窗口提示和压缩错误只显示最新一次', () => {
    const cards = (seq: number): DomainEvent[] => [
      { type: 'compaction/summary', seq, data: { summaryMessageId: `summary${seq}`, shadowedCount: 3, summary: `摘要${seq}` } },
      { type: 'context/window_changed', seq: seq + 1, data: { reason: 'model-switch', modelName: `model${seq}` } },
      { type: 'compaction/error', seq: seq + 2, data: { errorKind: 'timeout', error: `error${seq}`, tier: 'llm', trigger: 'auto' } },
    ]
    const state = seed([...turn('t2', 8), ...cards(12)], 7)
    const prev = state.turns.slice()
    const result = prependHistoryPage(store, sid, 7, page([...turn('t1', 1), ...cards(5)]))
    expect(result?.fallback).toBeUndefined()
    expect(state.turns.slice(-prev.length).every((t, i) => t === prev[i])).toBe(true)
    expect(state.turns.filter(t => t.kind === 'event').map(t => t.metadata.eventType))
      .toEqual(['compaction', 'compaction', 'context-notice', 'compaction-error'])
    expect(state.turns[1].metadata.compactInfo.summary).toBe('摘要5')
    expect(state.turns[0].messages[0].metadata).not.toHaveProperty('compacted')
  })

  it('跨页续接：旧页开头与新页 resume 合为一个回合，保留未落盘的最后一段', () => {
    const state = seed([...turn('later', 4), { type: 'turn/resume', seq: 8, data: { turnId: 't' } }], 3)
    state.isStreaming = true
    live({ type: 'turn_start', turnId: 't' })
    const delta = { type: 'text_delta', turnId: 't', messageId: 'still-open', index: 0, text: 'abc' } as const
    live(delta)
    const existing = state.turns[1].messages[0]
    const result = prependHistoryPage(store, sid, 3, page(turn('t', 1).slice(0, 3)))
    expect(result?.fallback).toBe('turn')
    expect(state.turns.map(t => t.id)).toEqual(['t', 'later'])
    expect(state.turns[0].messages.map(m => m.messageId)).toEqual(['ut', 'at', 'still-open'])
    expect(state.turns[0].messages[2]).toBe(existing)
    live({ ...delta, text: 'def' })
    expect(existing.blocks[0].content).toBe('abcdef')
  })

  it('迟到工具结果触发兼容重放，回放结果等于全折且不丢另一个活动回合', () => {
    const prefix: DomainEvent[] = [
      ...turn('a', 1).slice(0, 2),
      { type: 'assistant/message', seq: 3, time: 1003, data: { messageId: 'tc', content: [{ type: 'tool-call', name: 'read', toolCallId: 'call-1', arguments: '{}' }] } },
      { type: 'turn/finish', seq: 4, data: { turnId: 'a', finishReason: 'stop' } },
    ]
    const suffix: DomainEvent[] = [
      ...turn('b', 5),
      { type: 'tool/result', seq: 9, data: { toolCallId: 'call-1', messageId: 'result', content: '跨页结果' } },
    ]
    const state = seed(suffix, 4)
    state.isStreaming = true
    live({ type: 'turn_start', turnId: 'active' })
    live({ type: 'text_delta', turnId: 'active', messageId: 'live', index: 0, text: '实时' })
    const working = state.turns[1]
    const result = prependHistoryPage(store, sid, 4, page(prefix))
    expect(result?.fallback).toBe('tool')
    expect(state.turns[2]).toBe(working)
    expect(working.messages[0].blocks[0].content).toBe('实时')
    foldEvents(store, 'oracle', [...prefix, ...suffix])
    expect(state.turns.slice(0, 2)).toEqual(store.getTurns('oracle'))
    expect(state.turns[0].messages[1].blocks[0].metadata?.toolCallsResponse?.[0].content).toBe('跨页结果')
  })

  it('确认删除后即使重放所有日志也不复活，不清当前独立运行的压缩态', () => {
    const state = seed([...turn('remove', 5), ...turn('keep', 9)], 4)
    live({ type: 'compression_start' })
    live({ type: 'turn_delete', turnId: 'remove' })
    expect(state.isCompressing).toBe(true)
    const result = prependHistoryPage(store, sid, 4, page([
      { type: 'compaction/summary', seq: 1, data: { summary: '历史摘要' } },
    ]))
    expect(result?.fallback).toBe('summary')
    expect(state.turns.filter(t => t.kind === 'turn').map(t => t.id)).toEqual(['keep'])
    expect(state.isCompressing).toBe(true)
    expect(state.turns.filter(t => t.metadata.compressing)).toHaveLength(1)
  })

  it('回合工作态尚未同步时，兼容重放也保留快照补发的 block_state', () => {
    const state = seed(turn('active', 5).slice(0, 2), 4)
    const original = state.turns[0]
    expect(original.state?.isWorking).toBe(false)
    live({ type: 'block_state', blockType: 'text', turnId: 'active', messageId: 'live', index: 0, text: '未闭合' })
    const result = prependHistoryPage(store, sid, 4, page([
      { type: 'compaction/summary', seq: 4, data: { summary: '没有稳定标识的旧摘要' } },
    ]))
    expect(result?.fallback).toBe('summary')
    expect(state.turns[1]).toBe(original)
    expect(original.messages[1].blocks[0].content).toBe('未闭合')
  })

  it('同一 summaryMessageId 跨页重复只保留一张，取较新的内容', () => {
    const state = seed([...turn('later', 6), { type: 'compaction/summary', seq: 10, data: { summaryMessageId: 's', summary: '新' } }], 5)
    const result = prependHistoryPage(store, sid, 5, page([...turn('early', 1), { type: 'compaction/summary', seq: 5, data: { summaryMessageId: 's', summary: '旧' } }]))
    expect(result?.fallback).toBe('summary')
    expect(state.turns.map(t => t.id)).toEqual(['early', 's', 'later'])
    expect(state.turns[1].metadata.compactInfo.summary).toBe('新')
  })

  it('坏页、迟到页和投影异常不改历史、分页、实时游标或水位', () => {
    const state = seed(turn('t', 11), 10)
    live({ type: 'turn_start', turnId: 'active' })
    const old = toRaw(state.turns)
    const log = state.eventLog
    const commit = vi.spyOn(store, 'commitSessionProjection')
    expect(prependHistoryPage(store, sid, 99, page([]))).toBeNull()
    expect(() => prependHistoryPage(store, sid, 10, page(turn('bad', 9)))).toThrow()
    expect(() => prependHistoryPage(store, sid, 10, page(turn('bad', 1), 10))).toThrow()
    const invalid: DomainEvent = { type: 'user/message', seq: 5, get data(): never { throw new Error('boom') } }
    expect(() => prependHistoryPage(store, sid, 10, page([...turn('ok', 1), invalid]))).toThrow('boom')
    expect(commit).not.toHaveBeenCalled()
    expect(toRaw(state.turns)).toBe(old)
    expect(state.eventLog).toBe(log)
    expect(state.pageCursor).toBe(10)
    live({ type: 'compression_start' })
    expect(state.turns[1].messages[0].metadata.eventType).toBe('compaction')
  })
})

describe('同会话多个面板共享一页网络读取', () => {
  it('同缓存、同游标共享；一个面板退出不能取消其他面板的请求，快照替换使旧读取失效', () => {
    const state = seed(turn('later', 5), 4)
    const fetch = vi.fn(async (_signal: AbortSignal) => page(turn('earlier', 1)))
    const a = acquireOlderPage(state, 4, fetch)
    const b = acquireOlderPage(state, 4, fetch)
    expect(fetch).toHaveBeenCalledOnce()
    expect(a.result).toBe(b.result)
    a.release()
    expect(fetch.mock.calls[0][0].aborted).toBe(false)
    state.eventLog = [...state.eventLog!]
    const c = acquireOlderPage(state, 4, fetch)
    expect(fetch).toHaveBeenCalledTimes(2)
    b.release()
    expect(fetch.mock.calls[0][0].aborted).toBe(true)
    expect(fetch.mock.calls[1][0].aborted).toBe(false)
    c.release()
  })
})
