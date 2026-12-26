import { effectScope, watch } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useStreamPreview } from './streamPreview'

vi.mock('@/composables/useSessionTokenStats', () => ({ clearTokenStats: vi.fn(), updateTokenStatsFromSSE: vi.fn() }))
vi.mock('@/utils/toolDisplay', () => ({ isStandaloneTool: () => false }))

let scope: ReturnType<typeof effectScope>
beforeEach(() => {
  vi.useFakeTimers()
  scope = effectScope()
})
afterEach(() => {
  scope.stop()
  vi.useRealTimers()
})

function start() {
  return scope.run(() => useStreamPreview())!
}

describe('本地流式输出测试', () => {
  it('通过真实的投影器追加思考、工具结果和正文，最终正常收口', () => {
    const player = start()
    const turns = player.run.value.turns
    expect(turns).toHaveLength(151)
    expect(turns[0]!.state?.isWorking).toBe(false)
    const last = turns[150]!
    expect(last.state?.isWorking).toBe(true)
    expect(last.messages[0]!.role).toBe('user')
    const thinking = last.messages[1]!.blocks[0]!
    expect(thinking.state.isThinking).toBe(true)
    vi.advanceTimersByTime(750)
    expect(thinking.reasoningContent).toContain('本地演示')
    vi.advanceTimersByTime(3750)
    expect(player.phase.value).toBe('tool')
    vi.advanceTimersByTime(3000)
    expect(player.phase.value).toBe('answer')
    const tool = last.messages[1]!.blocks[1]!
    expect(tool.metadata?.toolCalls?.[0]?.outcome).toBe('success')
    const text = last.messages[2]!.blocks[0]!
    const changed = vi.fn()
    const stop = watch(() => text.content, changed, { flush: 'sync' })
    vi.advanceTimersByTime(400)
    expect(changed.mock.calls.length).toBeGreaterThan(1)
    stop()
    vi.advanceTimersByTime(120000)
    expect(text.content).toContain('```typescript')
    expect(text.content).toContain('重播同一个样本')
    expect(last.metadata.finishReason).toBe('stop')
    expect(last.state?.isWorking).toBe(false)
    expect(player.progress.value).toBe(100)
    expect(player.playing.value).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
    player.restart('15')
    expect(player.run.value.turns).toHaveLength(16)
    expect(player.phase.value).toBe('thinking')
    expect(player.playing.value).toBe(true)
  })

  it('暂停冻结内容和进度，继续可倍速，重播或关闭不残留旧定时器', () => {
    const player = start()
    vi.advanceTimersByTime(1500)
    const old = player.run.value
    const block = old.turns[150]!.messages[1]!.blocks[0]!
    const before = block.reasoningContent
    const progress = player.progress.value
    player.pause()
    vi.advanceTimersByTime(5000)
    expect(block.reasoningContent).toBe(before)
    expect(player.progress.value).toBe(progress)
    player.speed.value = '4'
    player.play()
    player.play()
    vi.advanceTimersByTime(1500)
    expect(player.phase.value).toBe('answer')
    expect(vi.getTimerCount()).toBe(1)
    player.restart('600')
    expect(player.run.value.id).not.toBe(old.id)
    expect(player.run.value.turns).toHaveLength(601)
    expect(player.progress.value).toBe(0)
    expect(vi.getTimerCount()).toBe(1)
    scope.stop()
    expect(vi.getTimerCount()).toBe(0)
  })
})
