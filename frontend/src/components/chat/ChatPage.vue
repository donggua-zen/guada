<template>
  <!-- 主体内容（侧边栏已移至 MainLayout） -->
  <div class="flex flex-col h-full w-full">
    <!-- 守卫必须同时看路由：首帧 activeSessionId 还是 null（路由在 onMounted 才处理，晚于子组件挂载），
         只看它会让 ChatPanel/工作目录条拿着哨兵 id "new-session" 挂载并发出 workspace-path 请求 -->
    <template v-if="sessionStore.activeSessionId !== NEW_SESSION_ID && routeSessionId !== NEW_SESSION_ID">
      <!-- 移动端：Splitpanes 的 min-pane2=320 在窄屏必然挤死（390px - 320px 只剩 70px），
           改为两态切换——聊天列全宽；工作区打开时全屏覆盖（同一 WorkspaceSidebar 实例与数据流） -->
      <div v-if="isMobileDevice" class="flex-1 overflow-hidden relative">
        <div v-show="!layoutStore.workspaceVisible" class="absolute inset-0 flex flex-col">
          <PageHeader :title="pageTitle">
            <template #title-actions>
              <AssistantHeaderActions
                v-if="assistantMode"
                @channels="assistantChannelsVisible = true"
                @settings="assistantSettingsVisible = true"
              />
              <DropdownMenu @command="handleMoreSelect">
                <div class="header-icon-btn" role="button" :aria-label="t('chat.header.moreActions')">
                  <MoreHorizontal24Regular class="w-5 h-5" />
                </div>
                <template #dropdown>
                  <DropdownMenuItem v-if="assistantMode" command="new-assistant-conversation"
                    :disabled="assistantStreaming">
                    <span class="flex items-center gap-2">
                      <Add16Regular class="w-4 h-4" />
                      <span>{{ t('assistant.newConversation') }}</span>
                    </span>
                  </DropdownMenuItem>
                  <DropdownMenuItem command="toggle-chat-width">
                    <span class="flex items-center gap-2">
                      <ArrowAutofitWidth20Regular class="w-4 h-4" />
                      <span>{{ layoutStore.chatColumnMode === 'wide' ? t('chat.header.narrowChatMode') : t('chat.header.wideChatMode') }}</span>
                    </span>
                  </DropdownMenuItem>
                  <DropdownMenuItem command="toggle-turn-virtual">
                    <span class="flex items-center gap-2">
                      <List16Regular class="w-4 h-4" />
                      <span>{{ virtualListActionLabel }}</span>
                    </span>
                  </DropdownMenuItem>
                  <DropdownMenuItem command="stream-preview">
                    <span class="flex items-center gap-2">
                      <PlayCircle16Regular class="w-4 h-4" />
                      <span>{{ t('chat.streamPreview.title') }}</span>
                    </span>
                  </DropdownMenuItem>
                  <DropdownMenuItem command="copy-session-id">
                    <span class="flex items-center gap-2">
                      <Copy16Regular class="w-4 h-4" />
                      <span>{{ t('chat.header.copySessionId') }}</span>
                    </span>
                  </DropdownMenuItem>
                  <DropdownMenuItem v-if="!assistantMode" command="clear">
                    <span class="flex items-center gap-2">
                      <Delete16Regular class="w-4 h-4" />
                      <span>{{ t('chat.header.clearRecords') }}</span>
                    </span>
                  </DropdownMenuItem>
                </template>
              </DropdownMenu>
            </template>
          </PageHeader>
          <AssistantModelNotice
            v-if="assistantMode"
            :show="assistantNeedsModel"
          />
          <Teleport :disabled="true" to="#floating-chat">
            <ChatPanel ref="chatPanelRef" :session="mainSession" :session-id="routeSessionId ?? undefined"
              :sub-sessions="subSessions" :disable-branch="assistantMode" :disable-side-chat="assistantMode" :assistant-mode="assistantMode"
              :aside-width="0" :aside-reserve="0"
              @container-resize="onChatContainerResize"
              @select-agent="handleSelectAgent" />
          </Teleport>
        </div>
        <!-- 移动端工作区：全屏覆盖，关闭即回聊天列 -->
        <div v-if="layoutStore.workspaceVisible && mainSession && mainSession.id === routeSessionId"
          class="absolute inset-0 z-20 flex flex-col bg-(--gd-color-bg)">
          <PageHeader :title="pageTitle">
            <template #actions>
              <div class="header-icon-btn" @click="layoutStore.setWorkspaceVisible(false)">
                <Dismiss24Regular class="w-5 h-5" />
              </div>
            </template>
          </PageHeader>
          <div class="flex-1 min-h-0">
            <WorkspaceSidebar :session-id="mainSession.id"
              :sub-sessions="subSessions"
              @insert-to-input="handleInsertToInput" @insert-snip="handleInsertSnip" />
          </div>
        </div>
      </div>

      <!-- 桌面：可拖拽分割区域 -->
      <div v-else ref="splitContainerRef" class="flex-1 overflow-hidden">
        <GdSplitpanes :split-size="layoutStore.workspaceFullscreen ? 0 : (layoutStore.workspaceVisible ? workspaceSize : 100)"
          :min-size="layoutStore.workspaceFullscreen ? 0 : 30" :max-size="85" :min-pane2-size="320" @resize="onPaneResize" @resized="onPaneResized">
          <template #pane1>
            <div ref="paneContentRef" class="chat-pane-content"
              style="position: relative; height: 100%; display: flex; flex-direction: column;">
              <!-- 页面标题栏 -->
              <PageHeader :title="pageTitle"
                :hide-window-controls="!!(layoutStore.workspaceVisible && mainSession && mainSession.id === routeSessionId)">
                <!-- 标题后缀操作区：更多操作紧跟标题（不再随右侧操作组右对齐） -->
                <template #title-actions>
                  <AssistantHeaderActions
                    v-if="assistantMode"
                    @channels="assistantChannelsVisible = true"
                    @settings="assistantSettingsVisible = true"
                  />
                  <DropdownMenu @command="handleMoreSelect">
                    <div class="header-icon-btn" role="button" :aria-label="t('chat.header.moreActions')">
                      <MoreHorizontal24Regular class="w-5 h-5" />
                    </div>
                    <template #dropdown>
                      <DropdownMenuItem v-if="assistantMode" command="new-assistant-conversation"
                        :disabled="assistantStreaming">
                        <span class="flex items-center gap-2">
                          <Add16Regular class="w-4 h-4" />
                          <span>{{ t('assistant.newConversation') }}</span>
                        </span>
                      </DropdownMenuItem>
                      <DropdownMenuItem command="toggle-chat-width">
                        <span class="flex items-center gap-2">
                          <ArrowAutofitWidth20Regular class="w-4 h-4" />
                          <span>{{ layoutStore.chatColumnMode === 'wide' ? t('chat.header.narrowChatMode') : t('chat.header.wideChatMode') }}</span>
                        </span>
                      </DropdownMenuItem>
                      <DropdownMenuItem command="toggle-turn-virtual">
                        <span class="flex items-center gap-2">
                          <List16Regular class="w-4 h-4" />
                          <span>{{ virtualListActionLabel }}</span>
                        </span>
                      </DropdownMenuItem>
                      <DropdownMenuItem command="stream-preview">
                        <span class="flex items-center gap-2">
                          <PlayCircle16Regular class="w-4 h-4" />
                          <span>{{ t('chat.streamPreview.title') }}</span>
                        </span>
                      </DropdownMenuItem>
                      <DropdownMenuItem command="copy-session-id">
                        <span class="flex items-center gap-2">
                          <Copy16Regular class="w-4 h-4" />
                          <span>{{ t('chat.header.copySessionId') }}</span>
                        </span>
                      </DropdownMenuItem>
                      <DropdownMenuItem v-if="!assistantMode" command="clear">
                        <span class="flex items-center gap-2">
                          <Delete16Regular class="w-4 h-4" />
                          <span>{{ t('chat.header.clearRecords') }}</span>
                        </span>
                      </DropdownMenuItem>
                    </template>
                  </DropdownMenu>
                </template>
                <template #actions>
                  <!-- 工作目录打开操作（仅 Electron）：主按钮 = 上次选择的方式，下拉箭头切换 -->
                  <template v-if="isElectron && mainSession?.id">
                    <div class="relative inline-flex items-center">
                      <div v-tooltip:bottom="openWithCurrent.label" class="header-icon-btn" @click="openWorkspaceWith(openWithMode)">
                          <!-- WindowsExplorer / Finder 是 <img>（尺寸走 font-size），VsCode 是 <svg>（走 w/h） -->
                          <component :is="openWithCurrent.icon" class="w-5 h-5" style="font-size: 20px" />
                        </div>
                      <div v-tooltip:bottom="t('chat.workspace.openWith')" ref="openWithBtnRef" class="header-icon-btn header-chevron-btn" style="padding: 4px 2px"
                          @click="openWithMenuVisible = !openWithMenuVisible">
                          <ChevronDown16Regular class="w-3.5 h-3.5" />
                        </div>
                      <GdPopover v-model:show="openWithMenuVisible" :anchor-el="openWithBtnRef" :width="190">
                        <div class="py-1">
                          <div v-for="option in openWithOptions" :key="option.mode" class="open-with-item"
                            @click="handleSelectOpenWith(option.mode)">
                            <component :is="option.icon" class="w-4 h-4" style="font-size: 16px" />
                            <span>{{ option.label }}</span>
                          </div>
                        </div>
                      </GdPopover>
                    </div>
                  </template>
                  <!-- 概览面板开关（常驻，不自动隐藏）：点击展开/收起；激活态=面板展示中 -->
                  <div v-if="mainSession" v-tooltip:bottom="overviewPanelShown ? t('chat.workspace.collapseOverview') : t('chat.workspace.openOverview')" class="header-icon-btn" :class="{ active: overviewPanelShown }" data-overview-pin
                      @click="overviewPanelShown ? handleOverviewCollapse() : handleOverviewRestore()">
                      <HeaderOverview class="w-4 h-4" />
                    </div>
                  <!-- v3：插件侧栏面板入口（仅当有插件注册 conversation.side.panel 时出现） -->
                  <div v-if="mainSession && pluginPanelsList.length" v-tooltip:bottom="pluginPanelOpen ? t('plugins.sidePanel.close') : t('plugins.sidePanel.open')" class="header-icon-btn" :class="{ active: pluginPanelOpen }"
                      @click="toggleFirstPluginPanel">
                      <PuzzlePiece20Regular class="w-5 h-5" />
                    </div>
                  <!-- 工作目录切换 -->
                  <div v-if="mainSession?.id" v-tooltip:bottom="layoutStore.workspaceVisible ? t('chat.header.closeWorkspace') : t('chat.header.openWorkspace')" class="header-icon-btn" :class="{ active: layoutStore.workspaceVisible }"
                    @click="layoutStore.toggleWorkspace()">
                    <HeaderWorkspacePanel :expanded="layoutStore.workspaceVisible" class="w-4 h-4" />
                  </div>
                </template>
              </PageHeader>
              <AssistantModelNotice
                v-if="assistantMode"
                :show="assistantNeedsModel"
              />

              <!-- 主体：会话面板（恒显主会话；子代理在侧边栏标签打开，同屏并存）。
                   工作区全屏时 pane1 整列收起（display:none），ChatPanel 经 Teleport 搬进
                   悬浮面板（#floating-chat，见 FloatingChatPanel.vue）——组件实例不重建，
                   数据照常流式写入、草稿与滚动位置都保留。
                   搬运而非原位改定位：浮窗必须挂在 .content-card 之外才能压过
                   BrowserWebviewLayer（卡片自带 z-index 会形成层叠上下文把浮窗困在下层） -->
              <Teleport :disabled="!layoutStore.workspaceFullscreen" to="#floating-chat">
                <ChatPanel ref="chatPanelRef" :session="mainSession" :session-id="routeSessionId ?? undefined"
                  :sub-sessions="subSessions" :disable-branch="assistantMode" :disable-side-chat="assistantMode" :assistant-mode="assistantMode"
                  :aside-width="asideWidth" :aside-reserve="asideReserveWidth"
                  @container-resize="onChatContainerResize"
                  @select-agent="handleSelectAgent">
                  <!-- 工作区概览：ChatPanel 右侧 aside 槽位（滚动条左侧）。折叠状态机见
                       overviewPanelShown：空间不足自动折叠（意图冻结），临时展开不计入还原状态 -->
                  <template #aside>
                    <div ref="asideSlotRef" class="h-full w-full flex flex-col">
                      <!-- v3：侧栏页签（概览 + 插件面板），只有存在插件面板时才显示 -->
                      <div v-if="pluginPanelsList.length"
                        class="shrink-0 flex items-center gap-1 px-2 py-1.5 border-b border-(--gd-color-border)">
                        <button type="button"
                          class="px-2 py-1 rounded-md text-xs transition-colors"
                          :class="!pluginPanelOpen
                            ? 'bg-(--gd-color-sidebar-bg-active) text-(--gd-color-sidebar-text-active) font-medium'
                            : 'text-(--gd-color-text-gray) hover:bg-(--gd-color-sidebar-bg-hover)'"
                          @click="selectAsideTab('overview')">
                          {{ t('git.overviewTitle') }}
                        </button>
                        <button v-for="panel in pluginPanelsList" :key="panel.pluginId + ':' + panel.component"
                          type="button" class="px-2 py-1 rounded-md text-xs transition-colors truncate max-w-32"
                          :class="isActivePanel(panel)
                            ? 'bg-(--gd-color-sidebar-bg-active) text-(--gd-color-sidebar-text-active) font-medium'
                            : 'text-(--gd-color-text-gray) hover:bg-(--gd-color-sidebar-bg-hover)'"
                          @click="selectAsideTab('plugin', panel)">
                          {{ panel.meta?.label || panel.pluginId }}
                        </button>
                        <button v-tooltip:bottom="t('plugins.sidePanel.close')" type="button"
                            class="ml-auto shrink-0 w-6 h-6 inline-flex items-center justify-center rounded-md text-(--gd-color-text-gray) hover:bg-(--gd-color-sidebar-bg-hover)"
                            @click="closeAside">
                            <Dismiss16Regular class="w-4 h-4" />
                          </button>
                      </div>
                      <div class="flex-1 min-h-0">
                        <component v-if="activePluginPanel" :is="activePluginPanel.component"
                          :key="activePluginPanel.pluginId + ':' + activePluginPanel.slotKey"
                          v-bind="buildSlotProps(activePluginPanel, { pluginId: activePluginPanel.pluginId, sessionId: mainSession?.id ?? null, host: pluginHost })" />
                        <OverviewPanel v-else-if="asideWidth > 0" :session-id="mainSession?.id ?? null"
                          :agent="mainSession?.agent ?? null" />
                      </div>
                    </div>
                  </template>
                </ChatPanel>
              </Teleport>

              <!-- 大纲导航：聊天区左缘垂直居中（定位见 ChatOutline .chat-outline-container）。
                   数据源 = ChatPanel 实际渲染的 visibleTurns（回合制）；
                   旧扁平 activeMessages 在回合制重构后无人写入（恒为空），已弃用 -->
              <ChatOutline v-if="mainSession" :turns="chatPanelRef?.visibleTurns || []"
                :chat-panel-ref="chatPanelRef" @scroll-to-message="handleScrollToMessage" />
            </div>
          </template>

          <template #pane2>
            <WorkspaceSidebar v-if="layoutStore.workspaceVisible && mainSession && mainSession.id === routeSessionId"
              :session-id="mainSession.id"
              :sub-sessions="subSessions"
              @insert-to-input="handleInsertToInput" @insert-snip="handleInsertSnip" />
          </template>
        </GdSplitpanes>
      </div>
      <!-- 全局提交/推送弹窗（GitChangesPanel 顶部按钮与概览面板共用入口） -->
      <GitCommitDialog v-if="mainSession" />
    </template>
    <template v-else>
      <!-- 新建对话头部 -->
      <PageHeader :title="t('chat.welcome.newSession')" />
      <CreateSessionChatPanel @create-session="handleCreateSessionWithMessage" />
    </template>

    <StreamPreviewDialog v-if="streamPreviewOpen" @close="streamPreviewOpen = false" />
    <AssistantSettingsDialog
      v-if="assistantMode"
      v-model:show="assistantSettingsVisible"
    />
    <AssistantChannelDialog
      v-if="assistantMode"
      v-model:show="assistantChannelsVisible"
    />
  </div>




