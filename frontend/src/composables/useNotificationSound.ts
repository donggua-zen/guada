import { watch } from 'vue'
import { createSharedComposable, useStorage } from '@vueuse/core'
import { createNotificationPlayer, SOUND_IDS, type SoundId } from '@/utils/notificationSound'

export { SOUND_IDS, type SoundId }
export const SOUND_MODES = ['smart', 'background', 'always'] as const
export const SOUND_EVENTS = ['completed', 'ask', 'error', 'scheduler', 'assistant'] as const
export type SoundMode = typeof SOUND_MODES[number]
export type SoundEvent = typeof SOUND_EVENTS[number]
export type NotifySound = (type: SoundEvent, current: boolean, inactive: boolean) => void

export interface NotificationSoundSettings {
  enabled: boolean
  sound: SoundId
  askSound: SoundId
  volume: number
  mode: SoundMode
  events: Record<SoundEvent, boolean>
}

const SETTINGS_KEY = 'guada:notification-sound'
const LAST_PLAY_KEY = `${SETTINGS_KEY}:last-play`
const COOLDOWN_MS = 3000

function defaults(): NotificationSoundSettings {
  return {
    enabled: false, sound: 'drop', askSound: 'glass', volume: 50, mode: 'smart',
    events: { completed: true, ask: true, error: true, scheduler: false, assistant: false },
  }
}

// 只接受已知枚举和布尔开关，旧版本缺字段或缓存损坏时按默认值恢复。
function readSettings(raw: string): NotificationSoundSettings {
  const result = defaults()
  try {
    const stored: Partial<NotificationSoundSettings> = JSON.parse(raw)
    result.enabled = stored.enabled === true
    result.sound = SOUND_IDS.find(id => id === stored.sound) ?? result.sound
    result.askSound = SOUND_IDS.find(id => id === stored.askSound) ?? result.askSound
    result.mode = SOUND_MODES.find(mode => mode === stored.mode) ?? result.mode
    if (typeof stored.volume === 'number' && Number.isFinite(stored.volume)) {
      result.volume = Math.min(100, Math.max(0, Math.round(stored.volume)))
    }
    for (const type of SOUND_EVENTS) {
      const value = stored.events?.[type]
      if (typeof value === 'boolean') result.events[type] = value
    }
  } catch { /* 保留默认值 */ }
  return result
}

/** 同源窗口在短锁内检查并记录实际播放时间；不保存会话、消息或审批凭证。 */
function createPlaybackGate() {
  let lastPlayed = 0
  return async (play: () => boolean) => {
    function claim() {
      const now = Date.now()
      try {
        const shared = Number(localStorage.getItem(LAST_PLAY_KEY))
        if (shared <= now && shared > lastPlayed) lastPlayed = shared
      } catch { /* 禁用存储时保留本页节流 */ }
      if (now >= lastPlayed && now - lastPlayed < COOLDOWN_MS) return
      if (!play()) return
      lastPlayed = now
      try { localStorage.setItem(LAST_PLAY_KEY, String(now)) } catch { /* 同上 */ }
    }
    try {
      if (navigator.locks) {
        // 排队复查而非拿不到锁就退出：先拿到锁的标签页可能尚未解锁音频。
        await navigator.locks.request(LAST_PLAY_KEY, claim)
        return
      }
    } catch { /* 不支持 Web Locks 时只用本地时间戳 */ }
    claim()
  }
}

/** MainLayout 与通用设置共享状态。关闭时不创建音频上下文或跨标签通道。 */
export const useNotificationSound = createSharedComposable(() => {
  const settings = useStorage<NotificationSoundSettings>(SETTINGS_KEY, defaults(), undefined, {
    writeDefaults: false,
    serializer: { read: readSettings, write: JSON.stringify },
  })
  const player = createNotificationPlayer()
  const playOnce = createPlaybackGate()
  let channel: BroadcastChannel | undefined
  let pending: ReturnType<typeof setTimeout> | undefined

  function cancelPending() {
    clearTimeout(pending)
    pending = undefined
  }

  watch(() => settings.value.enabled, (enabled, _, onCleanup) => {
    if (!enabled) return
    // 刷新后 Web 端可能需要用户首次交互解锁。自动提醒绝不在解锁时补播。
    const unlock = () => { player.unlock() }
    if (window.electronAPI || navigator.userActivation?.hasBeenActive) unlock()
    window.addEventListener('pointerdown', unlock, true)
    window.addEventListener('keydown', unlock, true)
    window.addEventListener('touchend', unlock, true)
    try {
      channel = new BroadcastChannel(SETTINGS_KEY)
      channel.onmessage = ({ data }) => {
        // 后台页先问同源前台页；用户正在阅读该会话时，不能由另一个标签代为响铃。
        if (data === 'probe' && !document.hidden && document.hasFocus()) channel?.postMessage('focused')
        if (data === 'focused') cancelPending()
      }
    } catch { /* 旧 WebView 仍可使用本机冷却时间 */ }
    onCleanup(() => {
      window.removeEventListener('pointerdown', unlock, true)
      window.removeEventListener('keydown', unlock, true)
      window.removeEventListener('touchend', unlock, true)
      channel?.close()
      channel = undefined
      cancelPending()
      player.dispose()
    })
  }, { immediate: true, flush: 'sync' })

  const notify: NotifySound = (type, current, inactive) => {
    const config = settings.value
    if (!config.enabled || !config.events[type] || !config.volume) return
    if (!inactive && (config.mode === 'background' || (config.mode === 'smart' && current))) return
    // 原生移动壳在后台使用系统通知，不叠加 WebView 音频。
    if (document.hidden && window.guadaMobile) return
    const at = Date.now()
    const play = () => void playOnce(() => {
      const live = settings.value
      if (!live.enabled || !live.events[type] || Date.now() - at >= COOLDOWN_MS) return false
      return player.play(type === 'ask' ? live.askSound : live.sound, live.volume)
    })
    if (inactive && channel && config.mode !== 'always') {
      if (pending !== undefined) return
      channel.postMessage('probe')
      pending = setTimeout(() => {
        pending = undefined
        play()
      }, 150)
    } else {
      play()
    }
  }

  // 试听由明确的用户操作触发，不参与自动提醒的冷却，也不改变选项。
  async function preview(id: SoundId) {
    if (!settings.value.enabled || !settings.value.volume) return false
    // 浏览器可能一直挂起 resume()。超时结束本次试听，不能在日后的交互中突然播放。
    let timeout: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      player.unlock(),
      new Promise<void>(resolve => { timeout = setTimeout(resolve, 750) }),
    ])
    clearTimeout(timeout)
    return settings.value.enabled && player.play(id, settings.value.volume)
  }

  return { settings, preview, notify }
})
