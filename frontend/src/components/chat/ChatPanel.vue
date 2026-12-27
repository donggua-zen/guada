<template>
  <!-- 消息+输入 区域容器 -->
  <div ref="conversationRef" data-gd-slot="conversation" class="flex-1 overflow-hidden w-full relative">
    <ScrollContainer ref="scrollContainerRef" class="h-full chat-scroll-container transition-opacity duration-300 px-5"
      :class="{ 'chat-scroll-container--switching': showSkeleton }"
      :auto-scroll="isFollowingScroll" @scroll="handleScroll" @near-top="handleNearTop"
      @following-change="handleFollowingChange" @content-resize="handleContentResizeForScrollRestore"
      @user-scroll="handleUserScroll">
      <!-- 消息行：flex row（消息列 + 避让占位列）；占位在滚动内容右端 = 滚动条左侧 -->
      <div class="scroll-inner">
        <div class="scroll-main">
          <div class="chat-messages chat-column w-full mx-auto pt-5 pb-5 flex-1">
            <!-- 切换/打开会话的固定占位：同步完成或超时后才揭开；期间滚动条滑块隐藏。 -->
            <div v-if="showSkeleton" class="session-switch-skeleton absolute inset-0 z-20" aria-hidden="true">
              <div class="session-switch-skeleton__viewport sticky top-0">
                <div class="px-5 chat-column mx-auto h-full flex flex-col py-10">
                  <MessageSkeleton :count="2" />
                  <div v-if="syncTimedOut" class="session-switch-skeleton__status">
                    <ArrowSync16Regular class="w-4 h-4 animate-spin" />
                    <span>{{ t('chat.panel.syncingData') }}</span>
                  </div>
                </div>
              </div>
            </div>
            <div :class="{ invisible: showSkeleton }" :aria-hidden="showSkeleton ? 'true' : undefined">
              <template v-if="currentSessionId && activeTurns.length === 0 && currentSession?.agent && !syncInProgress">
                <!-- 欢迎页 -->
                <WelcomeScreen :session="currentSession" class="flex-1" />
              </template>
              <template v-else>
                <!-- 提示放在消息区顶部的已有留白中，显隐不能计入分页增量。 -->
                <div v-if="isLoadingMore" class="history-hint flex items-center justify-center text-gray-400">
                  <ArrowSync16Regular class="mr-2 w-4 h-4 animate-spin" />
                  <span class="text-xs">{{ t('chat.panel.loadingHistory') }}</span>
                </div>
                <div v-else-if="!hasMoreMessages && activeTurns.length > MESSAGES_PAGE_SIZE"
                  class="history-hint text-center text-gray-400 text-xs">{{ t('chat.panel.noMoreMessages') }}</div>

                <ChatTurnList :key="currentSessionId ?? ''" ref="turnListRef" :turns="visibleTurns"
                  :container="scrollContainerRef" :virtual="turnVirtualEnabled" :target-id="windowTargetId"
                  :estimate="estimatedTurnHeight" :measured="cacheTurnHeight" v-slot="{ turn, index, attrs }">
                  <!-- 懒挂载占位：视口附近以外的回合只占高度，不创建组件树。
                       接近视口时由 v-lazy-turn 挂载；滚远后由 reclaimTurnWindow 退回占位，
                       使已挂载回合数有上限（长会话不再随浏览历史无限累积 DOM）。
                       高度优先用上次实测的步进高度，避免卸载后列表总高度缩水。 -->
                  <div v-if="!isTurnMounted(turn)" v-lazy-turn="turn.id" class="turn-placeholder"
                    :class="{ 'turn-placeholder--event': turn.kind === 'event' }"
                    :data-turn-id="turn.id" :style="{ height: `${estimatedTurnHeight(turn)}px` }">
                    <!-- 骨架线只给「从未浏览过」的占位：浏览过又被回收的回合已有实测高度，
                         再闪一次加载动画会让人误以为内容丢了。 -->
                    <div v-if="!turnHeightCache.has(turn.id)" class="turn-placeholder__skeleton">
                      <div class="turn-placeholder__line" style="width: 38%" />
                      <div class="turn-placeholder__line" style="width: 62%" />
                    </div>
                  </div>
                  <!-- 事件类消息外壳（turn.kind='event'，compaction/command 等）：渲染专门事件卡片。
                       尾部外边距与普通回合同款（25px）——状态胶囊是不占布局高度的浮层，末尾事件卡
                       没有这层留白会被它盖住（实测重叠 14px；补 25px 后实测净空 11px）。
                       刻意不加 last:min-h-[40vh]：那是整段对话末尾的呼吸位，短小的事件卡套上会
                       留一大片空白（用户反馈）。 -->
                  <div v-else-if="turn.kind === 'event'" v-bind="attrs" class="event-turn" :data-turn-id="turn.id"
                    :aria-hidden="isTurnAriaHidden(turn.id)">
                    <EventCard :event="turn" />
                  </div>
                  <TurnItem v-else v-bind="attrs" :data-turn-id="turn.id" :aria-hidden="isTurnAriaHidden(turn.id)"
                    :turn="turn" :avatar="userAvater" :preview="!!streamPreview"
                    :sync-locked="syncInProgress"
                    :agent-name="currentAgentName"
                    :agent-avatar="currentSession?.agent?.avatarUrl || currentSession?.avatarUrl" :is-last="index === visibleTurns.length - 1"
                    :allow-generate="!isStreaming && index === lastUserMessageIndex"
                    :animate-in="animateIds.includes(turn.id)" @delete="deleteTurnMessage"
                    @copy="copyMessage" @generate="generateResponse" @regenerate="regenerateResponse"
                    @branch="branchFromTurn"
                    :branching="branchingTurnId === turn.id" :branch-disabled="disableBranch || branchingTurnId !== null"
                    :session-id="currentSessionId || undefined" />
                </ChatTurnList>
              </template>
            </div>
          </div>
          <!-- 输入区域：sticky 底部；放入 scroll-main（消息列统一避让，不再独立占位）。
               只读模式（子代理会话）仍渲染：输入区承载停止按钮（流式时可停），
               内部功能（编辑器/配置入口/发送）由 ChatInput 的 readonly 禁用矩阵收口。
               审批/询问卡待答时，输入区三件（编辑提示条 / ChatInput / 工作目录条）整体隐藏，
               由 SessionCards 顶替其位置（见 hasPendingAsk 注释）。 -->
          <div data-gd-slot="composer" class="chat-input-area sticky bottom-0 left-0 right-0 z-30 pb-2" style="margin-top: auto;">
            <!-- 底部渐变遮罩：输入区上方（滚动区底部）；宽=输入区(=scroll-main 避让) -->
            <div v-if="!hasWallpaper" class="chat-bottom-fade chat-column mx-auto"></div>
            <div class="chat-column mx-auto flex flex-col items-start relative" style="z-index: 1;">

              <!-- 排队消息抽屉：比输入框窄，避开圆角，微透明毛玻璃 -->
              <Transition name="queue-drawer">
                <div v-if="queueLength > 0"
                  class="queue-drawer bg-(--gd-color-surface)/80 backdrop-blur-xl rounded-(--gd-size-dialog-rounded-radius) w-[calc(100%-48px)] margin-auto px-0.5 py-0.5 border-radius-6px mx-auto mb-2">
                  <QueuedMessages :queue="messageQueue" :paused-reason="queuePausedReason"
                    :promoting-id="queuePromotionId" :can-move-up="canMoveQueuedUp"
                    :can-move-down="canMoveQueuedDown" @edit="handleEditQueued" @remove="handleRemoveQueued"
                    @retry="handleRetryQueued" @continue="handleContinueQueue" @pause="handlePauseQueue"
                    @send-now="handleSendNow" @move="handleMoveQueued" @set-delivery="handleSetQueueDelivery" />
                </div>
              </Transition>

              <!-- 会话级全局卡：审批卡 / 询问卡（sessionId 唯一锚点，不挂回合）。
                   卡片「忽略」= 不回答并停止当前轮 → 复用停止按钮的取消路径（后端仅有
                   "用户停止"能终结一次待答；此刻输入区已隐藏，这也是唯一的停止入口） -->
              <SessionCards v-if="!streamPreview" :session-id="currentSessionId || undefined" @ignore="abortResponse" />

              <!-- 编辑模式提示条（弹窗待答时随输入区一并隐藏：圆角外形依附输入框，单独留下不成形） -->
              <div v-if="editMode && !hasPendingAsk" class="max-w-full w-full flex px-4">
                <div
                  class="max-w-full w-full flex items-center px-4 py-1.5 rounded-tl-xl rounded-tr-xl bg-(--gd-color-sidebar-bg-active) backdrop-blur-xl">
                  <span class="flex-1 text-sm mr-10 text-gray-700 dark:text-[#c5c7cc]">{{ t('chat.panel.editingMessage')
                    }}</span>
                  <GdButton size="small" @click="exitEditMode" class="cancel-edit-btn" plain>
                    {{ t('common.cancel') }}
                  </GdButton>
                </div>
              </div>

              <!-- 输入区上方状态行：运行时状态胶囊（待办 / 后台进程 / 子代理）+ 回到底部，并排居中。
                   绝对定位浮层，不占布局高度（见 .composer-status-row 样式注释）。
                   位于避让过侧边栏的 .chat-column 内 → 开侧边栏时与输入框同轴居中。
                   子代理段数据由 ChatPage 经 props 下传（含已结束项，胶囊内部只取活跃项）。 -->
              <div class="composer-status-row">
                <ComposerStatusBar v-if="!props.readonly"
                  :session-id="currentSessionId || undefined" />
                <!-- 0 宽插槽：按钮在插槽内绝对定位，插槽本身不占宽度。
                     行的居中因此只由胶囊决定 → 按钮出现/消失（到达或离开底部）不再把胶囊横移
                     （实测 18px：胶囊与图标一起跳，与"到底部时图标动了"的现象一致）。
                     四段全空（无胶囊）时按钮是行内唯一元素，由 :has() 那条规则把它自身摆到中轴上；
                     否则插槽锚点居中而按钮画在锚点右侧，会整体偏右半个身位（14px）。 -->
                <div class="scroll-btn-slot">
                  <!-- 恢复阅读位置时跟随态可能短暂变化，骨架期间卸载整个按钮，避免淡入淡出跨会话残留。 -->
                  <ScrollToBottomButton v-if="!showSkeleton" :show="showScrollToBottomBtn" @click="handleScrollToBottomClick" />
                </div>
              </div>

              <!-- 弹窗待答时 v-show 隐藏：保持挂载，草稿与编辑器内部状态不丢；
                   display:none 同时退出视觉与可访问树 -->
              <slot v-if="streamPreview" name="preview-controls" />
              <div v-else v-show="!hasPendingAsk" class="w-full flex items-center relative">

                <ChatInput ref="chatInputRef" :key="composerKey" v-model:value="inputMessage.content" v-model:quotes="inputMessage.quotes" v-model:files="inputMessage.files"
                  :session-id="effectiveSessionId" :agent-id="props.session?.agentId || ''"
                  :config="chatInputConfig" :streaming="isStreaming" :stopping="stopRequested && isStreaming" :readonly="readonly" mode="chat"
                  :config-locked="configLocked"
                  :readonly-placeholder="readonlyPlaceholder"
                  :disable-side-chat="props.disableSideChat === true"
                  :assistant-mode="props.assistantMode === true"
                  :uploader="chatAttachmentUploader" :send-pending="sendPending"
                  :sync-locked="syncInProgress"
                  :backdrop="hasWallpaper" @config-change="handleConfigChange" @send="handleSendMessage"
                  @abort="abortResponse">
                  <template #right-actions-before>
                    <!-- 上下文使用率：圆形进度条 -->
                    <button v-tooltip="contextTooltip" ref="contextRingRef" class="context-ring-btn"
                        :class="{ 'is-open': memoPanelVisible }" @click.stop="toggleMemoPanel">
                        <svg class="context-ring" width="16" height="16" viewBox="0 0 36 36">
                          <circle class="ring-bg" cx="18" cy="18" r="15" fill="none" stroke-width="3.5" />
                          <circle class="ring-fg" cx="18" cy="18" r="15" fill="none" stroke-width="3.5" :stroke="ringColor"
                            :stroke-dasharray="ringCircumference" :stroke-dashoffset="ringDashOffset" stroke-linecap="round"
                            transform="rotate(-90 18 18)" />
                        </svg>
                      </button>
                  </template>
                </ChatInput>
              </div>

              <!-- 工作目录条：输入框底部外侧（边框容器外）；只读（子代理）不渲染；弹窗待答时随输入区隐藏；
                   工作区全屏时 ChatPanel 被 Teleport 进 430px 宽的悬浮面板，这一条会占掉整行高度（路径换行），直接隐藏 -->
              <WorkingDirBar v-if="!props.readonly && effectiveSessionId && !hasPendingAsk && !inFloatingPanel"
                class="mt-1"
                :session-id="effectiveSessionId"
                :attachments="(props.session?.settings?.attachments as Record<string, string[]> | undefined)"
                @attachments-change="handleAttachmentsChange" />
            </div>
          </div>
        </div>
        <!-- 避让占位（asideReserve）：消息列让位的唯一来源——占位归占位；
             面板本体恒为浮层（chat-aside absolute），与此处无关 -->
        <div class="aside-bleed-col"
          :style="{ flexBasis: ((props.asideReserve || 0) > 0 ? ((props.asideReserve || 0) + ASIDE_GAP - 20) : 0) + 'px' }">
        </div>
      </div>
    </ScrollContainer>

    <!-- 只有确认超过 5s 上限、先展示内容时才出现；正常同步仍由骨架内的状态文案表达。 -->
    <div v-if="syncTimedOut && !showSkeleton" class="chat-sync-indicator" data-testid="sync-indicator"
      role="status" aria-live="polite">
      <ArrowSync16Regular class="w-3.5 h-3.5 animate-spin" />
      <span>{{ t('chat.panel.syncingData') }}</span>
    </div>

    <!-- 右侧 aside 槽位（工作区概览）：不随消息滚动；有占位时落在避让空位上，
         默认融入背景（视觉原语 style.css --gd-overview-panel-*）；
         无占位（临时展开）悬浮于消息上方，回退卡片底色保证可读 -->
    <Transition name="aside-fade">
      <div v-if="(props.asideWidth || 0) > 0" class="chat-aside"
        :class="{ 'chat-aside--floating': !(props.asideReserve || 0) }"
        :style="{ width: (props.asideWidth || 0) + 'px', right: asideRight + 'px' }">
        <slot name="aside" />
      </div>
    </Transition>
    <!-- 划词引用浮层：选中助手正文后在选区上方出现（Teleport 到 body，仅定位用） -->
    <SelectionQuoteButton :visible="quoteSelectionVisible" :position="quoteSelectionPosition"
      @quote="handleQuoteSelection" />
  </div>
  <!-- 记忆管理弹窗（非模态，锚定上下文使用率圆环） -->
  <GdPopover :show="memoPanelVisible" @update:show="memoPanelVisible = $event" :anchor-el="contextRingRef"
    :width="373" max-height="65vh" :pause-auto-close="memoOverlayActive">
    <template #header>
      <div class="flex items-center px-1 pb-2 pt-1">
        <span class="text-sm font-semibold text-gray-800 dark:text-gray-200">{{ t('chat.panel.memoryManagement')
          }}</span>
      </div>
    </template>
    <div class="p-3 pt-1">
      <MemoPanel v-if="currentSessionId" :session-id="currentSessionId"
        @overlay-active="memoOverlayActive = $event" @close="memoPanelVisible = false" />
    </div>
  </GdPopover>
</template>

<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted, onBeforeUnmount, onUnmounted, onUpdated, defineAsyncComponent, type VNode, type Directive } from "vue";
import { useI18n } from "vue-i18n";
import { useRouter } from "vue-router";
const { t } = useI18n()
import { apiService } from "../../services/ApiService";
import { usePopup } from "@/composables/usePopup";
import { releaseSessionImageUrls } from '@/utils/markdownImageLoader';
import { useImageViewerStore } from '@/stores/imageViewer';
import { toast, notify } from '@/components/ui/toastService';
import { useSessionStore } from "../../stores/session";
import { useSessionGroupStore } from "../../stores/sessionGroup";
import { useAuthStore } from "../../stores/auth"
import { useLayoutStore } from "@/stores/layout"
import { useCapabilitiesStore } from "@/stores/capabilities"
import { streamEventHub } from "@/services/modules/StreamEventHub"
import { writeTextToClipboard } from "@/utils/clipboard"
import { parseNewAssistantConversationCommand } from "@/utils/newAssistantConversationCommand"
import { ASSISTANT_SESSION_ID } from "@/constants"
import {
  SESSION_RESYNC_EVENT,
  clearSessionHistoryStale,
  emitSessionResyncSettled,
  invalidateSessionHistory,
  isSessionHistoryStale,
  type SessionResyncDetail,
} from "@/utils/sessionResync"
import { applyLiveChunk, prependHistoryPage } from '@/services/modules/streamProjector'
import { acquireOlderPage } from '@/services/modules/olderPageRead'
import { LOAD_OLDER_TRIGGER_PX, type ScrollMetrics } from '@/composables/useScrollAnchor'
import { catchUpIncrementally } from "@/services/modules/streamIncremental"
import { applySessionSnapshot } from "@/services/modules/sessionSnapshot"
import type { InputMessageState, Session, QueuedMessage, QueuePauseReason, ChatFileView } from '@/types/session';
import type { Agent } from '@/types/agent';
import type { Turn, TurnContent, MessageBundle } from '@/types/message';

// 导入新创建的 composables
import { useSessionChat } from '@/composables/useSessionChat'
import { useSessionEvents } from '@/composables/useSessionEvents'
import { useTextQuoteSelection } from '@/composables/useTextQuoteSelection'
import type { ChatSettingsOverride, ChatStreamParams, ChatStreamResponse } from '@/services/modules/ChatStreamService'
import {
  buildChatSessionScrollMemoryKey,
  clampScrollTop,
  loadChatSessionScrollMemory,
  saveChatSessionScrollMemory,
  shouldRetryScrollMemoryRestore,
  type ChatSessionScrollMemoryState,
} from '@/composables/chatSessionScrollMemory'
import { useMessageOperations, toPayloadFileRefs } from '@/composables/useMessageOperations'
import { useSessionSettingsSync } from '@/composables/useSessionSettingsSync'
import { useSessionTokenStats, applyContextStatsFromEvents, rebaseTokenStatsWindow } from '@/composables/useSessionTokenStats'
import { isHiddenBlock, toUserMessageView, collectReferencedKbs, hasVisibleText } from '@/utils/messageUtils'
import { getErrorMessage, getApiErrorStatus } from '@/utils/errorMessage'
import { shouldClearComposerAfterSend } from '@/utils/sendResult'
import {
  planTurnWindow,
  resolvePlaceholderHeight,
  type MountedTurnGeometry,
} from '@/utils/turnWindow'
import { appendMountQueue, takeMountChunk } from '@/utils/mountChunk'
import { perfStart, perfCount, traceSessionOpen, endSessionOpenTrace } from '@/utils/perf'
import { themeOwnsBackground } from '@/services/theme-runtime'
import { isResizeActivityActive } from '@/composables/useResizeActivity'
import { clearDisclosureForTurn } from '@/utils/disclosureState'
import {
  parseLocalSlashCommand,
  type LocalSlashCommand,
} from '@/utils/localSlashCommand'
import { parseSideChatCommand } from '@/utils/sideChatCommand'
import { deriveQuoteSpans } from '@/utils/composerQuote'
import { useSideChat } from '@/composables/useSideChat'
import type { SnipData } from './workspace/FilePreviewPanel.vue'

// 组件导入
import TurnItem from "./TurnItem.vue";
import ChatTurnList from './ChatTurnList.vue';
import { turnVirtualEnabled as preferredVirtualMode } from '@/composables/useTurnVirtualMode'
import EventCard from "./EventCard.vue";
import SelectionQuoteButton from './SelectionQuoteButton.vue';
import ComposerStatusBar from "./ComposerStatusBar.vue";
import MessageSkeleton from "./MessageSkeleton.vue";
import { ChatInput, ScrollContainer, ScrollToBottomButton } from "../ui";
import WelcomeScreen from './WelcomeScreen.vue';
import QueuedMessages from './QueuedMessages.vue';
import SessionCards from './SessionCards.vue';
import WorkingDirBar from './workspace/WorkingDirBar.vue';
const MemoPanel = defineAsyncComponent(() => import("./MemoPanel.vue"));
import { ArrowSync16Regular } from '@vicons/fluent'
import GdButton from '@/components/ui/GdButton.vue';

import GdPopover from '@/components/ui/GdPopover.vue'


// 弹出层工具
const { confirm } = usePopup();
// 队列补发：打开会话时若后端已空闲但队列非空（错过终态事件）则补一次消费
const { refreshQueue } = useSessionEvents();

// 每个 pane 配对持有 watch；引用计数由共享传输服务统一管理。
let watchedSessionId: string | null = null
function syncWatchedSession(next: string | null) {
  if (next === watchedSessionId) return
  if (watchedSessionId && apiService.unwatchSession(watchedSessionId)) {
    // 离开后不再持续收内容：标脏，下次打开先按 appliedSeq 增量补齐，失败再整页快照。
    invalidateSessionHistory(sessionStore, watchedSessionId)
  }
  watchedSessionId = next
  if (next) apiService.watchSession(next)
}
const authStore = useAuthStore()
const sessionStore = useSessionStore();
const { createSideChat } = useSideChat();
const capabilities = useCapabilitiesStore();
const { scheduleSave, flushSession } = useSessionSettingsSync();
const layoutStore = useLayoutStore();
const router = useRouter();

// 有壁纸时隐藏底部渐变遮罩（壁纸已有视觉层次，不透明遮罩会像补丁）
// 同时必须排除「主题自己接管背景」的情况：qi-dusk 等富主题用 ownsBackground 压掉壁纸变量，
// 但 layoutStore.wallpaperUrl 仍保留用户配置（切回默认主题要恢复）。只看 store 会让输入框
// 在主题画布上继续挂 backdrop-blur-xl（24px），拖拽/缩放时每帧重算模糊。
const hasWallpaper = computed(() => !!layoutStore.wallpaperUrl && !themeOwnsBackground.value);

/**
 * 当前是否渲染在悬浮面板里（工作区全屏 → ChatPage 把本组件 Teleport 进 #floating-chat）。
 * 面板默认宽仅 430px，宽屏下按整行排布的元素要据此收窄或隐藏（如工作目录条）。
 */
const inFloatingPanel = computed(() => layoutStore.workspaceFullscreen);

// 新发送消息动画追踪：只有通过 handleSendMessage 发送的消息才播放入场动画
const animateIds = ref<string[]>([]);
let expectingNewMessage = false;

/** 发送进行中（等服务端确认）：驱动 ChatInput 的按钮 loading 与防重发 */
const sendPending = ref(false);
/** 切换/回前台后的首次补拉事务：严格等它完成再揭盖，超过 5s 先展示内容但继续同步。 */
const SYNC_TIMEOUT_MS = 5_000;
const syncInProgress = ref(false);
const syncTimedOut = ref(false);
let syncRunToken = 0;

function beginSyncState(): number {
  const token = ++syncRunToken;
  syncInProgress.value = true;
  syncTimedOut.value = false;
  return token;
}

function endSyncState(token: number): void {
  if (token !== syncRunToken) return;
  syncInProgress.value = false;
  syncTimedOut.value = false;
}

function resetSyncState(): void {
  syncRunToken += 1;
  syncInProgress.value = false;
  syncTimedOut.value = false;
}

/** true = 超过上限（先展示内容，继续后台同步）；false = 本次补拉已收尾。 */
function waitForSyncOrTimeout(loading: Promise<boolean>): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(true);
    }, SYNC_TIMEOUT_MS);
    loading.then(
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(false);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(false);
      },
    );
  });
}


/** 助理「新对话」分段请求进行中：避免菜单/命令重复触发 */
const startingNewAssistantConversation = ref(false);


// 记忆管理弹窗显隐（非模态 popover，锚定上下文圆环按钮）
const memoPanelVisible = ref(false);
const contextRingRef = ref<HTMLElement | null>(null);
// 面板内子弹窗/确认框打开期间，冻结 popover 的"点击外部/Esc 关闭"
const memoOverlayActive = ref(false);

/** 上下文圆环点击：切换记忆管理弹窗；只读模式（子代理会话）仅展示占用，不允许打开编辑 */
const toggleMemoPanel = () => {
  if (props.readonly) return;
  memoPanelVisible.value = !memoPanelVisible.value;
};

// 上下文使用率：圆形进度条
const ringPercent = computed(() => {
  if (!sharedTokenStats.value) return 0;
  return Math.round(sharedTokenStats.value.percentage);
});

const ringCircumference = 2 * Math.PI * 15; // r=15

const ringDashOffset = computed(() => {
  const pct = ringPercent.value;
  return ringCircumference * (1 - pct / 100);
});

const ringColor = computed(() => {
  const pct = ringPercent.value;
  if (pct >= 80) return '#f56c6c';
  if (pct >= 60) return '#e6a23c';
  return '#67c23a';
});

const contextTooltip = computed(() => {
  if (!sharedTokenStats.value) return t('chat.panel.contextUsage');
  const pct = ringPercent.value;
  return t('chat.panel.contextUsagePercent', { pct });
});

