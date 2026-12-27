import { onMounted, onUnmounted } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { apiService } from '@/services/ApiService'
import { ASSISTANT_SESSION_ID } from '@/constants'
import type { SessionEvent } from '@/services/modules/SessionEventsService'
import { getShell } from '@/utils/shellBridge'

interface AssistantProactivePayload {
  triggerId?: string
  kind?: string
  title?: string
  message?: string
  messageId?: string
  desktopNotification?: boolean
}

/**
 * 个人助理主动消息的系统通知。
 *
 * 未读/侧栏 badge 由 useSessionEvents 负责；这里只消费已确认要通知的消息，
 * 通过宿主壳（Electron / 移动 App）或浏览器通知弹出，点击跳到 /assistant。
 */
export function useAssistantNotifications() {
  const router = useRouter()
  const { t } = useI18n()

  let offEvent: (() => void) | null = null
  let offClick: (() => void) | null = null

  function openAssistant() {
    void router.push({ name: 'Assistant' })
  }

  function notify(payload: AssistantProactivePayload) {
    const message = String(payload?.message ?? '').trim()
    if (!message || payload?.desktopNotification === false) return

    const title = t('ui.sidebar.navAssistant')
    const body = message.replace(/\s+/g, ' ').trim().slice(0, 240)
    const shell = getShell()
    if (shell?.showNotification) {
      void shell.showNotification({
        title,
        body,
        sessionId: ASSISTANT_SESSION_ID,
        kind: 'assistant',
        messageId: payload.messageId ?? null,
      })
      return
    }

    if (
      typeof Notification !== 'undefined' &&
      document.hidden &&
      Notification.permission === 'granted'
    ) {
      // 与桌面端一致，提示音由本机通知音设置统一控制。
      const notification = new Notification(title, { body, silent: true })
      notification.onclick = () => {
        window.focus()
        openAssistant()
      }
    }
  }

  onMounted(() => {
    offEvent = apiService.onSessionEvent(
      'assistant_proactive_message',
      (event: SessionEvent) => {
        const payload = event.payload as AssistantProactivePayload | undefined
        if (!payload?.triggerId && !payload?.message) return
        notify(payload ?? {})
      },
    )

    // 移动 App 壳的通知点击由 useMobileShell 统一处理；桌面 Electron 在这里按 kind 分流。
    if (typeof window === 'undefined' || !window.guadaMobile) {
      offClick = getShell()?.onNotificationClick?.((payload) => {
        if (payload?.kind !== 'assistant') return
        openAssistant()
      }) ?? null
    }
  })

  onUnmounted(() => {
    offEvent?.()
    offClick?.()
    offEvent = null
    offClick = null
  })
}