</template>
<script setup lang="ts">
import { ref, onMounted, onUnmounted, watch, computed, nextTick, defineAsyncComponent, provide } from "vue";
import { useI18n } from "vue-i18n";
const { t } = useI18n()
import { apiService } from "@/services/ApiService";
import { emitSessionResync } from "@/utils/sessionResync";
import { NEW_SESSION_ID, ASSISTANT_SESSION_ID } from "@/constants";
import type { AssistantSnapshot } from '@/types/assistant';
import AssistantSettingsDialog from '@/components/assistant/AssistantSettingsDialog.vue';
import AssistantChannelDialog from '@/components/assistant/AssistantChannelDialog.vue';
import AssistantHeaderActions from '@/components/assistant/AssistantHeaderActions.vue';
import AssistantModelNotice from '@/components/assistant/AssistantModelNotice.vue';
import { useRouter, useRoute } from 'vue-router';
import { usePopup } from "@/composables/usePopup";
import { mobileSharedInbox, sharedFilesToFile } from "@/composables/useMobileShell";
import { toast } from '@/components/ui/toastService';
import { useSessionStore } from "@/stores/session";
import { useSessionGroupStore } from "@/stores/sessionGroup";
import { useNewSessionDraftStore } from "@/stores/newSessionDraft";
import { useAuthStore } from "@/stores/auth";
import { useLayoutStore } from "@/stores/layout";
import { useBrowserWebviewStore } from "@/stores/browserWebview";
import { useTabStore } from "@/stores/tab";
import { useWorkflowRunsStore } from "@/stores/workflowRuns";
import { useTitle } from '@/composables/useTitle';
import { turnVirtualEnabled, toggleTurnVirtualMode } from '@/composables/useTurnVirtualMode';
import { useBrowserSessionBinding } from '@/composables/useBrowserSessionBinding';
import { isMobileDevice } from '@/composables/useDevice';
import { writeTextToClipboard } from '@/utils/clipboard';
import { previewFile } from '@/utils/workspacePreview';
import { beginSessionOpenTrace, traceSessionOpen, perfStart } from '@/utils/perf';
import { getApiErrorStatus } from '@/utils/errorMessage';
import { createSessionDetailBootstrap } from '@/utils/sessionDetailBootstrap';
import { applySessionDetailSnapshot } from '@/utils/sessionDetailSnapshot';
import { buildSlotProps } from '@/utils/pluginSlotProps';
import type { Session, CreateSessionRequest, InputMessageState } from '@/types/session';
import type { Agent } from '@/types/agent';
import type { SessionEvent } from '@/services/modules/SessionEventsService';
import type { SnipData } from './workspace/FilePreviewPanel.vue';
import { GdSplitpanes } from "../ui";
import ChatPanel from "./ChatPanel.vue";
import CreateSessionChatPanel from "./CreateSessionChatPanel.vue";
// 引入组件
import PageHeader from "@/components/PageHeader.vue";
import DropdownMenu from "@/components/ui/DropdownMenu.vue";
import DropdownMenuItem from "@/components/ui/DropdownMenuItem.vue";
import {
  ChevronDown16Regular, MoreHorizontal24Regular, Dismiss24Regular,
  Delete16Regular, Copy16Regular, Dismiss16Regular, PuzzlePiece20Regular,
  ArrowAutofitWidth20Regular, List16Regular, Add16Regular, PlayCircle16Regular,
} from "@vicons/fluent";
import HeaderOverview from '@/components/icons/HeaderOverview.vue';
import HeaderWorkspacePanel from '@/components/icons/HeaderWorkspacePanel.vue';
import { VsCode, WindowsExplorer, Finder, SystemTerminal } from "@/components/icons";