// Props & Emits - 类型化
const props = defineProps<{
  session: Session | null;
  /** 独立回放数据。此模式无真实 sessionId，不订阅、不取历史、不创建输入框。 */
  streamPreview?: { turns: Turn[]; virtual: boolean };
  sessionId?: string;      // 外部传入的会话 ID（优先级高于 session.id）
  readonly?: boolean;      // 只读模式（子 Agent）
  /** 只读模式占位文案覆盖（Bot 会话等旁路宿主用） */
  readonlyPlaceholder?: string;
  /** 输入编辑器重建 key（Bot 会话按 sessionId+只读态切换，保证占位文案随状态更新） */
  composerKey?: string;
  hideHeader?: boolean;    // 隐藏头部（子 Agent）
  /** 子会话列表（ChatPage 维护，含已结束项）：输入区运行时胶囊的「子代理」段数据源 */
  subSessions?: Session[];
  /** 浮层面板视觉宽（px，0 = 不渲染）；恒为浮层渲染，与占位解耦 */
  asideWidth?: number;
  /** 避让占位宽（px，0 = 不占位）：消息列让位的唯一来源，与浮层面板各管各的 */
  asideReserve?: number;
  /** 自定义发送处理器（Bot 会话续聊等旁路）；缺省走 /chat/stream */
  sendHandler?: (params: ChatStreamParams) => Promise<ChatStreamResponse>;
  /** 禁用回合分支（Bot 页面避免跳转到主聊天路由） */
  disableBranch?: boolean;
  /** 禁用辅助对话命令（辅助对话面板自身：不允许再开下一层） */
  disableSideChat?: boolean;
  /** 个人助理页：启用 /new 与助理专属新对话流程 */
  assistantMode?: boolean;
}>();

const emit = defineEmits<{
  openSettings: []
  'select-agent': [agent: Agent]  // 切换智能体
  /** 滚动容器可用内容宽变化（决策 aside 显隐用），单位 px（已扣除 padding） */
  'container-resize': [contentWidth: number]
}>();

defineSlots<{
  /** 右侧 aside 槽位：渲染于滚动条左侧、不随消息滚动；宽度由 asideWidth 控制 */
  aside?: () => VNode[]
  'preview-controls'?: () => VNode[]
}>();

const turnVirtualEnabled = computed(() => props.streamPreview?.virtual ?? preferredVirtualMode.value)

// 计算属性 - 类型化
// 只读视图：配置写入统一走 sessionStore.patchSession/patchSessionSettings，
// 让输入区调整立即进入唯一数据源（而不是隐式修改父组件传入的对象）。
const currentSession = computed(() => props.session);

const userAvater = computed(() => authStore.user?.avatarUrl);
const currentSessionId = ref<string | null>(null);

// 共享的 Token 统计（环形指示器：事件锚点逆向扫描填充；REST 仅记忆弹窗按需拉取）
const currentSessionIdRef = computed(() => currentSessionId.value);
const { tokenStats: sharedTokenStats } = useSessionTokenStats(currentSessionIdRef);

/**
 * 有效的会话 ID
 * 优先使用 props.sessionId，其次使用 props.session.id
 */
const effectiveSessionId = computed(() => {
  if (props.streamPreview) return ''
  return props.sessionId || props.session?.id || '';
});

const isAssistantSession = computed(() =>
  effectiveSessionId.value === ASSISTANT_SESSION_ID ||
  currentSession.value?.sessionType === 'assistant'
);

const currentAgentName = computed(() => {
  if (isAssistantSession.value) return t('ui.sidebar.navAssistant');
  return (
    currentSession.value?.agent?.name ||
    (currentSession.value?.sessionType === 'sub_agent'
      ? currentSession.value?.title
      : undefined)
  );
});

/**
 * 会话切换时释放上一个会话的图片 blob 缓存。
 *
 * 图片生命周期绑会话：
 * 会话内的卡片挂载/卸载都不释放，只有离开这个会话才整批回收。
 * 这样打开大图查看器时，即使卡片被 diff 移除，blob 也不会失效。
 */
watch(effectiveSessionId, (next, prev) => {
  if (!prev || prev === next) return;
  // 先关预览：即将 revoke 的 blob 如果还被查看器引用，会裂成「加载失败」
  useImageViewerStore().close();
  releaseSessionImageUrls(prev);
});

/**
 * 弹窗（审批/询问卡）待答中：隐藏输入区，让卡片占据原输入区位置。
 * pending 交互期间 composer 整体隐藏但**保持挂载**（草稿/编辑器状态不丢），
 * 而非变暗/禁用——询问时输入框本就没有有效用途（自定义回复走卡片自己的输入框）。
 */
const hasPendingAsk = computed(() =>
  sessionStore.sessionPendingAskQueue(currentSessionId.value || '').length > 0
);
const isLoading = ref(true);
// 使用 useSessionChat composable
const {
  hasGeneratedTitle,
  resetTitleFlag,
  generateTitleIfNeeded
} = useSessionChat(sessionStore, apiService)

// 响应式数据
const scrollContainerRef = ref<InstanceType<typeof ScrollContainer> | null>(null);
const turnListRef = ref<InstanceType<typeof ChatTurnList> | null>(null)
const windowTargetId = ref<string | null>(null)
let viewportRevision = 0
const chatInputRef = ref<InstanceType<typeof ChatInput> | null>(null);

// ── 划词引用：助手正文选区 → 浮层「引用」→ 输入框 chip ─────────────
/** 会话根容器：选区必须落在它内部的 assistant-body 正文里 */
const conversationRef = ref<HTMLElement | null>(null);
/** 只读/待答/无会话时不提供引用入口 */
const quoteSelectionEnabled = computed(() =>
  !props.readonly && !hasPendingAsk.value && !!effectiveSessionId.value,
);
const {
  visible: quoteSelectionVisible,
  position: quoteSelectionPosition,
  text: selectedQuoteText,
  dismiss: dismissQuoteSelection,
} = useTextQuoteSelection({ containerRef: conversationRef, enabled: quoteSelectionEnabled });

/** 把选区快照插入输入框；成功后清浏览器选区并收起浮层 */
function handleQuoteSelection(): void {
  const value = selectedQuoteText.value;
  if (!value) {
    dismissQuoteSelection();
    return;
  }
  const inserted = chatInputRef.value?.insertQuote(value);
  if (inserted === false) return;
  dismissQuoteSelection();
  window.getSelection()?.removeAllRanges();
}
/** 跟随态镜像（滚动权状态机在 ScrollContainer 内，经 following-change 事件回传）。 */
const isFollowingScroll = ref(true);
/**
 * 待恢复的会话滚动位置（见下方「会话滚动记忆」）。
 * 声明必须在滚动区函数之前：handleFollowingChange 在用户滚动时要清它，
 * 而该函数会在 setup 完成前（ScrollContainer 的事件）就被调用。
 */
/** 位置重试只属于创建它的那次打开，不能被 A→B→A 中的旧回调重放。 */
let pendingScrollRestore: {
  key: string;
  state: ChatSessionScrollMemoryState;
  token: number;
  attempts: number;
} | null = null;
let scrollRestoreRetryTimer: ReturnType<typeof setTimeout> | null = null;
/** 只有实际挂载并完成首次位置恢复的会话才允许写入滚动记忆。 */
let displayedSessionId: string | null = null;
/**
 * 正在执行「会话滚动位置恢复」。
 * 恢复过程会 setFollowing，触发 following-change；该标记让 handleFollowingChange
 * 区分「恢复自己的程序化改动」与「用户真实滚动」，不靠语句先后顺序。
 */
let applyingScrollRestore = false;

// ── 右侧 aside（工作区概览）自适应 ──
// 滚动条恒定 8px（ScrollContainer ::-webkit-scrollbar + scrollbar-gutter），
// 概览 absolute 定位在滚动条左侧；aside 可见即实占空间（避让占位列恒占位）：
// 消息(≤ --gd-chat-column-width)自动在剩余区内居中。
const SCROLLBAR_W = 8;
const ASIDE_GAP = 8;
/** aside 定位：right = 滚动条宽 + 间距（位于滚动条左侧） */
const asideRight = SCROLLBAR_W + ASIDE_GAP;

let chatResizeObserver: ResizeObserver | null = null;

/** 上报滚动容器可视宽（px）——父级据此判断概览显隐 */
function measureChatContainer(): void {
  const el = scrollContainerRef.value?.getScrollElement?.() as HTMLElement | null;
  if (!el) return;
  emit('container-resize', el.clientWidth);
}

watch(scrollContainerRef, (ref) => {
  chatResizeObserver?.disconnect();
  chatResizeObserver = null;
  const el = ref?.getScrollElement?.() as HTMLElement | null;
  if (!el) return;
  chatResizeObserver = new ResizeObserver(measureChatContainer);
  chatResizeObserver.observe(el);
  measureChatContainer();
}, { flush: 'post' });

// ── 关于对话列的亚像素（决策记录） ──
/* 消息列/输入列上曾有一版 JS 吸附（把居中小数与 sticky 自然位置的小数用 transform
   拉回像素网格），已整体移除，基线：整数设计值 + 浏览器默认渲染
   （未变换元素的盒边与文字基线由绘制期像素吸附保证清晰）。
   原因：a) 模糊的主力是 CSS 整数化修复（行高/图标/边框取整），吸附只覆盖
   居中与 sticky 两类残余；b) 列上常驻 transform 在非整数 dpr（125%/150%）下
   经变换矩阵参与绘制、不做逐元素吸附，实测「调整分辨率后输入区整体发虚」。
   若将来实测出现必须对齐的场景，重引入时必须按设备网格落点
   （dx = round(布局位置 × dpr) / dpr − 布局位置，历史实现见 git 357effa1），
   不要用整 CSS px 网格（125% 下实测发虚）。 */

// ── 滚动锚定：状态机在 ScrollContainer（useScrollAnchor）内 ──
/* 旧实现在这里用「scroll 事件里 scrollTop 回退超 10px」反推用户上滚，并配一个
   provide('lockScrollAnchor') 全局开关——展开思考框时锁住自动贴底、靠用户下次贴底恢复。
   启发式与 ScrollContainer 的 ResizeObserver 无条件贴底存在竞态：内容增高的同一帧里
   用户的上滚会被掩盖，随后的贴底把人拽回底部。现已整体换成显式状态机：
   following = 用户滚动权，只有真实用户输入能改变它，布局/程序化滚动不得改变。
   TurnItem.vue / MessageThinkingSection.vue 里的 inject('lockScrollAnchor') 带 no-op
   默认值，provider 撤掉后自动降级——展开分组不再是「需要锁的例外」，
   它是布局变化，按状态机语义本就动不了 following。 */

// 消息分页加载相关状态
// turns 单位 = 有效 turn/start（turn/delete 目标排除、未闭合计入）；后端页语义
// 保证 hasMore=true 时恰好返回 N 个有效轮次，因此初始加载只需一次 fold。
const INITIAL_PAGE_SIZE = 15 // 首次加载轮次
const MESSAGES_PAGE_SIZE = 15 // 后续每次加载轮次(load-more)
const MAX_SNAPSHOT_TURNS = 100 // 与后端单页上限对齐；回前台重拉不截短已加载历史
const isLoadingMore = ref(false)
const hasMoreMessages = ref(true)

// 切换占位：立即显示并固定在最上层，内容在下方挂载、恢复位置后再揭开。
const showSkeleton = ref(false)
let skeletonMinTimer: ReturnType<typeof setTimeout> | null = null
let resolveSkeletonWait: (() => void) | null = null
let skeletonWaitPromise: Promise<void> | null = null
let skeletonShownAt = 0
const SKELETON_MIN_DISPLAY = 200
/** 首屏刚揭盖后的宽限：后台 tail/首连校准不再盖第二段骨架，避免“已加载后又闪”。 */
const FIRST_REVEAL_GRACE_MS = 1500
const revealedAtBySession = new Map<string, number>()

// 会话 ID 相同也不能复用旧调用（A→B→A）；代际与 AbortSignal 同时约束所有 await 边界。
let sessionChangeToken = 0
let panelDisposed = false
interface HistoryLoadDiagnostics {
  mode?: 'noop' | 'incremental' | 'snapshot';
  events?: number;
  applied?: number;
  iterations?: number;
  turns?: number;
  fallbackReason?: string;
  skeleton?: 'initial' | 'deferred' | 'suppressed' | 'none';
  fetchMs?: number;
  applyMs?: number;
  presentMs?: number;
  retries?: number;
}
interface HistoryLoadContext {
  sessionId: string;
  kind: 'open' | 'resync' | 'page' | 'reload';
  controller: AbortController;
  isCurrent: () => boolean;
  startedAt: number;
  source?: string;
  reason?: string;
  sameSessionRefresh?: boolean;
  diagnostics?: HistoryLoadDiagnostics;
}
let activeHistoryLoad: HistoryLoadContext | null = null
let prefetchedPage: ReturnType<typeof acquireOlderPage> | null = null
function discardPrefetch() {
  prefetchedPage?.release()
  prefetchedPage = null
}
let pendingResyncToken: number | null = null
let pendingResyncMeta: SessionResyncDetail | null = null
/** 每次消息树被补拉/快照提交替换就递增，旧呈现不得再复用或揭盖。 */
let presentationRevision = 0
let activePresentation: {
  sessionId: string
  token: number
  revision: number
  promise: Promise<void>
} | null = null

function isCurrentSessionView(sessionId: string, token: number): boolean {
  return !panelDisposed && token === sessionChangeToken &&
    currentSessionId.value === sessionId && effectiveSessionId.value === sessionId
}

function cancelHistoryLoad(keepPrefetch = false) {
  if (!keepPrefetch) discardPrefetch()
  if (activeHistoryLoad?.kind === 'page') isLoadingMore.value = false
  activeHistoryLoad?.controller.abort()
  activeHistoryLoad = null
}

function beginHistoryLoad(
  sessionId: string,
  kind: HistoryLoadContext['kind'],
  meta: { startedAt?: number; source?: string; reason?: string } = {},
): HistoryLoadContext {
  cancelHistoryLoad(kind === 'page')
  const token = sessionChangeToken
  const controller = new AbortController()
  const context: HistoryLoadContext = {
    sessionId,
    kind,
    controller,
    startedAt: meta.startedAt ?? performance.now(),
    source: meta.source,
    reason: meta.reason,
    isCurrent: () => activeHistoryLoad === context && !controller.signal.aborted &&
      isCurrentSessionView(sessionId, token),
  }
  activeHistoryLoad = context
  return context
}

function finishHistoryLoad(context: HistoryLoadContext) {
  if (activeHistoryLoad === context) activeHistoryLoad = null
}

function throwIfLoadAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException('Session load cancelled', 'AbortError')
}



// 使用 useMessageOperations composable
const {
  inputMessage,
  editMode,
  exitEditMode,
  prepareNewMessage,
  clearInputMessage,
  enterEditMode
} = useMessageOperations(sessionStore, apiService, currentSessionId)

// isStreaming 需要在滚动逻辑之前定义
const isStreaming = computed(() => {
  const sample = props.streamPreview?.turns
  if (sample) return sample[sample.length - 1]?.state?.isWorking === true
  const sessionId = currentSessionId.value;
  return sessionId ? sessionStore.sessionIsStreaming(sessionId) : false;
});

// 队列状态
const messageQueue = computed(() => {
  return currentSessionId.value ? sessionStore.getMessageQueue(currentSessionId.value) : [];
});
const queueLength = computed(() => messageQueue.value.length);
/** 队列暂停原因：停止/出错/手动后保留队列但不自动补发，横幅提示用户继续 */
const queuePausedReason = computed<QueuePauseReason | null>(() => {
  return currentSessionId.value ? sessionStore.queuePauseReason(currentSessionId.value) : null;
});
/** 已请求"立即发送"、等待当前回合结束的队列项 */
const queuePromotionId = computed<string | null>(() => {
  return currentSessionId.value ? sessionStore.queuePromotionId(currentSessionId.value) : null;
});

/**
 * 上/下移可用态：与服务端规则一致（running 前缀之后、第一个 failed 之前）。
 * 仅用于按钮禁用态；真正校验在服务端。
 */
function canMoveQueued(id: string, direction: -1 | 1): boolean {
  const queue = messageQueue.value;
  const idx = queue.findIndex(m => m.id === id);
  if (idx < 0 || queue[idx].status !== 'queued') return false;
  let lower = 0;
  while (lower < queue.length && queue[lower].status === 'running') lower++;
  const failedIdx = queue.findIndex(m => m.status === 'failed');
  const upper = failedIdx < 0 ? queue.length : failedIdx;
  const target = idx + direction;
  return (
    idx >= lower &&
    target >= lower &&
    target < upper &&
    queue[target]?.status === 'queued'
  );
}
function canMoveQueuedUp(id: string): boolean {
  return canMoveQueued(id, -1);
}
function canMoveQueuedDown(id: string): boolean {
  return canMoveQueued(id, 1);
}

// 补发开始时复用直接发送的入场动画与滚底；失败则撤销，避免下一个无关回合误触发
watch(
  () => messageQueue.value[0]?.status,
  (status) => {
    if (status === 'running') {
      expectingNewMessage = true;
    } else if (status === 'failed') {
      expectingNewMessage = false;
    }
  },
  { immediate: true },
);

// 滚动管理相关状态和方法（按钮显隐的展示态定义在 visibleTurns 之后）

/**
 * 回到底部（点击输入区上方的悬浮按钮）。
 *
 * 语义是「恢复跟随」而不是「跑一次滚动」：
 * - 只做一次滚动、靠落点事后判回跟随，流式内容继续增长时目标会过期——
 *   平滑动画追的是点击瞬间的 scrollHeight，落点可能距新底部很远，
 *   且动画中间帧会把跟随态按落点重算回 false，贴底路径不再接管。
 * - 因此先置 following=true（后续任何尺寸增长都会继续贴底），再选滚动方式。
 *
 * 滚动方式：流式中底部是移动目标，平滑动画的固定终点天然追不上，用即时跳转；
 * 非流式内容静止，保留平滑动画。
 */
function scrollToBottom() {
  const container = scrollContainerRef.value
  if (!container) return
  // 用户接管：放弃未决的会话位置恢复，避免两套机制抢位置
  cancelViewportAction()
  // 清掉残留滚动意图：刚上滚过时 awayFromBottom 仍在 1.2s 有效期内，
  // 会把按钮驱动的滚动重新判成用户上滚，跟随态被中间落点算回 false
  container.clearUserScrollIntent?.()
  container.setFollowing(true)
  if (isStreaming.value || turnVirtualEnabled.value) {
    // 远距离平滑滚动会把所有中间窗口逐个挂载；直接同步到新落点。
    container.immediateScrollToBottom()
    turnListRef.value?.syncOffset()
  } else {
    container.smoothScrollToBottom()
  }
}

/**
 * 立即滚动到底部
 */
function immediateScrollToBottom() {
  scrollContainerRef.value?.immediateScrollToBottom()
}

/**
 * 跟随态变化（滚动权事件，非几何快照）：只更新镜像状态。
 * 按钮显隐统一由 showScrollToBottomBtn computed 派生（定义在 visibleTurns 之后，
 * 避免初始化顺序依赖——watch 注册时会立即求值一次 getter，读到 TDZ 里的
 * visibleTurns 就是 ReferenceError）。
 */
function handleFollowingChange(following: boolean) {
  isFollowingScroll.value = following;
  // 用户重新拿到滚动权就放弃待恢复（别跟用户抢位置）。
  // 但会话恢复自己也会 setFollowing，那不是用户意图——用 applyingScrollRestore
  // 显式排除，不靠调用顺序（否则恢复登记会被自己这一步同步清掉，位置永远停在顶部）。
  if (!following && !showSkeleton.value && pendingScrollRestore && !applyingScrollRestore) {
    pendingScrollRestore = null;
  }
}

/**
 * 用户真实滚动（含滚动条拖拽、嵌套框到边界后的链式滚动）：
 * 放弃待恢复的位置重放。following 在恢复路径里本来就是 false，不会触发
 * following-change，因此必须靠这个独立事件清理；否则用户上滚后每次内容 resize
 * 都可能被旧记忆重放拽回去。
 */
function handleUserScroll(metrics: ScrollMetrics, movingUp: boolean) {
  if (turnVirtualEnabled.value) turnListRef.value?.markUserScroll()
  if (!showSkeleton.value && !applyingScrollRestore && (pendingScrollRestore || windowTargetId.value)) {
    cancelViewportAction()
  }
  // 只在主动上滚至顶部两屏内预取一页。真正触顶仍由 near-top 处理；预取不改列表和滚动范围。
  if (!movingUp || !canReadHistory() || metrics.viewportHeight <= 0 ||
      metrics.scrollTop <= LOAD_OLDER_TRIGGER_PX || metrics.scrollTop > 2 * metrics.viewportHeight) return
  const id = currentSessionId.value
  if (!id) return
  const state = sessionStore.getSessionState(id)
  if (prefetchedPage?.matches(state)) return
  discardPrefetch()
  if (state.loaded && state.pageCursor != null && state.turnsHasMore !== false) {
    prefetchedPage = requestOlderPage(id, state.pageCursor, true)
  }
}

function canReadHistory() {
  return !isLoading.value && !showSkeleton.value && !applyingScrollRestore && !pendingScrollRestore &&
    !activeHistoryLoad && hasMoreMessages.value && !isLoadingMore.value && !props.streamPreview
}

/**
 * 压缩卡就地换状态后的显式补底。
 *
 * 压缩卡（"压缩中" → "已压缩"/裁剪结果/失败）是同一张卡原地改 metadata，但它仍可能
 * 让内容高度变一次（如失败卡多出错误详情）。而贴底只在内容 ResizeObserver 回调里发生
 * ——帧被推迟/合并（长任务、窗口遮挡、收尾后没有新内容再撑高）时就会漏掉这一次补底，
 * 视图停在离底几十像素，且 following 仍为 true、连「回到底部」胶囊都不出现。
 *
 * 这里用会话级代数（compactionCardEpoch）在 patch 前登记布局滚动（让 patch 期间浏览器
 * clamp 产生的 scroll 事件归 layout，不被判成用户上滚），patch 后显式补一次底。
 * 非跟随态一律不动作——用户滚动权优先，不能被卡片更新抢回底部。
 */
watch(
  () => sessionStore.peekCompactionCardEpoch(currentSessionId.value),
  (epoch, prev) => {
    if (!epoch || epoch === prev) return
    if (!isFollowingScroll.value) return
    scrollContainerRef.value?.markLayoutScroll?.()
    nextTick(() => {
      if (!isFollowingScroll.value) return
      scrollContainerRef.value?.refreshBottomAnchor?.()
    })
  },
)

/** 到顶：按分页游标拉取更早一页（在途标记与游标判定留在本组件）。 */
function handleNearTop() {
  if (isLoading.value || showSkeleton.value || applyingScrollRestore || pendingScrollRestore || activeHistoryLoad) return;
  // 懒挂载：先补齐已加载但尚未挂载的回合（小批量 + 锚点补偿），避免把"占位区顶部"误判成历史到顶。
  // 只关心视口上方：有界窗口下视口下方必然有占位，那是正常状态而不是"还没补齐"。
  if (hasUnmountedTurnsAbove.value) {
    mountNextUnmountedBatch(8);
    return;
  }
  if (!hasMoreMessages.value || isLoadingMore.value || !currentSessionId.value) return;
  // 分页游标：事件页的 nextBeforeSeq（null = 无更早内容）
  const pageCursor =
    sessionStore.getSessionState(currentSessionId.value)?.pageCursor ?? null;
  if (pageCursor != null) {
    // 在途互斥由 activeHistoryLoad 负责。预取已完成时不让加载提示闪现一帧。
    loadMoreMessages(currentSessionId.value, pageCursor);
  }
}

/**
 * 处理滚动事件
 *
 * 滚动权裁决全部在状态机内完成（ScrollContainer 的 useScrollAnchor），
 * 这里只做展示层同步——按钮显隐是 computed 派生的，无需额外动作。
 */
function handleScroll() {
  // 按钮显隐由 showScrollToBottomBtn（跟随态 + 回合数派生），无需在此写入状态。
  // 保留本函数作为 @scroll 的接线点：ScrollContainer 的 emit 需要监听方。
  //
  // 拖拽分割条/缩放窗口期间：跟随态每帧贴底，会逐帧派发 scroll 事件。此时不调度
  // 下面两件「量布局」的活——占位扫描是非重置的 80ms 一次性定时器，会在拖拽中途
  // 扫描全部占位并挂载（800px 估算换成真实高度，凭空再改一次内容高度）；锚点刷新
  // 会每 16ms 读一次 [data-turn-id] 布局。收尾的 content-resize（冻结高度释放）发生在
  // 调整态退出之后，由 handleContentResizeForScrollRestore 正常补一次即可。
  if (turnVirtualEnabled.value) return
  if (isResizeActivityActive()) return
  // 几何兜底：后台/遮挡时 IntersectionObserver 可能不回调，滚动时按位置补挂占位。
  scheduleMountVisiblePlaceholders()
  // 锚点保持器：滚动后重记视口内第一个回合，作为内容高度变化的参照
  scheduleAnchorRefresh()
  // 有界窗口：滚动停止后把远离视口的已挂载回合退回占位，避免长会话无限积累 DOM
  scheduleReclaimTurnWindow()
}

/**
 * 处理滚动按钮点击
 */
function handleScrollToBottomClick() {
  scrollToBottom()
}

