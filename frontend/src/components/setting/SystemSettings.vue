<template>
    <div data-gd-slot="settings" class="h-full flex">
        <Teleport v-if="portalReady" to="#settings-sidebar-portal">
            <!-- 设置侧边栏：Teleport 到全局侧边栏位置以复用侧边栏背景与透明度 -->
            <div
                class="h-full sidebar-transparent-bg global-sidebar flex flex-col overflow-hidden">
                <!-- macOS：侧边栏按钮为整行铺满无法左预留，顶部腾出 28px 给红绿灯 -->
                <div v-if="isMac" class="h-7 shrink-0 drag-region"></div>
                <!-- 返回应用 -->
                <div class="px-3 pt-3 pb-2">
                    <div @click="goBack"
                        class="flex items-center gap-1.5 px-2 py-1.5 rounded-lg cursor-pointer text-sm text-gray-500 dark:text-gray-400 hover:bg-(--gd-color-sidebar-bg-hover) hover:text-(--gd-color-sidebar-text-hover) transition-all duration-200">
                        <ChevronLeft16Regular class="w-4 h-4" />
                        <span>{{ t('settings.system.backToApp') }}</span>
                    </div>
                </div>
                <!-- 分组列表 -->
                <ScrollContainer class="flex-1 py-1">
                    <div v-for="group in groupedSidebarItems" :key="group.label" class="mb-1">
                        <div
                            class="pl-2 pr-2 pt-2 pb-1.5 text-xs font-medium text-gray-400 dark:text-gray-500 uppercase tracking-wide">
                            {{ group.label }}
                        </div>
                        <div class="space-y-0.5">
                            <div v-for="item in group.items" :key="item.path" @click="handleItemClick(item.path)"
                                class="flex items-center gap-1.5 py-1.5 pr-1 pl-2 mr-0.5 rounded-lg cursor-pointer transition-all duration-200"
                                :class="currentTabValue === item.path
                                    ? 'bg-(--gd-color-sidebar-bg-active) text-(--gd-color-sidebar-text-active)'
                                    : 'text-(--gd-color-text) hover:bg-(--gd-color-sidebar-bg-hover) hover:text-(--gd-color-sidebar-text-hover)'">
                                <component :is="item.icon" class="w-4.5 h-4.5 shrink-0" />
                                <span class="text-sm font-medium">{{ item.label }}</span>
                            </div>
                        </div>
                    </div>
                </ScrollContainer>
            </div>
        </Teleport>

        <!-- 内容区 -->
        <div class="flex-1 min-w-0 flex flex-col overflow-hidden">
            <PageHeader>
                <template #title>
                    <span class="text-sm text-gray-400 dark:text-gray-500">{{ t('settings.system.title') }}</span>
                    <span class="text-sm text-gray-300 dark:text-gray-600 mx-1.5">·</span>
                    <span class="text-sm font-semibold text-gray-800 dark:text-[#e8e9ed]">{{ currentTabLabel }}</span>
                </template>
            </PageHeader>
            <!-- 滚动容器必须满宽：滚动条贴内容区右缘（对齐 PluginsPage 范式）。
                 限宽（max-w-220）下移到滚动内容的第一层，只约束内容、不约束滚动条。 -->
            <div class="flex-1 overflow-hidden flex flex-col w-full">
                <div class="flex-1 overflow-hidden py-3">
                    <!-- 模型供应商：全高特例，不走下方统一滚动容器——
                         其列表↔详情视图自带内部滚动区，塞进外层滚动容器会让详情"返回"钮随长列表滚走 -->
                    <div v-if="currentTabValue === 'providers'" class="h-full">
                        <ModelsProviderSettings />
                    </div>
                    <ScrollContainer v-else class="h-full">
                        <div class="p-4 w-full md:max-w-220 md:mx-auto">
                            <template v-if="currentTabValue === 'general'">
                                <GeneralSettings />
                            </template>
                            <template v-else-if="currentTabValue === 'default-models'">
                                <DefaultModelSettings />
                            </template>
                            <template v-else-if="currentTabValue === 'ocr'">
                                <OcrSettings />
                            </template>
                            <template v-else-if="currentTabValue === 'voice'">
                                <VoiceSettings />
                            </template>
                            <template v-else-if="currentTabValue === 'appearance'">
                                <AppearanceSettings />
                            </template>
                            <template v-else-if="currentTabValue === 'pet'">
                                <PetSettings />
                            </template>
                            <template v-else-if="currentTabValue === 'search'">
                                <SearchSettings />
                            </template>
                            <template v-else-if="currentTabValue === 'browser'">
                                <BrowserSettings />
                            </template>
                            <template v-else-if="currentTabValue === 'computer-use'">
                                <ComputerUseSettings />
                            </template>
                            <template v-else-if="currentTabValue === 'policy'">
                                <CommandPolicySettings />
                            </template>
                            <template v-else-if="currentTabValue === 'about'">
                                <AboutPanel />
                            </template>
                            <template v-else-if="currentTabValue === 'community'">
                                <CommunityPanel />
                            </template>
                            <template v-else-if="currentTabValue === 'session-groups'">
                                <SessionGroupManage />
                            </template>
                            <template v-else-if="currentTabValue === 'session-archived'">
                                <ArchivedSessions />
                            </template>
                            <template v-else-if="currentTabValue === 'usage'">
                                <UsageStats />
                            </template>
                            <template v-else-if="currentTabValue === 'claude-import'">
                                <ClaudeImport />
                            </template>
                            <template v-else-if="currentTabValue === 'profile'">
                                <UserProfile />
                            </template>
                            <template v-else-if="currentTabValue === 'security'">
                                <UserSecurity />
                            </template>
                            <template v-else-if="currentTabValue === 'connections'">
                                <ConnectionSettings />
                            </template>
                            <template v-else-if="currentTabValue === 'mobile-access'">
                                <MobileAccessSettings />
                            </template>
                            <template v-else-if="currentTabValue === 'lab'">
                                <LabSettings />
                            </template>
                            <template v-else-if="isPluginTab">
                                <component
                                    :is="activePluginItem?._item.component"
                                    v-bind="activePluginSlotProps"
                                />
                            </template>
                        </div>
                    </ScrollContainer>
                </div>
            </div>
        </div>
    </div>