import { useStorage } from '@vueuse/core';

// 仅 WorkspaceSidebar 影响「展开工作区」的首次停顿（v-if 懒加载）→ 同步 import；
// 概览面板 / 提交弹窗与会话/概览关联、按需弹窗，保留懒加载以减小主包
import WorkspaceSidebar from "./workspace/WorkspaceSidebar.vue";
const OverviewPanel = defineAsyncComponent(() => import("./workspace/OverviewPanel.vue"));
const GitCommitDialog = defineAsyncComponent(() => import("./workspace/GitCommitDialog.vue"));

// v3：插件侧栏面板（conversation.side.panel）
import { usePluginSlots, type ResolvedSlotItem } from "@/stores/pluginSlots";
import { usePluginPanels } from "@/stores/pluginPanels";
import { usePluginHost } from "@/services/plugin-host";

/** 工作区概览列显隐（持久化；折叠为窄条后点按钮恢复） */
const overviewVisible = useStorage('workspaceOverviewVisible', true);
/** 空间不足时的临时展开：不计入还原状态（overviewVisible），点击面板外自动收起 */
const overviewTempExpanded = ref(false);

/**
 * 概览折叠状态机（三变量）：
 * - overviewVisible：用户持久意图（还原状态）——头栏/面板折叠按钮/恢复按钮在"空间足够"时
 *   才写它；自动逻辑绝不触碰，空间拉宽后按它还原（折叠前是关的就保持关）。
 * - asideFit：容器减去面板占位（ASIDE_TOTAL=288）后仍放得下消息列（MSG_MAX_WIDTH=744）。
 * - overviewTempExpanded：空间不足时的临时展开——可看但不落状态，点击面板外/空间变化即收起。
 * 面板可见 = (overviewVisible && asideFit) || overviewTempExpanded；
 * 空间不足时面板自动"折叠"（不渲染，恢复小按钮常显供临时展开），overviewVisible 冻结不变。
 *
 * 临时展开必须是独立的显示来源，不能写成 overviewVisible && (asideFit || temp)：
 * overviewVisible 只表达"空间足够时的常驻意图"，若它持久化为 false 而当前空间不足，
 * 恢复分支只写 temp → 与意图相与恒为 false，头栏按钮点了毫无反应（死状态）。
 */
const ASIDE_WIDTH = 280;
const ASIDE_GAP = 8;
const ASIDE_TOTAL = ASIDE_WIDTH + ASIDE_GAP;
/** 对话列目标宽（按模式）：与 CSS token --gd-chat-column-width 同源
 *  （style.css 窄版 744px；宽版对话模式由 stores/layout.ts 运行时覆盖为 1138px）。
 *  宽窄切换后 asideFit 迟滞判断必须跟着用新值，因此响应式取值而非 setup 一次性快照。
 *  getter 依赖 layoutStore（声明在下方 :584 附近），故 MSG_MAX_WIDTH 定义在那之后。 */
const CHAT_COLUMN_WIDTHS = { narrow: 744, wide: 1138 } as const;

/** 决策用容器宽（ResizeObserver 实时上报） */
const chatDecisionWidth = ref(0);

function onChatContainerResize(cw: number): void {
  chatDecisionWidth.value = cw;
}

const chatContentWidth = computed(() => Math.max(0, chatDecisionWidth.value - 40));

/**
 * 空间是否容得下概览面板。
 * 带迟滞：进入要 ≥MSG_MAX_WIDTH，退出要 <MSG_MAX_WIDTH-48。单点阈值在拖拽穿越边界时
 * 会逐帧翻转 → asideReserve 0↔280 抖动 + OverviewPanel（异步挂载的重组件）反复创建销毁。
 * asideFit 的重算 watch 在下方 MSG_MAX_WIDTH 定义之后（其 getter 依赖 layoutStore）。
 */