// ── 会话滚动记忆（切走再回来恢复阅读位置，而不是每次强制贴底） ──
// 按 session 记忆绝对 scrollTop + 贴底态；恢复要等内容就位后重试：屏外回合带
// content-visibility，首帧按 contain-intrinsic-size 估算，记忆位置可能超出当时的
// 可滚动范围（被浏览器钳到上限），内容撑高后需再落一次。

function scrollMemoryKeyFor(sessionId: string | null | undefined): string | null {
  if (!sessionId) return null;
  return buildChatSessionScrollMemoryKey(sessionId);
}

/** 离开会话前保存滚动位置与跟随态（须在容器内容被替换之前调用）。 */
function captureScrollMemoryForSession(sessionId: string | null) {
  // ID 已切换不代表消息已展示：骨架屏/未完成恢复的 0 不能覆盖原来的阅读位置。
  if (!sessionId || displayedSessionId !== sessionId || currentSessionId.value !== sessionId ||
      showSkeleton.value || applyingScrollRestore || pendingScrollRestore) return;
  const metrics = scrollContainerRef.value?.getScrollMetrics?.();
  if (!metrics || metrics.viewportHeight <= 0) return;
  const key = scrollMemoryKeyFor(sessionId);
  if (!key) return;
  // 回合锚点：有界窗口下绝对 scrollTop 会因占位高度估算而失真，恢复以回合为准。
  // 每次都现取（contentAnchor 可能是滚动前的旧采样），读不到滚动元素时不写锚点字段，
  // 恢复会回落到绝对位置（旧行为）。
  const scrollEl = scrollContainerRef.value?.getScrollElement?.() ?? null;
  const anchor = scrollEl ? captureLazyAnchor(scrollEl) : contentAnchor;
  saveChatSessionScrollMemory(key, {
    scrollTop: metrics.scrollTop,
    scrollHeight: metrics.contentHeight,
    clientHeight: metrics.viewportHeight,
    wasPinnedToBottom: isFollowingScroll.value,
    ...(anchor ? { anchorTurnId: anchor.id, anchorOffsetPx: Math.round(anchor.top) } : {}),
    updatedAt: Date.now(),
  });
}

/** 仅在本次会话的消息分支挂载后恢复；每个 await 后都重新验证代际。 */
async function applyScrollRestoreForSession(
  sessionId: string,
  token: number,
  options: { preserveMounted?: boolean } = {},
) {
  await nextTick();
  if (!isCurrentSessionView(sessionId, token)) return;
  const key = scrollMemoryKeyFor(sessionId);
  const container = scrollContainerRef.value;
  if (!key || !container) return;
  pendingScrollRestore = null;
  if (scrollRestoreRetryTimer !== null) clearTimeout(scrollRestoreRetryTimer);
  scrollRestoreRetryTimer = null;
  contentAnchor = null;
  // 上一会话的 wheel/touch 意图不能取消这一次程序化恢复。
  container.clearUserScrollIntent?.();
  traceSessionOpen(sessionId, 'scroll:restore-start');
  const state = loadChatSessionScrollMemory(key);
  applyingScrollRestore = true;
  try {
    container.setFollowing(state?.wasPinnedToBottom ?? true);
    handleFollowingChange(container.isFollowing());
    if (!state || state.wasPinnedToBottom) {
      traceSessionOpen(sessionId, state ? 'scroll:pinned-bottom' : 'scroll:no-memory-bottom');
      container.scrollToBottomProgrammatic('auto');
      return;
    }
    pendingScrollRestore = { key, state, token, attempts: 0 };
    if (legacyWindow.value && state.anchorTurnId && visibleTurns.value.some((turn) => turn.id === state.anchorTurnId)) {
      const windowIds = initialMountedIdsForScrollRestore(visibleTurns.value, state);
      if (options.preserveMounted) {
        const valid = new Set(visibleTurns.value.map((turn) => turn.id));
        mountedTurnIds.value = new Set(
          [...windowIds, ...mountedTurnIds.value].filter((id) => valid.has(id)),
        );
      } else {
        mountedTurnIds.value = new Set(windowIds);
      }
      await nextTick();
      if (!isCurrentSessionView(sessionId, token)) return;
    }
    traceSessionOpen(sessionId, 'scroll:restore-apply', { top: state.scrollTop, height: state.scrollHeight });
    applyPendingScrollRestore();
  } finally {
    // 旧恢复的 finally 不能解除新会话的恢复保护。
    if (isCurrentSessionView(sessionId, token)) applyingScrollRestore = false;
  }
}

/**
 * 按回合锚点恢复阅读位置：把该回合钉回离开时的视口偏移。
 *
 * 与绝对 scrollTop 的区别：这里只依赖目标回合自身的实测几何，上方内容无论按
 * 800px 估算还是实测高度参与布局，都不影响落点。返回 false 表示锚点元素不在
 * DOM（回合已被删除/过滤），由调用方回落到绝对位置恢复。
 */
function restoreScrollToTurnAnchor(state: ChatSessionScrollMemoryState): boolean {
  const container = scrollContainerRef.value;
  const root = container?.getScrollElement?.();
  if (!container || !root || !state.anchorTurnId) return false;
  const el = root.querySelector<HTMLElement>(
    `[data-turn-id="${CSS.escape(state.anchorTurnId)}"]`,
  );
  if (!el || el.classList.contains('turn-placeholder')) return false;
  const offset = state.anchorOffsetPx ?? 0;
  const drift = el.getBoundingClientRect().top - root.getBoundingClientRect().top - offset;
  if (Math.abs(drift) > 1) {
    container.applyScrollTop(root.scrollTop + drift);
  }
  // 元素存在不等于落点已到达（短内容会被浏览器 clamp），后续 resize 继续尝试锚点。
  return Math.abs(el.getBoundingClientRect().top - root.getBoundingClientRect().top - offset) <= 4;
}

function applyPendingScrollRestore() {
  const pending = pendingScrollRestore;
  if (!pending) return;
  if (!isCurrentSessionView(pending.key, pending.token)) {
    pendingScrollRestore = null;
    return;
  }
  const container = scrollContainerRef.value;
  const metrics = container?.getScrollMetrics?.();
  // 隐藏/折叠的 pane 等可见后的 resize，不拿零尺寸判断恢复完成。
  if (!container || !metrics || metrics.viewportHeight <= 0) return;
  pending.attempts += 1;
  // 重试仍以回合锚点为首选，不能在首帧未挂载后永久退化为不可靠的绝对高度。
  if (restoreScrollToTurnAnchor(pending.state)) {
    traceSessionOpen(pending.key, 'scroll:anchor-restored', { turnId: pending.state.anchorTurnId ?? '' });
    pendingScrollRestore = null;
    rememberContentAnchor();
    return;
  }
  container.applyScrollTop(clampScrollTop(pending.state, metrics));
  traceSessionOpen(pending.key, 'scroll:applied', {
    target: pending.state.scrollTop,
    contentHeight: metrics.contentHeight,
  });
  const after = container.getScrollMetrics?.();
  const anchorStillLoaded = pending.state.anchorTurnId &&
    visibleTurns.value.some((turn) => turn.id === pending.state.anchorTurnId);
  if (after && !anchorStillLoaded &&
      (!shouldRetryScrollMemoryRestore(pending.state, after.scrollTop) || !!pending.state.anchorTurnId)) {
    // 快照裁掉了原锚点/历史范围时，合法的 clamp 也是一次完成，不能永久卡住挂载队列。
    pendingScrollRestore = null;
    rememberContentAnchor();
  }
  if (pendingScrollRestore === pending) {
    if (pending.attempts >= 8) {
      // 折叠/快照截短后原偏移可能不可达；有界收敛，不能永久阻塞懒挂载队列。
      pendingScrollRestore = null;
      rememberContentAnchor();
    } else if (scrollRestoreRetryTimer === null) {
      scrollRestoreRetryTimer = setTimeout(() => {
        scrollRestoreRetryTimer = null;
        if (pendingScrollRestore === pending) applyPendingScrollRestore();
      }, 50);
    }
  }
}

/**
 * 内容尺寸变化时的恢复重试：内容首帧不足（屏外回合仍按 contain-intrinsic-size 估算）
 * 会把目标钳到上限之下，等撑高后补落一次；到位或用户滚动（意图优先）即放弃。
 * 贴底记忆不在此列——后续撑高由状态机的尺寸增长贴底路径继续跟随。
 */
function handleContentResizeForScrollRestore() {
  // 折叠/展开、图片加载、懒挂载等都会改变内容高度：
  // 1) 触发几何兜底，补挂新进入视口附近的占位；
  // 2) 非贴底时把视口锚点钉回原位，避免内容被顶走。
  // chat.contentResize 每次 = 一帧重排：与 turn.expand 计数相比即可量出"一次展开放大成几帧"。
  perfCount('chat.contentResize')
  // 拖拽分割条/缩放窗口期间宽度逐帧变化，每次都会走到这里；此时扫描占位（对全部占位
  // 做 getBoundingClientRect）纯属浪费——横向变宽不改变垂直可见性，而且会和上一帧的
  // 样式写入交替，插入强制同步布局。稳定后（松手 150ms）尾帧会自然补一次。
  if (turnVirtualEnabled.value) {
    // 外层刚完成贴底；非跟随时由行尺寸提交钩子处理，不能在这里提前覆盖旧阅读锚点。
    if (isFollowingScroll.value) turnListRef.value?.syncOffset()
  } else if (!isResizeActivityActive()) {
    scheduleMountVisiblePlaceholders()
    scheduleReclaimTurnWindow()
    scheduleAnchorRestore()
  }
  if (!pendingScrollRestore || isFollowingScroll.value) return;
  traceSessionOpen(currentSessionId.value, 'scroll:retry');
  applyPendingScrollRestore();
  if (!pendingScrollRestore) traceSessionOpen(currentSessionId.value, 'scroll:settled');
}

// （旧扁平 activeMessages computed 已删：回合制重构后 store 的扁平 messages 数组无人写入，
//  该 computed 恒返回 []，曾连带导致 ChatOutline 大纲与首轮标题自动生成双双失效。
//  渲染与对外暴露统一走回合列表 activeTurns / visibleTurns。）

// 直接消费后端 Turn[]（不再打平为扁平消息再按 parentId 归组）
const activeTurns = computed(() => {
  if (props.streamPreview) return props.streamPreview.turns
  const sessionId = currentSessionId.value;
  // 已缓存的树先展示、后台校准；isLoading 不再清空列表并把有效位置钳成 0。
  return sessionId ? sessionStore.getTurns(sessionId) || [] : [];
});

// 从回合中取用户锚点块（role=user 且为人类输入），渲染与操作均基于该块（二级结构：turn → block）
// 后端注入的 hidden user 消息（拦截器/图片/待办/压缩）同 role 但非用户输入，须排除
const userOfTurn = (turn: Turn | undefined): MessageBundle | null =>
  turn?.messages?.find((m) => m.role === 'user' && !isHiddenBlock(m)) ?? null;

// 最后一条 user 消息的索引，避免每轮 v-for 重复计算
const lastUserMessageIndex = computed(() => {
  const turns = visibleTurns.value;
  for (let i = turns.length - 1; i >= 0; i--) {
    if (userOfTurn(turns[i])) {
      return i;
    }
  }
  return -1;
});

// ============================================
// 回合列表：直接消费后端 Turn[]（无需按 parentId 归组）
// ============================================
const turns = computed(() => activeTurns.value);


// 过滤：保留含 user 锚点消息的回合 + 事件类消息外壳（kind='event'，无 user 锚点也能显示）
const visibleTurns = computed(() =>
  turns.value.filter((t) => userOfTurn(t) || t.kind === 'event'),
);

/**
 * 「回到底部」按钮显隐：跟随态 + 有内容，全部由状态派生。
 * 定义位置必须在 visibleTurns 之后——模板/setter 的注册期求值不会踩 TDZ。
 * 不做防抖：跟随态是由明确输入驱动的离散状态，按钮又是绝对定位浮层，
 * 显隐不改变 scrollHeight，不存在旧实现担心的「按钮增删顶跳消息」问题。
 */
const showScrollToBottomBtn = computed(() =>
  !isFollowingScroll.value && visibleTurns.value.length > 0,
);

// ============================================
// 回合懒挂载 + 有界窗口：首屏只挂载最后 N 个回合，其余用等高占位；接近视口再挂载。
//
// 为什么「挂载后永久保留」不够：长会话浏览历史后已挂载回合持续累积，窗口最大化/
// 还原这类一次全量布局的代价随之线性增长（实测 30 回合 Layout 约 173ms，9 回合约 46ms）。
// 因此超出视口滞回区的回合会重新卸载为占位（reclaimTurnWindow），已挂载数量有上限。
//
// 高度来源：卸载前实测每个回合的「步进高度」（含上下外边距），写入占位，保证卸载
// 本身不改变列表总高度；没有实测值的新回合才回落到 800px 估算。
// 关闭：localStorage['gd:lazy-turns']='0' 后刷新（关闭后不卸载，行为与旧版一致）。
// ============================================
const LAZY_TURNS_INITIAL = 8
const LAZY_TURN_ESTIMATE_PX = 800
const LAZY_TURN_ESTIMATE_EVENT_PX = 160
const LAZY_TURNS_KEY = 'gd:lazy-turns'

/** 卸载滞回边界：必须明显大于挂载边界（Observer 的 800px），否则同一位置反复挂载/卸载 */
const TURN_WINDOW_KEEP_MARGIN_PX = 2400
/**
 * 已挂载回合上限：保护区（视口内 + 尾部流式）可能超过该值。
 * A/B 与集成验证可用 `localStorage['gd:turn-window-max']='6'` 覆盖（与 gd:lazy-turns 同一套约定）。
 */
const TURN_WINDOW_MAX_MOUNTED = (() => {
  try {
    const raw = Number(localStorage.getItem('gd:turn-window-max'))
    return Number.isInteger(raw) && raw > 0 ? raw : 24
  } catch {
    return 24
  }
})()
/** 滚动停止后延迟规划一次卸载，避免滚动中反复量布局 */
const TURN_WINDOW_IDLE_MS = 300

// ── 分批挂载（加载更多的峰值治理）──
// 一次 IO/几何扫描可能同时命中多个占位；整批提交会在一个 patch 里同步挂完
// （实测 2 个回合 = 52ms 长任务，到顶兜底 8 个更差）。改为每轮最多 2 个、
// 用 setTimeout(0) 立即让出，下一轮继续；锚点补偿仍走现有 nextTick 恢复。
// 关闭：localStorage['gd:mount-batch']='0' 后刷新（退化为整批提交）。
const MOUNT_BATCH_KEY = 'gd:mount-batch'
const MOUNT_BATCH_MAX = 2
/** 会话恢复未落定时最多延后多少轮，避免异常卡死的 applyingScrollRestore 造成死循环 */
const MOUNT_DEFER_MAX = 30
const mountBatchEnabled = (() => {
  try {
    return localStorage.getItem(MOUNT_BATCH_KEY) !== '0'
  } catch {
    return true
  }
})()

const lazyTurnsEnabled = (() => {
  try {
    return localStorage.getItem(LAZY_TURNS_KEY) !== '0'
  } catch {
    return true
  }
})()
const legacyWindow = computed(() => lazyTurnsEnabled && !turnVirtualEnabled.value)
const mountedTurnIds = ref<Set<string>>(new Set())
let prevVisibleTurnIds: string[] = []

/** 已实测的回合步进高度（含外边距）；卸载后作为占位高度 */
const turnHeightCache = new Map<string, number>()
function cacheTurnHeight(id: string, height: number) {
  if (id && Number.isFinite(height) && height > 0) turnHeightCache.set(id, height)
}

/** 一次定位事务只保留当前目标。先同步实际 scrollTop，再交还自动选窗。 */
function releaseWindowTarget() {
  turnListRef.value?.syncOffset()
  windowTargetId.value = null
}

function cancelViewportAction() {
  viewportRevision++
  windowTargetId.value = null
  pendingScrollRestore = null
  contentAnchor = null
}

/** 当前窗口下的锚点修正，只计入阅读行上方的变化，不依赖总高度。 */
function alignWindowAnchor(anchor: LazyScrollAnchor) {
  const container = scrollContainerRef.value
  const root = container?.getScrollElement()
  if (!root || !container || !root.clientHeight) return false
  const el = root.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(anchor.id)}"]`)
  if (!el) return false
  const drift = el.getBoundingClientRect().top - root.getBoundingClientRect().top - anchor.top
  if (Math.abs(drift) > 0.5) container.applyScrollTop(root.scrollTop + drift)
  return true
}

const isTurnMounted = (turn: Turn): boolean =>
  !legacyWindow.value || mountedTurnIds.value.has(turn.id)

const estimatedTurnHeight = (turn: Turn): number =>
  resolvePlaceholderHeight(
    turnHeightCache.get(turn.id),
    turn.kind === 'event' ? LAZY_TURN_ESTIMATE_EVENT_PX : LAZY_TURN_ESTIMATE_PX,
  )

/** 首个已挂载回合的下标（-1 = 全部未挂载） */
const firstMountedTurnIndex = computed(() =>
  visibleTurns.value.findIndex((t) => mountedTurnIds.value.has(t.id)),
)

/**
 * 视口上方是否还有未挂载回合。
 *
 * 到顶分页只在「上方确实是占位」时才先补挂：旧实现用全局 hasUnmountedTurns 判定，
 * 有界窗口下视口下方必然存在占位，会导致每次到顶都去补挂下方回合、永远拉不到更早历史。
 */
const hasUnmountedTurnsAbove = computed(() => {
  if (!legacyWindow.value) return false
  const list = visibleTurns.value
  if (list.length === 0) return false
  const first = firstMountedTurnIndex.value
  if (first < 0) return true
  return first > 0
})

/**
 * 初始化挂载窗口：贴底→尾部窗口；非贴底记忆→记忆位置附近的窗口。
 * 同会话补拉刷新保留已有挂载回合与实测高度，只清掉已不存在的 id，避免把
 * 已显示内容拆回占位再逐批挂载。
 */
function resetLazyMountForOpen(options: { preserveExisting?: boolean } = {}) {
  const list = visibleTurns.value
  const ids = list.map((t) => t.id)
  const validIds = new Set(ids)
  clearMountQueue()
  const sessionId = currentSessionId.value
  const key = sessionId ? scrollMemoryKeyFor(sessionId) : null
  const memory = key ? loadChatSessionScrollMemory(key) : null
  if (turnVirtualEnabled.value) {
    if (!options.preserveExisting) turnHeightCache.clear()
    else for (const id of turnHeightCache.keys()) if (!validIds.has(id)) turnHeightCache.delete(id)
    windowTargetId.value = memory && !memory.wasPinnedToBottom
      ? memory.anchorTurnId ?? null : ids[ids.length - 1] ?? null
    return
  }
  if (!legacyWindow.value) {
    mountedTurnIds.value = new Set(ids)
    prevVisibleTurnIds = ids
    return
  }
  const windowIds =
    memory && memory.wasPinnedToBottom === false
      ? initialMountedIdsForScrollRestore(list, memory)
      : list.slice(Math.max(0, list.length - LAZY_TURNS_INITIAL)).map((t) => t.id)
  if (options.preserveExisting) {
    for (const id of [...turnHeightCache.keys()]) {
      if (!validIds.has(id)) turnHeightCache.delete(id)
    }
    const kept = [...mountedTurnIds.value].filter((id) => validIds.has(id))
    mountedTurnIds.value = new Set([...kept, ...windowIds])
    prevVisibleTurnIds = ids
    return
  }
  // 高度缓存按回合 id 命中，跨会话无意义；同时避免长会话切换后无限增长
  turnHeightCache.clear()
  mountedTurnIds.value = new Set(windowIds)
  prevVisibleTurnIds = ids
}

/**
 * 非贴底恢复时的初始挂载窗口。
 *
 * 记忆里只有绝对 scrollTop，没有回合索引；用「已挂载回合的平均步进高度」把 scrollTop
 * 折算成大致下标，再取该位置前后一段。折算不精确没关系：几何兜底（mountVisiblePlaceholders）
 * 会在首帧后按真实位置补挂，内容锚点保持器负责抵消高度差。
 */
function initialMountedIdsForScrollRestore(
  list: Turn[],
  memory: ChatSessionScrollMemoryState,
): string[] {
  const half = Math.ceil(LAZY_TURNS_INITIAL / 2)
  // 优先按回合锚点定位（与高度估算无关）；没有锚点的旧记忆才用平均高度折算
  let anchorIndex = -1
  if (memory.anchorTurnId) {
    anchorIndex = list.findIndex((t) => t.id === memory.anchorTurnId)
  }
  if (anchorIndex < 0) {
    const estimate = LAZY_TURN_ESTIMATE_PX
    anchorIndex = Math.min(
      Math.max(0, Math.floor(memory.scrollTop / estimate)),
      Math.max(0, list.length - 1),
    )
  }
  const start = Math.max(0, anchorIndex - half)
  const end = Math.min(list.length, anchorIndex + half + 1)
  const ids = list.slice(start, end).map((t) => t.id)
  // 尾部必须始终有挂载窗口：贴底是常态，且流式输出只发生在尾部
  const tail = list.slice(Math.max(0, list.length - LAZY_TURNS_INITIAL)).map((t) => t.id)
  return Array.from(new Set([...ids, ...tail]))
}

/**
 * 只挂载目标回合及其前后若干回合（大纲/引用跳转用）。
 *
 * 旧实现为「找一个目标先全量挂载」（mountAllLoadedTurns）。在有界窗口下，那等于把
 * 刚刚省下的 DOM 一次性重建，正是窗口最大化/还原峰值要避免的形态，故整条路径已删除：
 * 这里按目标位置开窗——目标回合本身 + 前后各 LAZY_TURNS_INITIAL 个，足够承载
 * 跳转落点与相邻上下文。
 */
async function mountTurnsAround(turnId: string) {
  if (!legacyWindow.value) return
  const list = visibleTurns.value
  const index = list.findIndex((t) => t.id === turnId)
  if (index < 0) return
  if (mountedTurnIds.value.has(turnId)) return
  const start = Math.max(0, index - LAZY_TURNS_INITIAL)
  const end = Math.min(list.length, index + LAZY_TURNS_INITIAL + 1)
  // 跳转是用户主动导航：必须同步挂到目标，不能排进分批队列（否则落点会先看到占位）。
  commitMount(list.slice(start, end).map((t) => t.id))
  await nextTick()
}

/**
 * 到顶兜底：只挂载紧邻当前窗口的一小批（而不是一次性 20+ 个），
 * 每批用锚点补偿，避免"内容突然被顶出去"。
 *
 * 有界窗口下必须只补「当前已挂载区间上方」的回合：下方那些占位属于正常窗口外内容，
 * 补挂它们只会白增 DOM，而且会让到顶分页永远等不到补齐。
 */
function mountNextUnmountedBatch(count = 8) {
  const list = visibleTurns.value
  const first = firstMountedTurnIndex.value
  const upperBound = first < 0 ? list.length : first
  const unmountedAbove = list
    .slice(0, upperBound)
    .filter((t) => !mountedTurnIds.value.has(t.id))
  if (unmountedAbove.length === 0) return
  mountPlaceholders(unmountedAbove.slice(-count).map((t) => t.id))
}

// 新回合（流式追加）自动挂载；删除的回合清理；同一会话内不重置已挂载集合。
// 尾部流式回合同步挂载；前插的历史行只在接近视口时才由占位观察器/几何兜底挂载。
watch(() => legacyWindow.value ? visibleTurns.value.map(t => t.id) : null, (ids) => {
  if (!ids) return
  const prev = new Set(prevVisibleTurnIds)
  const current = new Set(mountedTurnIds.value)
  const visible = new Set(ids)
  const immediate = ids.slice(-LAZY_TURNS_INITIAL).filter(id => !prev.has(id) && !current.has(id))
  const hasNewRows = ids.length > prevVisibleTurnIds.length
  prevVisibleTurnIds = ids
  const next = new Set(current)
  let changed = false
  for (const id of next) {
    if (!visible.has(id)) {
      next.delete(id)
      changed = true
    }
  }
  for (const id of immediate) {
    next.add(id)
    changed = true
  }
  if (changed) mountedTurnIds.value = next
  if (hasNewRows) void nextTick(scheduleMountVisiblePlaceholders)
})

// 占位观察：进入视口上下各 800px 即挂载。卸载由 reclaimTurnWindow 统一规划
// （滞回边界 2400px 明显大于这里的 800px，不会在同一位置反复挂载/卸载）。
let turnObserver: IntersectionObserver | null = null
const lazyPlaceholderEls = new Map<string, HTMLElement>()

/**
 * AX 降噪：把「远离视口」的回合从无障碍树里摘掉（只影响 AT，不影响布局/滚动）。
 *
 * 背景（2026-11-28 实测，同会话 142 个分组、5,229 个已挂载节点，强制 AX 开启）：
 * 展开分组会让它下方的每个节点整体位移一次，Chromium 对每个位移各发一条原生
 * 无障碍事件；事件数 ≈ 展开位置的「下方已挂载节点数」（4,615→5,015；
 * 2,359→2,420；118→151）。这就是「越旧的分组越卡、最新分组不卡」的根因。
 * 把视口外回合设为 aria-hidden（保留上下各 1.5 屏给读屏器）后，同一操作实测：
 * FireWinAccessibilityEvent 5,679→1,465、NotifyWinEvent 4,221→273（15×），
 * 而布局、滚动与视觉完全不变。
 *
 * 约束：
 * - 不设 inert：键盘、滚动、选中、复制都不受影响，只把子树移出 AX 树。
 * - 焦点在回合内时不禁用（aria-hidden 覆盖焦点元素会触发浏览器告警并破坏朗读）。
 * - 滚入 1.5 屏范围立即摘掉 aria-hidden，读屏器仍可逐屏阅读。
 */
