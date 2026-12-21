import { computed, defineComponent, h, markRaw, type Component } from 'vue'
import { useI18n } from 'vue-i18n'
import { ASSISTANT_SESSION_ID } from '@/constants'
import { useLayoutStore } from '@/stores/layout'
import { useSessionStore } from '@/stores/session'
import { usePluginSlots } from '@/stores/pluginSlots'
import { usePluginUpdatesStore } from '@/stores/pluginUpdates'
import PluginNavIcon from '@/components/sidebar/PluginNavIcon'
import NewTaskIcon from '@/assets/icons/sidebar/new-task.svg?component'
import AgentIcon from '@/assets/icons/sidebar/agent.svg?component'
import BotIcon from '@/assets/icons/sidebar/bot.svg?component'
import KnowledgeIcon from '@/assets/icons/sidebar/knowledge.svg?component'
import PluginsIcon from '@/assets/icons/sidebar/plugins.svg?component'
import ScheduleIcon from '@/assets/icons/sidebar/schedule.svg?component'
import beanIconUrl from '@/assets/assistant/bean-icon.svg'

/** 豆豆机导航图标（彩色豆豆机 logo，替代通用 Person 图标） */
const BeanAssistantIcon = markRaw(
  defineComponent({
    name: 'BeanAssistantIcon',
    setup() {
      return () =>
        h('img', {
          src: beanIconUrl,
          alt: '',
          draggable: false,
          class: 'object-contain',
        })
    },
  }),
)

export interface SidebarNavItem {
  key: string
  label: string
  icon: Component
  shortcut?: string
  /** 导航项右侧角标（如「插件」入口的可升级数量）；不显示时为空 */
  badge?: number
  /** 传给 icon 组件的额外 props（目前用于插件内联 SVG 图标） */
  iconProps?: Record<string, unknown>
}

/**
 * 主侧边栏导航项元数据（固定「新建任务」+ 可自定义入口）。
 * 侧边栏与「更多 / 自定义侧边栏」面板共用同一份数据，避免图标/文案/角标漂移。
 */
export function useSidebarNavItems() {
  const { t } = useI18n()
  const layoutStore = useLayoutStore()
  const sessionStore = useSessionStore()
  const pluginSlots = usePluginSlots()
  const pluginUpdatesStore = usePluginUpdatesStore()
  const isElectron = typeof window !== 'undefined' && window.electronAPI !== undefined

  /** 「新建任务」固定在导航区顶部，不参与自定义 */
  const fixedItem = computed<SidebarNavItem>(() => ({
    key: 'chat',
    label: t('ui.sidebar.navNewTask'),
    icon: NewTaskIcon,
    shortcut: isElectron ? 'Ctrl N' : 'Ctrl Alt N',
  }))

  /** 可勾选显示/隐藏、可拖拽排序的入口（含启用的插件 main slot） */
  const customizableItems = computed<SidebarNavItem[]>(() => {
    const items: SidebarNavItem[] = [
      {
        key: 'assistant',
        label: t('ui.sidebar.navAssistant'),
        icon: BeanAssistantIcon,
        badge: sessionStore.getSidebarFlag(ASSISTANT_SESSION_ID, 'unread') ? 1 : undefined,
      },
      {
        key: 'agents',
        label: t('ui.sidebar.navAgents'),
        icon: AgentIcon,
      },
      {
        key: 'bots',
        label: t('ui.sidebar.navBots'),
        icon: BotIcon,
      },
      {
        key: 'knowledge-base',
        label: t('ui.sidebar.navKnowledgeBase'),
        icon: KnowledgeIcon,
      },
      {
        key: 'plugins',
        label: t('ui.sidebar.navPlugins'),
        icon: PluginsIcon,
        // 有可升级插件时在「插件」入口显示角标（数量来自全局更新检查）
        badge: pluginUpdatesStore.count || undefined,
      },
      {
        key: 'scheduler',
        label: t('ui.sidebar.navScheduler'),
        icon: ScheduleIcon,
      },
      // v3：插件全页工作台（`main` slot）自动出现在导航里，无需插件改宿主
      ...pluginSlots.rawOf('main').map((item) => ({
        key: `plugin:${item.pluginId}:${item.component}`,
        label: String(item.meta?.label || item.pluginId),
        icon: PluginNavIcon,
        iconProps: {
          pluginId: item.pluginId,
          rev: item.iconRev || item.rev || '',
          svg: typeof item.meta?.iconSvg === 'string' ? item.meta.iconSvg : '',
        },
        shortcut: undefined as string | undefined,
      })),
    ]

    // 个人助理是实验功能：实验室开关关闭时不显示，也不进入自定义列表
    return items.filter((item) => item.key !== 'assistant' || layoutStore.labAssistantEnabled)
  })

  return { fixedItem, customizableItems }
}
