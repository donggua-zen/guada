import { useI18n } from 'vue-i18n'
import { apiService } from '@/services/ApiService'
import { useSessionStore } from '@/stores/session'
import { useTabStore } from '@/stores/tab'
import { toast } from '@/components/ui/toastService'
import type { Session } from '@/types/session'

/**
 * 辅助对话（side chat）创建入口。
 *
 * 一次调用 = 一个全新的子会话：后端复制父会话已完成回合（模型可见、UI 隐藏），
 * 前端把子会话登记进 store，并在右侧工作区新开「辅助对话 N」标签。
 * 固定入口与 `/side`、`/btw` 命令共用这一条路径。
 */
export function useSideChat() {
    const { t } = useI18n()
    const sessionStore = useSessionStore()
    const tabStore = useTabStore()

    /**
     * 创建辅助对话并打开标签。
     *
     * @param parentSessionId 派生来源的主会话 id
     * @param options.firstText 可选：作为子会话首条消息立即发送（父会话不产生任何消息）
     * @returns 创建成功的子会话；失败返回 null（调用方保留原输入）
     */
    async function createSideChat(
        parentSessionId: string,
        options: { firstText?: string } = {},
    ): Promise<Session | null> {
        if (!parentSessionId) return null
        try {
            const created = await apiService.createSideChatSession(parentSessionId)
            sessionStore.setSession(created)
            tabStore.openSideChatTab(created.id, parentSessionId)

            const firstText = options.firstText?.trim()
            if (firstText) {
                await apiService.chat({
                    sessionId: created.id,
                    userMessage: { content: firstText },
                })
            }
            return created
        } catch (error) {
            const message =
                error instanceof Error ? error.message : String(error)
            toast.error(message || t('chat.workspace.sideChatCreateFailed'))
            return null
        }
    }

    return { createSideChat }
}
