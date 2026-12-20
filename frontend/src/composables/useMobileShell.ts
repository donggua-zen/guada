import { onMounted, onUnmounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { NEW_SESSION_ID } from '@/constants'
import { apiService } from '@/services/ApiService'
import { streamEventHub } from '@/services/modules/StreamEventHub'
import { useSessionStore } from '@/stores/session'
import type { GuadaSharedFile, GuadaSharedPayload } from '@/types/guadaMobile'

/**
 * 移动 App 壳（安卓 / iOS）对接：通知 + 系统分享进输入框。
 *
 * 壳通过 window.guadaMobile（types/guadaMobile.d.ts）提供三项能力：
 * - showNotification / onNotificationClick：页面在后台时，回合结束、出错、待答 → 系统通知；点通知回到对应会话
 * - onShared / takeShared：用户在系统分享面板里选了 GuaDa → 新建对话并把内容填进输入框
 *
 * 只在壳里生效；桌面 Electron 与纯浏览器下 window.guadaMobile 不存在，整个 composable 直接跳过。
 * 桌面侧的同类职责在 useTrayStats / useSchedulerNotifications（走 electronAPI），两边不交叉。
 */

/** 待送进输入框的分享内容；ChatPage 取走后清空（页面在登录页时先攒在这里） */
export const mobileSharedInbox = ref<GuadaSharedPayload | null>(null)

/** 这些会话类型的流不是用户视角的回合，不发通知（与 useTrayStats 的过滤一致） */
const BACKGROUND_SESSION_TYPES = new Set(['sub_agent', 'bot', 'side_chat', 'assistant'])

/** 把壳给的文件地址取成 File 对象，交给输入框既有的附件管线 */
export async function sharedFilesToFile(files: GuadaSharedFile[]): Promise<File[]> {
  const result: File[] = []
  for (const item of files) {
    try {
      const res = await fetch(item.url)
      const blob = await res.blob()
      result.push(new File([blob], item.name || 'file', { type: item.mimeType || blob.type }))
    } catch {
      // 单个文件取不到不影响其余文件
    }
  }
  return result
}

export function useMobileShell() {
  const bridge = typeof window !== 'undefined' ? window.guadaMobile : undefined
  if (!bridge) return

  const router = useRouter()
  const { t } = useI18n()
  const sessionStore = useSessionStore()

  let unsubscribeClick: (() => void) | null = null
  let unsubscribeShared: (() => void) | null = null
  let unsubscribeOutcome: (() => void) | null = null
  let unsubscribeStream: (() => void) | null = null

  function openSession(sessionId?: string | null): void {
    void router.push({ name: 'Chat', params: { sessionId: sessionId || NEW_SESSION_ID } })
  }

  function sessionTitle(sessionId: string): string {
    return sessionStore.getSession(sessionId)?.title || t('ui.mobileShell.untitled')
  }

  /** 分享一律落到新对话：正在进行的会话不该被外来的内容意外续写 */
  function deliverShared(payload: GuadaSharedPayload | null): void {
    if (!payload || (!payload.text && !payload.files?.length)) return
    mobileSharedInbox.value = payload
    openSession(null)
  }

  onMounted(() => {
    unsubscribeClick = bridge.onNotificationClick((payload) => {
      openSession(payload.sessionId)
    })
    unsubscribeShared = bridge.onShared((payload) => {
      deliverShared(payload)
    })
    // 冷启动：壳里可能已经攒了一条分享，要等登录、进入主界面后才取得到
    void bridge.takeShared().then(deliverShared)

    // 回合结束 / 出错：只在页面不可见时通知，前台用户自己看得到
    unsubscribeOutcome = apiService.onSessionEvent('stream_status_changed', (event) => {
      if (!document.hidden) return
      const status = event.payload?.status
      if (status !== 'completed' && status !== 'error') return
      const sessionType = event.payload?.sessionType ?? event.payload?.session?.sessionType
      if (sessionType && BACKGROUND_SESSION_TYPES.has(sessionType)) return
      if (!event.sessionId) return
      const title = sessionTitle(event.sessionId)
      void bridge.showNotification({
        title: `${t(status === 'error' ? 'ui.mobileShell.turnFailed' : 'ui.mobileShell.turnDone')}：${title}`,
        body: t('ui.mobileShell.tapToOpen'),
        sessionId: event.sessionId,
      })
    })

    // 待答（agent 提问 / 请求批准）：移动端没有侧栏红点，通知是唯一的提醒渠道
    unsubscribeStream = streamEventHub.subscribeAll((chunk) => {
      if (!document.hidden || chunk.type !== 'ask_requested' || !chunk.sessionId) return
      const title = sessionTitle(chunk.sessionId)
      void bridge.showNotification({
        title: `${t('ui.mobileShell.askPending')}：${title}`,
        body: chunk.title || t('ui.mobileShell.tapToOpen'),
        sessionId: chunk.sessionId,
      })
    })
  })

  onUnmounted(() => {
    unsubscribeClick?.()
    unsubscribeShared?.()
    unsubscribeOutcome?.()
    unsubscribeStream?.()
    unsubscribeClick = null
    unsubscribeShared = null
    unsubscribeOutcome = null
    unsubscribeStream = null
  })
}