</template>

<script setup lang="ts">
import { ref, onMounted, computed, watch, nextTick, defineAsyncComponent } from 'vue'
import { NEW_SESSION_ID } from '@/constants'
import { getSettingsReturnPath } from '@/composables/settingsReturn'
import DefaultModelSettings from './DefaultModelSettings.vue'
import GeneralSettings from './GeneralSettings.vue'
// 模型供应商：体量大（列表+详情约 1700 行），分区级懒加载避免拖大设置页 chunk
const ModelsProviderSettings = defineAsyncComponent(() => import('./ModelsProviderSettings.vue'))
import OcrSettings from './OcrSettings.vue'
import VoiceSettings from './VoiceSettings.vue'
import AppearanceSettings from './AppearanceSettings.vue'
import PetSettings from './PetSettings.vue'
import SearchSettings from './SearchSettings.vue'
import BrowserSettings from './BrowserSettings.vue'
import ComputerUseSettings from './ComputerUseSettings.vue'
import AboutPanel from '../plugins/AboutPanel.vue'
import SessionGroupManage from './SessionGroupManage.vue'
import ArchivedSessions from './ArchivedSessions.vue'
import UsageStats from './UsageStats.vue'
// 会话导入：低频功能，懒加载
const ClaudeImport = defineAsyncComponent(() => import('./ClaudeImport.vue'))
import UserProfile from './UserProfile.vue'
import UserSecurity from './UserSecurity.vue'
import ConnectionSettings from './ConnectionSettings.vue'
import CommandPolicySettings from './CommandPolicySettings.vue'
import CommunityPanel from './CommunityPanel.vue'
import MobileAccessSettings from './MobileAccessSettings.vue'
import LabSettings from './LabSettings.vue'
import ScrollContainer from '../ui/ScrollContainer.vue'

import {
    Grid16Regular,
    Settings16Regular,
    ScanText24Regular,
    Info24Regular,
    Image24Regular,
    Search16Regular,
    Globe24Regular,
    Folder20Regular,
    Archive20Regular,
    Cloud24Regular,
    Chat24Regular,
    Database24Regular,
    ShieldCheckmark16Regular,
    ChartMultiple24Regular,
    Desktop24Regular,
    Phone20Regular,
    ChevronLeft16Regular,
    Person16Regular,
    ShieldCheckmark20Regular,
    ArrowUpload20Regular,
    AnimalCat24Regular,
    Mic24Regular,
    Beaker16Regular,
} from '@vicons/fluent'

import PageHeader from '@/components/PageHeader.vue'
import { useRouter, useRoute } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { usePluginSlots, type ResolvedSlotItem } from '../../stores/pluginSlots'
import { PuzzleCube20Regular } from '@vicons/fluent'
import { useLayoutStore } from '@/stores/layout'
import { isMobileDevice } from '@/composables/useDevice'
import { usePluginHost } from '@/services/plugin-host'
import { buildSlotProps } from '@/utils/pluginSlotProps'

const { t } = useI18n()
const router = useRouter()
const route = useRoute()
const layoutStore = useLayoutStore()

