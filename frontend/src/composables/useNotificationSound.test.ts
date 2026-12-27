// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, type EffectScope } from 'vue'
import { SOUND_IDS, useNotificationSound } from './useNotificationSound'
import { synthesizeSound } from '@/utils/notificationSound'

const key = 'guada:notification-sound'
const saved = new Map<string, string>()
const start = vi.fn()
const close = vi.fn(async () => {})
const create = vi.fn()
const gain = { value: 0 }
const lengths: number[] = []
class Audio {
  state = 'running'
  sampleRate = 48000
  constructor() { create() }
  createGain() { return { gain, connect() {} } }
  createBuffer(_: number, length: number) {
    lengths.push(length)
    return { getChannelData: () => new Float32Array(length) }
  }
  createBufferSource() { return { start, stop() {}, connect() {} } }
  close = close
}

// 同源标签间只交换前台探测信号，不传聊天内容。
class Channel {
  static last: Channel
  constructor() { Channel.last = this }
  onmessage?: (e: { data: string }) => void
  postMessage = vi.fn()
  close = vi.fn()
}

let scope: EffectScope
function setup() {
  scope = effectScope()
  return scope.run(() => useNotificationSound())!
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('AudioContext', Audio)
  vi.stubGlobal('BroadcastChannel', Channel)
  vi.stubGlobal('localStorage', {
    getItem: (name: string) => saved.get(name) ?? null,
    setItem: (name: string, value: string) => saved.set(name, value),
    removeItem: (name: string) => saved.delete(name),
  })
  vi.stubGlobal('electronAPI', {})
})
afterEach(() => {
  scope?.stop()
  lengths.length = 0
  saved.clear()
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('通知音', () => {
  it('首次打开不播放、不创建音频设备，损坏设置安全回落', () => {
    saved.set(key, '{malformed')
    const { settings, notify } = setup()
    expect(settings.value).toEqual({
      enabled: false, volume: 50, sound: 'drop', askSound: 'glass', mode: 'smart',
      events: { completed: true, ask: true, error: true, scheduler: false, assistant: false },
    })
    notify('completed', false, true)
    window.dispatchEvent(new Event('pointerdown'))
    expect(create).not.toHaveBeenCalled()
  })

  it('配置本机持久化并跨组件共享；关闭后释放播放器，重新开启保留偏好', async () => {
    const { settings, notify } = setup()
    settings.value.enabled = true
    settings.value.sound = 'wood'
    settings.value.volume = 26
    settings.value.events.scheduler = true
    await nextTick()
    expect(scope.run(() => useNotificationSound())!.settings).toBe(settings)
    expect(JSON.parse(saved.get(key)!)).toMatchObject({ volume: 26, sound: 'wood', enabled: true })
    notify('scheduler', false, true)
    settings.value.enabled = false
    await vi.advanceTimersByTimeAsync(500)
    expect(close).toHaveBeenCalledOnce()
    expect(start).not.toHaveBeenCalled()
    expect(Channel.last.close).toHaveBeenCalledOnce()
    scope.stop()
    expect(setup().settings.value).toMatchObject({ enabled: false, sound: 'wood', volume: 26, events: { scheduler: true } })
  })

  it('按三种提醒模式判断前台、后台和当前会话，三秒内只响一次', async () => {
    const { settings, notify } = setup()
    settings.value.enabled = true
    notify('scheduler', false, false)
    notify('assistant', false, false)
    notify('completed', true, false)
    expect(start).not.toHaveBeenCalled()
    notify('completed', false, false)
    notify('error', false, false)
    await vi.advanceTimersByTimeAsync(2999)
    notify('ask', false, false)
    expect(start).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    settings.value.mode = 'background'
    notify('ask', false, false)
    expect(start).toHaveBeenCalledOnce()
    notify('ask', true, true)
    await vi.advanceTimersByTimeAsync(200)
    expect(start).toHaveBeenCalledTimes(2)
    expect(lengths).toEqual([19200, 24000])
    await vi.advanceTimersByTimeAsync(3000)
    settings.value.mode = 'always'
    notify('error', true, false)
    expect(start).toHaveBeenCalledTimes(3)
    expect(gain.value).toBe(0.5)
  })

  it('音量和事件开关生效；试听不占冷却，重复播放使用缓存', async () => {
    const { settings, notify, preview } = setup()
    settings.value.enabled = true
    settings.value.volume = 0
    expect(await preview('bell')).toBe(false)
    notify('completed', false, false)
    settings.value.volume = 80
    settings.value.events.completed = false
    notify('completed', false, false)
    expect(start).not.toHaveBeenCalled()
    expect(await preview('bell')).toBe(true)
    expect(await preview('bell')).toBe(true)
    settings.value.askSound = 'wood'
    notify('ask', false, false)
    expect(start).toHaveBeenCalledTimes(3)
    expect(lengths).toEqual([33600, 14400])
    expect(gain.value).toBe(0.8)
  })

  it('前台在看时后台标签让路；其他页已播放时也不重复', async () => {
    const { settings, notify } = setup()
    settings.value.enabled = true
    notify('completed', false, true)
    expect(Channel.last.postMessage).toHaveBeenCalledWith('probe')
    Channel.last.onmessage?.({ data: 'focused' })
    await vi.advanceTimersByTimeAsync(500)
    expect(start).not.toHaveBeenCalled()
    saved.set(`${key}:last-play`, String(Date.now()))
    notify('completed', false, true)
    await vi.advanceTimersByTimeAsync(500)
    expect(start).not.toHaveBeenCalled()
  })

  it('同源窗口串行校验实际播放时间；未解锁的标签不抢占冷却', async () => {
    const request = vi.fn(async (_name: string, claim: () => void) => { claim() })
    vi.stubGlobal('navigator', { locks: { request } })
    vi.stubGlobal('electronAPI', undefined)
    const { settings, notify } = setup()
    settings.value.enabled = true
    notify('completed', false, false)
    expect(saved.has(`${key}:last-play`)).toBe(false)
    window.dispatchEvent(new Event('pointerdown'))
    notify('completed', false, false)
    notify('error', false, false)
    expect(start).toHaveBeenCalledOnce()
    expect(request).toHaveBeenCalledTimes(3)
    expect(saved.has(`${key}:last-play`)).toBe(true)
  })

  it('暂停或不可用的音频设备不会导致下一次点击补响', async () => {
    vi.stubGlobal('AudioContext', class extends Audio {
      state = 'suspended'
      resume = () => new Promise<void>(() => {})
    })
    const { settings, notify, preview } = setup()
    settings.value.enabled = true
    notify('completed', false, false)
    const result = preview('drop')
    await vi.advanceTimersByTimeAsync(1000)
    expect(await result).toBe(false)
    window.dispatchEvent(new Event('pointerdown'))
    expect(start).not.toHaveBeenCalled()
  })

  it('六种音效均有实际波形、首尾为零且不削波', () => {
    for (const id of SOUND_IDS) {
      const samples = synthesizeSound(id, 48000)
      expect(samples.length / 48000).toBeGreaterThanOrEqual(0.3)
      expect(samples.length / 48000).toBeLessThanOrEqual(0.7)
      expect(Math.abs(samples[0]) + Math.abs(samples[samples.length - 1])).toBe(0)
      const peak = samples.reduce((max, value) => Math.max(max, Math.abs(value)), 0)
      expect(peak).toBeGreaterThan(0.25)
      expect(peak).toBeLessThan(1)
    }
  })
})