const AX_ARIA_HIDDEN_ROOT_MARGIN = '150% 0px 150% 0px'
const ariaHiddenTurnIds = ref<Set<string>>(new Set())
let ariaObservedTurnEls = new WeakSet<Element>()
let ariaObserver: IntersectionObserver | null = null
let ariaObserverRoot: HTMLElement | null = null

function setTurnAriaHidden(id: string, hidden: boolean) {
  if (hidden) {
    if (ariaHiddenTurnIds.value.has(id)) return
    ariaHiddenTurnIds.value.add(id)
    return
  }
  if (!ariaHiddenTurnIds.value.has(id)) return
  ariaHiddenTurnIds.value.delete(id)
}

/** 焦点进入被隐藏的回合时立即复明（观察器回调与焦点变化可能乱序，这里兜底）。 */
function handleAriaFocusIn(event: FocusEvent) {
  const target = event.target as HTMLElement | null
  const turnEl = target?.closest?.('.turn-wrapper[data-turn-id]') as HTMLElement | null
  const id = turnEl?.dataset.turnId
  if (id) setTurnAriaHidden(id, false)
}

function ensureAriaObserver(): IntersectionObserver | null {
  if (ariaObserver) return ariaObserver
  if (typeof IntersectionObserver === 'undefined') return null
  const root = scrollContainerRef.value?.getScrollElement?.() ?? null
  if (!root) return null
  ariaObserverRoot = root
  ariaObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const el = entry.target as HTMLElement
      const id = el.dataset.turnId
      if (!id) continue
      if (entry.isIntersecting) {
        setTurnAriaHidden(id, false)
        continue
      }
      if (el.contains(document.activeElement)) continue
      setTurnAriaHidden(id, true)
    }
  }, {
    root,
    rootMargin: AX_ARIA_HIDDEN_ROOT_MARGIN,
    threshold: 0,
  })
  root.addEventListener('focusin', handleAriaFocusIn)
  return ariaObserver
}

/** 把当前已挂载的 .turn-wrapper 纳入观察（新挂载/会话切换后调用，幂等）。 */
function observeAriaTurns() {
  if (turnVirtualEnabled.value) return
  // 滚动容器重建（会话切换/重挂）后旧的 root 已脱离文档，观察器会静默失效：重建一次。
  if (ariaObserver && ariaObserverRoot && !ariaObserverRoot.isConnected) {
    ariaObserver.disconnect()
    ariaObserverRoot.removeEventListener('focusin', handleAriaFocusIn)
    ariaObserver = null
    ariaObserverRoot = null
  }
  const observer = ensureAriaObserver()
  if (!observer || !ariaObserverRoot) return
  for (const el of ariaObserverRoot.querySelectorAll<HTMLElement>('.turn-wrapper[data-turn-id]')) {
    if (ariaObservedTurnEls.has(el)) continue
    ariaObservedTurnEls.add(el)
    observer.observe(el)
  }
}

/** 模板用：显式返回 undefined 以便属性整体消失，而不是留下 aria-hidden="false"。 */
function isTurnAriaHidden(id: string): 'true' | undefined {
  return ariaHiddenTurnIds.value.has(id) ? 'true' : undefined
}

interface LazyScrollAnchor {
  id: string
  /** 相对滚动视口顶部的屏幕位置 */
  top: number
}

/** 取视口内第一个回合/占位作为锚点（按 DOM 顺序）。 */
function captureLazyAnchor(root: HTMLElement): LazyScrollAnchor | null {
  const rootRect = root.getBoundingClientRect()
  for (const el of root.querySelectorAll<HTMLElement>('[data-turn-id]')) {
    const rect = el.getBoundingClientRect()
    if (rect.bottom <= rootRect.top) continue
    if (rect.top >= rootRect.bottom) break
    const id = el.dataset.turnId
    if (!id) continue
    return { id, top: rect.top - rootRect.top }
  }
  return null
}

// ── 内容锚点保持器：折叠/展开、图片加载、占位挂载等高度变化时，保持视口内
//    第一个回合/占位的位置不变（非贴底时）。与懒挂载的挂载补偿共用同一套。 ──
interface ContentAnchor extends LazyScrollAnchor {
  /** 记录锚点时的 scrollTop，用于区分用户滚动 */
  scrollTop: number
}

let contentAnchor: ContentAnchor | null = null
let anchorRestoreScheduled = false
let anchorRefreshTimer: ReturnType<typeof setTimeout> | null = null

/** 记录当前视口内第一个回合/占位的屏幕位置。 */
function rememberContentAnchor() {
  if (turnVirtualEnabled.value || showSkeleton.value || (displayedSessionId !== currentSessionId.value && !applyingScrollRestore)) {
    contentAnchor = null
    return
  }
  const root = scrollContainerRef.value?.getScrollElement?.()
  if (!root) {
    contentAnchor = null
    return
  }
  const anchor = captureLazyAnchor(root)
  contentAnchor = anchor ? { ...anchor, scrollTop: root.scrollTop } : null
}

/** 滚动后短延迟刷新锚点（合并高频 scroll，避免每帧读布局）。 */
function scheduleAnchorRefresh() {
  if (anchorRefreshTimer !== null) return
  anchorRefreshTimer = setTimeout(() => {
    anchorRefreshTimer = null
    rememberContentAnchor()
  }, 16)
}

/** 内容高度变化后，在 nextTick 把锚点钉回原位（非贴底时）。 */
function scheduleAnchorRestore() {
  if (anchorRestoreScheduled) return
  if (!contentAnchor || isFollowingScroll.value || pendingScrollRestore || applyingScrollRestore) return
  anchorRestoreScheduled = true
  nextTick(() => {
    anchorRestoreScheduled = false
    restoreContentAnchor()
  })
}

function restoreContentAnchor() {
  const anchor = contentAnchor
  if (!anchor || isFollowingScroll.value || pendingScrollRestore || applyingScrollRestore || showSkeleton.value) return
  const root = scrollContainerRef.value?.getScrollElement?.()
  if (!root) return
  // 用户已经滚动：旧锚点失效，按新位置重记，不与用户抢滚动权
  if (Math.abs(root.scrollTop - anchor.scrollTop) > 1) {
    rememberContentAnchor()
    return
  }
  const anchorEl = root.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(anchor.id)}"]`)
  if (!anchorEl) {
    contentAnchor = null
    return
  }
  const rootTop = root.getBoundingClientRect().top
  const currentTop = anchorEl.getBoundingClientRect().top - rootTop
  const delta = currentTop - anchor.top
  if (Math.abs(delta) < 1) return
  scrollContainerRef.value?.applyScrollTop(root.scrollTop + delta)
  // 回读校正后的位置；若被浏览器钳制（如顶到 0），以实际位置为准
  const afterTop = anchorEl.getBoundingClientRect().top - root.getBoundingClientRect().top
  contentAnchor = {
    id: anchor.id,
    top: Math.abs(afterTop - anchor.top) > 1 ? afterTop : anchor.top,
    scrollTop: root.scrollTop,
  }
}

// ── 分批挂载队列 ──
// 提交一轮：把本批 id 写进 mountedTurnIds（一次 patch），并在挂载前记锚点、
// 挂载后按 nextTick 恢复。队列只决定「这一轮挂哪些」，见 drainMountQueue。
let mountQueue: string[] = []
let mountDrainTimer: ReturnType<typeof setTimeout> | null = null
let mountDrainToken = 0
let mountDeferCount = 0

/** 会话切换 / 组件卸载时丢弃未提交的批次（递增 token 让在途回调失效）。 */
function clearMountQueue() {
  mountQueue = []
  mountDeferCount = 0
  if (mountDrainTimer !== null) {
    clearTimeout(mountDrainTimer)
    mountDrainTimer = null
  }
  mountDrainToken += 1
}

/**
 * 排下一轮（宏任务让出）：期间浏览器可以绘制/处理输入，滚动不会被连续挂载堵住。
 * token 保证 clearMountQueue 之后在途的回调失效。
 */
function scheduleMountDrain() {
  if (mountDrainTimer !== null) return
  const token = mountDrainToken
  mountDrainTimer = setTimeout(() => {
    mountDrainTimer = null
    if (token !== mountDrainToken) return
    drainMountQueue()
  }, 0)
}

function drainMountQueue() {
  if (mountQueue.length === 0) return
  // 会话恢复未落定：非骨架期延后（避免改变可滚动范围）；骨架期允许在遮罩下
  // 先把可见窗口挂完，揭开前不再留在队列里逐批冒出。
  if (!showSkeleton.value && (pendingScrollRestore || applyingScrollRestore)) {
    if (mountDeferCount >= MOUNT_DEFER_MAX) {
      mountQueue = []
      mountDeferCount = 0
      return
    }
    mountDeferCount += 1
    scheduleMountDrain()
    return
  }
  mountDeferCount = 0
  if (showSkeleton.value) {
    const all = mountQueue
    mountQueue = []
    commitMount(all)
    return
  }
  const { chunk, rest } = takeMountChunk(mountQueue, mountedTurnIds.value, MOUNT_BATCH_MAX)
  mountQueue = rest
  if (chunk.length) commitMount(chunk)
  if (mountQueue.length) scheduleMountDrain()
}

/** 入队（保序去重、跳过已挂载）；关闭分批时退化为整批同步提交。 */
function enqueueMounts(ids: string[]) {
  if (!ids.length || !legacyWindow.value) return
  if (!mountBatchEnabled) {
    commitMount(ids)
    return
  }
  const next = appendMountQueue(mountQueue, ids, mountedTurnIds.value)
  if (next.length === mountQueue.length) return
  mountQueue = next
  scheduleMountDrain()
}

/**
 * 统一挂载入口：Observer 与滚动几何兜底共用。
 * 分批开启时先入队，每轮最多 MOUNT_BATCH_MAX 个（见 drainMountQueue）；
 * 关闭时等价于原来的整批提交。
 */
function mountPlaceholders(ids: string[]) {
  enqueueMounts(ids)
}

/**
 * 提交一批挂载：挂载前记录视口锚点，挂载后由内容锚点保持器把同一锚点钉回原位。
 */
function commitMount(ids: string[]) {
  const next = new Set(mountedTurnIds.value)
  let changed = false
  for (const id of ids) {
    if (!next.has(id)) {
      next.add(id)
      changed = true
    }
  }
  if (!changed) return

  if (!isFollowingScroll.value && !pendingScrollRestore) rememberContentAnchor()
  mountedTurnIds.value = next
  scheduleAnchorRestore()
}

/**
 * 几何兜底：不依赖 IntersectionObserver（后台/被遮挡时可能不回调），
 * 滚动或列表刚挂载时直接按占位与滚动视口的相对位置挂载。80ms 合并一次。
 */
let visibleCheckTimer: ReturnType<typeof setTimeout> | null = null
function scheduleMountVisiblePlaceholders() {
  if (!legacyWindow.value || lazyPlaceholderEls.size === 0) return
  if (visibleCheckTimer !== null) return
  visibleCheckTimer = setTimeout(() => {
    visibleCheckTimer = null
    mountVisiblePlaceholders()
  }, 80)
}

function mountVisiblePlaceholders() {
  if (!legacyWindow.value || lazyPlaceholderEls.size === 0) return
  const root = scrollContainerRef.value?.getScrollElement?.()
  if (!root) return
  const rootRect = root.getBoundingClientRect()
  const margin = 800
  const ids: string[] = []
  for (const [id, el] of lazyPlaceholderEls) {
    if (mountedTurnIds.value.has(id)) continue
    const rect = el.getBoundingClientRect()
    if (rect.bottom < rootRect.top - margin || rect.top > rootRect.bottom + margin) continue
    ids.push(id)
  }
  mountPlaceholders(ids)
}

// ── 有界窗口：卸载视口外的已挂载回合 ──────────────────────────────
/** 规划并执行一次卸载；返回是否真的卸载了内容。 */
function reclaimTurnWindow(): boolean {
  if (!legacyWindow.value) return false
  // 调整态期间不做卸载：此刻宽度逐帧变化，量到的高度没有复用价值，
  // 且卸载会与冻结高度/cv 叠加成额外的高度变化。
  if (isResizeActivityActive()) return false
  // 滚动恢复未落定前不卸载：目标位置还没到，卸载会改变可滚动范围。
  if (pendingScrollRestore || applyingScrollRestore) return false
  if (showSkeleton.value) return false
  // 分批挂载未排空时不卸载：避免「刚挂上又立刻退回占位」的双向抖动。
  if (mountQueue.length > 0) return false

  const root = scrollContainerRef.value?.getScrollElement?.()
  if (!root) return false
  const elements = Array.from(
    root.querySelectorAll<HTMLElement>('.turn-wrapper[data-turn-id]'),
  )
  if (elements.length <= TURN_WINDOW_MAX_MOUNTED) return false

  const rootRect = root.getBoundingClientRect()
  // 一次 rect 读取同时服务两件事：刷新卸载后的占位高度缓存、构造规划几何。
  // 只取内容高度（不含外边距）：占位在 CSS 里采用与 `.turn-wrapper` 相同的外边距，
  // 相邻元素之间的外边距折叠行为与真实回合一致，因此不需要把外边距折算进高度；
  // 若折算进去，占位与下一个真实回合相接处会重复计入一次间距。
  const entries: MountedTurnGeometry[] = elements.map((el) => {
    const rect = el.getBoundingClientRect()
    const id = el.dataset.turnId ?? ''
    if (id && Number.isFinite(rect.height) && rect.height > 0) {
      turnHeightCache.set(id, Math.round(rect.height))
    }
    return {
      id,
      top: rect.top - rootRect.top,
      bottom: rect.bottom - rootRect.top,
      height: rect.height,
    }
  })

  const plan = planTurnWindow(entries, {
    viewportHeight: rootRect.height,
    keepMarginPx: TURN_WINDOW_KEEP_MARGIN_PX,
    maxMounted: TURN_WINDOW_MAX_MOUNTED,
    protectedIds: protectedTurnIds(),
  })
  if (plan.unmount.length === 0) return false

  // 卸载会替换成同高占位；非贴底时先记锚点，patch 后把锚点钉回原位
  if (!isFollowingScroll.value) rememberContentAnchor()
  const next = new Set(mountedTurnIds.value)
  for (const entry of plan.unmount) next.delete(entry.id)
  mountedTurnIds.value = next
  perfCount('chat.turnReclaim', plan.unmount.length)
  scheduleAnchorRestore()
  return true
}

/**
 * 永不卸载的回合：尾部窗口（流式输出所在处、新消息动画）+ 视口内可见回合。
 *
 * 尾部固定保留 LAZY_TURNS_INITIAL 个：贴底是常态，尾部卸载会让新内容
 * 在占位区里长高，跟随态贴底与输入区避让都会失真。
 */
function protectedTurnIds(): Set<string> {
  const list = visibleTurns.value
  const ids = new Set<string>()
  const tailStart = Math.max(0, list.length - LAZY_TURNS_INITIAL)
  for (let i = tailStart; i < list.length; i += 1) ids.add(list[i].id)
  return ids
}

let turnWindowIdleTimer: ReturnType<typeof setTimeout> | null = null
/** 滚动停止后延迟规划卸载，避免滚动过程中反复量布局。 */
function scheduleReclaimTurnWindow() {
  if (!legacyWindow.value) return
  if (turnWindowIdleTimer !== null) clearTimeout(turnWindowIdleTimer)
  turnWindowIdleTimer = setTimeout(() => {
    turnWindowIdleTimer = null
    reclaimTurnWindow()
  }, TURN_WINDOW_IDLE_MS)
}

function ensureTurnObserver(): IntersectionObserver | null {
  if (!legacyWindow.value) return null
  if (turnObserver) return turnObserver
  if (typeof IntersectionObserver === 'undefined') return null
  const root = scrollContainerRef.value?.getScrollElement?.() ?? null
  if (!root) return null
  turnObserver = new IntersectionObserver((entries) => {
    const ids: string[] = []
    for (const entry of entries) {
      const id = (entry.target as HTMLElement).dataset.turnId
      if (!id || mountedTurnIds.value.has(id)) {
        turnObserver?.unobserve(entry.target)
        continue
      }
      // 新页绝大多数行首报都不相交，必须等它们真正进入预渲染范围再取消观察。
      if (!entry.isIntersecting || lazyPlaceholderEls.get(id) !== entry.target) continue
      ids.push(id)
      turnObserver?.unobserve(entry.target)
    }
    mountPlaceholders(ids)
  }, {
    root,
    rootMargin: '800px 0px',
    threshold: 0,
  })
  return turnObserver
}

const vLazyTurn: Directive<HTMLElement, string> = {
  mounted(el, binding) {
    el.dataset.turnId = binding.value
    lazyPlaceholderEls.set(binding.value, el)
    const observer = ensureTurnObserver()
    if (observer) {
      observer.observe(el)
    } else {
      // 无 IntersectionObserver / 根节点未就绪：退化为立即挂载，避免内容永久空白
      mountedTurnIds.value = new Set([...mountedTurnIds.value, binding.value])
    }
  },
  unmounted(el, binding) {
    turnObserver?.unobserve(el)
    lazyPlaceholderEls.delete(binding.value)
  },
}

/** 标题栏 A/B 切换：不重开会话，不替换滚动容器、编辑器或相交的 keyed 行。
 * 在 Vue patch 前记录此面板自己的位置；切换回来时只恢复屏内/保护行和尾窗。 */
watch(turnVirtualEnabled, async (enabled) => {
  const root = scrollContainerRef.value?.getScrollElement?.()
  const pinned = isFollowingScroll.value
  const anchor = root && !pinned && root.clientHeight > 0 ? captureLazyAnchor(root) : null
  const token = ++viewportRevision
  const list = visibleTurns.value
  const keep = new Set<string>()
  if (root) {
    for (const row of root.querySelectorAll<HTMLElement>('.turn-wrapper[data-turn-id], .event-turn[data-turn-id]')) {
      const id = row.dataset.turnId!
      cacheTurnHeight(id, row.getBoundingClientRect().height)
      keep.add(id)
    }
  }
  clearMountQueue()
  if (anchorRefreshTimer !== null) clearTimeout(anchorRefreshTimer)
  if (visibleCheckTimer !== null) clearTimeout(visibleCheckTimer)
  if (turnWindowIdleTimer !== null) clearTimeout(turnWindowIdleTimer)
  anchorRefreshTimer = visibleCheckTimer = turnWindowIdleTimer = null
  contentAnchor = null
  turnObserver?.disconnect()
  turnObserver = null
  ariaObserver?.disconnect()
  ariaObserverRoot?.removeEventListener('focusin', handleAriaFocusIn)
  ariaObserver = null
  ariaObserverRoot = null
  ariaObservedTurnEls = new WeakSet()
  ariaHiddenTurnIds.value.clear()
  if (enabled) {
    prevVisibleTurnIds = []
    mountedTurnIds.value = new Set()
    windowTargetId.value = pinned ? list[list.length - 1]?.id ?? null : anchor?.id ?? null
  } else {
    windowTargetId.value = null
    prevVisibleTurnIds = list.map(turn => turn.id)
    for (const turn of list.slice(-LAZY_TURNS_INITIAL)) keep.add(turn.id)
    if (anchor) keep.add(anchor.id)
    mountedTurnIds.value = keep
  }
  await nextTick()
  if (token !== viewportRevision || panelDisposed) return
  if (!showSkeleton.value && !pendingScrollRestore) {
    if (pinned && isFollowingScroll.value) scrollContainerRef.value?.refreshBottomAnchor()
    else if (anchor) alignWindowAnchor(anchor)
  }
  releaseWindowTarget()
  if (!enabled) {
    rememberContentAnchor()
    scheduleMountVisiblePlaceholders()
    scheduleReclaimTurnWindow()
  }
}, { flush: 'pre' })

// 监听轮次变化：仅 handleSendMessage 发送的新消息才标记动画
watch(() => visibleTurns.value.length, (newLen, oldLen) => {
  if (!expectingNewMessage || newLen <= (oldLen || 0)) return;
  const lastTurn = visibleTurns.value[visibleTurns.value.length - 1];
  if (!lastTurn) return;
  const newId = lastTurn.id;
  animateIds.value = [...animateIds.value, newId];
  setTimeout(() => {
    animateIds.value = animateIds.value.filter(id => id !== newId);
  }, 600);
  expectingNewMessage = false;
  nextTick(() => {
    // 发消息是明确的「看新回合」意图：即便此前在上滚阅读，也取回跟随——
    // 否则新回复流式增长时内容继续在视野外长高，底部位置不再跟随。
    scrollContainerRef.value?.setFollowing(true);
    immediateScrollToBottom()
  })
});

const currentModelId = computed({
  get() {
    // 会话未绑定时显示智能体默认模型：与后端运行时回退链保持一致
    return currentSession.value?.modelId || currentSession.value?.agent?.modelId || null;
  },
  set(value: string | null) {
    const session = currentSession.value;
    if (!session) return;
    sessionStore.patchSession(session.id, {
      modelId: value,
      // 仅 Bot 会话维护来源标记；Web 会话没有「跟随 Bot 默认」语义
      ...(session.sessionType === 'bot'
        ? { modelSource: value ? 'session' : null }
        : {}),
    });
    scheduleSave(session.id, { modelId: value });
  }
});

/**
 * Bot 会话的模型 / 思考强度 / 知识库统一由 Bot 配置决定：
 * 输入区只展示当前值，不提供自选入口（Web 会话不受影响）。
 */
const configLocked = computed(
  () => currentSession.value?.sessionType === 'bot',
);


// ========== ChatInput 配置管理 ==========

/**
 * ChatInput 组件的配置对象（计算属性）
 * 与 handleConfigChange 中的处理逻辑一一对应，方便对照维护
 */
/**
 * 聊天附件上传器：注入给 ChatInput，让「点发送」时的上传能带上真实进度、
 * 并在失败时把状态留在附件卡片上（而不是上传了却看不见、失败就整条消息没了）。
 * 实现只有一处——ApiService.uploadFile（axios onUploadProgress）。
 */
const chatAttachmentUploader = {
  upload: (sessionId: string, file: File, onProgress?: (percent: number) => void) =>
    apiService.uploadFile(sessionId, file, onProgress),
};

/** settings 开放字典（索引签名收敛为 unknown）的收窄读取切片，与下方 handleConfigChange 的写回字段一一对应 */
type SessionSettingsView = {
  maxTokensLimit?: number | null
  referencedKbs?: string[]
  sandboxMode?: string
  attachments?: Record<string, string[]>
}

const chatInputConfig = computed(() => {
  // 断言只作用于读取切片，运行时仍是同一个 settings 对象
  const settings = currentSession.value?.settings as SessionSettingsView | undefined;
  return {
    modelId: currentModelId.value,
    // Bot 会话：区分用户显式选择与会话运行时跟随的 Bot/智能体默认模型
    modelSource: currentSession.value?.modelSource ?? null,
    // 未设置 = 会话从未选过档位 → 交给 ChatInput 取菜单默认中间档（不要在这里填 'none'）
    thinkingEffort: currentSession.value?.settings?.thinkingEffort || undefined,
    maxTokensLimit: settings?.maxTokensLimit ?? null,
    knowledgeBaseIds: inputMessage.value?.knowledgeBaseIds || settings?.referencedKbs || [],
    workspacePath: currentSession.value?.workspacePath || null,
    sandboxMode: capabilities.normalize(settings?.sandboxMode),
    // 计划模式读 UI 投影（不是设置直读）：模型经 submit_plan 退出时流帧只更新投影与会话对象，
    // 由下方 watcher 与设置收敛，这里始终取当前生效值。
    planEnabled: currentSessionId.value
      ? sessionStore.sessionPlanEnabled(currentSessionId.value)
      : false,
    attachments: settings?.attachments || {},
  };
});

/**
 * SSE 重连后的状态重同步：本地认为仍在流式、但服务端已结束（息屏期间回合跑完）
 * 时，useSessionEvents 会派发该事件，这里强制重载当前会话历史。
 */
