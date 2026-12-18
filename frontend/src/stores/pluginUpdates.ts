import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { apiService } from '@/services/ApiService'
import { getErrorMessage } from '@/utils/errorMessage'
import type { PluginUpdateItem, PluginUpdatesState } from '@/services/modules/plugin.api'

/**
 * 插件更新检查（状态镜像；检查本身由后端 PluginUpdatesService 负责）。
 *
 * 后端在进程内定时跑（启动 + 每 6h）、落盘到 plugin-updates.json、
 * 检查完成经 session-events 广播 `plugin_updates`。
 * 这里只做两件事：启动时 GET 一次拿角标数据；收到广播 / 用户操作时刷新。
 */
export const usePluginUpdatesStore = defineStore('pluginUpdates', () => {
  const updates = ref<PluginUpdateItem[]>([])
  const checking = ref(false)
  const lastCheckedAt = ref(0)
  const autoCheck = ref(true)
  const error = ref<string | null>(null)

  let initialized = false
  let offUpdatesEvent: (() => void) | null = null

  const count = computed(() => updates.value.length)

  function applyState(state: PluginUpdatesState | null | undefined): void {
    if (!state) return
    updates.value = Array.isArray(state.updates) ? state.updates : []
    lastCheckedAt.value = state.lastCheckedAt ?? 0
    checking.value = state.checking === true
    autoCheck.value = state.autoCheck !== false
    error.value = state.error ?? null
  }

  /** 读取后端当前状态（未登录等失败静默，角标保持旧值） */
  async function fetchState(): Promise<void> {
    try {
      applyState(await apiService.getPluginUpdates())
    } catch {
      /* 静默：未登录 / 后端未就绪 */
    }
  }

  /** 立即检查（POST 同步等待后端检查完成并返回结果） */
  async function check(): Promise<void> {
    if (checking.value) return
    checking.value = true
    error.value = null
    try {
      applyState(await apiService.checkPluginUpdates())
    } catch (err) {
      error.value = getErrorMessage(err) || '检查更新失败'
    } finally {
      checking.value = false
    }
  }

  /** 自动检查开关：落盘在后端，后端据此启停 6h 定时器 */
  async function setAutoCheck(value: boolean): Promise<void> {
    autoCheck.value = value // 乐观
    try {
      applyState(await apiService.setPluginUpdatesPreference(value))
    } catch (err) {
      error.value = getErrorMessage(err) || '保存自动检查设置失败'
      void fetchState()
    }
  }

  /** 应用启动调用一次（幂等）：拉初始状态 + 订阅后端广播 */
  function init(): void {
    if (initialized) return
    initialized = true
    void fetchState()
    offUpdatesEvent = apiService.onSessionEvent('plugin_updates', (event) => {
      applyState(event?.payload as PluginUpdatesState | undefined)
    })
  }

  /** 组件卸载等场景可主动退订（一般不需要，store 与 App 同生命周期） */
  function dispose(): void {
    offUpdatesEvent?.()
    offUpdatesEvent = null
    initialized = false
  }

  return {
    updates,
    checking,
    lastCheckedAt,
    autoCheck,
    error,
    count,
    check,
    fetchState,
    setAutoCheck,
    init,
    dispose,
  }
})