const ASIDE_FIT_HYSTERESIS = 48;
const asideFit = ref(false);

/** 面板实际可见：（意图开 && 空间足够）或 空间不足时的临时展开 */
const overviewPanelShown = computed(
  () => (overviewVisible.value && asideFit.value) || overviewTempExpanded.value,
);

/** 避让占位宽：仅"用户意图开 && 空间足够"时占位（撑开避让列让消息列让位）——与浮层面板各管各的。
 *  工作区全屏时对话搬进悬浮面板（默认宽 430px），概览必然放不下：直接钉 0，
 *  省掉 asideFit 的反复翻转与 OverviewPanel（异步重组件）的创建销毁 */
const asideReserveWidth = computed(() =>
  layoutStore.workspaceFullscreen
    ? 0
    : ((overviewVisible.value && asideFit.value) || pluginPanelOpen.value ? ASIDE_WIDTH : 0));

/** 浮层面板宽：面板可见即恒为浮层渲染（占位归占位、浮层归浮层） */
const asideWidth = computed(() =>
  layoutStore.workspaceFullscreen
    ? 0
    : (overviewPanelShown.value || pluginPanelOpen.value ? ASIDE_WIDTH : 0));

// ── v3：插件侧栏面板（conversation.side.panel）──
const pluginSlots = usePluginSlots()
const pluginPanels = usePluginPanels()
const pluginHost = usePluginHost()

const pluginPanelsList = computed(() => pluginSlots.rawOf('conversation.side.panel'))

const activePluginPanel = computed<ResolvedSlotItem | null>(() => {
  const active = pluginPanels.active
  if (!active) return null
  const resolved = pluginSlots
    .resolve('conversation.side.panel')
    .find((item) => item.pluginId === active.pluginId && item.slotKey === active.slotKey)
  return resolved || null
})

const pluginPanelOpen = computed(() => !!activePluginPanel.value)

function isActivePanel(panel: { pluginId: string; component: string }): boolean {
  return (
    pluginPanels.active?.pluginId === panel.pluginId &&
    pluginPanels.active?.slotKey === panel.component
  )
}

/** 页签切换：overview = 内置概览；plugin = 插件面板 */
function selectAsideTab(kind: 'overview' | 'plugin', panel?: { pluginId: string; component: string }): void {
  if (kind === 'overview') {
    pluginPanels.close(mainSession.value?.id)
    if (!overviewVisible.value) overviewVisible.value = true
    return
  }
  if (!panel) return
  pluginPanels.open(panel.pluginId, panel.component, mainSession.value?.id)
}

function closeAside(): void {
  pluginPanels.close(mainSession.value?.id)
  overviewVisible.value = false
}

/** 头部按钮：没有打开的面板 → 开第一个；已打开 → 关掉 */
function toggleFirstPluginPanel(): void {
  if (pluginPanelOpen.value) {
    pluginPanels.close(mainSession.value?.id)
    return
  }
  const first = pluginPanelsList.value[0]
  if (!first) return
  pluginPanels.open(first.pluginId, first.component, mainSession.value?.id)
}

// 插件被禁用/卸载：当前面板消失就关掉，避免白屏
watch(
  () => pluginSlots.version,
  () => {
    if (pluginPanels.active && !activePluginPanel.value) {
      pluginPanels.close(mainSession.value?.id)
    }
  },
)

// 空间变化即清临时展开：变不足 → 自动折叠；变足够 → 按 overviewVisible 还原
watch(asideFit, () => {
  overviewTempExpanded.value = false;
});

/** 面板折叠按钮：空间足够 → 写还原状态；不足（临时展开中）→ 仅收起临时展开 */
function handleOverviewCollapse(): void {
  if (asideFit.value) overviewVisible.value = false;
  else overviewTempExpanded.value = false;
}

/** 恢复小按钮：空间足够 → 恢复还原状态；不足 → 临时展开 */
function handleOverviewRestore(): void {
  if (asideFit.value) overviewVisible.value = true;
  else overviewTempExpanded.value = true;
}

/** 空间不足 + 临时展开时：点击面板外自动收起（面板内/下拉菜单/恢复按钮除外） */
const asideSlotRef = ref<HTMLElement | null>(null);

function onDocPointerDown(e: PointerEvent): void {
  if (asideFit.value || !overviewTempExpanded.value) return;
  const target = e.target as HTMLElement | null;
  if (!target) return;
  if (asideSlotRef.value?.contains(target)) return;
  if (target.closest('[data-dropdown-menu], [data-overview-pin]')) return;
  overviewTempExpanded.value = false;
}

onMounted(() => document.addEventListener('pointerdown', onDocPointerDown));
onUnmounted(() => document.removeEventListener('pointerdown', onDocPointerDown));


const StreamPreviewDialog = defineAsyncComponent(() => import('./StreamPreviewDialog.vue'))
const streamPreviewOpen = ref(false)
const ChatOutline = defineAsyncComponent(() => import("./ChatOutline.vue"));

// 子会话列表（概览"子代理"区与侧边栏标签解析元数据的数据源，支持动态增改）
// 含已结束（上一次运行结束）的子代理 —— 记录始终保留仅供回看，与刷新后 fetchSession 的表现一致
const subSessions = ref<Session[]>([]);
/** 当前 subSessions 属于哪个父会话；用于区分“同一父会话合并”和“切换父会话替换” */
const subSessionsParentId = ref<string | null>(null);

function mergeSubSessionDetail(previous: Session, incoming: Session): Session {
  return {
    ...previous,
    ...incoming,
    // 详情快照可能暂时没有 agent/头像（或旧快照晚到），不要覆盖已知的非空值
    agent: incoming.agent ?? previous.agent ?? null,
    avatarUrl: incoming.avatarUrl ?? previous.avatarUrl ?? undefined,
  };
}

/**
 * 同步子会话列表。
 * - 同一父会话：按 id 合并，保留事件刚创建但详情快照还没返回的条目；
 * - 父会话变化：整体替换，避免串会话。
 */
function syncSubSessions(parentId: string, incoming: Session[]) {
  if (subSessionsParentId.value !== parentId) {
    subSessions.value = [...incoming];
    subSessionsParentId.value = parentId;
    return;
  }

  const previousById = new Map(subSessions.value.map((session) => [session.id, session]));
  const incomingIds = new Set(incoming.map((session) => session.id));
  const merged = incoming.map((session) => {
    const previous = previousById.get(session.id);
    return previous ? mergeSubSessionDetail(previous, session) : session;
  });
  // 事件已创建、但当前详情快照可能还没包含它：保留，避免旧响应把它删掉
  for (const previous of subSessions.value) {
    if (!incomingIds.has(previous.id)) merged.push(previous);
  }
  subSessions.value = merged;
}

/**
 * 处理子 Agent 创建事件（来自 SSE 全局广播，sessionId = 父会话 id）
 *
 * 仅负责在 subSessions 中登记，不管理状态。状态由 stream_started/stream_finished 统一处理。
 * 必须按父会话过滤：事件是全局广播，不过滤会把别的会话派生的子代理混进本会话的
 * 输入区胶囊/侧边栏标签列表（会话切换时的重置只能掩盖切换那一刻，掩盖不了并发会话）。
 */
function handleSubAgentCreate(event: SessionEvent) {
  const parentId = mainSession.value?.id;
  if (!parentId || event.sessionId !== parentId) return;
  const payload = event.payload || {};
  const subSessionId = payload.subSessionId;
  const name = payload.name || t('chat.panel.subTask');
  const session = payload.session as Session | undefined;
  if (!subSessionId) return;

  if (subSessionsParentId.value !== parentId) {
    subSessions.value = [];
    subSessionsParentId.value = parentId;
  }

  const next = session || ({
    id: subSessionId,
    title: name,
    isStreaming: true,
    sessionType: 'sub_agent',
  } as Session);
  const index = subSessions.value.findIndex(s => s.id === subSessionId);
  if (index >= 0) {
    subSessions.value[index] = mergeSubSessionDetail(subSessions.value[index], next);
  } else {
    subSessions.value.push(next);
  }
  if (session) sessionStore.mergeSession(session);
}