/** 重同步与打开共享同一取消域：旧回合/旧会话的重试不能继续发请求。 */
const RESYNC_RETRY_DELAYS_MS = [500, 1500]

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfLoadAborted(signal)
  return new Promise((resolve, reject) => {
    const cleanup = () => signal?.removeEventListener('abort', onAbort)
    const timer = setTimeout(() => { cleanup(); resolve() }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      cleanup()
      reject(new DOMException('Session load cancelled', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function logCatchupSummary(
  sessionId: string,
  context: HistoryLoadContext,
  outcome: 'applied' | 'failed' | 'noop' | 'cancelled',
  totalOverrideMs?: number,
): void {
  if (outcome === 'cancelled') return
  const d = context.diagnostics ?? {}
  const mode = d.mode ?? 'noop'
  const totalMs = totalOverrideMs ?? Math.round(performance.now() - context.startedAt)
  const parts = [
    `sid=${sessionId.slice(0, 8)}`,
    `source=${context.source ?? context.kind}`,
    `mode=${mode}`,
    `outcome=${outcome}`,
    `skeleton=${d.skeleton ?? 'none'}`,
    `events=${d.events ?? 0}`,
    `applied=${d.applied ?? 0}`,
    `iters=${d.iterations ?? 0}`,
    `turns=${d.turns ?? (sessionStore.getTurns(sessionId)?.length ?? 0)}`,
  ]
  if (d.fallbackReason) parts.push(`fallback=${d.fallbackReason}`)
  if (d.fetchMs != null) parts.push(`fetch=${d.fetchMs}ms`)
  if (d.applyMs != null) parts.push(`apply=${d.applyMs}ms`)
  if (d.presentMs != null) parts.push(`present=${d.presentMs}ms`)
  parts.push(`total=${Math.max(0, totalMs)}ms`)
  console.info(`[ChatResync] ${parts.join(' ')}`)
}

async function handleSessionResync(event: Event) {
  const detail = (event as CustomEvent<SessionResyncDetail>).detail
  const sessionId = detail?.sessionId
  if (sessionId) await resyncSessionHistory(sessionId, detail)
}

async function resyncSessionHistory(sessionId: string, meta?: SessionResyncDetail) {
  if (!isCurrentSessionView(sessionId, sessionChangeToken)) return
  if (activeHistoryLoad?.kind === 'open') {
    // 首屏/open 在途时，自动校验只排队，不 abort open（提前 abort 会让首屏多一轮快照）；
    // 只有会话清空这类结构性失效必须让旧 open 结果作废。
    pendingResyncToken = sessionChangeToken
    pendingResyncMeta = meta ?? { sessionId }
    if (meta?.source === 'session-cleared') {
      activeHistoryLoad.controller.abort()
    }
    return
  }
  if (activeHistoryLoad?.kind === 'resync') {
    // 已有重同步在途：不取消它；只在本轮结束后仍 dirty 时才补跑，成功则不空转第二轮。
    pendingResyncToken = sessionChangeToken
    pendingResyncMeta = meta ?? pendingResyncMeta ?? { sessionId }
    return
  }
  const state = sessionStore.getSessionState(sessionId)
  const sameSessionRefresh = displayedSessionId === sessionId || showSkeleton.value
  // 后台补拉不在触发入口盖骨架：同会话已展示时先静默拉取，确认有数据要提交
  // 才在 beforeApply/快照应用前遮罩；空补拉不再造成“已加载后又闪一下”。
  // 后台补拉不在触发入口盖骨架：同会话已展示时先静默拉取，确认有数据要提交
  // 才在 beforeApply/快照应用前遮罩；空补拉不再造成“已加载后又闪一下”。
  const syncToken = beginSyncState()
  const context = beginHistoryLoad(sessionId, 'resync', {
    startedAt: meta?.startedAt ?? performance.now(),
    source: meta?.source ?? 'resync',
    reason: meta?.reason,
  })
  context.sameSessionRefresh = sameSessionRefresh
  context.diagnostics = {
    skeleton: showSkeleton.value ? 'initial' : 'none',
  }
  const signal = context.controller.signal
  let outcome: 'applied' | 'failed' | 'noop' | 'cancelled' = 'failed'
  let presentStartedAt: number | null = null
  let suppressSkeleton = false
  try {
    if (state.turns?.length) {
      const catchupStartedAt = performance.now()
      let applyStartedAt: number | null = null
      const incremental = await catchUpIncrementally({
        store: sessionStore,
        sessionId,
        fetchTail: (opts) => apiService.fetchSessionEventsTail(sessionId, { ...opts, signal }),
        hasStreamGap: (sid) => streamEventHub.hasPendingGap(sid),
        isCurrent: context.isCurrent,
        markLoaded: true,
        beforeApply: () => {
          applyStartedAt = performance.now()
          // 首屏刚揭盖/静默重试：数据真到提交前才决定是否遮罩，零变化永不闪屏。
          if (!showSkeleton.value) {
            const recent = (displayedSessionId === sessionId && isWithinRevealGrace(sessionId)) ||
              syncTimedOut.value
            if (recent) {
              suppressSkeleton = true
              context.diagnostics = {
                ...context.diagnostics,
                skeleton: 'suppressed',
              }
            } else {
              if (displayedSessionId === sessionId) captureScrollMemoryForSession(sessionId)
              const opened = ensureSkeletonDisplay()
              suppressSkeleton = !opened
              context.diagnostics = {
                ...context.diagnostics,
                skeleton: opened ? 'deferred' : 'suppressed',
              }
            }
          }
        },
      })
      if (!context.isCurrent() || incremental.status === 'cancelled') {
        outcome = 'cancelled'
        return
      }
      if (incremental.status === 'applied') {
        const changed = (incremental.events?.length ?? incremental.stats?.events ?? 0) > 0
        const totalCatchupMs = performance.now() - catchupStartedAt
        const applyMs = applyStartedAt != null
          ? performance.now() - applyStartedAt
          : undefined
        const fetchMs = applyStartedAt != null
          ? Math.max(0, applyStartedAt - catchupStartedAt)
          : totalCatchupMs
        const stats = incremental.stats
        context.diagnostics = {
          skeleton: context.diagnostics?.skeleton ?? 'none',
          mode: changed ? 'incremental' : 'noop',
          events: incremental.events?.length ?? stats?.events ?? 0,
          applied: stats?.applied ?? incremental.events?.length ?? 0,
          iterations: stats?.iterations ?? incremental.events?.length ?? 0,
          turns: stats?.turnsAfter ?? state.turns.length,
          fetchMs: Math.round(fetchMs),
          applyMs: applyMs != null ? Math.round(applyMs) : undefined,
        }
        clearSessionHistoryStale(sessionId)
        traceSessionOpen(sessionId, 'panel:incremental-apply', {
          events: incremental.events?.length ?? 0,
        })
        if (incremental.events?.length) {
          applyContextStatsFromEvents(sessionId, incremental.events)
        }
        presentStartedAt = performance.now()
        if (changed) {
          presentationRevision += 1
          await presentSessionMessages(sessionId, sessionChangeToken, {
            sameSessionRefresh,
            force: true,
            allowSkeleton: !suppressSkeleton,
          })
          outcome = 'applied'
        } else {
          // 空补拉没有改树：没有占位就直接收尾；有占位的按最短展示时间收起。
          if (showSkeleton.value) {
            await waitSkeletonMinDisplay()
            if (!isCurrentSessionView(sessionId, sessionChangeToken)) {
              outcome = 'cancelled'
              return
            }
            showSkeleton.value = false
            displayedSessionId = sessionId
            markSessionRevealed(sessionId)
            if (!pendingScrollRestore) rememberContentAnchor()
          }
          context.diagnostics = {
            ...context.diagnostics,
            skeleton: context.diagnostics?.skeleton ?? 'none',
          }
          outcome = 'noop'
        }
        if (presentStartedAt != null) {
          context.diagnostics.presentMs = Math.round(performance.now() - presentStartedAt)
        }
        return
      }
      // 增量不能安全接续 → 回退带内快照（仍然只走 WS）。
      context.diagnostics = {
        ...context.diagnostics,
        mode: 'snapshot',
        fallbackReason: incremental.reason ?? 'unknown',
        events: incremental.fetchedEvents ?? incremental.events?.length ?? 0,
        applied: 0,
        iterations: 0,
      }
      if (incremental.reason === 'log-rewound') streamEventHub.cleanup(sessionId)
      // 回退原因由本轮 ChatResync 汇总行记录，不再额外打一条重复 warning。
    }
    state.loaded = false
    for (let attempt = 0; attempt <= RESYNC_RETRY_DELAYS_MS.length; attempt += 1) {
      if (attempt > 0) await delay(RESYNC_RETRY_DELAYS_MS[attempt - 1], signal)
      if (!context.isCurrent()) {
        outcome = 'cancelled'
        return
      }
      context.diagnostics = {
        ...context.diagnostics,
        mode: 'snapshot',
        retries: attempt,
      }
      if (await loadSession(sessionId, { skipIncremental: true, context })) {
        outcome = 'applied'
        return
      }
    }
    outcome = 'failed'
  } catch (error) {
    if (context.isCurrent()) {
      console.warn('[ChatPanel] 会话重同步失败:', error)
      outcome = 'failed'
    } else {
      outcome = 'cancelled'
    }
  } finally {
    finishHistoryLoad(context)
    // 失败后不能永远停在骨架：恢复显示旧缓存/空态；成功路径已由 present 揭开。
    if (!panelDisposed && isCurrentSessionView(sessionId, sessionChangeToken) && showSkeleton.value) {
      presentStartedAt = performance.now()
      await presentSessionMessages(sessionId, sessionChangeToken, {
        sameSessionRefresh,
        force: true,
      })
      context.diagnostics = {
        ...context.diagnostics,
        presentMs: Math.round(performance.now() - presentStartedAt),
      }
    }
    if (!panelDisposed && isCurrentSessionView(sessionId, sessionChangeToken)) {
      logCatchupSummary(sessionId, context, outcome)
      emitSessionResyncSettled(sessionId, outcome)
    }
    // 本轮期间又收到失效通知：只有本轮失败/仍 dirty 才合并补跑，已成功则直接结束。
    if (
      !panelDisposed &&
      pendingResyncToken === sessionChangeToken &&
      isCurrentSessionView(sessionId, sessionChangeToken)
    ) {
      const pendingMeta = pendingResyncMeta
      pendingResyncToken = null
      pendingResyncMeta = null
      if (isSessionHistoryStale(sessionId) || state.loaded !== true) {
        void resyncSessionHistory(sessionId, pendingMeta ?? undefined)
      }
    }
    endSyncState(syncToken)
  }
}

onMounted(() => {
  // 附加连接类型由 ChatInput 内部自行加载渲染标签,此处不再维护
  window.addEventListener(SESSION_RESYNC_EVENT, handleSessionResync)
  ensureTurnObserver()
  void nextTick(observeAriaTurns)
});

// 新挂载的回合（懒挂载替换占位、会话切换、流式追加）要纳入 AX 离屏观察。
// 查询与 WeakSet 判断都很轻（挂载上限 24 个回合），可随更新直接跑。
// slot 内 mountedTurnIds 的变化只重绘列表子组件，不能仅靠面板的 updated 注册新行。
watch(mountedTurnIds, observeAriaTurns, { flush: 'post' })
onUpdated(observeAriaTurns);

onBeforeUnmount(() => {
  captureScrollMemoryForSession(currentSessionId.value)
  panelDisposed = true
  resetSyncState()
  sessionChangeToken += 1
  cancelHistoryLoad()
  cancelSkeletonWait()
  activePresentation = null
  if (scrollRestoreRetryTimer !== null) clearTimeout(scrollRestoreRetryTimer)
  scrollRestoreRetryTimer = null
  pendingResyncToken = null
  pendingResyncMeta = null
  pendingScrollRestore = null
  applyingScrollRestore = false
  displayedSessionId = null
})

onUnmounted(() => {
  syncWatchedSession(null)
  window.removeEventListener(SESSION_RESYNC_EVENT, handleSessionResync)
  cancelSkeletonWait();
  chatResizeObserver?.disconnect();
  chatResizeObserver = null;
  ariaObserver?.disconnect();
  ariaObserver = null;
  ariaObserverRoot?.removeEventListener('focusin', handleAriaFocusIn);
  ariaObserverRoot = null;
  ariaHiddenTurnIds.value.clear();
  turnObserver?.disconnect();
  turnObserver = null;
  clearMountQueue();
  if (visibleCheckTimer !== null) {
    clearTimeout(visibleCheckTimer);
    visibleCheckTimer = null;
  }
  if (anchorRefreshTimer !== null) {
    clearTimeout(anchorRefreshTimer);
    anchorRefreshTimer = null;
  }
  if (turnWindowIdleTimer !== null) {
    clearTimeout(turnWindowIdleTimer);
    turnWindowIdleTimer = null;
  }
  contentAnchor = null;
  lazyPlaceholderEls.clear();
  turnHeightCache.clear();
});

/**
 * 工作目录条（输入框下方）的附加远程目录绑定变更：与 handleConfigChange 的
 * attachments 分支同构——先写 store（本地立即生效），再把最新 settings 交给保存队列。
 */
const handleAttachmentsChange = (attachments: Record<string, string[]>) => {
  const session = currentSession.value;
  if (!session) return;
  sessionStore.patchSessionSettings(session.id, { attachments });
  const settings = sessionStore.getSession(session.id)?.settings;
  if (settings) scheduleSave(session.id, { settings });
};

/**
 * 处理 ChatInput 配置变更
 * 与 chatInputConfig 计算属性中的字段一一对应
 */
/** ChatInput 配置回传（字段与下方 chatInputConfig 计算属性一一对应） */
interface ChatInputConfigChange {
  modelId?: string | null
  thinkingEffort?: string
  maxTokensLimit?: number | null
  knowledgeBaseIds?: string[]
  workspacePath?: string | null
  sandboxMode?: string
  planEnabled?: boolean
  [key: string]: unknown
}

/**
 * 输入区配置变更的唯一写入口：
 * 1. 立即写 sessionStore（本地发布，所有读同一 store 的视图同步更新）；
 * 2. 把“调用时刻”的字段快照交给保存队列（按 sessionId 隔离、在途合并）。
 *
 * 不再隐式修改父组件传入的 props 对象，也不依赖防抖定时器。
 */
const handleConfigChange = (config: ChatInputConfigChange) => {
  const session = currentSession.value;
  if (!session) return;
  const sessionId = session.id;
  let modelIdChanged = false;
  let settingsChanged = false;

  // 处理模型 ID 变更
  if (typeof config.modelId !== 'undefined') {
    sessionStore.patchSession(sessionId, {
      modelId: config.modelId,
      // 仅 Bot 会话维护来源标记；Web 会话没有「跟随 Bot 默认」语义
      ...(session.sessionType === 'bot'
        ? { modelSource: config.modelId ? 'session' : null }
        : {}),
    });
    modelIdChanged = true;
  }

  // 处理 Token 上限（会话级别独立配置；null = 恢复不限）
  let tokenLimitChanged = false;
  if (typeof config.maxTokensLimit !== 'undefined') {
    sessionStore.patchSessionSettings(sessionId, { maxTokensLimit: config.maxTokensLimit });
    settingsChanged = true;
    tokenLimitChanged = true;
  }

  // 处理思考强度变更
  if (typeof config.thinkingEffort !== 'undefined') {
    sessionStore.patchSessionSettings(sessionId, { thinkingEffort: config.thinkingEffort });
    settingsChanged = true;
  }

  // 处理知识库选择：inputMessage 是每设备草稿态，settings.referencedKbs 才是跨端同步字段
  if (typeof config.knowledgeBaseIds !== 'undefined') {
    inputMessage.value.knowledgeBaseIds = config.knowledgeBaseIds;
    if (!editMode.value) {
      sessionStore.patchSessionSettings(sessionId, { referencedKbs: config.knowledgeBaseIds });
      settingsChanged = true;
    }
  }

  // 工作目录路径不在 updateSession 白名单内，只做本地展示（与旧行为一致）
  if (typeof config.workspacePath !== 'undefined') {
    sessionStore.patchSession(sessionId, { workspacePath: config.workspacePath });
  }

  // 处理安全模式
  if (typeof config.sandboxMode !== 'undefined') {
    // Windows 后端已取消 read-only：本地乐观更新也收敛，避免 UI 短暂显示已取消档位
    sessionStore.patchSessionSettings(sessionId, { sandboxMode: capabilities.normalize(config.sandboxMode) });
    settingsChanged = true;
  }

  // 处理计划模式（协作状态）：设置是事实源，同时写投影让指示器立即生效
  if (typeof config.planEnabled !== 'undefined') {
    sessionStore.patchSessionSettings(sessionId, { planEnabled: config.planEnabled });
    sessionStore.setSessionPlanEnabled(sessionId, config.planEnabled);
    settingsChanged = true;
  }

  // 处理附加连接
  if (typeof config.attachments !== 'undefined') {
    sessionStore.patchSessionSettings(sessionId, { attachments: config.attachments });
    settingsChanged = true;
  }

  if (!modelIdChanged && !settingsChanged) return;

  const latest = sessionStore.getSession(sessionId);
  scheduleSave(sessionId, {
    ...(modelIdChanged ? { modelId: latest?.modelId ?? config.modelId ?? null } : {}),
    ...(settingsChanged && latest?.settings ? { settings: latest.settings } : {}),
  });

  // 上下文使用率圆环：改上限 / 换模型后分母即时换算（占用不变），不等后端下一次统计事件。
  // 换模型要等保存落库——预算接口按会话已存的 modelId 解析模型。
  if (modelIdChanged || tokenLimitChanged) {
    void (modelIdChanged ? flushSession(sessionId) : Promise.resolve())
      .catch(() => undefined)
      .then(() => rebaseContextRing(sessionId));
  }
};

/** 同一会话并发重算的代数：只应用最后一次（连续拖动滑块时旧响应不得覆盖新值） */
const contextRingRebaseGeneration = new Map<string, number>()

/**
 * 上下文使用率圆环：按会话当前模型 + Token 上限重算分母（占用不变）。
 *
 * 圆环数字只来自后端统计事件，锚点存的是写入当时的窗口——改上限 / 换模型后要等下一次
 * 请求（或压缩）才刷新。这里让视图先行一步；预算由后端结算，与下一回合实际窗口同口径。
 *
 * 回合进行中不改：本回合后端仍用建流时的窗口，其统计事件带的是旧窗口，改了会被盖回去；
 * 下一回合的统计事件自带新窗口。
 */
async function rebaseContextRing(sessionId: string): Promise<void> {
  if (!sessionId || sessionStore.sessionIsStreaming(sessionId)) return
  const generation = (contextRingRebaseGeneration.get(sessionId) ?? 0) + 1
  contextRingRebaseGeneration.set(sessionId, generation)
  // 上限取本地当前值：保存可能还在途，不等它落库也能按滑块新值换算（0 = 不限）
  const limit = sessionStore.getSession(sessionId)?.settings?.maxTokensLimit
  try {
    const budget = await apiService.fetchSessionContextBudget(
      sessionId,
      typeof limit === 'number' && limit > 0 ? limit : 0,
    )
    if (contextRingRebaseGeneration.get(sessionId) !== generation) return
    if (sessionStore.sessionIsStreaming(sessionId)) return
    rebaseTokenStatsWindow(sessionId, budget)
  } catch {
    // 预算只是展示增强：取不到就保持现状，等后端下一次统计事件
  }
}

// 监听器
watch(effectiveSessionId, async (newSessionId, oldSessionId) => {
  if (props.streamPreview) {
    // 样本在 setup 前已准备好。直接开尾窗，跳过路由会话的订阅、读页、记忆与补拉。
    hasMoreMessages.value = false
    isLoading.value = false
    resetLazyMountForOpen()
    await nextTick()
    if (!panelDisposed) {
      immediateScrollToBottom()
      releaseWindowTarget()
    }
    return
  }
  const newId = newSessionId || null;
  const oldId = oldSessionId || null;
  traceSessionOpen(newId, 'panel:watch-fired', { old: oldId ?? 'none' });
  captureScrollMemoryForSession(oldId);
  // 位置恢复归属于 handleSessionChange 内的同一代际，旧 watcher 不再无条件继续执行。
  await handleSessionChange(newId, oldId);
}, { immediate: true });

/**
 * 计划模式 UI 投影：从会话设置（事实源）单向同步。
 *
 * 覆盖三个来源——会话切换/刷新加载、用户开关（写设置后回流）、模型经 submit_plan 退出
 * （流帧写设置后回流）。收敛成"设置 → 投影"一条方向，避免两处各写一半导致刷新后回退。
 */
watch(
  () => [currentSessionId.value, currentSession.value?.settings?.planEnabled] as const,
  ([id, enabled]) => {
    if (id) sessionStore.setSessionPlanEnabled(id, enabled === true);
  },
  { immediate: true },
);

// 监听流式状态变化，在第一次对话完成后生成标题
watch(() => isStreaming.value, async (newVal, oldVal) => {
  if (props.streamPreview) return
  // 当流式状态从 true 变为 false 时（即智能体回复完成）
  if (oldVal === true && newVal === false) {
    // 首轮对话完成：可见用户回合恰为一个，且有内容的 assistant 回复。
    // 只数真实用户回合——压缩占位等 kind:'event' 回合不应把自动标题卡死。
    const userTurns = visibleTurns.value.filter((t) => !!userOfTurn(t));
    const firstTurn = userTurns[0];
    const firstExchangeDone =
      userTurns.length === 1 &&
      !!firstTurn &&
      (firstTurn.messages || []).some(
        (m) => m.role === 'assistant' && m.blocks?.some((b) => hasVisibleText(b?.content)),
      );
    if (firstExchangeDone && !hasGeneratedTitle.value) {
      await generateTitleIfNeeded(currentSessionId.value!, currentSession);
    }
  }
}, { immediate: true });


/**
  * 加载会话配置和消息（首次加载，只加载最近 N 条）
  */
async function loadSession(
  sessionId: string,
  options: { skipIncremental?: boolean; context?: HistoryLoadContext } = {},
): Promise<boolean> {
  const loaded = await loadMessages(sessionId, {
    isInitial: true,
    skipIncremental: options.skipIncremental,
    context: options.context,
  });
  if (!loaded || (options.context && !options.context.isCurrent())) return false;
  traceSessionOpen(sessionId, 'panel:load-messages-done');
  // 上下文占用：逆向扫描事件日志最后一个锚点（turn/finish / compaction/end 等）填充环形指示器。
  // 无锚点 → 显示 0，绝不访问 token-stats（唯一 REST 入口 = 记忆弹窗打开时按需拉取 breakdown）。
  const eventLog = sessionStore.getSessionState(sessionId).eventLog || [];
  const statsSpan = perfStart('session.contextStats');
  try {
    applyContextStatsFromEvents(sessionId, eventLog);
  } finally {
    statsSpan?.end({ events: eventLog.length });
    traceSessionOpen(sessionId, 'panel:context-stats-done');
  }
  // 锚点存的是写入当时的窗口：其后若调过 Token 上限 / 换过模型，分母按当前设置重算
  void rebaseContextRing(sessionId);
  return true;
}

/**
 * 拉取事件页并校验形状：2xx 但 body 无 events（中间层注入 HTML / 响应截断 / 空 body）
 * 时，直接展开会抛 "x.events is not iterable" 且 toast 无诊断信息。此类坏响应多为
 * 瞬时（半开连接/代理抖动，移动端后台唤醒后高频）→ 退避重试 2 次（共 3 次尝试），
 * 仍失败才走外层 catch。
 */
const EVENTS_PAGE_RETRY_DELAYS_MS = [300, 800]

async function fetchEventsPageValidated(
  sessionId: string,
  options: { beforeSeq?: number; turns: number; signal?: AbortSignal },
): Promise<Awaited<ReturnType<typeof apiService.fetchSessionEvents>>> {
  for (let attempt = 0; ; attempt += 1) {
    throwIfLoadAborted(options.signal);
    if (attempt > 0) {
      await delay(EVENTS_PAGE_RETRY_DELAYS_MS[attempt - 1] ?? 800, options.signal);
    }
    const page = await apiService.fetchSessionEvents(sessionId, options);
    throwIfLoadAborted(options.signal);
    if (page && Array.isArray(page.events)) return page;
    const summary = describeInvalidEventsPage(page);
    console.error("事件页格式异常:", summary);
    if (attempt >= EVENTS_PAGE_RETRY_DELAYS_MS.length) {
      throw new Error(`事件页格式异常（响应体: ${summary}）`);
    }
  }
}

/** 坏响应摘要（进 toast/console，便于区分 HTML 注入 / 空 body / 异形 JSON） */
function describeInvalidEventsPage(page: unknown): string {
  if (page == null) return "空响应";
  if (typeof page === "string") return `非 JSON 文本: ${page.slice(0, 60)}`;
  if (typeof page === "object") {
    const keys = Object.keys(page as Record<string, unknown>)
      .slice(0, 5)
      .join(",");
    return `对象{${keys}}`;
  }
  return `unexpected ${typeof page}`;
}

function requestOlderPage(sessionId: string, beforeSeq: number, prefetch: boolean) {
  return acquireOlderPage(sessionStore.getSessionState(sessionId), beforeSeq, async signal => {
    const span = perfStart('replay.fetch')
    const page = await fetchEventsPageValidated(sessionId, { beforeSeq, turns: MESSAGES_PAGE_SIZE, signal })
    span?.end({ initial: 0, prefetch: Number(prefetch), events: page.events.length })
    return page
  })
}

/** 触顶先接手相同游标的预取，再释放预取引用。多面板共用读取，最后一方离开才取消网络。 */
async function takeOlderPage(sessionId: string, beforeSeq: number, signal: AbortSignal) {
  const read = requestOlderPage(sessionId, beforeSeq, false)
  isLoadingMore.value = read.pending
  discardPrefetch()
  const span = perfStart('replay.pageWait')
  signal.addEventListener('abort', read.release, { once: true })
  try {
    return await read.result
  } finally {
    span?.end({ reused: Number(read.reused) })
    signal.removeEventListener('abort', read.release)
    read.release()
  }
}

/**
 * 加载会话消息（打开时快照/补尾，向前翻页单独投影）
 * @param sessionId - 会话 ID
 * @param options - 加载选项
 *   - isInitial: 是否为首次加载（拉最近 N 个回合的事件页）
 *   - beforeSeq: 加载此 seq 之前（更早）的事件页（load-more）
 */
async function loadMessages(
  sessionId: string,
  options: {
    isInitial?: boolean;
    beforeSeq?: number;
    skipIncremental?: boolean;
    context?: HistoryLoadContext;
  } = {},
): Promise<boolean> {
  // 对外暴露的迟到调用没有权力取消当前会话的有效请求。
  if (!isCurrentSessionView(sessionId, sessionChangeToken)) return false;
  const isInitial = options.isInitial ?? true;
  // 等待打开、刷新或重同步期间都不可启动翻页。若另一个调用已经在翻页也不可抢占。
  if (!isInitial) {
    if (activeHistoryLoad && activeHistoryLoad !== options.context) return false
    const state = sessionStore.getSessionState(sessionId)
    if (options.beforeSeq == null || state.pageCursor !== options.beforeSeq ||
        state.turnsHasMore === false || !state.loaded) return false
  }
  const context = options.context ?? beginHistoryLoad(sessionId, isInitial ? 'reload' : 'page');
  const signal = context.controller.signal;
  try {
    if (!context.isCurrent()) return false;
    const sessionState = sessionStore.getSessionState(sessionId);
    if (isInitial) {
      traceSessionOpen(sessionId, 'panel:cache-gate', {
        loaded: sessionState.loaded === true ? 1 : 0,
        turns: sessionState.turns?.length ?? 0,
        events: sessionState.eventLog?.length ?? 0,
      });
      if (sessionState.loaded === true) {
        hasMoreMessages.value = sessionState.turnsHasMore ?? true;
        traceSessionOpen(sessionId, 'panel:cache-hit');
        context.diagnostics = {
          ...context.diagnostics,
          mode: 'noop',
          events: 0,
          applied: 0,
          iterations: 0,
          turns: sessionState.turns.length,
        }
        return true;
      }
      // 缓存展示不等待这次补拉，但应用结果必须仍属于当前打开代际。
      if (!options.skipIncremental && sessionState.turns.length > 0 &&
          sessionStore.getAppliedSeq(sessionId) !== undefined) {
        const catchupStartedAt = performance.now();
        let applyStartedAt: number | null = null;
        const incremental = await catchUpIncrementally({
          store: sessionStore,
          sessionId,
          fetchTail: (opts) => apiService.fetchSessionEventsTail(sessionId, { ...opts, signal }),
          hasStreamGap: (sid) => streamEventHub.hasPendingGap(sid),
          isCurrent: context.isCurrent,
          markLoaded: true,
          beforeApply: () => {
            applyStartedAt = performance.now();
          },
        });
        if (!context.isCurrent() || incremental.status === 'cancelled') return false;
        if (incremental.status === 'applied') {
          const changed = (incremental.events?.length ?? incremental.stats?.events ?? 0) > 0
          const stats = incremental.stats
          const applyMs = applyStartedAt != null
            ? performance.now() - applyStartedAt
            : performance.now() - catchupStartedAt
          const fetchMs = applyStartedAt != null
            ? Math.max(0, applyStartedAt - catchupStartedAt)
            : performance.now() - catchupStartedAt
          context.diagnostics = {
            ...context.diagnostics,
            mode: changed ? 'incremental' : 'noop',
            events: incremental.events?.length ?? stats?.events ?? 0,
            applied: stats?.applied ?? incremental.events?.length ?? 0,
            iterations: stats?.iterations ?? incremental.events?.length ?? 0,
            turns: stats?.turnsAfter ?? sessionState.turns.length,
            fetchMs: Math.round(fetchMs),
            applyMs: Math.round(applyMs),
          }
          clearSessionHistoryStale(sessionId);
          hasMoreMessages.value = sessionState.turnsHasMore ?? true;
          traceSessionOpen(sessionId, 'panel:open-incremental-apply', { events: incremental.events?.length ?? 0 });
          if (incremental.events?.length) applyContextStatsFromEvents(sessionId, incremental.events)
          if (changed) {
            const withinGrace =
              displayedSessionId === sessionId && isWithinRevealGrace(sessionId)
            const suppressSkeleton = withinGrace || syncTimedOut.value
            if (!showSkeleton.value) {
              if (!suppressSkeleton) {
                if (displayedSessionId === sessionId) captureScrollMemoryForSession(sessionId)
                const opened = ensureSkeletonDisplay()
                context.diagnostics = {
                  ...context.diagnostics,
                  skeleton: opened ? 'deferred' : 'suppressed',
                }
              } else {
                context.diagnostics = {
                  ...context.diagnostics,
                  skeleton: 'suppressed',
                }
              }
            } else {
              context.diagnostics = {
                ...context.diagnostics,
                skeleton: 'initial',
              }
            }
            presentationRevision += 1
            const presentStartedAt = performance.now()
            await presentSessionMessages(sessionId, sessionChangeToken, {
              sameSessionRefresh: true,
              force: true,
              allowSkeleton: !suppressSkeleton,
            })
            context.diagnostics.presentMs = Math.round(performance.now() - presentStartedAt)
          }
          return true;
        }
        context.diagnostics = {
          ...context.diagnostics,
          mode: 'snapshot',
          fallbackReason: incremental.reason ?? 'unknown',
          events: incremental.fetchedEvents ?? incremental.events?.length ?? 0,
        }
        if (incremental.reason === 'log-rewound') streamEventHub.cleanup(sessionId);
        // 回退原因由 ChatResync 汇总行记录。
      }

      const snapshotSpan = perfStart('replay.snapshot');
      const snapshotFetchStartedAt = performance.now();
      let applied = false;
      try {
        // 回前台全量重拉保留当前已加载深度，避免把用户已展开的历史截回 15 轮。
        const snapshotTurns = Math.min(
          MAX_SNAPSHOT_TURNS,
          Math.max(INITIAL_PAGE_SIZE, sessionState.turns.length),
        );
        const snapshot = await apiService.requestSessionSnapshot(sessionId, {
          turns: snapshotTurns,
          signal,
        });
        if (!context.isCurrent()) return false;
        if (snapshot.error) throw new Error(snapshot.error);
        context.diagnostics = {
          ...context.diagnostics,
          mode: 'snapshot',
          events: snapshot.events.length,
          fetchMs: Math.round(performance.now() - snapshotFetchStartedAt),
        };
        // 有缓存打开时首个呈现可能仍在骨架期：作废旧呈现，直接在同一个骨架里
        // 应用快照再揭开，避免“揭开缓存→再盖一次骨架→再重建”的双轮闪现。
        const opening = activePresentation;
        const openingSameSession =
          opening?.sessionId === sessionId && opening.token === sessionChangeToken;
        if (openingSameSession) presentationRevision += 1;
        // 已展示过旧内容时先保存真实阅读位置并盖上固定占位，恢复完成后才揭开。
        const wasDisplayed = displayedSessionId === sessionId && !showSkeleton.value;
        const withinRevealGrace =
          wasDisplayed && (isWithinRevealGrace(sessionId) || syncTimedOut.value);
        if (wasDisplayed) {
          captureScrollMemoryForSession(sessionId);
          if (!withinRevealGrace) {
            startSkeletonDisplay();
            context.diagnostics = {
              ...context.diagnostics,
              skeleton: 'deferred',
            };
          } else {
            context.diagnostics = {
              ...context.diagnostics,
              skeleton: 'suppressed',
            };
          }
        }
        contentAnchor = null;
        presentationRevision += 1;
        const applyStartedAt = performance.now();
        const { appliedTail, stats: snapshotStats } = applySessionSnapshot(
          sessionStore,
          sessionId,
          snapshot,
        );
        context.diagnostics = {
          ...context.diagnostics,
          events: snapshot.events.length,
          applied: snapshotStats?.applied ?? snapshot.events.length + appliedTail,
          iterations: snapshotStats?.iterations ?? snapshot.events.length + appliedTail,
          turns: snapshotStats?.turnsAfter ?? sessionState.turns.length,
          applyMs: Math.round(performance.now() - applyStartedAt),
        };
        applied = true;
        hasMoreMessages.value = snapshot.hasMore;
        traceSessionOpen(sessionId, 'panel:snapshot-apply', { events: snapshot.events.length, tail: appliedTail });
        if (snapshot.hasMore && sessionState.turns.length < snapshotTurns) {
          console.warn(`[ChatPanel] 初始快照轮次不足: session=${sessionId} turns=${sessionState.turns.length}/${snapshotTurns} hasMore=true`);
        }
        streamEventHub.clearStreamGap(sessionId);
        clearSessionHistoryStale(sessionId);
        const presentStartedAt = performance.now();
        await presentSessionMessages(sessionId, sessionChangeToken, {
          sameSessionRefresh:
            wasDisplayed || openingSameSession || context.sameSessionRefresh === true,
          force: true,
          allowSkeleton: !withinRevealGrace,
        });
        context.diagnostics = {
          ...context.diagnostics,
          presentMs: Math.round(performance.now() - presentStartedAt),
        };
        if (!context.isCurrent()) return false;
        return true;
      } finally {
        // 失败/取消也记账，不能让 60s 等待从性能报告里消失。
        snapshotSpan?.end({ applied: applied ? 1 : 0, cancelled: context.isCurrent() ? 0 : 1 });
      }
    }

    const requestedCursor = sessionState.pageCursor
    if (requestedCursor == null) return false
    const requestedLog = sessionState.eventLog
    const page = await takeOlderPage(sessionId, requestedCursor, signal)
    // 在途 live 追加同一日志合法；清空、另一面板的快照/前插或旧代际返回均不可落地。
    if (!context.isCurrent() || !sessionState.loaded || sessionState.pageCursor !== requestedCursor ||
        sessionState.eventLog !== requestedLog || sessionStore.getSessionState(sessionId) !== sessionState) return false
    // 请求在途时用户可继续阅读、滚回底部，尾部也可能继续生长。只在提交前取当下的阅读行。
    const root = scrollContainerRef.value?.getScrollElement?.()
    const anchor = root && page.events.length && !isFollowingScroll.value && !windowTargetId.value
      ? captureLazyAnchor(root) : null
    const revision = viewportRevision
    if (!prependHistoryPage(sessionStore, sessionId, requestedCursor, page)) return false
    hasMoreMessages.value = page.hasMore;
    if (anchor) {
      contentAnchor = null
      if (turnVirtualEnabled.value) windowTargetId.value = anchor.id
      await nextTick()
      if (!context.isCurrent()) return false
      if (revision === viewportRevision) {
        if (!isFollowingScroll.value) alignWindowAnchor(anchor)
        releaseWindowTarget()
        rememberContentAnchor()
      }
    }
    return true;
  } catch (error) {
    if (!context.isCurrent() || signal.aborted) return false;
    console.error('加载消息失败:', error);
    notify.error('加载消息失败', getErrorMessage(error));
    return false;
  } finally {
    if (context.isCurrent()) isLoadingMore.value = false;
    if (!options.context) finishHistoryLoad(context);
  }
}

/**
 * 加载更多历史消息
 * @param sessionId - 会话 ID
 * @param beforeSeq - 从此 seq 之前（更早）加载
 */
async function loadMoreMessages(sessionId: string, beforeSeq: number) {
  await loadMessages(sessionId, { isInitial: false, beforeSeq });
}
/**
 * 处理会话切换
 */
/**
 * 清理骨架屏定时器
 */
function cancelSkeletonWait() {
  if (skeletonMinTimer !== null) clearTimeout(skeletonMinTimer)
  skeletonMinTimer = null
  const resolve = resolveSkeletonWait
  resolveSkeletonWait = null
  skeletonWaitPromise = null
  resolve?.()
}

/** 切换会话立即回到固定占位，不能等消息渲染后才发现滚动位置不对。 */
function startSkeletonDisplay() {
  cancelSkeletonWait()
  showSkeleton.value = true
  skeletonShownAt = Date.now()
}

/** 补拉/重建需要遮住消息区时复用当前占位，不重置已显示的计时。 */
function ensureSkeletonDisplay(): boolean {
  if (showSkeleton.value) return true
  const sessionId = displayedSessionId ?? currentSessionId.value
  if (sessionId && isWithinRevealGrace(sessionId)) return false
  cancelSkeletonWait()
  showSkeleton.value = true
  skeletonShownAt = Date.now()
  return true
}

function isWithinRevealGrace(sessionId: string): boolean {
  const revealedAt = revealedAtBySession.get(sessionId)
  return !!revealedAt && Date.now() - revealedAt < FIRST_REVEAL_GRACE_MS
}

function markSessionRevealed(sessionId: string): void {
  revealedAtBySession.set(sessionId, Date.now())
}

/** 保证占位动画可辨认，避免缓存快路径一闪而过；取消时由调用方 token 拦截。 */
function waitSkeletonMinDisplay(): Promise<void> {
  if (skeletonWaitPromise) return skeletonWaitPromise
  const remaining = Math.max(SKELETON_MIN_DISPLAY - (Date.now() - skeletonShownAt), 0)
  if (remaining === 0) return Promise.resolve()
  skeletonWaitPromise = new Promise((resolve) => {
    resolveSkeletonWait = resolve
    skeletonMinTimer = setTimeout(() => {
      skeletonMinTimer = null
      resolveSkeletonWait = null
      skeletonWaitPromise = null
      resolve()
    }, remaining)
  })
  return skeletonWaitPromise
}

watch(showSkeleton, (visible) => {
  const sessionId = currentSessionId.value
  if (visible) contentAnchor = null
  traceSessionOpen(sessionId, visible ? 'panel:list-unmount-start' : 'panel:skeleton-hidden')
})

/**
 * 消息始终在骨架屏下挂载；补拉数据、DOM patch、视口挂载与滚动恢复全部完成后再揭开。
 * 这样骨架期不会去掉内容，也看不到中间位置/分批挂载造成的跳动。
 */
function presentSessionMessages(
  sessionId: string,
  token: number,
  options: { sameSessionRefresh?: boolean; force?: boolean; allowSkeleton?: boolean } = {},
): Promise<void> {
  if (!isCurrentSessionView(sessionId, token)) return Promise.resolve()
  const revision = presentationRevision
  if (
    activePresentation?.sessionId === sessionId &&
    activePresentation.token === token &&
    activePresentation.revision === revision
  ) {
    return activePresentation.promise
  }
  if (!options.force && displayedSessionId === sessionId && !showSkeleton.value) {
    return Promise.resolve()
  }
  if (!showSkeleton.value && options.allowSkeleton !== false) {
    ensureSkeletonDisplay()
  }
  const sameSessionRefresh =
    options.sameSessionRefresh ??
    (displayedSessionId === sessionId || activePresentation?.sessionId === sessionId)
  let promise!: Promise<void>
  promise = runSessionPresentation(sessionId, token, revision, sameSessionRefresh).finally(() => {
    if (activePresentation?.promise === promise) activePresentation = null
  })
  activePresentation = { sessionId, token, revision, promise }
  return promise
}

function flushMountQueueNow(): string[] {
  const queued = mountQueue
  mountQueue = []
  mountDeferCount = 0
  if (mountDrainTimer !== null) {
    clearTimeout(mountDrainTimer)
    mountDrainTimer = null
  }
  return queued
}

function collectVisiblePlaceholderIds(margin = 800): string[] {
  const root = scrollContainerRef.value?.getScrollElement?.()
  if (!root) return []
  const rootRect = root.getBoundingClientRect()
  const ids: string[] = []
  for (const [id, el] of lazyPlaceholderEls) {
    if (mountedTurnIds.value.has(id)) continue
    const rect = el.getBoundingClientRect()
    if (rect.bottom < rootRect.top - margin || rect.top > rootRect.bottom + margin) continue
    ids.push(id)
  }
  return ids
}

/** 骨架遮罩下一次性补齐视口附近回合，避免揭开后再按 2 个/批慢慢替换占位。 */
async function settleVisibleMountsForPresentation(
  sessionId: string,
  token: number,
  maxRounds = 3,
): Promise<number> {
  if (!legacyWindow.value) return 0
  let mounted = 0
  for (let round = 0; round < maxRounds; round += 1) {
    if (!isCurrentSessionView(sessionId, token)) return mounted
    const queued = flushMountQueueNow()
    const visible = collectVisiblePlaceholderIds()
    const ids = Array.from(new Set([...queued, ...visible]))
      .filter((id) => !mountedTurnIds.value.has(id))
    if (ids.length === 0) break
    commitMount(ids)
    mounted += ids.length
    await nextTick()
  }
  return mounted
}

function waitForScrollRestoreSettled(
  sessionId: string,
  token: number,
  timeoutMs = 600,
): Promise<void> {
  if (!pendingScrollRestore || pendingScrollRestore.key !== sessionId) {
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    const startedAt = Date.now()
    const check = () => {
      if (!isCurrentSessionView(sessionId, token)) {
        resolve()
        return
      }
      if (!pendingScrollRestore || pendingScrollRestore.key !== sessionId) {
        resolve()
        return
      }
      if (Date.now() - startedAt >= timeoutMs) {
        // 有界放弃：不能再把旧恢复留到揭盖后重试，否则用户仍会看到位置跳动。
        pendingScrollRestore = null
        if (scrollRestoreRetryTimer !== null) {
          clearTimeout(scrollRestoreRetryTimer)
          scrollRestoreRetryTimer = null
        }
        traceSessionOpen(sessionId, 'scroll:restore-timeout')
        resolve()
        return
      }
      setTimeout(check, 16)
    }
    check()
  })
}

async function runSessionPresentation(
  sessionId: string,
  token: number,
  revision: number,
  sameSessionRefresh: boolean,
) {
  const isCurrent = () =>
    isCurrentSessionView(sessionId, token) && revision === presentationRevision
  const skeletonActive = showSkeleton.value
  resetLazyMountForOpen({ preserveExisting: sameSessionRefresh })
  const mountSpan = perfStart('session.listMount')
  await nextTick()
  if (!isCurrent()) return
  const listMetrics = () => ({
    turns: visibleTurns.value.length,
    mounted: turnVirtualEnabled.value ? turnListRef.value?.virtualCount ?? 0 : mountedTurnIds.value.size,
    virtual: turnVirtualEnabled.value ? 1 : 0,
  })
  traceSessionOpen(sessionId, 'panel:list-patched', listMetrics())
  await settleVisibleMountsForPresentation(sessionId, token)
  if (!isCurrent()) return
  // nextTick 只保证 Vue 补丁已提交，不保证异步行测量已交付。先在骨架下补齐当前
  // 窗口的实测高度，再利用 applyScrollRestoreForSession 开头的 nextTick 等坐标生效。
  if (skeletonActive && turnVirtualEnabled.value) turnListRef.value?.measureForReveal()
  mountSpan?.end(listMetrics())
  await applyScrollRestoreForSession(sessionId, token, { preserveMounted: sameSessionRefresh })
  if (!isCurrent()) return
  if (turnVirtualEnabled.value) {
    releaseWindowTarget()
    await nextTick()
    if (!isCurrent()) return
  }
  await waitForScrollRestoreSettled(sessionId, token, 600)
  if (!isCurrent()) return
  // 恢复后视口可能换到锚点位置；仍在骨架下补挂该位置附近的回合。
  await settleVisibleMountsForPresentation(sessionId, token, 2)
  if (!isCurrent()) return
  if (skeletonActive) {
    await waitSkeletonMinDisplay()
    if (!isCurrent()) return
  }
  await settleVisibleMountsForPresentation(sessionId, token, 1)
  if (!isCurrent()) return
  const leftover = flushMountQueueNow()
  if (leftover.length) {
    commitMount(leftover)
    await nextTick()
    if (!isCurrent()) return
  }
  await nextTick()
  if (!isCurrent()) return
  // 从目标窗口切回按视口选窗时，短回合可能再补进几行，前缀高度随之改变。
  // 在揭盖前对齐实际底部；保留上翻意图和非贴底阅读记忆，不等待下一次 RO。
  if (skeletonActive && turnVirtualEnabled.value && isFollowingScroll.value) {
    const container = scrollContainerRef.value
    const metrics = container?.getScrollMetrics()
    if (metrics && metrics.viewportHeight > 0 && metrics.contentHeight - metrics.viewportHeight - metrics.scrollTop > 1) {
      container?.refreshBottomAnchor()
      turnListRef.value?.syncOffset()
      await nextTick()
      if (!isCurrent()) return
    }
  }
  // 同一次提交里去掉占位、展示已完成折叠/挂载/恢复的内容；静默呈现不触碰骨架。
  const paintedSpan = perfStart('session.listPainted')
  if (skeletonActive) showSkeleton.value = false
  displayedSessionId = sessionId
  markSessionRevealed(sessionId)
  if (!pendingScrollRestore) rememberContentAnchor()
  let painted = false
  const finishPaint = () => {
    if (painted) return
    painted = true
    paintedSpan?.end({ turns: visibleTurns.value.length })
    if (!isCurrentSessionView(sessionId, token) || revision !== presentationRevision) return
    traceSessionOpen(sessionId, 'panel:list-painted')
    endSessionOpenTrace(sessionId)
  }
  requestAnimationFrame(() => requestAnimationFrame(finishPaint))
  setTimeout(finishPaint, 250)
}

async function handleSessionChange(newSessionId: string | null, oldSessionId: string | null) {
  if (newSessionId === oldSessionId) return;
  const token = ++sessionChangeToken;
  cancelViewportAction()
  resetSyncState()
  presentationRevision += 1
  cancelHistoryLoad();
  cancelSkeletonWait();
  activePresentation = null;
  clearMountQueue();
  if (anchorRefreshTimer !== null) clearTimeout(anchorRefreshTimer);
  if (visibleCheckTimer !== null) clearTimeout(visibleCheckTimer);
  if (turnWindowIdleTimer !== null) clearTimeout(turnWindowIdleTimer);
  anchorRefreshTimer = visibleCheckTimer = turnWindowIdleTimer = null;
  if (scrollRestoreRetryTimer !== null) clearTimeout(scrollRestoreRetryTimer);
  scrollRestoreRetryTimer = null;
  pendingResyncToken = null;
  pendingResyncMeta = null;
  displayedSessionId = null;
  pendingScrollRestore = null;
  applyingScrollRestore = false;
  contentAnchor = null;
  isLoadingMore.value = false;
  scrollContainerRef.value?.clearUserScrollIntent?.();
  // 先使旧加载失效再释放订阅，迟到结果就不能把 unwatch 后的 loaded 重新置 true。
  syncWatchedSession(newSessionId);
  resetTitleFlag();
  currentSessionId.value = newSessionId;
  if (!newSessionId) {
    showSkeleton.value = false;
    isLoading.value = false;
    return;
  }
  const context = beginHistoryLoad(newSessionId, 'open');
  const state = sessionStore.getSessionState(newSessionId);
  hasMoreMessages.value = state.turnsHasMore ?? true;
  isLoading.value = true;
  resetLazyMountForOpen();
  // 不论有无缓存都立即回到固定占位：切换先遮住，等补拉事务完成或超时再展示。
  startSkeletonDisplay();
  context.diagnostics = { ...context.diagnostics, skeleton: 'initial' };
  traceSessionOpen(newSessionId, 'panel:start');
  const syncToken = state.loaded !== true ? beginSyncState() : null;
  try {
    const loading = loadSession(newSessionId, { context });
    if (syncToken !== null) {
      const timedOut = await waitForSyncOrTimeout(loading);
      if (timedOut && isCurrentSessionView(newSessionId, token)) {
        // 上限内没完成：先展示现有缓存/空态，但同步状态保持到 loading 收尾。
        syncTimedOut.value = true;
        await presentSessionMessages(newSessionId, token, { force: true });
        if (!isCurrentSessionView(newSessionId, token)) return;
      }
    }
    const loaded = await loading;
    if (!context.isCurrent() || !loaded) return;
    traceSessionOpen(newSessionId, 'panel:load-done');
    void refreshQueue(newSessionId);
    nextTick(() => {
      if (!isCurrentSessionView(newSessionId, token) || !currentSession.value) return;
      if (inputMessage.value?.isWaiting) {
        sessionStore.patchSessionSettings(currentSession.value.id, {
          referencedKbs: inputMessage.value.knowledgeBaseIds,
        });
        handleSendMessage(inputMessage.value);
      }
    });
  } catch (error) {
    if (!context.isCurrent()) return;
    console.error('加载会话失败:', error);
    notify.error('加载会话失败', getErrorMessage(error));
  } finally {
    finishHistoryLoad(context);
    if (syncToken !== null) endSyncState(syncToken);
    if (isCurrentSessionView(newSessionId, token)) {
      isLoading.value = false;
      traceSessionOpen(newSessionId, 'panel:loading-false');
      // 冷打开被重同步接管时，由重同步负责收口；其余情况在这里等待/收口首次呈现。
      if (pendingResyncToken !== token) {
        await presentSessionMessages(newSessionId, token);
        if (isCurrentSessionView(newSessionId, token) && context.diagnostics?.mode) {
          logCatchupSummary(
            newSessionId,
            context,
            context.diagnostics.mode === 'noop' ? 'noop' : 'applied',
          );
        }
      }
      if (isCurrentSessionView(newSessionId, token) && pendingResyncToken === token) {
        const pendingMeta = pendingResyncMeta
        pendingResyncToken = null;
        pendingResyncMeta = null;
        // open 已成功 → pending 只是自动校验，不再重开一轮快照；仍 dirty 才补跑。
        if (isSessionHistoryStale(newSessionId) || state.loaded !== true) {
          void resyncSessionHistory(newSessionId, pendingMeta ?? undefined);
        }
      }
    }
  }
}

// 已发出停止请求、等待回合收尾：给停止按钮一个即时的「停止中…」态。
// 后端 abort 是协作式的（正在跑的搜索要自己响应），点击到 turn_end 之间可能有几百毫秒——
// 没有这个状态时，用户会以为点击没生效而反复点。
const stopRequested = ref(false);

watch(isStreaming, (streaming) => {
  if (!streaming) stopRequested.value = false;
});

watch(currentSessionId, () => {
  stopRequested.value = false;
});

// 消息操作方法
function abortResponse() {
  if (!currentSessionId.value) return;
  if (isStreaming.value) stopRequested.value = true;
  apiService.cancelResponse(currentSessionId.value);
}

async function deleteTurnMessage(turn: Turn) {
  const sessionId = currentSessionId.value;
  const turnId = turn.id;
  if (syncInProgress.value || !sessionId || !turnId) return;
  try {
    if (
      await confirm(
        t('chat.panel.deleteTurnTitle'),
        t('chat.panel.deleteTurnDesc')
      )
    ) {
      if (currentSessionId.value === sessionId) {
        await apiService.deleteTurn(sessionId, turnId);
        // HTTP 删除不保证另有实时帧。和重答的 turn_delete 同路记账，兼容重放不能复活本地已删回合。
        if (sessionStore.getTurns(sessionId).some(item => item.id === turnId)) {
          applyLiveChunk(sessionStore, sessionId, { type: 'turn_delete', turnId });
        }
        // 展开状态按回合 id 前缀存放：回合没了就整批清掉，避免状态表残留
        clearDisclosureForTurn(turnId);
        toast.success(t('common.deleteSuccess'));
      }
    }
  } catch (error) {
    toast.error(t('common.error.deleteFailed'));
    console.error("删除本轮对话失败:", error);
  }
}

// 分支会话：以该回合（助手消息所在，必为完整一轮）为节点，复制出新会话并跳转过去
// 分支只复制主对话（工作流、子代理等历史不跟随），故先弹窗告知该取舍
// 分支中（branchingTurnId 非 null）：该回合分支按钮转圈、其余禁用——后端 fork 无进度
// 事件（附件目录整树拷贝可能秒级），禁用 + 守卫双保险防并发 fork 出两个分支
const branchingTurnId = ref<string | null>(null);

async function branchFromTurn(turn: Turn) {
  if (syncInProgress.value) return;
  if (props.disableBranch) return;
  if (!currentSessionId.value || !turn?.id) return;
  const confirmed = await confirm(
    t('chat.panel.branchConfirmTitle'),
    t('chat.panel.branchConfirmDesc'),
  );
  if (!confirmed) return;
  if (branchingTurnId.value) return;
  branchingTurnId.value = turn.id;
  try {
    const newSession = await apiService.branchSession(currentSessionId.value, {
      turnId: turn.id,
    });
    // 分支继承源目录：后端会把写时注册的目录分组回带，先补进分组缓存再写会话，
    // 否则侧栏目录模式会先把分支会话归到「通用」桶。
    if (newSession.projectGroup) {
      useSessionGroupStore().upsertProjectGroup(newSession.projectGroup);
    }
    sessionStore.setSession(newSession);
    toast.success(t('chat.panel.branchSuccess'));
    router.replace({ name: 'Chat', params: { sessionId: newSession.id } });
  } catch (error) {
    toast.error(getErrorMessage(error) || t('chat.panel.branchFailed'));
    console.error("分支会话失败:", error);
  } finally {
    branchingTurnId.value = null;
  }
}

type MessageActionTarget = TurnContent | ReturnType<typeof toUserMessageView> | null

async function copyMessage(block: MessageActionTarget) {
  try {
    // 无 assistant 块（如立即报错无任何产出）→ 复制空内容
    if (!block) {
      await writeTextToClipboard("");
      return;
    }

    // 纯空白块（上游占位 item）不当作可复制内容：复制空串而不是一个空格
    if (hasVisibleText(block.content)) {
      const ok = await writeTextToClipboard(block.content as string);
      if (ok) toast.success(t('common.copySuccess'));
      else toast.error(t('common.copyFailed'));
    }
  } catch (error) {
    console.error("复制消息失败:", error);
    toast.error(t('common.copyFailed'));
  }
}

/** 按命令名（及 /goal 子动作）选择成功文案；执行逻辑仍在后端，这里只管提示。 */
function localCommandSuccessKey(command: LocalSlashCommand): string {
  if (command.name !== 'goal') return 'chat.memo.compressStarted';
  const verb = command.objective?.trim().split(/\s+/)[0]?.toLowerCase();
  if (verb === 'clear') return 'chat.command.goalCleared';
  if (verb === 'pause') return 'chat.command.goalPaused';
  if (verb === 'resume') return 'chat.command.goalResumed';
  return 'chat.command.goalSet';
}

/**
 * 发送本地斜杠命令（/compact、/compress、/goal 及其子命令）。
 *
 * 执行逻辑只留在后端：这里仍走统一的 `/chat/stream` 入口，由后端在落库/建流前识别
 * 本地命令并转手动压缩或目标变更。前端只负责前置门控（流式中/附件）与结果提示，
 * 保证"命令文本不落库、不进 LLM"的定义只有后端一处（也便于未来命令插件化）。
 *
 * @returns 服务端是否已接受（命令执行成功 / fallthrough 正常建流）。
 *   失败返回 false，调用方据此决定是否清空输入（失败时输入原样保留）。
 */
async function sendLocalSlashCommand(
  command: LocalSlashCommand,
  fileCount: number,
  originalContent: string,
): Promise<boolean> {
  const sessionId = currentSessionId.value;
  if (!sessionId) return false;
  if (fileCount > 0) {
    toast.warning(t('chat.command.attachmentsNotSupported'));
    return false;
  }
  if (isStreaming.value || sessionStore.sessionIsCompressing(sessionId)) {
    toast.warning(t('chat.memo.streamingWarning'));
    return false;
  }
  try {
    // 统一入口：后端 ChatController 在写用户消息前识别并执行本地命令。
    // 命中时响应体带 localCommand，且不会产生 user/message 或对话回合。
    const res = await apiService.chat({
      sessionId,
      userMessage: { content: originalContent },
    });
    if (res?.localCommand) {
      toast.success(t(localCommandSuccessKey(command)));
      return true;
    }
    // 理论上不会走到：后端词表未同步（前端识别为命令、后端按普通消息处理）。
    // 此时已正常建流，交给 SSE 驱动，不额外提示。
    console.warn(
      `[local-command] backend did not intercept /${command.name}`,
    );
    return true;
  } catch (error) {
    const msg = getErrorMessage(error);
    if (
      getApiErrorStatus(error) === 409 ||
      msg.includes('busy') ||
      msg.includes('STREAMING')
    ) {
      toast.warning(t('chat.memo.streamingWarning'));
    } else {
      const fallback = command.name === 'goal'
        ? t('chat.command.goalError')
        : t('chat.memo.compressFailed');
      toast.error(msg || fallback);
    }
    return false;
  }
}

/**
 * 输入区当前配置的回合级快照（发送/重答共用）。
 *
 * 后端 normalizeTurnSettingsOverride 会再校验一次；这里只负责“把 UI 当前值带过去”，
 * 保证改完设置立刻发送时本回合一定按输入区显示值执行。
 */
function buildSettingsOverride(sid: string): ChatSettingsOverride {
  const session = currentSession.value;
  const settings = session?.settings as SessionSettingsView | undefined;
  const rawSandboxMode = settings?.sandboxMode;
  const sandboxMode =
    rawSandboxMode === undefined
      ? undefined
      : capabilities.normalize(rawSandboxMode);
  const thinkingEffort = session?.settings?.thinkingEffort;
  const maxTokensLimit = settings?.maxTokensLimit;
  // 会话未绑定时带智能体默认模型，保证本回合与输入区显示一致
  const modelId = session?.modelId || session?.agent?.modelId;

  return {
    ...(modelId ? { modelId } : {}),
    ...(typeof thinkingEffort === 'string' ? { thinkingEffort } : {}),
    // null = 用户显式恢复“不限”，必须进入覆盖，否则后端会沿用旧的持久化上限
    ...(typeof maxTokensLimit === 'number' || maxTokensLimit === null
      ? { maxTokensLimit }
      : {}),
    ...(sandboxMode ? { sandboxMode } : {}),
    planEnabled: sessionStore.sessionPlanEnabled(sid),
  };
}

/** 发送那一刻的正文/附件快照（成功清空与"等待期间是否续写"的判定基准） */
interface SentComposerSnapshot {
  content: string;
  files: ChatFileView[];
}

/**
 * 服务端确认接收后的收尾：清空输入框。
 * - 会话已切走：不动（草稿留在原会话）
 * - 等待期间用户续写正文/增删附件：保留当前内容（不能吞掉新输入）
 * - 编辑态发送：先退出编辑模式再清空
 */
function finishAcceptedSend(
  sent: SentComposerSnapshot,
  sessionIdAtSend: string | null,
  editTurnId: string | undefined,
): void {
  if (currentSessionId.value !== sessionIdAtSend) return;
  const shouldClear = shouldClearComposerAfterSend({
    currentContent: inputMessage.value.content,
    sentContent: sent.content,
    currentFiles: inputMessage.value.files,
    sentFiles: sent.files,
  });
  if (!shouldClear) return;
  if (editTurnId) exitEditMode();
  clearInputMessage();
  // 与旧的"发送即清空 + focus"手感对齐：成功后把焦点还给编辑器
  void nextTick(() => chatInputRef.value?.focus());
}

/**
 * 个人助理「新对话」：写入 assistant/segment 边界，并按需重载时间线。
 * 返回 true 表示可以继续发送首条消息（noop 也算可发送）。
 */
async function startNewAssistantConversation(
  options: { showToast?: boolean } = {},
): Promise<boolean> {
  if (!props.assistantMode || startingNewAssistantConversation.value) return false;
  if (isStreaming.value) {
    toast.warning(t('assistant.newConversationBusy'));
    return false;
  }

  const showToast = options.showToast !== false;
  startingNewAssistantConversation.value = true;
  try {
    const result = await apiService.startNewAssistantSegment();
    if (!result.noop) {
      try {
        await reloadHistory(ASSISTANT_SESSION_ID);
      } catch (error) {
        // 分段已经写入成功；刷新失败只影响分隔线的即时展示，不阻塞首条消息发送。
        console.error('刷新助理新对话时间线失败:', error);
      }
    }
    if (showToast) {
      if (result.noop) {
        toast.info(t('assistant.newConversationEmpty'));
      } else {
        toast.success(t('assistant.newConversationSuccess'));
      }
    }
    return true;
  } catch (err) {
    if (getApiErrorStatus(err) === 409) {
      toast.warning(t('assistant.newConversationBusy'));
    } else {
      const e = err as { response?: { data?: { error?: string } }; message?: string };
      toast.error(
        t('assistant.channel.failed', {
          error: e?.response?.data?.error || e?.message || String(err),
        }),
      );
    }
    return false;
  } finally {
    startingNewAssistantConversation.value = false;
  }
}

/**
 * 正常消息发送路径（不含命令拦截）：/new 首条消息也复用这里，
 * 因此保留 flushSession、settingsOverride、队列/pending 和失败保留输入的行为。
 */
async function sendChatMessage(options: {
  content: string;
  files: ChatFileView[];
  knowledgeBaseIds?: string[];
  delivery?: InputMessageState['delivery'];
  sentSnapshot: SentComposerSnapshot;
  sessionIdAtSend: string | null;
  editTurnId?: string;
}): Promise<void> {
  let pendingSid: string | null = null;
  try {
    // 全局默认对话模型已移除：会话已加载且会话/智能体都无模型时，先让用户选择；
    // session 仍为 null 表示详情未就绪，不拦（后端会按持久化会话解析）。
    const session = currentSession.value;
    if (session && !session.modelId && !session.agent?.modelId) {
      toast.warning(t('chat.panel.modelRequired'));
      return;
    }

    // 准备消息数据（上传文件等）。这里不再清空输入——失败时要原样保留。
    const prepared = await prepareNewMessage(
      options.content,
      options.files,
      null,
      options.knowledgeBaseIds,
    );

    // 如果是编辑模式，需要处理替换逻辑
    // replaceTurnId 已由 enterEditMode 定位好(回合外壳 id=turnId),直接使用,无需反查。
    // 整轮删除完全由 replaceTurnId 触发后端 turn/delete + 新建回合——旧版在这里
    // 前端删除「该回合的扁平消息」(getMessages+deleteMessage),回合制后该数组恒空,
    // 循环从未执行过,已按死代码清除。
    const replaceTurnId =
      options.editTurnId && currentSessionId.value ? options.editTurnId : undefined;

    // 发起流式请求（后端会自动创建消息并启动流）
    // 发送链路独立:只调 apiService.chat 发起,不订阅、不处理事件;
    // 发送后的事件由常驻接收链路(唯一 receiver)消费。
    if (currentSessionId.value) {
      const sid = currentSessionId.value;
      // 入队/直发都带冻结快照：后端忙碌时随队列项保存，空闲时只影响本回合。
      const settingsOverride = buildSettingsOverride(sid);

      // 发送前先等配置落盘：避免“改完模型立刻发送”仍读到旧持久化值。
      // 保存失败不阻塞发送——本回合有 settingsOverride 兜底。
      await flushSession(sid);

      // 已知本会话在流式中：不要用 pending 覆盖 running，也不触发"新消息"动画
      const alreadyStreaming = sessionStore.sessionIsStreaming(sid);
      expectingNewMessage = !alreadyStreaming;
      if (!alreadyStreaming) {
        sessionStore.setStreamStatus(sid, "pending");
        pendingSid = sid;
      }
      const payload: ChatStreamParams = {
        sessionId: sid,
        userMessage: {
          content: prepared.content,
          files: prepared.files,
          replaceTurnId,
          knowledgeBaseIds: prepared.knowledgeBaseIds,
        },
        ...(Object.keys(settingsOverride).length > 0
          ? { settingsOverride }
          : {}),
        // 忙碌时的投递时机（queue/inject/interrupt）；空闲时后端忽略。
        ...(options.delivery ? { delivery: options.delivery } : {}),
      };
      const response = props.sendHandler
        ? await props.sendHandler(payload)
        : await apiService.chat(payload);

      // 后端判定忙碌：已进入服务端队列，本窗口撤销 pending/入场动画，
      // 并以快照为准（queue_updated 可能晚于 HTTP 响应到达）。
      if (response?.queued) {
        expectingNewMessage = false;
        if (
          !alreadyStreaming &&
          sessionStore.peekStreamStatus(sid) === "pending"
        ) {
          sessionStore.setStreamStatus(sid, "idle");
        }
        pendingSid = null;
        void refreshQueue(sid);
      }

      // 服务端已确认接收：此时才清空输入（成功即清，失败保留）
      finishAcceptedSend(
        options.sentSnapshot,
        options.sessionIdAtSend,
        options.editTurnId,
      );
    }
  } catch (error) {
    // 发送失败：输入框从未清空，正文/附件原样保留，用户可直接重试。
    // 这里只撤销发送中的瞬态（pending / 入场动画）。
    if (pendingSid && sessionStore.peekStreamStatus(pendingSid) === "pending") {
      sessionStore.setStreamStatus(pendingSid, "idle");
    }
    expectingNewMessage = false;
    throw error;
  }
}

/**
 * 处理发送消息
 * 合并消息创建和流式启动为一个原子操作。
 *
 * 输入框不再由 ChatInput 自行清空：只有服务端确认接收（started / queued /
 * 本地命令执行成功）后才在这里清空。任何失败（网络、校验、命令被拒、附件上传失败）
 * 都原样保留正文与附件，用户可直接重试；等待期间 sendPending 驱动按钮 loading。
 */
async function handleSendMessage(payload?: InputMessageState) {
  // 只读模式（子代理会话）防御性拦截：发送按钮已禁用、Enter 已拦，
  // 此处兜住队列回填/isWaiting 自动发送等旁路。
  if (props.readonly || syncInProgress.value) return;
  const data = payload;
  if (!data || (!data.content?.trim() && !data.files.length)) return;

  const { content, files, knowledgeBaseIds } = data;
  const sessionIdAtSend = currentSessionId.value;
  const sentSnapshot: SentComposerSnapshot = { content, files: [...files] };
  // 编辑态先不退出：发送失败时用户需要留在编辑态重试；成功后再由收尾逻辑退出
  const editTurnId = editMode.value?.turnId;

  sendPending.value = true;
  try {
    // 辅助对话命令（/side、/btw）：App 层动作——新建子会话并可选发送首条消息，
    // 不进入主会话消息/流。必须早于本地命令与流式入队拦截（父会话流式中也允许）。
    const sideCommand = parseSideChatCommand(content);
    if (sideCommand) {
      // 辅助对话面板自身不允许再开下一层：消费命令并提示，不发给模型
      if (
        props.disableSideChat ||
        currentSession.value?.sessionType === 'side_chat'
      ) {
        toast.warning(t('chat.command.sideChatNestedUnsupported'));
        return;
      }
      // 附件/KB 引用/编辑态不消费，沿原发送路径处理
      if (
        !editTurnId &&
        files.length === 0 &&
        !(knowledgeBaseIds?.length) &&
        currentSessionId.value
      ) {
        const created = await createSideChat(currentSessionId.value, {
          firstText: sideCommand.text,
        });
        if (created) {
          finishAcceptedSend(sentSnapshot, sessionIdAtSend, editTurnId);
        }
        return;
      }
    }

    // 个人助理 `/new`：先写 assistant/segment 边界，再把命令后的文字作为首条消息发送。
    // 仅 assistant 页消费；不写入用户消息历史。
    const newConversation = parseNewAssistantConversationCommand(content);
    if (newConversation && props.assistantMode) {
      if (files.length || knowledgeBaseIds?.length || editTurnId) {
        toast.warning(t('chat.command.attachmentsNotSupported'));
        return;
      }
      const ready = await startNewAssistantConversation({
        showToast: !newConversation.text,
      });
      if (!ready) return;
      if (!newConversation.text) {
        finishAcceptedSend(sentSnapshot, sessionIdAtSend, editTurnId);
        return;
      }
      await sendChatMessage({
        content: newConversation.text,
        files: [],
        sentSnapshot,
        sessionIdAtSend,
        editTurnId: undefined,
      });
      return;
    }

    // 本地斜杠命令（/compact、/goal）：控制指令，直接执行，不进消息队列、不发模型。
    // 必须在"流式入队"之前拦截——否则命令会被当成普通文本排队，流结束后再发给模型。
    const localCommand = parseLocalSlashCommand(content);
    if (localCommand) {
      // 辅助对话不提供目标循环：子会话只做旁支问答，避免隐藏会话里跑后台 goal
      if (
        localCommand.name === 'goal' &&
        (props.disableSideChat ||
          currentSession.value?.sessionType === 'side_chat')
      ) {
        toast.warning(t('chat.command.goalSideChatUnsupported'));
        return;
      }
      if (localCommand.name === 'goal') {
        const sid = currentSessionId.value;
        // 计划模式与目标循环互斥：两者都会改写回合编排，交给后端之前先拦下
        if (sid && sessionStore.sessionPlanEnabled(sid)) {
          toast.warning(t('chat.command.goalPlanConflict'));
          return;
        }
        // /goal 无参数 = 空目标：后端不接收，提示用户补齐后重发
        if (!localCommand.objective) {
          toast.warning(t('chat.command.goalRequiresObjective'));
          return;
        }
      }
      const accepted = await sendLocalSlashCommand(localCommand, files.length, content);
      if (accepted) {
        finishAcceptedSend(sentSnapshot, sessionIdAtSend, editTurnId);
      }
      return;
    }

    await sendChatMessage({
      content,
      files,
      knowledgeBaseIds,
      delivery: data.delivery,
      sentSnapshot,
      sessionIdAtSend,
      editTurnId,
    });
  } catch (error) {
    // 发送失败：输入框从未清空，正文/附件原样保留，用户可直接重试。
    // 这里只撤销发送中的瞬态（isWaiting / pending / 入场动画）。
    if (data.isWaiting) data.isWaiting = false;
    expectingNewMessage = false;
    notify.error(t('chat.panel.sendMessageFailed'), getErrorMessage(error));
  } finally {
    sendPending.value = false;
  }
}

/** 队列操作统一错误提示（409/404 时以服务端快照为准） */
function reportQueueError(error: unknown) {
  notify.error(t('chat.queue.operationFailed'), getErrorMessage(error));
}

/**
 * 撤回排队消息。
 * 409 = 已被其他窗口/回合启动：刷新快照，提示用户。
 */
async function handleRemoveQueued(id: string) {
  if (!currentSessionId.value) return;
  const sid = currentSessionId.value;
  try {
    const snapshot = await apiService.removeSessionQueueItem(sid, id);
    sessionStore.applyQueueSnapshot(sid, snapshot);
  } catch (error) {
    void refreshQueue(sid);
    reportQueueError(error);
  }
}

/**
 * 编辑排队消息：先服务端撤回，再回填输入框。
 * 撤回失败（已开始发送）时不回填，避免同一内容被发两次。
 */
async function handleEditQueued(item: QueuedMessage) {
  if (!currentSessionId.value) return;
  const sid = currentSessionId.value;
  try {
    const snapshot = await apiService.removeSessionQueueItem(sid, item.id);
    sessionStore.applyQueueSnapshot(sid, snapshot);
  } catch (error) {
    void refreshQueue(sid);
    reportQueueError(error);
    return;
  }

  const inputMsg = {
    content: item.content,
    files: item.files,
    knowledgeBaseIds: item.knowledgeBaseIds,
    isWaiting: false,
    // 队列只存序列化文本：按 `> ` 行派生 span，回填后仍是可删除的 chip
    quotes: deriveQuoteSpans(item.content),
  };
  // 排队时正在编辑上一轮：回填时一并恢复编辑模式，否则重发会退化成新回合
  if (item.replaceTurnId) {
    editMode.value = { turnId: item.replaceTurnId, inputMessage: inputMsg };
  }
  inputMessage.value = inputMsg;
}

/** 失败项重试 = 立即发送（后端把 failed 恢复为 queued 并提升到队首） */
async function handleRetryQueued(id: string) {
  await handleSendNow(id);
}

/** 用户显式继续：解除服务端暂停并恢复消费 */
async function handleContinueQueue() {
  if (!currentSessionId.value) return;
  const sid = currentSessionId.value;
  try {
    const snapshot = await apiService.resumeSessionQueue(sid);
    sessionStore.applyQueueSnapshot(sid, snapshot);
  } catch (error) {
    reportQueueError(error);
  }
}

/** 手动暂停：只影响后续自动消费，不打断当前回合 */
async function handlePauseQueue() {
  if (!currentSessionId.value) return;
  const sid = currentSessionId.value;
  try {
    const snapshot = await apiService.pauseSessionQueue(sid);
    sessionStore.applyQueueSnapshot(sid, snapshot);
  } catch (error) {
    reportQueueError(error);
  }
}

/** 队列排序：可移动区间由服务端校验（running 之后、failed 之前） */
async function handleMoveQueued(id: string, direction: -1 | 1) {
  if (!currentSessionId.value) return;
  const sid = currentSessionId.value;
  try {
    const snapshot = await apiService.reorderSessionQueue(sid, id, direction);
    sessionStore.applyQueueSnapshot(sid, snapshot);
  } catch (error) {
    reportQueueError(error);
  }
}

async function handleSetQueueDelivery(id: string, mode: 'queue' | 'inject' | 'interrupt') {
  if (!currentSessionId.value) return;
  const sid = currentSessionId.value;
  try {
    const snapshot = await apiService.setSessionQueueItemDelivery(sid, id, mode);
    sessionStore.applyQueueSnapshot(sid, snapshot);
  } catch (error) {
    reportQueueError(error);
  }
}

/**
 * 立即发送：服务端负责提升目标；当前回合运行时会先停止，
 * 终态后优先发送该条（前端不再维护 promotion 状态）。
 */
async function handleSendNow(id: string) {
  if (!currentSessionId.value) return;
  const sid = currentSessionId.value;
  const item = messageQueue.value.find(m => m.id === id);
  if (!item || item.status === 'running') return;
  try {
    const snapshot = await apiService.sendSessionQueueItemNow(sid, id);
    sessionStore.applyQueueSnapshot(sid, snapshot);
  } catch (error) {
    void refreshQueue(sid);
    reportQueueError(error);
  }
}

/**
 * 进入编辑模式以重新生成消息
 * TurnItem 已直接传入整轮 turn(渲染链路传递,零反查),
 * enterEditMode 直接用 turn.id 作为被编辑回合外壳 id。
 */
function generateResponse(turn: Turn) {
  if (syncInProgress.value) return;
  const user = (turn?.messages || []).find(
    (m) => m.role === "user" && !isHiddenBlock(m),
  );
  if (!user) return;
  // 用户消息束 → 编辑视图（跨块聚合文本/附件），enterEditMode 消费
  enterEditMode(toUserMessageView(user), turn.id)
}

/**
 * 重新生成响应（整轮次重答：删除旧轮次 + 正常回答流程，overwrite 模式）
 * TurnItem 已直接传入整轮 turn,用户块与回合外壳 id 均从 turn 直接取(零反查),
 * replaceTurnId = turn.id 触发后端 turn/delete 旧轮次 + 新建回合。
 */
function regenerateResponse(turn: Turn) {
  if (syncInProgress.value) return;
  const session = currentSession.value;
  if (session && !session.modelId && !session.agent?.modelId) {
    toast.warning(t('chat.panel.modelRequired'));
    return;
  }
  const user = (turn?.messages || []).find(
    (m) => m.role === "user" && !isHiddenBlock(m),
  );
  if (!user) return;
  // 用户消息束 → 可见视图：跨块聚合可见正文/附件；注入块（origin='system' 系统提示、
  // kb-ref KB 引用）不入正文——重答只重发用户原始输入，系统注入由后端按当前模式重新派生
  const view = toUserMessageView(user);
  if (!view) return;
  const userContent = view.content;
  const files = toPayloadFileRefs(view.files || []);
  // KB 引用重发：kb-ref 块是唯一事实源（与 chips/编辑回填同源），历史数据回退 metadata
  const knowledgeBaseIds = collectReferencedKbs(user).map((kb) => kb.id);

  const replaceTurnId = turn.id;

  nextTick(async () => {
    // 重答同「发消息」：取回跟随并贴底（新回合从底部重新长起）
    scrollContainerRef.value?.setFollowing(true);
    immediateScrollToBottom();
    const sid = currentSessionId.value;
    if (!sid) return;

    // 发送链路独立:只调发起接口(重答=replaceTurnId 触发 turn/delete+新建),
    // 不订阅、不处理事件;事件由常驻接收链路(唯一 receiver)消费。
    // 与普通发送一致：先 flush 配置，再带回合级快照，避免“改完模型马上重答”仍用旧值。
    // Bot 会话必须走 sendHandler（/bot-admin/sessions/:id/messages），否则会绕过 Bot 侧
    // 的 agent/model enrich，行为与正常发送不一致。
    const settingsOverride = buildSettingsOverride(sid);
    sessionStore.setStreamStatus(sid, "pending");
    await flushSession(sid);
    const payload: ChatStreamParams = {
      sessionId: sid,
      userMessage: {
        content: userContent,
        files,
        replaceTurnId,
        knowledgeBaseIds,
      },
      ...(Object.keys(settingsOverride).length > 0 ? { settingsOverride } : {}),
    };
    if (props.sendHandler) {
      await props.sendHandler(payload);
    } else {
      await apiService.chat(payload);
    }
  });
}

// 将方法暴露给父组件
// （旧 subscribeToActiveStream 已删：接收唯一链路是 useSessionEvents 的
//   streamEventHub.subscribeAll——常驻、按 sessionId 路由，本组件无需再"订阅活跃流"）
/**
 * 强制从服务端重建当前会话时间线（个人助理「新对话」后调用）。
 * 先让缓存门禁失效，再走带内快照整页重载；live 事件照常由常驻链路接管。
 */
async function reloadHistory(sessionId = currentSessionId.value) {
  if (!sessionId || !isCurrentSessionView(sessionId, sessionChangeToken)) return
  invalidateSessionHistory(sessionStore, sessionId)
  await loadMessages(sessionId, { isInitial: true, skipIncremental: true })
}

defineExpose({
  sendMessage: handleSendMessage,
  startNewAssistantConversation,
  loadMessages,
  reloadHistory,
  visibleTurns,
  virtualReadingId: computed(() => turnVirtualEnabled.value ? turnListRef.value?.readingId ?? null : undefined),
  isStreaming,
  scrollToMessage,
  getScrollElement: () => scrollContainerRef.value?.getScrollElement?.() || null, // 提供获取滚动元素的方法
  insertText: (text: string) => chatInputRef.value?.insertText(text),
  insertBadge: (data: SnipData) => chatInputRef.value?.insertBadge(data),
  attachFiles: (files: File[]) => chatInputRef.value?.attachFiles(files),
});

/**
 * 滚动到指定消息（大纲/引用跳转）。
 *
 * 点击大纲是明确的「离开底部去读历史」用户导航，必须登记用户意图：否则状态机
 * 把它当程序化滚动（保持原有 following），跳转途中的内容撑高就被当成「新内容」
 * 贴回底部——远距离跳转被立刻撤销；近距离因为不触发高度变化，侥幸正常。
 *
 * 落点校正做有界多轮：屏外回合带 content-visibility，真实高度要等进入视口才展开，
 * 且每新展开一行都会再把目标推走一次，单轮校正不足以收敛。
 *
 * **不能用 `offsetTop` 定位**：TurnItem 根节点带 `content-visibility: auto`，
 * 未渲染的回合按 `contain-intrinsic-size` 的估算值参与布局，实测 offsetTop 会从
 * 2180 变成 20920（差 10 倍）。起点改用「目标元素相对容器顶部的实测偏移 + 当前
 * scrollTop」推出，这个值来自真实渲染几何，不受估算影响；后续的多轮校正本来就用
 * getBoundingClientRect，两者口径一致。
 */
const SCROLL_TO_MESSAGE_MAX_CORRECTIONS = 4

/** 系统「减少动态效果」：跳转不做平滑滚动（behavior 回落 auto） */
const prefersReducedMotion = () =>
  window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true

async function scrollToMessage(messageId: string) {
  // 大纲跳转是明确的导航：挂载/滚动期间不要让旧锚点做补偿
  contentAnchor = null
  // 懒挂载下目标回合可能还是占位：只挂载目标附近窗口（不全量，避免重建整个长会话）
  const targetTurn = visibleTurns.value.find((t) =>
    (t.messages ?? []).some((m) => m.messageId === messageId),
  )
  if (!targetTurn) return
  cancelViewportAction()
  const revision = viewportRevision
  if (turnVirtualEnabled.value) {
    const port = scrollContainerRef.value
    if (!port) return
    port.clearUserScrollIntent()
    port.setFollowing(false)
    // 近跳保持正常选窗，避免提前换成目标窗口导致起点消失。远跳和减少动态效果直接定位。
    const motion = prefersReducedMotion() ? null : turnListRef.value?.animateNearby(targetTurn.id)
    if (motion) {
      if (!(await motion)) return
    } else {
      windowTargetId.value = targetTurn.id
      await nextTick()
      if (panelDisposed || revision !== viewportRevision) return
      alignWindowAnchor({ id: targetTurn.id, top: 0 })
      releaseWindowTarget()
      await nextTick()
    }
    if (revision === viewportRevision && !panelDisposed) {
      const metrics = port.getScrollMetrics()
      if (metrics && metrics.contentHeight - metrics.viewportHeight - metrics.scrollTop <= 1) port.setFollowing(true)
    }
    return
  }
  if (legacyWindow.value && !mountedTurnIds.value.has(targetTurn.id)) {
    await mountTurnsAround(targetTurn.id)
    if (panelDisposed || revision !== viewportRevision) return
  }

  // 使用外层容器作为滚动上下文
  const container = scrollContainerRef.value?.getScrollElement?.() || null;

  if (!container) {
    console.warn('[ChatPanel] 未找到滚动容器')
    return
  }

  // 在容器中查找目标消息元素
  const targetElement = container.querySelector(`[data-message-id="${messageId}"]`)
  if (!targetElement) {
    console.warn(`[ChatPanel] 未找到消息元素: ${messageId}`)
    return
  }

  const anchor = scrollContainerRef.value
  const behavior = prefersReducedMotion() ? 'auto' : 'smooth'
  // 目标相对容器顶部的实测偏移；跳转落地后用它校正（屏外回合展开会推走目标）
  const driftToTarget = () =>
    targetElement.getBoundingClientRect().top - container.getBoundingClientRect().top

  // 先取走滚动权，再用容器级滚动（避免 scrollIntoView 导致整个页面位移）。
  // 起点用「实测偏移 + 当前 scrollTop」而非 offsetTop：后者在 content-visibility 下
  // 对未渲染回合返回按 contain-intrinsic-size 估算的位置（实测可差 10 倍）。
  anchor?.markUserIntent?.('awayFromBottom')
  const targetTop = container.scrollTop + driftToTarget()
  container.scrollTo({ top: Math.max(0, targetTop), behavior })

  let corrections = 0
  const correct = () => {
    if (revision !== viewportRevision || panelDisposed || !targetElement.isConnected) return
    const drift = driftToTarget()
    if (Math.abs(drift) <= 2) return
    if (corrections >= SCROLL_TO_MESSAGE_MAX_CORRECTIONS) return
    corrections += 1
    anchor?.markUserIntent?.('awayFromBottom')
    container.scrollBy({ top: drift, behavior })
    // 每轮等滚动再次停稳后重测，直到落在容差内或用尽轮次
    container.addEventListener('scrollend', correct, { once: true })
    // 瞬时滚动可能在监听器挂上之前就结束了，补一次定时器重测
    if (behavior === 'auto') window.setTimeout(correct, 0)
  }
  container.addEventListener('scrollend', correct, { once: true })
  if (behavior === 'auto') window.setTimeout(correct, 0)
}

</script>

<style scoped>
/* translateZ(0)/will-change 的用途是滚动性能与 sticky 跟手（让滚动容器独立成层，
   相关经验见 CODELY.md「滚动容器强制合成」），不是像素对齐手段——像素对齐走
   CSS 整数设计值，勿删亦勿仿此做法去做对齐 */
.chat-scroll-container {
  will-change: transform;
  transform: translateZ(0);
  contain: layout style paint;
  transition: opacity 0.3s ease;
}

/* 切换占位固定盖在消息区上方；底层内容先挂载并写回 scrollTop，但滑块在揭开前不可见。 */
.chat-scroll-container--switching {
  scrollbar-color: transparent transparent;
}
.chat-scroll-container--switching::-webkit-scrollbar-thumb,
.chat-scroll-container--switching.is-scrolling::-webkit-scrollbar-thumb,
.chat-scroll-container--switching.is-hovering::-webkit-scrollbar-thumb {
  background-color: transparent !important;
  transition: none;
}
.session-switch-skeleton {
  pointer-events: auto;
  user-select: none;
}
.session-switch-skeleton__status {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  margin-top: 18px;
  color: var(--gd-color-text-subtle);
  font-size: 12px;
}
.chat-sync-indicator {
  position: absolute;
  top: 10px;
  left: 50%;
  z-index: 40;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 12px;
  border: 1px solid var(--gd-color-border);
  border-radius: 999px;
  background: color-mix(in srgb, var(--gd-color-surface) 88%, transparent);
  backdrop-filter: blur(10px);
  color: var(--gd-color-text-subtle);
  font-size: 12px;
  pointer-events: none;
  transform: translateX(-50%);
}

.history-hint {
  position: absolute;
  inset: 0 0 auto;
  height: 20px;
  line-height: 20px;
  pointer-events: none;
}

/* 懒挂载占位：只占高度，不创建组件树；进入视口附近后替换为 TurnItem。
   顶部两条 shimmer 线条明确表示“还在加载”，避免被误认为内容缺失。

   盒模型必须与 .turn-wrapper 对齐（TurnItem.vue）：那里是 margin 20px/25px、
   content-box + padding-inline 4px/-4px。占位沿用同样的上下外边距，相邻元素的
   外边距折叠行为才一致；否则每次卸载/挂载都会改变列表总高度（20+25px/回合），
   表现为滚动位置跳动。box-sizing: border-box 让内联 height 直接等于回合内容高度，
   padding-top 只吃掉占位内部空间，不再额外增加高度。 */
.turn-placeholder {
  width: 100%;
  box-sizing: border-box;
  pointer-events: none;
  padding-top: 10px;
  padding-inline: 4px;
  margin-top: 20px;
  margin-bottom: 25px;
  margin-inline: -4px;
  overflow: hidden;
}

.turn-placeholder__skeleton {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.turn-placeholder__line {
  height: 12px;
  border-radius: 6px;
  background: linear-gradient(90deg,
      rgba(127, 127, 127, 0.08) 0%,
      rgba(127, 127, 127, 0.2) 50%,
      rgba(127, 127, 127, 0.08) 100%);
  background-size: 200% 100%;
  animation: turn-placeholder-shimmer 1.4s linear infinite;
}

@keyframes turn-placeholder-shimmer {
  0% {
    background-position: 200% 0;
  }

  100% {
    background-position: -200% 0;
  }
}

/* 消息行：flex row；撑满剩余高度（flex:1 0 auto），消息列拉伸对齐 */
.scroll-inner {
  display: flex;
  align-items: stretch;
  flex: 1 0 auto;
  min-width: 0;
}

/* 消息列：basis = 目标宽（不塌零），shrink 权重小 → 几乎不缩；
   空间不足时负空间几乎全由占位承担，占位缩到 0 后消息才缩。
   position:relative 让 absolute 骨架屏相对消息列宽（随避让让出） */
.scroll-main {
  position: relative;
  flex: 1 1 var(--gd-chat-column-width);
  min-width: 0;
  display: flex;
  flex-direction: column;
}

/* 对话列宽度：唯一真相是 --gd-chat-column-width（style.css）。
   原先写 Tailwind 的 max-w-186，类名即尺寸——改名/换刻度就静默失效，故收成本语义类。
   JS 侧镜像见 ChatPage.vue 的 MSG_MAX_WIDTH，改 token 时同步。 */
.chat-column {
  max-width: var(--gd-chat-column-width);
}

/* 避让占位（消息行右端 = 滚动条左侧）：shrink 权重极大（100×268）
   优先承担压缩；flex-basis 0↔268 过渡 */
.aside-bleed-col {
  flex-grow: 0;
  flex-shrink: 100;
  min-width: 0;
  transition: flex-basis 0.3s cubic-bezier(0.4, 0, 0.2, 1);
}

/* 输入区在 scroll-main 内（消息列统一避让，无需独立占位） */

/* 输入区合成层：修「贴底 ⇄ 离底」时输入区底部「＋」图标跳 1px 并发虚。
 *
 * 两个状态的几何差：.chat-input-area 是 sticky bottom-0 且位于滚动内容里——
 *   贴底时它落在**内容末端的静态位置**；离底后由 sticky 吸附到滚动容器底。
 * 内容高度是小数（实测 1714.1px，行盒 24.5px 累加），滚动容器的 scrollable
 * overflow 又比内容盒多一截小数（实测多 0.3px，鼠标滚到极限后内容底边距容器底
 * 还有 0.3px）。两态因此相差 0.3 CSS px。
 * 0.3 CSS px @125% = 0.375 设备像素，正好让内部「＋」图标跨过设备像素边界整像素
 * 重栅格化——实测贴底 vs 上滚 1px 的图标区域有 93 个像素不同，错位量恰好 1 设备像素。
 *
 * will-change: transform 把输入区提升为合成层，位置由设备像素对齐，两态渲染完全一致
 * （同条件 diff 实测降为 0，重复 3 次稳定）。
 * 不要改成 transform: translateZ(0)：3D 变换层由合成器按亚像素平移，实测无效；
 * 也不要加带偏移量的 transform——125% 下会让输入区整体发虚（见上方「亚像素决策记录」）。 */
.chat-input-area {
  will-change: transform;
}

/* aside 进出场：淡入淡出 + 滑移（缩放/右移） */
.aside-fade-enter-active,
.aside-fade-leave-active {
  transition: opacity 0.35s ease, transform 0.35s cubic-bezier(0.4, 0, 0.2, 1);
  transform-origin: top right;
}

.aside-fade-enter-from,
.aside-fade-leave-to {
  opacity: 0;
  transform: scale(0.92) translateX(8px);
}

/* 分栏拖拽期间**不**豁免过渡：GdSplitpanes 在拖拽时用
   `.lite-splitpanes--resizing * { transition: none !important }` 统一屏蔽过渡，
   这里曾用更高特异性 + important 把 .chat-aside / .aside-bleed-col 的过渡重新打开，
   想保留「拖拽中概览显隐也有动画」的观感。实测代价太高：flex-basis 过渡是**布局动画**，
   拖拽期间每帧都要为一个变化中的 flex-basis 重跑一次过渡插值 + 布局，
   叠加在 pane 宽度逐帧变化之上，等于每帧两次重排。观感收益远小于卡顿代价，故整体移除。 */

/* 右侧 aside（工作区概览）：恒为浮层——absolute 定位、不随消息滚动；
   有占位时恰好落在避让空位上（视觉像停靠），无占位时悬浮于消息上方 */
/* 右侧 aside（工作区概览）：恒为浮层——absolute 定位，不随消息滚动；
   卡片观感（底色/描边/圆角/投影）由面板自身（.overview-panel）提供，宿主只管定位。
   高度随内容自适应（不撑满槽位）；top 与消息区顶部对齐 */
.chat-aside {
  position: absolute;
  top: 12px;
  z-index: 20;
}

/* 临时展开（无避让占位）悬浮于消息上方：回退卡片底色保证可读。
   常驻停靠态默认融入背景；卡片视觉原语见 style.css --gd-overview-panel-* */
.chat-aside--floating :deep(.overview-panel) {
  background: var(--gd-color-dialog-bg, var(--gd-color-surface));
  border-color: var(--gd-color-surface-border);
  box-shadow: var(--gd-overview-panel-shadow);
}

.chat-aside :deep(> *) {
  width: 100%;
}

.queue-drawer {
  border: 1px solid var(--gd-color-surface-border);
}

/* 抽屉过渡动画 */
.queue-drawer-enter-active,
.queue-drawer-leave-active {
  transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
  overflow: hidden;
}

.queue-drawer-enter-from,
.queue-drawer-leave-to {
  opacity: 0;
  max-height: 0;
  margin-bottom: 0;
  padding-top: 0;
  padding-bottom: 0;
}

.queue-drawer-enter-to,
.queue-drawer-leave-from {
  opacity: 1;
  max-height: 400px;
}

/* 底部渐变遮罩：位于输入区底部，遮罩滚动区底部消息渐隐；
   containing block = chat-input-area（现位于 scroll-main 内 = 已避让的列），
   故 left-0 right-0 宽度天然 = 消息列宽（随避让让出）。
   56px 实心区需盖住输入框下方的工作目录条（约 36px），否则滚动消息会从条后漏出。
   注意不要给本元素负 bottom 让它画出 sticky 盒外：实测负 bottom 会让 sticky
   退回主线程更新，滚动时输入区抖动 8px。
   "输入区底边那半行会漏出滚动消息"的问题不在这里兜——已由设备像素吸附从根上消除
   （卡片底边距吸附到设备网格 → 滚动口底边落在设备像素整数上 → 不存在半行，
   见 style.css 的 .content-card / utils/devicePixelGrid.ts 与亚像素留档文档）。 */
.chat-bottom-fade {
  position: absolute;
  bottom: 0;
  left: 0;
  right: 0;
  height: 76px;
  pointer-events: none;
  background: var(--gd-color-bg);
}

/* 加载指示器淡入淡出 */
.fade-slide-enter-active,
.fade-slide-leave-active {
  transition: all 0.25s ease;
}

.fade-slide-enter-from,
.fade-slide-leave-to {
  opacity: 0;
  transform: translateY(-8px);
}


/* 为消息列表容器添加更强的隔离 */
:deep(.scroll-container > div) {
  min-height: 100%;
  display: flex;
  flex-direction: column;
}

/* 确保消息项也使用隔离 */
:deep(.message-item) {
  contain: layout style;
}

/* 编辑模式提示条样式 */
.edit-mode-banner {
  display: flex;
  align-items: center;
  gap: 12px;
  box-shadow: 0 2px 8px rgba(230, 162, 60, 0.1);
  transition: all 0.3s ease;
}

.edit-mode-banner:hover {
  box-shadow: 0 3px 12px rgba(230, 162, 60, 0.15);
}

/* 工具栏按钮：与 ChatInputToolbar 保持样式一致 */
.workspace-btn {
  color: #888;
  cursor: pointer;
  font-size: 14px;
  height: 22px;
  padding: 0 3px;
  display: flex;
  align-items: center;
  transition: all 0.2s;
}

/* 圆形进度条按钮 */
.context-ring-btn {
  display: flex;
  align-items: center;
  border: none;
  background: transparent;
  cursor: pointer;
  padding: 4px;
  border-radius: 6px;
  transition: background 0.2s;
  outline: none;
}

.context-ring-btn:hover,
.context-ring-btn.is-open {
  background: var(--gd-color-sidebar-bg-hover);
}

.context-ring .ring-bg {
  stroke: var(--gd-color-text-disabled);
  opacity: 0.3;
}

.context-ring .ring-fg {
  transition: stroke-dashoffset 0.3s ease, stroke 0.3s ease;
}

/* 输入区上方状态行：TODO 胶囊与回到底部按钮并排居中。
   浮层而非流内元素——两者都是按状态增删的 28px 控件（胶囊随待办项、按钮随是否贴底），
   参与布局会让该行在 0↔34px 之间跳变，直接改变 scrollHeight 把上方消息顶跳。
   包含块 = .chat-column（已 relative），left/right:0 宽度等同原 width:100%。
   pointer-events 收口：浮层空白区透传点击，子控件自身可点。
   本行继承输入区的小数位置（输入区 sticky bottom-0，滚到底时落到由内容高度决定的
   自然位置），该小数随浏览器绘制期像素吸附处理，不再用 JS 修正（见 script 顶部的
   决策记录；原先挂在状态行上的 will-change: transform 已随 JS 吸附一并移除——
   常驻合成层多一层栅格/显存开销，且在合成 sticky 内叠加变换层会放大重采样模糊）。
   注意：图标自身的半像素是另一回事——「容器尺寸 − 图标尺寸 = 奇数」会让居中余量为半像素
   （16px 容器放 13px 图标 → 上下各 1.5px），这是几何问题，应按尺寸取偶数修
   （见 ComposerStatusBar / EventCard 的注释），不要靠这里兜。 */
.composer-status-row {
  position: absolute;
  left: 0;
  right: 0;
  bottom: calc(100% + 6px);
  display: flex;
  align-items: center;
  justify-content: center;
  /* 不用 gap：gap 计入行的内容宽（胶囊 + gap + 插槽 0），居中后胶囊被左移 gap/2 = 4px，
     按钮显隐时行宽 0↔8 的变化还会让胶囊跟着横移同样距离。
     与按钮的 8px 间距改由按钮自身的 margin-left 提供（插槽 0 宽、按钮绝对定位，
     两者都不参与行的居中计算）→ 胶囊恒居中且位置恒定。 */
  /* 两侧各预留 36px（8px 间距 + 28px 回到底部按钮）：胶囊被限制在内容盒内，
     按钮绝对定位后的右缘正好落在行边界，不再撑出 .scroll-container（overflow:auto）
     的横向可滚动区。全局 border-box 下 width:100% 的内容宽 = 行宽 − 72px。 */
  padding-inline: 36px;
  width: 100%;
  container: composer-status / inline-size;
  pointer-events: none;
}

.composer-status-row > :deep(*) {
  pointer-events: auto;
}

/* 回到底部按钮的 0 宽插槽：按钮在插槽内绝对定位（与胶囊的间距由按钮的 margin 提供），
   插槽自身不占宽度 → 按钮显隐不参与行的居中计算，胶囊与图标的横向位置恒定。
   否则按钮消失（到达底部）会让「胶囊+按钮」整组重新居中，把胶囊横移 18px。
   插槽锚点落在行中轴（0 宽项被居中），按钮画在锚点右侧，故无胶囊时要由下面那条
   :has() 把按钮左移半个身位。 */
.scroll-btn-slot {
  position: relative;
  flex: 0 0 auto;
  width: 0;
  height: 28px;
}

/* 移动端：胶囊与回到底部按钮同步放大到 36px（见 ComposerStatusBar / ScrollToBottomButton
   的 html.mobile 段），插槽高度跟着变，否则绝对定位的按钮会以 28px 插槽为基准、上下错位。
   行的左右预留同步从 36px（8 + 28）放到 44px（8 + 36）——否则按钮右缘会撑出内容盒。
   无胶囊时的左移量也从 −14px 变成 −18px（半个 36px 身位）。 */
html.mobile .composer-status-row {
  padding-inline: 44px;
}

html.mobile .scroll-btn-slot {
  height: 36px;
}

html.mobile .composer-status-row:not(:has(.composer-status-bar)) .scroll-btn-slot > :deep(*) {
  margin-left: -18px;
}

.scroll-btn-slot > :deep(*) {
  position: absolute;
  top: 0;
  left: 0;
  /* 与胶囊的 8px 间距（行已不用 gap，见 .composer-status-row 注释） */
  margin-left: 8px;
}

/* 无运行时胶囊时，按钮是状态行里唯一可见的元素：插槽锚点被居中在行中轴，而按钮画在锚点
   右侧 → 不修正就整体偏右 14px（半个按钮宽，28 / 2）。左移半个身位让它自身居中。
   有胶囊时这条不生效，间距仍是上面的 8px（:has 匹配 ComposerStatusBar 的根节点，
   四段全空时该节点不渲染）。移动端的 36px 版本见上方 html.mobile 段。 */
.composer-status-row:not(:has(.composer-status-bar)) .scroll-btn-slot > :deep(*) {
  margin-left: -14px;
}

/* 事件回合外壳（compaction/command 等事件卡）：
   尾部外边距对齐 .turn-wrapper 的 margin-bottom——浮层状态胶囊（absolute，不占布局高度）
   会盖住末尾没有留白的事件卡（实测重叠 14px）；补 25px 后实测净空 11px，不加 40vh 预留
   （那是整段对话末尾的呼吸位，事件卡套上会留大片空白）。 */
.event-turn {
  width: 100%;
  margin-bottom: 25px;
}

/* 事件回合的占位：与 .event-turn 同盒模型（无 margin-top、只留 25px 尾距）。
   两种外壳的高度/外边距不同，占位必须按 kind 分流，否则事件卡卸载后会多出 20px。 */
.turn-placeholder--event {
  margin-top: 0;
}
</style>
