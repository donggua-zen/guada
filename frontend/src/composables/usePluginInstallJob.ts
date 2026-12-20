/**
 * 插件安装/更新任务的 UI 状态机（三个入口共用）。
 *
 * 负责：轮询后端 install job、把结构化状态映射成弹窗需要的展示状态、
 * 本地秒表（已用时 / 当前源已等待 / 无新输出时长）、失败原因提取、取消任务。
 * 自动滚动和渲染都在 PluginInstallDialog 组件里。
 */
import { computed, onScopeDispose, ref } from 'vue'
import { apiService } from '@/services/ApiService'
import {
  pollInstallJob,
  type InstallJobEvent,
  type InstallJobEventLevel,
  type InstallJobProgress,
  type InstallJobState,
  type PollStatus,
} from '@/services/pluginInstallJob'
import { getErrorMessage } from '@/utils/errorMessage'

export type PluginInstallUiStatus =
  | 'idle'
  | 'running'
  | 'success'
  | 'failed'
  | 'interrupted'
  | 'lost'
  | 'cancelled'

export interface PluginInstallUiEvent {
  level: InstallJobEventLevel
  text: string
  detail?: string
}

export type PluginInstallPollState =
  | { kind: 'retrying'; attempt: number; maxErrors: number; nextRetryMs: number }
  | { kind: 'lost'; reason: 'not_found' | 'max_errors' }
  | null

export interface PluginInstallJobCallbacks {
  onSuccess?: (state: InstallJobState | null) => void | Promise<void>
  onInterrupted?: () => void | Promise<void>
  onLost?: () => void | Promise<void>
  onFailed?: (message: string) => void | Promise<void>
}

function classifyLegacyLine(line: string): InstallJobEventLevel {
  if (/^\s*❌/.test(line)) return 'error'
  if (/^\s*✅|\[done\]/.test(line)) return 'success'
  if (/^\s*(⚠️|⛔)|^\[warn\]/.test(line)) return 'warn'
  return 'info'
}

export function normalizeInstallEvents(state: InstallJobState): PluginInstallUiEvent[] {
  if (Array.isArray(state.events) && state.events.length > 0) {
    return state.events.map((e: InstallJobEvent) => ({
      level: e.level ?? classifyLegacyLine(e.text),
      text: e.text,
      detail: e.detail,
    }))
  }
  return (state.log ?? []).map((text) => ({
    level: classifyLegacyLine(text),
    text,
  }))
}

function eventsEqual(a: PluginInstallUiEvent[], b: PluginInstallUiEvent[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].level !== b[i].level || a[i].text !== b[i].text || a[i].detail !== b[i].detail) {
      return false
    }
  }
  return true
}

function progressEqual(a: InstallJobProgress | null, b: InstallJobProgress | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const aa = a.attempt
  const ba = b.attempt
  return (
    a.stage === b.stage &&
    a.code === b.code &&
    a.percent === b.percent &&
    a.startedAt === b.startedAt &&
    a.attemptStartedAt === b.attemptStartedAt &&
    aa?.index === ba?.index &&
    aa?.total === ba?.total &&
    aa?.kind === ba?.kind &&
    aa?.label === ba?.label &&
    aa?.viaMirror === ba?.viaMirror
  )
}

/** 从错误事件/后端结果里提取给用户看的失败原因 */
export function deriveInstallFailureMessage(
  state: InstallJobState | null | undefined,
  events: PluginInstallUiEvent[],
): string {
  if (state?.result?.error) return state.result.error
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i].level === 'error') {
      const text = events[i].text
        .replace(/^\s*❌\s*(安装失败|更新失败)?\s*[:：]\s*/, '')
        .trim()
      return text || events[i].text
    }
  }
  return ''
}