/**
 * 处理子 Agent 运行结束事件（来自 SSE 全局广播，sessionId = 父会话 id）
 *
 * 语义是"这一次运行结束了"，不是会话被关闭：就地记下结束时间与原因，
 * 从不移除记录。列表面板按「有无活跃流」把该行收进"已结束"段；
 * 该子代理随时可被 job_send 唤醒再跑一轮（届时会重新出现在活跃段）。
 * 侧边栏已打开的子代理标签保持不动（记录仍在，标签由用户手动关闭）。
 * 过滤理由同 handleSubAgentCreate。
 */
function handleSubAgentEnded(event: SessionEvent) {
  if (event.sessionId !== mainSession.value?.id) return;
  const payload = event.payload || {};
  const subSessionId = payload.subSessionId;
  if (!subSessionId) return;

  const sub = subSessions.value.find(s => s.id === subSessionId);
  if (sub) {
    sub.closedAt = payload.closedAt || event.timestamp || sub.closedAt || null;
    sub.closeReason = payload.stopReason || null;
    sessionStore.applyStreamSnapshot(sub.id, false, sub.closeReason);
    sessionStore.getSessionState(subSessionId).loaded = false;
    emitSessionResync(subSessionId);
  }
}

/**
 * 打开子代理会话（概览面板子代理行 / 工作流成员行消费）：
 * 在侧边栏工作区打开 subagent 标签，与中央主会话同屏并存。
 * Tab 状态不存在时补建（历史回放/其他端创建的 workflow 子代理）。
 *
 * 时序要求（务必保留 nextTick）：工作区隐藏时 WorkspaceSidebar 尚未挂载
 * （ChatPage.vue 模板 v-if="layoutStore.workspaceVisible && mainSession"），
 * 而它挂载时会执行一次 immediate 会话 watch —— 该 watch 在 oldSessionId 为
 * undefined 时判定为「会话切换」，调用 tabStore.clearAll() 清空标签，随后
 * restorePreviewCache() 再从内存态快照恢复旧标签。
 * 若在本 tick 内直接 openSubAgentTab，标签会被 clearAll 吃掉，表现为
 * 「只打开了侧边栏，子代理标签没自动打开」。
 * nextTick 让 openSubAgentTab 排在挂载之后执行，与概览面板打开
 * Git 标签 / 工作目录浏览标签（OverviewPanel 的 openGit / openWorkspaceTree）一致。
 */
function openSubAgentSessionById(subSessionId: string) {
  if (!subSessionId) return;
  const session = subSessions.value.find((s) => s.id === subSessionId);
  const name = session?.title || t('chat.panel.subTask');
  // 工作区隐藏时先展开，待侧边栏挂载完成（其 immediate watch 已跑完清空/恢复）
  // 再打开/激活子代理标签，避免标签被挂载期清空逻辑吃掉。
  layoutStore.setWorkspaceVisible(true);
  nextTick(() => tabStore.openSubAgentTab(subSessionId, name));
}
provide('workspace:openSubAgentSession', openSubAgentSessionById);

// 工作流 run 缓存（内联卡片与审阅标签共用；会话清空/删除时按会话释放）
const workflowRunsStore = useWorkflowRunsStore();

/**
 * 打开工作流审阅标签（对话流内联卡片「详情」入口消费）：
 * 在侧边栏工作区打开该会话的 workflow 审阅标签（成员/日志/返回值详览）。
 * 与 openSubAgentSessionById 同款时序要求：工作区隐藏时先展开，nextTick 让开标签
 * 排在 WorkspaceSidebar 挂载之后，避免被挂载期 clearAll 吃掉。
 * sessionId 可选：卡片在自己的会话语境下传入；缺省用主会话（概览面板同款入口已随区块移除）。
 */
function openWorkflowTabById(sessionId?: string) {
  const sid = sessionId || mainSession.value?.id;
  if (!sid) return;
  layoutStore.setWorkspaceVisible(true);
  nextTick(() => tabStore.openWorkflowTab(sid));
}
provide('workspace:openWorkflowTab', openWorkflowTabById);

/**
 * 打开子代理列表面板（对话流子代理行的「详情」/ 运行时胶囊子代理段的「详情」消费）：
 * 列出本会话全部子代理（活跃 + 已结束回放），对标工作流审阅标签的入口模式。
 * 时序与 openWorkflowTabById 一致：先展开工作区，nextTick 后再开标签。
 */
function openSubagentListById(sessionId?: string) {
  const sid = sessionId || mainSession.value?.id;
  if (!sid) return;
  layoutStore.setWorkspaceVisible(true);
  nextTick(() => tabStore.openSubagentListTab(sid));
}
provide('workspace:openSubagentList', openSubagentListById);

/**
 * 打开工作区文件预览（对话流文件类工具行的文件名消费）。
 *
 * previewFile 内部负责「展开侧栏 → nextTick 等 WorkspaceSidebar 挂载 → 开预览标签」，
 * 与文件变更条 / 编辑记录面板同一个入口；Bot 会话面板没有本 provide，不会出现死点击。
 */
function openFileInWorkspace(filePath: string): void {
  void previewFile(filePath);
}
provide('workspace:openFile', openFileInWorkspace);

// 组合式函数
const { confirm } = usePopup();
const router = useRouter();
const route = useRoute();
const title = useTitle();

// 删除会话确认对话框状态

// 布局/会话 store 必须在 mainSession 及其 watch 之前初始化：
// mainSession 是 store 派生 computed，watch 在 setup 阶段会立即求值一次。
const layoutStore = useLayoutStore();

/** 对话列目标宽：见上方 CHAT_COLUMN_WIDTHS 注释（依赖 layoutStore，须在其后定义） */
const MSG_MAX_WIDTH = computed(() => CHAT_COLUMN_WIDTHS[layoutStore.chatColumnMode]);

// 监听容器宽与对话列宽模式：任一变化都重算 asideFit（宽窄切换会改变阈值）
watch(
  [chatContentWidth, MSG_MAX_WIDTH],
  ([w]) => {
    const avail = w - ASIDE_TOTAL;
    asideFit.value = asideFit.value
      ? avail >= MSG_MAX_WIDTH.value - ASIDE_FIT_HYSTERESIS
      : avail >= MSG_MAX_WIDTH.value;
  },
  { immediate: true },
);

// 浏览器 webview store（会话切换时同步当前会话 ID）
const browserWebviewStore = useBrowserWebviewStore();
const tabStore = useTabStore();
// 登录信息
const authStore = useAuthStore();
const sessionStore = useSessionStore();
// 目录分组缓存（新建会话时后端回带的新分组增量补写，见 handleCreateSessionWithMessage）
const sessionGroupStore = useSessionGroupStore();
// 新建页暂存草稿（切换走再切回时恢复输入内容；创建成功即清空）
const newSessionDraftStore = useNewSessionDraftStore();

// 个人助理模式：/assistant 路由传入。固定会话 id，不依赖 route.params.sessionId。
const props = defineProps<{
  assistantMode?: boolean
}>()

const assistantSnapshot = ref<AssistantSnapshot | null>(null)
const assistantSettingsVisible = ref(false)
const assistantChannelsVisible = ref(false)
// 是否还没选模型：助理不配置智能体模型（设计如此，设置页不暴露模型项，模型只来自输入区），
// 所以只看实时会话的 modelId。不能读快照里的 needsModel——输入区换模型只写 session.modelId
// （ChatPanel.handleConfigChange 先 patchSession 再落盘），快照不会随之刷新。
const assistantNeedsModel = computed(() => {
  if (!props.assistantMode) return false
  // 会话还没就位时不闪提示
  const session = sessionStore.getSession(ASSISTANT_SESSION_ID) ?? assistantSnapshot.value?.session
  if (!session) return false
  return !session.modelId
})
const assistantStreaming = computed(
  () => !!props.assistantMode && sessionStore.sessionIsStreaming(ASSISTANT_SESSION_ID),
)