// 设置项分组映射
const groupMap = computed<Record<string, string>>(() => ({
    general: t('settings.system.groups.general'),
    'default-models': t('settings.system.groups.general'),
    providers: t('settings.system.groups.general'),
    ocr: t('settings.system.groups.general'),
    voice: t('settings.system.groups.general'),
    browser: t('settings.system.groups.general'),
    'computer-use': t('settings.system.groups.system'),
    policy: t('settings.system.groups.system'),
    connections: t('settings.system.groups.general'),
    'mobile-access': t('settings.system.groups.system'),
    appearance: t('settings.system.groups.personalization'),
    pet: t('settings.system.groups.personalization'),
    search: t('settings.system.groups.personalization'),
    about: t('settings.system.groups.system'),
    community: t('settings.system.groups.system'),
    'session-groups': t('settings.system.groups.dataManagement'),
    'session-archived': t('settings.system.groups.dataManagement'),
    usage: t('settings.system.groups.dataManagement'),
    'claude-import': t('settings.system.groups.dataManagement'),
    plugin: t('settings.system.groups.system'),
    profile: t('settings.system.groups.account'),
    security: t('settings.system.groups.account'),
    lab: t('settings.system.groups.lab'),
}))

// ── 插件 slots（v2）：把已启用插件的设置页并入侧边栏 ──
const pluginSlots = usePluginSlots()
// 每次进入设置页强制重拉：覆盖「插件在后端启动后才加载」的首屏竞态
onMounted(() => { void pluginSlots.init(true) })
const pluginSidebarItems = computed(() =>
  pluginSlots
    .resolve('settings')
    // meta.label 由插件自行声明，缺失的条目不进侧边栏；类型谓词把收窄结果带给下面的 map
    .filter((item): item is ResolvedSlotItem & { meta: { label: string } } => !!item.meta?.label)
    .map((item) => ({
      label: item.meta.label,
      // 用原始组件标识（slotKey）做页签 key：component 已被解析成异步组件对象，
      // 拼进路径会变成 "[object Object]"，也没法被 host.openSettings 等导航 API 稳定构造
      path: `plugin:${item.pluginId}:${item.slotKey}`,
      icon: PuzzleCube20Regular,
      _item: item,
    })),
)

// 设置项菜单
const sidebarItems = computed(() => [
    {
        label: t('settings.system.tabs.general'),
        path: 'general',
        icon: Settings16Regular,
    },
    {
        label: t('settings.system.tabs.defaultModels'),
        path: 'default-models',
        icon: Grid16Regular,
    },
    {
        label: t('settings.system.tabs.providers'),
        path: 'providers',
        icon: Database24Regular,
    },
    {
        label: t('settings.system.tabs.ocr'),
        path: 'ocr',
        icon: ScanText24Regular,
    },
    {
        label: t('settings.system.tabs.voice'),
        path: 'voice',
        icon: Mic24Regular,
    },
    {
        label: t('settings.system.tabs.appearance'),
        path: 'appearance',
        icon: Image24Regular,
    },
    {
        label: t('settings.system.tabs.pet'),
        path: 'pet',
        icon: AnimalCat24Regular,
    },
    {
        label: t('settings.system.tabs.search'),
        path: 'search',
        icon: Search16Regular,
    },
    {
        label: t('settings.system.tabs.browser'),
        path: 'browser',
        icon: Globe24Regular,
    },
    {
        label: t('settings.system.tabs.computerUse'),
        path: 'computer-use',
        icon: Desktop24Regular,
    },
    {
        label: t('settings.system.tabs.policy'),
        path: 'policy',
        icon: ShieldCheckmark16Regular,
    },
    {
        label: t('settings.system.tabs.community'),
        path: 'community',
        icon: Chat24Regular,
    },
    {
        label: t('settings.system.tabs.connections'),
        path: 'connections',
        icon: Cloud24Regular,
    },
    {
        label: t('settings.system.tabs.mobileAccess'),
        path: 'mobile-access',
        icon: Phone20Regular,
    },
    // 「关于」按惯例放最后一项（系统组末尾 = 全侧边栏最后）
    {
        label: t('settings.system.tabs.about'),
        path: 'about',
        icon: Info24Regular,
    },
    {
        label: t('settings.system.tabs.sessionGroups'),
        path: 'session-groups',
        icon: Folder20Regular,
    },
    {
        label: t('settings.system.tabs.sessionArchived'),
        path: 'session-archived',
        icon: Archive20Regular,
    },
    {
        label: t('settings.system.tabs.usage'),
        path: 'usage',
        icon: ChartMultiple24Regular,
    },
    {
        label: t('settings.system.tabs.claudeImport'),
        path: 'claude-import',
        icon: ArrowUpload20Regular,
    },
    {
        label: t('settings.system.tabs.profile'),
        path: 'profile',
        icon: Person16Regular,
    },
    {
        label: t('settings.system.tabs.security'),
        path: 'security',
        icon: ShieldCheckmark20Regular,
    },
    {
        label: t('settings.system.tabs.lab'),
        path: 'lab',
        icon: Beaker16Regular,
    },
])