export function usePluginInstallJob(callbacks: PluginInstallJobCallbacks = {}) {
  const visibleInternal = ref(false)
  const status = ref<PluginInstallUiStatus>('idle')
  const progress = ref<InstallJobProgress | null>(null)
  const events = ref<PluginInstallUiEvent[]>([])
  const errorMessage = ref('')
  const pollState = ref<PluginInstallPollState>(null)
  const startedAt = ref<number | null>(null)
  const finishedAt = ref<number | null>(null)
  const lastActivityAt = ref<number | null>(null)
  const now = ref(Date.now())
  let lastState: InstallJobState | null = null

  let timer: ReturnType<typeof setInterval> | null = null
  let activeJobId: string | null = null
  let runSeq = 0
  let cancelled = false

  const running = computed(() => status.value === 'running')

  const elapsedSeconds = computed(() => {
    if (!startedAt.value) return 0
    const end = finishedAt.value ?? now.value
    return Math.max(0, Math.floor((end - startedAt.value) / 1000))
  })

  /** 距离最后一次新日志/进度变化过去了多久（用于「仍在处理中」心跳） */
  const idleSeconds = computed(() => {
    if (status.value !== 'running' || !lastActivityAt.value) return 0
    return Math.max(0, Math.floor((now.value - lastActivityAt.value) / 1000))
  })

  /** 当前下载源已等待秒数（配合 timeoutMs 显示倒计时提示） */
  const attemptElapsedSeconds = computed(() => {
    const start = progress.value?.attemptStartedAt
    if (!start || status.value !== 'running') return 0
    return Math.max(0, Math.floor((now.value - start) / 1000))
  })

  /** 供组件自动滚动的条件：只有当前处于进行中且弹窗打开时才需要持续跟随 */
  const visible = computed({
    get: () => visibleInternal.value,
    set: (value: boolean) => {
      if (value) {
        visibleInternal.value = true
        return
      }
      if (status.value === 'running') {
        cancelJob()
      } else {
        visibleInternal.value = false
        pollState.value = null
      }
    },
  })

  function startTimer() {
    stopTimer()
    now.value = Date.now()
    timer = setInterval(() => {
      now.value = Date.now()
    }, 1000)
  }

  function stopTimer() {
    if (timer) {
      clearInterval(timer)
      timer = null
    }
    now.value = Date.now()
  }

  function resetState() {
    events.value = []
    progress.value = null
    lastState = null
    errorMessage.value = ''
    pollState.value = null
    startedAt.value = null
    finishedAt.value = null
    lastActivityAt.value = null
    status.value = 'idle'
  }

  function completeRun() {
    stopTimer()
    if (finishedAt.value == null) finishedAt.value = Date.now()
    now.value = finishedAt.value
  }

  function applyState(state: InstallJobState) {
    lastState = state
    const nextEvents = normalizeInstallEvents(state)
    let changed = false
    if (!eventsEqual(events.value, nextEvents)) {
      events.value = nextEvents
      changed = true
    }
    const nextProgress = state.progress ?? null
    if (!progressEqual(progress.value, nextProgress)) {
      progress.value = nextProgress
      changed = true
    }
    if (changed) lastActivityAt.value = Date.now()
    // 成功拿到一次响应，说明轮询已恢复
    if (pollState.value?.kind === 'retrying' || pollState.value?.kind === 'lost') {
      pollState.value = null
    }
  }

  /** 打开弹窗进入输入阶段（本地安装用；不立即启动任务） */
  function openIdle() {
    if (status.value === 'running') return
    runSeq += 1
    cancelled = true
    stopTimer()
    activeJobId = null
    resetState()
    visibleInternal.value = true
  }

  async function start(starter: () => Promise<{ jobId: string }>) {
    if (status.value === 'running') return
    runSeq += 1
    const seq = runSeq
    cancelled = false
    stopTimer()
    resetState()
    visibleInternal.value = true
    const t0 = Date.now()
    status.value = 'running'
    startedAt.value = t0
    lastActivityAt.value = t0
    now.value = t0
    startTimer()

    try {
      const { jobId } = await starter()
      if (seq !== runSeq || cancelled) {
        // 用户在创建任务期间已取消：把后端刚建好的任务也取消掉
        apiService.cancelInstall(jobId).catch(() => {})
        return
      }
      activeJobId = jobId

      const outcome = await pollInstallJob(jobId, {
        fetchLog: (id) => apiService.getInstallLog(id),
        onState: (state) => {
          if (seq !== runSeq) return
          applyState(state)
        },
        onStatus: (s: PollStatus) => {
          if (seq !== runSeq) return
          if (s.kind === 'polling') {
            pollState.value = null
          } else {
            pollState.value = s
          }
        },
        isCancelled: () => cancelled || seq !== runSeq,
      })
      if (seq !== runSeq) return
      activeJobId = null
      completeRun()
      pollState.value = null

      if (outcome.kind === 'cancelled') {
        status.value = 'cancelled'
        return
      }
      if (outcome.kind === 'done') {
        if (outcome.success) {
          status.value = 'success'
          await callbacks.onSuccess?.(lastState)
        } else if (outcome.cancelled) {
          status.value = 'cancelled'
        } else if (outcome.interrupted) {
          status.value = 'interrupted'
          await callbacks.onInterrupted?.()
        } else {
          status.value = 'failed'
          errorMessage.value = deriveInstallFailureMessage(lastState, events.value)
          await callbacks.onFailed?.(errorMessage.value)
        }
        return
      }

      status.value = 'lost'
      await callbacks.onLost?.()
    } catch (err) {
      if (seq !== runSeq) return
      activeJobId = null
      completeRun()
      pollState.value = null
      status.value = 'failed'
      errorMessage.value = getErrorMessage(err) || ''
      events.value = [
        ...events.value,
        { level: 'error', text: `❌ ${errorMessage.value}` },
      ]
      await callbacks.onFailed?.(errorMessage.value)
    }
  }

  function cancelJob() {
    cancelled = true
    runSeq += 1
    if (activeJobId) {
      const id = activeJobId
      activeJobId = null
      apiService.cancelInstall(id).catch(() => {})
    }
    stopTimer()
    if (status.value === 'running') {
      status.value = 'cancelled'
      if (startedAt.value != null && finishedAt.value == null) {
        finishedAt.value = Date.now()
        now.value = finishedAt.value
      }
    }
    pollState.value = null
    visibleInternal.value = false
  }

  onScopeDispose(() => {
    stopTimer()
  })

  return {
    visible,
    status,
    progress,
    events,
    errorMessage,
    pollState,
    startedAt,
    finishedAt,
    now,
    running,
    elapsedSeconds,
    idleSeconds,
    attemptElapsedSeconds,
    start,
    openIdle,
    cancel: cancelJob,
    reset: resetState,
  }
}