// 路由会话 ID：刷新时同步可用（mainSession 异步就位前的过渡），供 ChatPanel 立即挂载。
// 输入区/工作目录条等按 ID 依赖，故 new-session 时 ChatPanel 整体不挂载（守卫见模板首行）
const routeSessionId = computed<string | null>(() => {
  if (props.assistantMode) return ASSISTANT_SESSION_ID
  const p = route.params.sessionId;
  return Array.isArray(p) ? (p[0] ?? null) : (p ?? null);
});

// 主会话对象（侧边栏选中的根会话）直接派生自 sessionStore.sessionsMap。
// 单一事实源：输入区配置写入 store 后本地立即生效；其他客户端 session_updated
// 更新 store 后本端输入区自动跟随，不再维护第二份副本。
const mainSession = computed<Session | null>(() => {
  const id = routeSessionId.value;
  if (!id || id === NEW_SESSION_ID) return null;
  return sessionStore.getSession(id) ?? null;
});
const pageTitle = computed(() =>
  props.assistantMode
    ? t('ui.sidebar.navAssistant')
    : (mainSession.value?.title || '')
);

// 会话切换时同步浏览器 webview store（隐藏活跃预览，webview 不销毁）。
// 必须 immediate：路由返回/组件重挂载时 mainSession 首帧就非空（会话对象已在
// sessionStore 里），非 immediate 的 watch 等不到变化 → currentSessionId 永久为 null，
// 侧栏浏览器标签永不出现（网页本身仍可正常打开操作），要切一次会话才恢复。
useBrowserSessionBinding(() => mainSession.value?.id ?? null);


// 判断是否为 Electron 环境
const isElectron = typeof window !== 'undefined' && !!window.electronAPI;
// macOS 的「文件管理器」是访达（Finder），文案与图标需与 Windows 区分
const isMac = isElectron && window.electronAPI?.platform === 'darwin';

// 会话列表组件引用，用于调用组件内部方法
// ChatPanel 组件引用，用于调用组件内部方法
const chatPanelRef = ref<InstanceType<typeof ChatPanel> | null>(null);
const paneContentRef = ref<HTMLElement | null>(null);
// 工作目录分割比例（目录树 / 预览 / Git 统一使用单一宽度）
const workspaceSize = computed(() => layoutStore.workspaceSplitSize);

// 流状态消费说明:stream_status_changed 已由 useSessionEvents(MainLayout 常驻)统一订阅并写入
// sessionStore.streamStatus,消费方(概览"子代理"区/侧边栏标签等)直接读 store 派生,
// 本组件不再 watch 派生(旧 watch 曾用于触发 ChatPanel.subscribeToActiveStream,该空壳已删)。

// SSE 事件监听取消函数(stream_status_changed 已由 useSessionEvents 统一订阅,此处不再重复监听)
let unsubscribeSubAgentCreate: (() => void) | null = null;
let unsubscribeSubAgentEnded: (() => void) | null = null;
let unsubscribeParentConnected: (() => void) | null = null;
let removeParentVisibility: (() => void) | null = null;



/** 会话详情请求代际：快速连切时丢弃过期响应，保证 mainSession 不落后于路由 */
let sessionFetchGeneration = 0;
/** 最近一次成功拉取详情的会话 ID（store 里可能已有侧栏列表项，不能据此跳过详情请求） */
let lastFetchedSessionId: string | null = null;
/** 允许迟到 ready 在首份详情尚未落入 store 时，也能补偿当前路由的在途读取。 */
let lastRequestedDetailSessionId: string | null = null;
let parentDisposed = false;
const detailBootstrap = createSessionDetailBootstrap(apiService.getSidebarStateKey());

/**
 * 根据会话 ID 从 API 获取会话详情
 */
const applySessionSnapshot = (
  session: Session,
  epochsAtRequest?: Map<string, number>,
) => {
  // 先同步本地子会话视图：即使 store 中已有等价详情，切换会话清空后的 subSessions
  // 也必须在这里恢复，否则子代理标签会丢失 agent 名称。
  syncSubSessions(session.id, session.subSessions || []);
  // 详情字段未变可跳过 merge，但流状态校准仍必须执行并带上请求时 epoch。
  applySessionDetailSnapshot(sessionStore, session, epochsAtRequest);
};

const fetchSession = async (
  sessionId: string,
  options: { silent?: boolean } = {},
) => {
  if (parentDisposed || routeSessionId.value !== sessionId) return;
  const generation = ++sessionFetchGeneration;
  // 只等尚未发出的首次读取；超时发出 HTTP 后，迟到 ready 仍会另发补偿请求。
  await detailBootstrap.waitUntilReadyOrGrace();
  if (
    parentDisposed ||
    generation !== sessionFetchGeneration ||
    routeSessionId.value !== sessionId
  ) return;
  if (!detailBootstrap.markRequestStarted()) return;
  lastRequestedDetailSessionId = sessionId;
  // 请求发出时的回合代数快照：响应落地时据此判断"期间是否又开了新回合"，
  // 避免把已过期的 not-running 写成终态。
  const epochsAtRequest = new Map<string, number>();
  for (const sid of sessionStore.streamingSessionIds()) {
    epochsAtRequest.set(sid, sessionStore.streamEpoch(sid));
  }
  try {
    const session = await apiService.fetchSession(sessionId);
    // 期间路由已再次变化 → 丢弃，避免旧会话覆盖新会话
    if (
      parentDisposed ||
      generation !== sessionFetchGeneration ||
      routeSessionId.value !== sessionId
    ) return;

    applySessionSnapshot(session, epochsAtRequest);
    lastFetchedSessionId = sessionId;
  } catch (error) {
    // 路由已切走时不要用旧会话的失败把用户重定向到新建页
    if (
      parentDisposed ||
      generation !== sessionFetchGeneration ||
      routeSessionId.value !== sessionId
    ) return;
    console.error('获取会话详情失败:', error);
    const status = getApiErrorStatus(error);
    if (!options.silent) toast.error(t('common.error.loadFailed'));
    // 只有会话确实不存在才跳新建页。网络抖动/超时（移动端回前台的首个请求
    // 高发）如果也走 goChatRoute，会触发路由导航和 NProgress，看起来像整页刷新。
    if (status === 404) goChatRoute(null);
  }
};

/**
 * 选择会话，加载会话详情
 */
const goChatRoute = async (sessionId: string | null) => {
  if (sessionId) {
    router.replace({ name: 'Chat', params: { sessionId: sessionId } });
  } else {
    router.replace({ name: 'Chat', params: { sessionId: NEW_SESSION_ID } });
    sessionStore.activeSessionId = NEW_SESSION_ID;
  }
};



function onPaneResize() {
  // 拖拽开始时屏蔽 webview 指针事件（webview 在 MainLayout 层，不在 splitpanes scoped CSS 范围内）。
  // GdSplitpanes 每帧都会 emit resize，这里只在首帧真正写入，避免每帧做一次无意义的 ref 赋值
  // （赋值本身会触发依赖 isDragging 的 style 重算）。
  if (!browserWebviewStore.isDragging) {
    browserWebviewStore.setDragging(true);
  }
}

function onPaneResized(size: number) {
  // 拖拽结束，恢复 webview 指针事件
  browserWebviewStore.setDragging(false);

  const el = paneContentRef.value;
  if (el) {
    el.style.width = '';
  }

  // 保存工作目录分割位置（目录树 / 预览 / Git 统一保存到单一宽度）
  // 拖拽是纯前端布局状态，Web 与 Electron 都要记住（resized 只在拖拽结束时触发，
  // 窗口尺寸变化走 ResizeObserver，不会写回）
  if (layoutStore.workspaceVisible) {
    layoutStore.setWorkspaceSplitSize(size);
  }
}