// 单账户：菜单全量显示（原按 role 过滤已移除）
const filteredSidebarItems = computed(() => [
    ...sidebarItems.value,
    ...pluginSidebarItems.value,
])

// 按分组组织侧边栏项
const groupedSidebarItems = computed(() => {
    const items = filteredSidebarItems.value
    const pluginsGroupLabel = t('settings.system.groups.plugins')
    const groupOrder = [
        t('settings.system.groups.general'),
        t('settings.system.groups.personalization'),
        t('settings.system.groups.dataManagement'),
        t('settings.system.groups.account'),
        // 插件注册的设置页（settings slot）统一归入「插件」分组，不混入系统组
        pluginsGroupLabel,
        // 实验室：实验功能开关。排在系统组之前，保证「关于」仍是最后一项
        t('settings.system.groups.lab'),
        t('settings.system.groups.system'),
    ]
    const groups: Record<string, typeof items> = {}
    for (const g of groupOrder) groups[g] = []
    for (const item of items) {
        const g = item.path.startsWith('plugin:')
            ? pluginsGroupLabel
            : (groupMap.value[item.path] || t('settings.system.groups.system'))
        if (!groups[g]) groups[g] = []
        groups[g].push(item)
    }
    return groupOrder
        .filter(g => groups[g].length > 0)
        .map(g => ({ label: g, items: groups[g] }))
})

// 获取默认标签页
const getDefaultTabPath = () => {
    return filteredSidebarItems.value[0]?.path || 'general'
}

const currentTabValue = ref(getDefaultTabPath())
// ── 插件 slots（v2）：当前激活的插件 tab ──
const isPluginTab = computed(() => currentTabValue.value.startsWith('plugin:'))
const activePluginItem = computed(() =>
  pluginSidebarItems.value.find((i) => i.path === currentTabValue.value),
)
// 设置页 slot 也统一注入宿主动态上下文；静态 props 仍由 registerSlot 声明
const pluginHost = usePluginHost()
const activePluginSlotProps = computed(() => {
  const item = activePluginItem.value?._item
  if (!item) return {}
  return buildSlotProps(item, { pluginId: item.pluginId, host: pluginHost })
})

const isMac = typeof window !== 'undefined' &&
  window.electronAPI !== undefined &&
  window.electronAPI.platform === 'darwin'

// Teleport 目标就绪标志：确保 #settings-sidebar-portal 已挂载到 DOM
const portalReady = ref(false)

// 当前标签标题
const currentTabLabel = computed(() => {
    const item = filteredSidebarItems.value.find(i => i.path === currentTabValue.value)
    return item?.label || t('settings.system.settings')
})

// 点击侧边栏项
const handleItemClick = (path: string) => {
    currentTabValue.value = path
    router.replace({ name: 'SystemSettings', params: { tab: path } })
    // 移动端抽屉：选中分类后自动收起（与侧栏会话/导航点击一致）
    if (isMobileDevice) layoutStore.setSidebarVisible(false)
}

// 返回应用：回到进入设置前所在页面；无记录时才回新建会话
const goBack = () => {
    const returnPath = getSettingsReturnPath()
    router.replace(returnPath || { name: 'Chat', params: { sessionId: NEW_SESSION_ID } })
    // 移动端抽屉：返回应用同样收起
    if (isMobileDevice) layoutStore.setSidebarVisible(false)
}

// 监听路由参数变化
watch(() => route.params.tab, (newPath) => {
    const tabPath = Array.isArray(newPath) ? newPath[0] : (newPath as string)
    if (tabPath && tabPath !== currentTabValue.value) {
        currentTabValue.value = tabPath
    }
})

onMounted(() => {
    if (!route.params.tab) {
        const defaultTab = getDefaultTabPath()
        router.replace({ name: 'SystemSettings', params: { tab: defaultTab } })
    } else {
        const tabParam = Array.isArray(route.params.tab) ? route.params.tab[0] : (route.params.tab as string)
        currentTabValue.value = tabParam
    }
    // 等待 DOM 提交完成后再启用 Teleport，避免刷新时目标尚未插入 document
    nextTick(() => {
        portalReady.value = !!document.getElementById('settings-sidebar-portal')
    })
})
</script>

<style scoped>
/* 顶部红绿灯预留区可拖拽窗口 */
.drag-region {
  -webkit-app-region: drag;
}
</style>