// ── 工作目录打开方式（Header 主按钮 + 下拉箭头） ──
// 下拉选过就记住（持久化），主按钮图标/点击行为跟随上次选择。
// VSCode 也作为菜单项：否则切到其他方式后主按钮不再是 VSCode，无法切回
type OpenWithMode = 'vscode' | 'explorer' | 'terminal';
const OPEN_WITH_MODES: OpenWithMode[] = ['vscode', 'explorer', 'terminal'];

/** 上次选择的方式；宽松读取，脏值由 openWithMode 收敛回默认 vscode */
const storedOpenWith = useStorage<string>('workspaceOpenWith', 'vscode');
const openWithMode = computed<OpenWithMode>(() =>
  OPEN_WITH_MODES.includes(storedOpenWith.value as OpenWithMode)
    ? (storedOpenWith.value as OpenWithMode)
    : 'vscode'
);

/** 打开方式候选：顺序即下拉顺序。vscode 用短标签：长标签（Open Working Directory in VSCode）
 *  会把 190px 弹窗撑破；与目录树右键菜单的 openInVSCodeShort 保持同一文案。
 *  explorer 项在 macOS 上是访达，文案与图标随之切换 */
const openWithOptions = computed(() => [
  { mode: 'vscode' as OpenWithMode, label: t('chat.workspace.openInVSCodeShort'), icon: VsCode },
  {
    mode: 'explorer' as OpenWithMode,
    label: t(isMac ? 'chat.workspace.openInFinder' : 'chat.workspace.openInFileManager'),
    icon: isMac ? Finder : WindowsExplorer,
  },
  { mode: 'terminal' as OpenWithMode, label: t('chat.workspace.openInTerminal'), icon: SystemTerminal },
]);

/** 主按钮当前展示/执行的选项 */
const openWithCurrent = computed(
  () => openWithOptions.value.find(o => o.mode === openWithMode.value) ?? openWithOptions.value[0]
);

/** 以指定方式打开当前会话的工作目录（仅 Electron） */
async function openWorkspaceWith(mode: OpenWithMode) {
  const sessionId = mainSession.value?.id;
  if (!sessionId || !isElectron) return;

  try {
    const response = await apiService.getWorkspacePath(sessionId);
    if (!response.workspacePath || !window.electronAPI) return;
    if (mode === 'explorer') {
      await window.electronAPI.openFolder(response.workspacePath);
    } else {
      await window.electronAPI.openWithEditor(response.workspacePath, mode);
    }
  } catch (error) {
    console.error(`Failed to open workspace with ${mode}:`, error);
    // openVSCodeFailed 只对 VSCode 成立（提示装 code 命令），其余用通用文案
    toast.error(t(mode === 'vscode' ? 'chat.workspace.openVSCodeFailed' : 'chat.workspace.openFailed'));
  }
}

// ── 打开方式下拉：显示状态 ──
const openWithMenuVisible = ref(false);
const openWithBtnRef = ref<HTMLElement | null>(null);

/** 下拉选择：记住本次选择（主按钮随即跟随），并立即用它打开 */
async function handleSelectOpenWith(mode: OpenWithMode) {
  openWithMenuVisible.value = false;
  storedOpenWith.value = mode;
  await openWorkspaceWith(mode);
}


const updateSelectedSession = async (sessionId: string) => {
  if (parentDisposed || routeSessionId.value !== sessionId) return;
  if (sessionId == null || sessionId === NEW_SESSION_ID) {
    lastFetchedSessionId = null;
    sessionStore.activeSessionId = NEW_SESSION_ID;
    return;
  }
  beginSessionOpenTrace(sessionId);
  traceSessionOpen(sessionId, 'route:update-start');
  sessionStore.activeSessionId = sessionId;
  // 用「最近一次成功拉取详情的会话」判断，而不是 mainSession：
  // store 里可能已有侧栏列表项，但缺少 subSessions / 最新设置，仍需拉一次详情。
  if (sessionId !== lastFetchedSessionId) {
    traceSessionOpen(sessionId, 'detail:start');
    const detailSpan = perfStart('session.detailFetch');
    try {
      await fetchSession(sessionId);
    } finally {
      detailSpan?.end({ sessionId });
      traceSessionOpen(sessionId, 'detail:end');
    }
  } else {
    traceSessionOpen(sessionId, 'detail:skip');
  }
};


/** 确保个人助理固定会话存在，并同步到 store（路由页面首屏用） */
async function loadAssistantSnapshot() {
  if (!props.assistantMode) return
  try {
    const snapshot = await apiService.fetchAssistant()
    assistantSnapshot.value = snapshot
    if (snapshot?.session) {
      sessionStore.setSession(snapshot.session)
    }
    sessionStore.setSidebarFlag(ASSISTANT_SESSION_ID, 'unread', false)
    void apiService.markAssistantProactiveRead().catch(() => {})
  } catch (err) {
    console.error('[ChatPage] 加载个人助理失败:', err)
    toast.error(t('assistant.channel.failed', { error: String(err) }))
  }
}

const handleCreateSessionWithMessage = async (session: CreateSessionRequest, inputMessage: InputMessageState) => {
  if (!authStore.isAuthenticated) {
    // 未登录早退：内容已被输入框自清空，还回草稿避免白丢
    newSessionDraftStore.restoreSubmitted();
    return;
  }
  try {
    const response = await apiService.createSession(session)
    // 新目录的会话归属：后端在创建时写时注册了目录分组并随响应回带，
    // 必须先补进分组缓存，否则侧栏目录模式会把会话先归到「通用」桶。
    if (response.projectGroup) {
      sessionGroupStore.upsertProjectGroup(response.projectGroup)
    }
    // 写入统一数据源，侧边栏通过响应式自动更新
    sessionStore.setSession(response)

    if (inputMessage) {
      inputMessage.isWaiting = true
      sessionStore.setInputMessage(response.id, inputMessage)
    }
    // 内容已转移给新会话：清掉新建页暂存草稿，下次进入新建页应为空白
    newSessionDraftStore.clear();
    await goChatRoute(response.id);
  } catch (error) {
    console.error('创建对话失败:', error);
    // 创建失败：把提交的正文与附件还回输入框，用户可直接按发送重试
    newSessionDraftStore.restoreSubmitted();
    toast.error(t('common.createFailed'));
  }
};
/**
 * 切换智能体
 * 更新会话的 agentId 并刷新本地智能体信息
 */
const handleSelectAgent = async (agent: Agent) => {
  if (!mainSession.value) return;
  try {
    const updated = await apiService.updateSession(mainSession.value.id, { agentId: agent.id });
    if (updated) sessionStore.mergeSession(updated);
  } catch (error) {
    console.error('切换智能体失败:', error);
    toast.error(t('common.error.operationFailed'));
  }
};

const virtualListActionLabel = computed(() =>
  turnVirtualEnabled.value ? t('chat.header.disableVirtualList') : t('chat.header.enableVirtualList')
);

/**
 * 更多操作菜单选择处理
 */
async function handleMoreSelect(key: string) {
  switch (key) {
    case "new-assistant-conversation":
      await chatPanelRef.value?.startNewAssistantConversation({ showToast: true });
      break;
    case "toggle-chat-width":
      // 宽窄对话模式（全局偏好）：翻转 layoutStore.chatColumnMode，
      // CSS 变量联动见 stores/layout.ts 的 watcher
      layoutStore.chatColumnMode = layoutStore.chatColumnMode === 'wide' ? 'narrow' : 'wide';
      break;
    case "toggle-turn-virtual":
      toggleTurnVirtualMode();
      break;
    case "stream-preview":
      streamPreviewOpen.value = true;
      break;
    case "copy-session-id":
      await copySessionId();
      break;
    case "clear":
      await clearChat();
      break;
    // case "export":
    //   exportChat();
    //   break;
    // case "import":
    //   await importChat();
    //   break;
  }
}

/**
 * 复制当前会话 ID 到剪贴板
 */
async function copySessionId() {
  const sessionId = mainSession.value?.id;
  if (!sessionId) {
    toast.error(t('chat.panel.noActiveSession'));
    return;
  }

  if (await writeToClipboard(sessionId)) {
    toast.success(t('common.copySuccess'));
  } else {
    toast.error(t('common.copyFailed'));
  }
}

/**
 * 写入剪贴板：统一走 utils/clipboard（Electron IPC → preload → Web API →
 * 非安全上下文 execCommand 兜底）。
 * @returns 是否写入成功
 */
async function writeToClipboard(text: string): Promise<boolean> {
  return writeTextToClipboard(text);
}

/**
 * 清空聊天记录
 */
async function clearChat() {
  if (!mainSession.value) {
    toast.error(t('chat.panel.noActiveSession'));
    return;
  }

  if (await confirm(t('chat.panel.clearChatTitle'), t('chat.panel.clearChatDesc'))) {
    try {
      await apiService.clearSessionMessages(mainSession.value.id);
      sessionStore.clearSessionMessages(mainSession.value.id);
      // 工作流 run 缓存随记录清空释放（避免陈旧进度卡挂在下一次渲染上）
      workflowRunsStore.clearSession(mainSession.value.id);
      // 重新加载消息列表
      const chatPanel = chatPanelRef.value;
      if (chatPanel && chatPanel.loadMessages) {
        chatPanel.loadMessages(mainSession.value.id);
      }
      toast.success(t('common.operationSuccess'));
    } catch (error) {
      console.error('清空聊天记录失败:', error);
      toast.error(t('common.error.operationFailed'));
    }
  }
}



/**
 * 处理滚动到指定消息
 */
function handleScrollToMessage(messageId: string) {
  const chatPanel = chatPanelRef.value;
  if (chatPanel && chatPanel.scrollToMessage) {
    chatPanel.scrollToMessage(messageId);
  }
}

/**
 * 将路径插入到聊天输入框光标处
 */
function handleInsertToInput(path: string) {
  const chatPanel = chatPanelRef.value;
  if (chatPanel && chatPanel.insertText) {
    chatPanel.insertText(path);
  }
}

/**
 * 移动 App「分享到 GuaDa」：把壳送来的文本 / 文件填进输入框（走普通附件管线）。
 *
 * 载荷由 useMobileShell 放进 mobileSharedInbox；面板还没挂载时先留在那里，
 * 等挂载后再取（immediate 兼容「载荷先于页面到达」的冷启动顺序）。
 */
watch(
  () => [mobileSharedInbox.value, !!chatPanelRef.value] as const,
  async ([payload, panelReady]) => {
    if (!payload || !panelReady) return;
    const panel = chatPanelRef.value;
    if (!panel) return;
    mobileSharedInbox.value = null;
    if (payload.files?.length) {
      const files = await sharedFilesToFile(payload.files);
      if (files.length) panel.attachFiles(files);
    }
    if (payload.text) panel.insertText(payload.text);
  },
  { immediate: true },
);

/**
 * 将选区 snip 徽标插入到聊天输入框
 */
function handleInsertSnip(data: SnipData) {
  const chatPanel = chatPanelRef.value;
  if (chatPanel && chatPanel.insertBadge) {
    chatPanel.insertBadge(data);
  }
}

// 监听器

// 监听当前会话标题的变化，更新页面标题
watch(
  [() => mainSession.value?.title, () => props.assistantMode],
  ([sessionTitle]) => {
    const heading = props.assistantMode
      ? t('ui.sidebar.navAssistant')
      : sessionTitle;
    if (heading) {
      title.value = `${heading}-${t('chat.panel.mainSession')}`;
    }
  },
  { immediate: true }
);

// 监听路由参数中会话 ID 的变化，更新选中的会话
watch(
  () => route.params.sessionId,
  async (newSessionId) => {
    if (!newSessionId) {
      goChatRoute(null);
      return;
    }
    const sessionId = Array.isArray(newSessionId) ? newSessionId[0] : newSessionId;
    await updateSelectedSession(sessionId);
  }
);

// 生命周期监听同步注册，避免异步 onMounted 之后才调用 onUnmounted。
const refreshCurrentParent = () => {
  // 后台重连（onConnected）时不要发详情请求：移动端后台请求可能被系统挂起/中止，
  // 失败后 old 代码会 goChatRoute(null)，回前台就看到一次路由导航 + NProgress。
  // 回到前台后由 visibility 路径统一刷新。
  if (document.hidden || parentDisposed) return;
  // 首份详情仍在途、侧栏也没写入 store 时，仍须补偿已发出的 pre-ready HTTP。
  // 尚未开始详情读取的路由不兜底，保留个人助理先 ensure 再取详情的顺序。
  const id = mainSession.value?.id ?? (
    routeSessionId.value === lastRequestedDetailSessionId
      ? lastRequestedDetailSessionId
      : null
  );
  // 回前台/重连的刷新失败只记录，不弹 toast、不跳路由：此时网络可能尚未恢复，
  // 下一次 onConnected/visibility 会再试；路由导航会误触发 NProgress。
  if (id) void fetchSession(id, { silent: true });
};
const onParentConnected = () => {
  if (detailBootstrap.onReady()) refreshCurrentParent();
};
unsubscribeParentConnected = apiService.onConnected?.(onParentConnected) ?? null;
const onParentVisibility = () => {
  if (!document.hidden) refreshCurrentParent();
};
window.addEventListener('visibilitychange', onParentVisibility);
removeParentVisibility = () => window.removeEventListener('visibilitychange', onParentVisibility);

onMounted(async () => {
  const sessionId = routeSessionId.value;
  unsubscribeSubAgentCreate = apiService.onSessionEvent('sub_agent_create', handleSubAgentCreate);
  unsubscribeSubAgentEnded = apiService.onSessionEvent('sub_agent_ended', handleSubAgentEnded);
  // 助理固定会话可能还没建（首次使用/被外部清理）：先 ensure 再拉详情
  if (props.assistantMode) await loadAssistantSnapshot();
  if (sessionId) await updateSelectedSession(sessionId);
});

// 工作目录隐藏时重置全屏状态（显示由激活标签驱动，无需重置标签）
watch(() => layoutStore.workspaceVisible, (visible) => {
  if (!visible) {
    layoutStore.workspaceFullscreen = false;
  }
});

// 组件卸载时取消监听
onUnmounted(() => {
  parentDisposed = true;
  ++sessionFetchGeneration;
  detailBootstrap.dispose();
  if (unsubscribeSubAgentCreate) {
    unsubscribeSubAgentCreate();
    unsubscribeSubAgentCreate = null;
  }
  if (unsubscribeSubAgentEnded) {
    unsubscribeSubAgentEnded();
    unsubscribeSubAgentEnded = null;
  }
  unsubscribeParentConnected?.();
  unsubscribeParentConnected = null;
  removeParentVisibility?.();
  removeParentVisibility = null;
  // 当前会话标记的清理（currentSessionId = "用户正在看的会话"）已由
  // useBrowserSessionBinding 的 onScopeDispose 统一负责，此处不再重复。
});


</script>

<style scoped>
/* 工作目录打开方式下拉项 */
.open-with-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 12px;
  font-size: 13px;
  color: var(--gd-color-text);
  cursor: pointer;
  border-radius: 6px;
  transition: background-color 0.15s ease;
  white-space: nowrap;
}

.open-with-item:hover {
  background: var(--gd-color-sidebar-bg-hover);
}

.slide-right-enter-active,
.slide-right-leave-active {
  transition: all 0.3s ease;
}

.slide-right-enter-from {
  transform: translateX(100%);
  opacity: 0;
}

.slide-right-leave-to {
  transform: translateX(100%);
  opacity: 0;
}


.chat-pane-content {
  contain: layout style;
  /* 消息导航条的显示门槛挂在这个容器上（宽 ≥ 864px 才淡入，见 ChatOutline）。
     layout containment 本来就有；inline-size 只额外做行内尺寸 containment，
     而本元素宽度由 flex 给定、不靠内容撑开 */
  container-type: inline-size;
  container-name: conversation;
}
</style>
