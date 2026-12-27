<template>
  <div data-gd-slot="message" class="turn-wrapper"
    :class="{ 'turn-wrapper--last': isLast, 'animate-in': animateIn, 'turn-wrapper--no-cv': !contentVisibilityEnabled, 'turn-wrapper--eager-groups': !lazyGroupsEnabled }"
    :data-message-id="user?.messageId">
    <!-- ============================================ -->
    <!-- User 部分 -->
    <!-- ============================================ -->
    <div v-if="user" class="user-section">
      <!-- P5c：通知类回合渲染为压缩卡同款时间卡片。
           一条通知消息可能含多个 block（混合 batch），每个 block 有自己的 source；
           按 block 拆成独立 EventCard，避免整条消息共用第一个 source。 -->
      <template v-if="isNotificationTurn">
        <EventCard
          v-for="(notice, index) in notificationBlocks"
          :key="`${user?.messageId}-${index}`"
          :event="notice"
          class="w-full"
        />
      </template>
      <div v-else class="message-item__wrapper">
        <div class="message-item__card">
          <!-- 用户文本 -->
          <div class="message-item__text break-all whitespace-pre-wrap">
            <template v-if="isSystemMessage || isCoordinatorTurn">
              <div class="system-message-header">
                <Alert16Regular class="system-message-icon w-3.5 h-3.5" />
                <span class="system-message-label">{{ isCoordinatorTurn ? coordinatorLabel : systemMessageLabel }}</span>
              </div>
              <div class="system-message-divider" />
              <div class="system-message-body">
                <span v-html="userContent"></span>
              </div>
            </template>
            <span v-else v-html="userContentHtml"></span>
          </div>
        </div>
        <!-- 知识库引用 chips（kb-ref 块明细，历史数据回退 metadata.referencedKbs） -->
        <div class="knowledge-base flex flex-wrap gap-2 mt-3 ml-auto"
          v-if="referencedKbs.length > 0">
          <div v-for="kb in referencedKbs" :key="kb.id">
            <div
              class="knowledge-base-item rounded-md px-2 py-1 bg-gray-100 dark:bg-gray-800/50 text-gray-500 dark:text-gray-400 text-xs flex items-center gap-1">
              <BookOpen16Regular class="w-4 h-4" />
              {{ kb.name }}
            </div>
          </div>
        </div>
        <!-- 文件列表 -->
        <div class="file-list flex flex-wrap gap-2 mt-3 ml-auto" v-if="(userFiles?.length ?? 0) > 0">
          <FileItem v-for="file, index in userFiles" :key="file.id || index" :name="file.name"
            :type="isVisionImageMediaType(file.type) ? 'image' : 'file'"
            :ext="file.ext" :size="file.size"
            :preview-url="toResourceUrl(file.previewUrl || file.url)"
            :clickable="isVisionImageMediaType(file.type)"
            @click="handleImageClick(file)"></FileItem>
        </div>
        <!-- 用户操作按钮：协调者消息不是人类输入，不提供复制/重新生成/删除/分支 -->
        <MessageActions v-if="!preview && !isCoordinatorTurn" :is-assistant="false" :is-last="false" :allow-generate="allowGenerate"
          :sync-locked="syncLocked"
          :time-full="userTime.full" :time-friendly="userTime.firendly"
          @copy="emit('copy', userView)" @generate="emit('generate', props.turn)"
          @delete="emit('delete', props.turn)" />
      </div>
    </div>

    <!-- ============================================ -->
    <!-- Assistant 部分（有可渲染内容时） -->
    <!-- ============================================ -->
    <template v-if="hasAssistantDisplay">
      <!-- 通知回合（user 区是扁平胶囊，没有气泡内距）单独放宽一档上间距：
           默认的 8px 是给有包裹感的用户气泡配的，胶囊贴 8px 会显得和头像挤在一起。 -->
      <div class="assistant-section" :class="{ 'assistant-section--after-notice': isNotificationTurn }">
        <!-- 表头：只有存在非事件内容时才出现。纯事件回合（如维护性压缩、通知头回合）
             不该凭空多出一个空的助手头像行。 -->
        <div v-if="hasAssistantContent" class="text-xs text-gray-400 mb-3">
          <div class="flex items-center">
            <div class="mr-5 flex items-center">
              <Avatar class="w-6 h-6 mr-2.5 relative top-0" :src="agentAvatar || modelAvatarPath" :round="false"
                type="assistant" :name="displayName"></Avatar>
              <span class="text-[1.3em] text-gray-700 dark:text-gray-300 font-medium leading-5 mr-2">{{
                displayName }}</span>
              <span v-if="currentModelName && currentModelName !== 'unknown' && currentModelName !== displayName" class="text-[1em] text-gray-400 mt-0.5">{{
                currentModelName }}</span>
            </div>
          </div>
        </div>        <div class="message-item__card">
          <!-- 展示分组：content / think / tool / 事件卡（顺序 = 消息顺序）。
               单组渲染与展开状态由 ProcessGroupView 承担（同一份结构也要在工作段折叠区内复用）。 -->
          <!-- 手动停止与流式中都保持平铺；其他回合的终止提示独立于工作记录。 -->
          <div v-if="fold.enabled" class="work-history">
            <!-- 入口行：纯文案 + 右端箭头。
                 箭头常显（与分组标题不同，它是这一行的唯一指示），收起朝右（-90°）、展开朝下；
                 左侧不放任何图标或空槽，否则文字会凭空缩进。 -->
            <div class="process-group__header text-sm group" role="button" tabindex="0"
              :aria-expanded="historyOpen" :aria-label="workedLabel"
              data-gd-work-history-trigger="true"
              @click="toggleHistory"
              @keydown.enter.prevent="toggleHistory" @keydown.space.prevent="toggleHistory">
              <span class="shrink-0 text-(--gd-color-text-subtle)">{{ workedLabel }}</span>
              <!-- 箭头紧跟文案（不右对齐）：这一行是「一句话 + 展开指示」，不是列表行。
                   ml-2 保持与文字贴身，避免视线横跨整行才找到箭头。 -->
              <ChevronDown12Regular
                class="w-4 h-4 shrink-0 ml-2 text-(--gd-color-text-subtlest) transition-all duration-200"
                :class="historyOpen ? '' : '-rotate-90'" />
            </div>
            <div class="work-history__collapsible"
              :class="{ 'is-expanded': historyOpen }">
              <div class="work-history__body">
                <div v-if="historyMounted" class="work-history__inner">
                  <ProcessGroupView v-for="group in historyGroups" :key="group.id"
                    :group="group" :is-active="false" :is-streaming="streamingState.isStreaming"
                    :turn-id="props.turn.id" :session-id="sessionId"
                    @preview-image="handleMarkdownImagePreview" />
                </div>
              </div>
            </div>
          </div>
          <!-- 折叠区外：锚点组及其后续（未折叠时这里就是全部分组） -->
          <ProcessGroupView v-for="(group, groupIndex) in tailGroups" :key="group.id"
            :group="group" :is-active="isLastActive(fold.tailStartIndex + groupIndex)"
            :is-streaming="streamingState.isStreaming"
            :turn-id="props.turn.id" :session-id="sessionId" @preview-image="handleMarkdownImagePreview" />
        </div>

        <!-- 文件变更摘要（文件名 → 文件标签；行其余部分 → 编辑记录标签） -->
        <FileChangesBar v-if="!streamingState.isStreaming && fileChanges.length > 0" :changes="fileChanges"
          :turn-id="props.turn.id" :session-id="sessionId" @open-diff="openDiffDialog" @open-file="openFilePreview" />
      </div>
    </template>

    <!-- 回合级状态提示：独立于 assistant 块门渲染。
     LLM 在产出任何内容前即报错（如 402 / 网络错误）时回合内无 assistant 块，
     若在门内则错误提示永不显示。finishReason/errorDetail
     来自 turn.metadata（streamProjector.turn_end 写入，持久化后同样可用）。 -->
    <template v-if="!streamingState.isStreaming && assistantMetadata?.finishReason">
      <!-- 主动停止保留原有过程，在末尾内联提示；不按旧的传输错误文案推断原因。 -->
      <div v-if="assistantMetadata.finishReason === 'user_cancel'"
        class="mt-2 text-sm text-(--gd-color-text-gray)">
        {{ stoppedLabel }}
      </div>

      <!-- 错误提示（network_error 为新归一化原因；历史遗留的 terminated 裸错误走 errorAlertKind 兜底） -->
      <GdAlert v-else-if="errorAlertKind === 'network'" :title="t('chat.turn.networkError')" type="warning" class="mt-2">
        <div>{{ t('chat.turn.networkErrorHint') }}</div>
        <div v-if="assistantMetadata.errorDetail" class="mt-1 text-xs text-(--gd-color-text-gray)">
          {{ assistantMetadata.errorDetail }}
        </div>
      </GdAlert>

      <GdAlert v-else-if="assistantMetadata.finishReason === 'error'" :title="t('chat.turn.apiError')" type="error" class="mt-2">
        {{ assistantMetadata.errorDetail }}
      </GdAlert>

      <!-- 超时提示 -->
      <GdAlert v-if="assistantMetadata.finishReason === 'timeout'" :title="t('chat.turn.requestTimeout')"
        type="warning" class="mt-2">
        {{ assistantMetadata.errorDetail || t('chat.turn.serverNoResponse') }}
      </GdAlert>

      <!-- 限流提示（文字说明，无继续按钮——用户自行继续） -->
      <GdAlert v-if="assistantMetadata.finishReason === 'rate_limited'"
        :title="t('chat.turn.rateLimitedPaused')" type="warning" class="mt-2">
        {{ assistantMetadata.errorDetail || t('chat.turn.rateLimitedPaused') }}
      </GdAlert>

      <!-- 中断收尾提示：冷加载/自愈把停在中断点的回合闭合（工具配对已补齐），
           而不是失败——用户需要知道"这条回复是被打断的，可以继续" -->
      <div v-if="assistantMetadata.finishReason === 'interrupted'"
        class="mt-2 text-sm text-(--gd-color-text-gray)">
        {{ t('chat.turn.interruptedRecovered') }}
      </div>

      <!-- 内容安全终止（上游 content_filter / refusal / safety 归一后的 content_filtered）：
           正文可能半截或为空，必须说清"被策略拦下"而不是让用户觉得什么都没发生。
           errorDetail 是原始上游原因（finish_reason=…），便于排障 -->
      <GdAlert v-if="assistantMetadata.finishReason === 'content_filtered'"
        :title="t('chat.turn.contentFiltered')" type="warning" class="mt-2">
        <div>{{ t('chat.turn.contentFilteredHint') }}</div>
        <div v-if="assistantMetadata.errorDetail" class="mt-1 text-xs text-(--gd-color-text-gray)">
          {{ assistantMetadata.errorDetail }}
        </div>
      </GdAlert>
    </template>

    <!-- 操作按钮：移到门外、置于状态提示之后——控制条永远在最下方。
         控制条（复制/再生/编辑/删除/时间）不依赖 assistant 消息存在，流结束即显示；
         仅复制按钮与 assistant 消息相关（无消息时复制空内容即可）。 -->
    <MessageActions v-if="!preview && !streamingState.isStreaming" :is-assistant="true" :is-last="isLast"
      :allow-generate="false" :sync-locked="syncLocked" :time-full="assistantTime.full" :time-friendly="assistantTime.firendly"
      :duration-ms="durationMs" :token-usage="tokenUsage" @copy="emit('copy', activeBlock)"
      @regenerate="emit('regenerate', props.turn)"
      @delete="emit('delete', props.turn)" @branch="emit('branch', props.turn)"
      :branching="branching" :branch-disabled="branchDisabled"
      :can-speak="canSpeak" :speech-phase="speechPhase" @speak="handleSpeak" />

    <!-- 流式期间：思考中（点阵动画 + 轮播文案）/ 重试中状态（retry 为回合级瞬态 turn.state.retry，不落库） -->
    <div v-if="streamingState.isStreaming" class="mt-5 flex items-center gap-2 text-xs text-gray-400">
      <span v-if="retryState" class="text-amber-500 dark:text-amber-400">{{ retryState.message }}</span>
      <ThinkingStatus v-else :duration-text="durationText" />
    </div>
    <!-- 图片预览由全局宿主承担（App.vue 的 GdImageViewerHost）：
         查看器不再挂在本组件内，回合被折叠/重建也不会把预览带走 -->
  </div>
</template>

<script setup lang="ts">
import { computed, ref, nextTick, onBeforeUnmount, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Alert16Regular, BookOpen16Regular, ChevronDown12Regular } from "@vicons/fluent";
import { FileItem, Avatar } from "../ui";
import { formatTime } from '../../utils';
import { toResourceUrl } from '../../utils/url';
import { isVisionImageMediaType } from '@/utils/media-type';
import { groupContentsForDisplay, hasVisibleText, isBodyBlock, isEventBlock, type DisplayGroup, toUserMessageView, collectReferencedKbs } from '@/utils/messageUtils';
import { renderUserTextHtml } from '@/utils/chatQuote';
import type { Turn, TurnContent, FileAttachment } from '@/types/message';
import { getModelDisplayName, getModelAvatarPath } from '@/utils/modelUtils';
import ProcessGroupView from './ProcessGroupView.vue';
import ThinkingStatus from './ThinkingStatus.vue';
import MessageActions from './message-item/MessageActions.vue';
import FileChangesBar from './message-item/FileChangesBar.vue';
import EventCard from './EventCard.vue';
import { useFileChanges, type FileChangeEntry } from '@/composables/useFileChanges';
import { useElapsedTicker } from '@/composables/useElapsedTicker';
import { useTabStore } from '@/stores/tab';
import { useLayoutStore } from '@/stores/layout';
import { useImageViewerStore } from '@/stores/imageViewer';
import { isHiddenBlock, isCoordinatorMessage, isProactiveSilentText } from '@/utils/messageUtils';
import { isJobNoticeSource, isInTurnJobNoticeBundle } from '@/utils/jobNotice';
import { previewFile } from '@/utils/workspacePreview';
import { planWorkFold } from '@/utils/workFold';
import { formatTurnDuration } from '@/utils/turnDuration';
import { disclosureKey, getDisclosure, setDisclosure } from '@/utils/disclosureState';
import { resolveActiveGroupIndex, shouldMountGroupBody } from './groupExpansion';
import { perfCount } from '@/utils/perf';
import { useSpeechCatalog } from '@/composables/useSpeechCatalog';
import { useSpeechSynthesis } from '@/composables/useSpeechSynthesis';

const { t } = useI18n();

/**
 * 离屏回合是否跳过布局/绘制（content-visibility: auto）。
 *
 * 默认开启；`localStorage['gd:turn-cv']='0'` 后刷新可关闭做 A/B 对照
 * （与 gd:lazy-turns 同一套约定）。模块级求值一次——这是构建期开关，
 * 不需要响应式，避免每个回合实例各读一次 localStorage。
 */
const contentVisibilityEnabled = (() => {
  try {
    return localStorage.getItem('gd:turn-cv') !== '0';
  } catch {
    return true;
  }
})();

const props = defineProps<{
  turn: Turn;
  /** 本地回放不显示真实会话操作，也不能触发自动朗读。 */
  preview?: boolean;
  isLast: boolean;
  allowGenerate: boolean;
  agentName?: string | null;
  agentAvatar?: string | null;
  animateIn?: boolean;
  sessionId?: string;
  /** 本回合分支进行中（分支按钮转圈） */
  branching?: boolean;
  /** 有任意分支进行中（全部分支按钮禁用，防并发 fork） */
  branchDisabled?: boolean;
  /** 会话历史正在同步：禁用到消息操作的入口 */
  syncLocked?: boolean;
}>();

const emit = defineEmits<{
  delete: [turn: Turn]
  /** 用户消息以聚合视图传出（跨块文本+附件，带 id=messageId）；assistant 传块 */
  copy: [block: TurnContent | ReturnType<typeof toUserMessageView> | null]
  generate: [turn: Turn]
  regenerate: [turn: Turn]
  /** 从该回合（助手消息所在）分支新会话 */
  branch: [turn: Turn]
}>();

// 三层结构（turn → messages → blocks）：从 turn.messages 按消息束拆分。
// user 锚点消息束 + 事件消息束（command/compaction）单独抽离 + 其余消息束（assistant/tool）作为展示源。
// user 锚点：必须是人类真实输入（source.kind='user'）的消息束。
// 后端注入的 hidden user 消息（拦截器/图片/待办/压缩检查点）同 role 但非用户输入，须排除。
// 引用收集派生：仅遍历 messages/blocks 数组结构，不复制块、不读块内容字段——流式期间块
// content 变化不会触发本 computed 重算（text_delta 零额外开销）。
const user = computed(
  () => props.turn.messages?.find((m) => m.role === 'user' && !isHiddenBlock(m)) ?? null,
);

/** 本回合是否是主代理投递的协调者回合（真实回合，但非人类输入） */
const isCoordinatorTurn = computed(() => isCoordinatorMessage(user.value));
/** 协调者回合的标题文案 */
const coordinatorLabel = computed(() => t('chat.turn.coordinatorGuidance', '主代理补充指令'));

/**
 * 被 Core Stream Recovery 丢弃的 attempt：只进审计/日志，不进展示流。
 * 实时路径由 finish(stream_recovery_discarded) 打标，历史路径读 assistant metadata。
 *
 * 参数只声明本函数真正读取的字段，而不是沿用 `metadata?: Record<string, any>`：
 * 后者会把 any 带进读取处（`?.discarded` 之后失去类型检查），
 * 而这里三个标记的语义明确就是布尔位。
 */
type DiscardableBundle = {
  metadata?:
    | {
        excludedFromContext?: boolean;
        streamRecovery?: { discarded?: boolean } | null;
        streamRecoveryDiscarded?: boolean;
      }
    | null;
};

const isDiscardedBundle = (m: DiscardableBundle): boolean =>
  m.metadata?.excludedFromContext === true ||
  m.metadata?.streamRecovery?.discarded === true ||
  m.metadata?.streamRecoveryDiscarded === true;
const activeBlocks = computed(() => {
  const msgs = props.turn.messages?.filter(
    // 事件束不再从块流里剔除：它带着 role/source 戳记的块会按原顺序进入块流，
    // 由 flattenSingleContent 识别成 event 项，位置即消息顺序（渲染见 EventCard 分支）。
    // 作业完成通知的角色是 'user'（source.kind ∈ sub_agent/process_monitor），
    // 同样放行；user 锚点本身排除，它在用户气泡区渲染（通知头回合也不重复画）。
    (m) =>
      m !== user.value &&
      (m.role !== 'user' || isInTurnJobNoticeBundle(m)) &&
      !isDiscardedBundle(m),
  ) ?? [];
  // 引用收集（flatMap 不复制块），供 displayGroups/useFileChanges 等按块消费的派生层
  return msgs.flatMap((m) => m.blocks);
});

// ============================================
// 内部状态
// ============================================

/** 工作段折叠区的稳定键（与分组键同表，前缀区分） */
const WORK_HISTORY_KEY = 'work-history';

/** 延迟挂载开关（模块级求值一次，与 gd:lazy-turns / gd:turn-cv 同一套约定） */
const lazyGroupsEnabled = (() => {
  try {
    return localStorage.getItem('gd:lazy-groups') !== '0';
  } catch {
    return true;
  }
})();

/** 过渡时长（与 CSS 的 grid-template-rows / opacity 保持一致） */
const WORK_HISTORY_ANIMATION_MS = 200;
/** 动画期额外余量：后台标签页的 transitionend/合成器提交可能晚于过渡时长 */
const ANIMATION_SETTLE_MS = 60;

/**
 * 正在播放展开/收起动画：这段时间内内容必须保持挂载，
 * 动画结束后（WORK_HISTORY_ANIMATION_MS + 余量）才允许卸载。
 */
const historyAnimating = ref(false);
let historyAnimationTimer: ReturnType<typeof setTimeout> | null = null;

onBeforeUnmount(() => {
  if (historyAnimationTimer !== null) clearTimeout(historyAnimationTimer);
});

// ============================================
// 展示计算
// ============================================
/**
 * 当前回合的全部展示块（assistant + tool + 事件卡块）。
 * 二级结构天然平铺：事件折叠直接产出块，无需再"合并消息 contents → 拆回扁平块"。
 * 类型保持 TurnContent（不擦窄成基类）：块上的 role/source 戳记是事件卡判定的依据。
 */
const activeContents = computed<TurnContent[]>(() =>
  (activeBlocks.value ?? []).filter((c) => c != null),
);

// ── 朗读（默认关闭；ttsReady 为 false 时按钮不渲染）─────────────────
const { ttsReady, settings: speechSettings } = useSpeechCatalog();
const { isSpeaking, speak, toggle, stop: stopSpeaking, status: speechStatus } = useSpeechSynthesis();

/**
 * 朗读正文：只读该回合最后一条有正文的 assistant 消息。
 * 中间工具步骤的 assistant 文本、工具结果、事件卡、系统注入都不进入朗读；
 * 回合没有正文时返回空串，朗读按钮随之隐藏（canSpeak 为 false）。
 */
const assistantSpeechText = computed(() => {
  const messages = props.turn.messages ?? [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== 'assistant') continue;
    const text = (message.blocks ?? [])
      .filter(isBodyBlock)
      .map((block) => (typeof block.content === 'string' ? block.content : ''))
      .filter((t) => hasVisibleText(t) && !isProactiveSilentText(t))
      .join('\n\n');
    if (text.trim()) return text;
  }
  return '';
});

/** 浏览器引擎需要 speechSynthesis；不支持时只有供应商引擎仍可朗读 */
const browserTtsSupported =
  typeof window !== 'undefined' && 'speechSynthesis' in window;

/** 当前是否使用后端语音引擎（非浏览器内置 speechSynthesis） */
const usesBackendTtsEngine = computed(() => {
  const engineId = speechSettings.value?.ttsEngineId;
  return !!engineId && engineId !== 'browser';
});

/** 只有功能已启用且本回合确有正文时才显示朗读按钮 */
const canSpeak = computed(
  () =>
    ttsReady.value &&
    (usesBackendTtsEngine.value || browserTtsSupported) &&
    assistantSpeechText.value.trim().length > 0,
);

const handleSpeak = () => {
  const text = assistantSpeechText.value;
  if (!text) return;
  toggle(props.turn.id, text);
};

/** 朗读按钮的交互阶段：等待首段音频 / 正在播放 */
const speechPhase = computed<'loading' | 'playing' | undefined>(() => {
  if (!isSpeaking(props.turn.id)) return undefined;
  return speechStatus.value === 'loading' ? 'loading' : 'playing';
});

/**
 * 编辑/复制锚点块：取最后一条带文本内容的 assistant 块（编辑消息文本语义 = 最终回答块）；
 * 无文本块（纯工具回合）回退到最后一个展示块。
 * 事件卡块排除在外：压缩摘要卡的正文是摘要、通知块的正文是 <system_reminder> 原文，
 * 都不该成为"重新生成/编辑"的锚点。
 */
const activeBlock = computed<TurnContent | null>(() => {
  const list = activeBlocks.value.filter((b) => !isEventBlock(b));
  if (list.length === 0) return null;
  for (let i = list.length - 1; i >= 0; i--) {
    const b = list[i];
    if (hasVisibleText(b.content)) return b;
  }
  return list[list.length - 1];
});

const displayGroups = computed<DisplayGroup[]>(() => {
  return groupContentsForDisplay(activeContents.value);
});

/** 事件卡分组（组内唯一项为 type='event'）：单独渲染，不进过程组 */
const isEventGroup = (group: DisplayGroup): boolean =>
  group.items.length === 1 && group.items[0].type === 'event';

/** 是否存在非事件的展示内容（决定助手表头/文件条是否出场） */
const hasAssistantContent = computed(() =>
  displayGroups.value.some((g) => !isEventGroup(g)),
);

/**
 * assistant 区是否有可渲染内容。
 *
 * 用分组结果而不是 activeBlocks.length 判定：上游会在正文前注入只含空格的
 * message item（GPT6 每轮都有），它会被 flattenSingleContent 过滤掉、不产生任何
 * 分组；若仍按块数开门，就会留下一个只有头像和空卡片的 assistant 区。
 * 事件卡也算内容（回合可能只有一张压缩卡）；表头另由 hasAssistantContent 决定。
 */
const hasAssistantDisplay = computed(() => displayGroups.value.length > 0);

// 文件变更记录
const { fileChanges } = useFileChanges(activeContents);

const layoutStore = useLayoutStore();
const tabStore = useTabStore();
/** 图片预览走全局单例：本组件被折叠/重建也不会把预览带走 */
const imageViewer = useImageViewerStore();

// 点击 diff：改为在侧边栏以「编辑记录」标签展示（不再弹窗）
const openDiffDialog = (entry: FileChangeEntry) => {
  layoutStore.setWorkspaceVisible(true);
  nextTick(() => tabStore.openDiffTab(entry, props.turn.id));
};

// 点击文件名：在侧边栏以文件标签打开该文件（复用统一预览入口：展开侧栏 + 挂载后开预览标签，
// 同名文件复用同一个预览标签，不会堆标签）。路径原样透传——后端按工作目录解析相对路径。
const openFilePreview = (entry: FileChangeEntry) => {
  void previewFile(entry.filePath);
};

// 流式贴底由外层 ScrollContainer/useScrollAnchor 的 ResizeObserver 负责（高度信号）；
// 本组件内容区没有独立滚动盒（max-height 已取消），不再本地 follow。

// 流式过程中「正在进行」的分组下标（该组默认展开）；-1 = 没有活动组。
//
// 只有流末尾那一组本身是可折叠过程组时才算进行中（判定见 groupExpansion）。
// 曾经的写法是"从尾部找第一个可折叠组"，它会跳过不可折叠的独立工具卡与事件卡，
// 于是卡片一出现，前一组仍被当成"仍在进行"，永远不闭合。
const activeGroupIndex = computed(() =>
  resolveActiveGroupIndex(displayGroups.value),
);

// 判断当前 group 是否为流式过程中的进行中分组
const isLastActive = (groupIndex: number): boolean => {
  return streamingState.value.isStreaming && groupIndex === activeGroupIndex.value;
};

// ── 工作段折叠（手动停止除外）─────────────────
// 正文、计划卡和回合级提示留在外面。异常中断时如果只有工作步骤，tailGroups 可以为空。
const fold = computed(() =>
  planWorkFold({
    groups: displayGroups.value,
    isStreaming: streamingState.value.isStreaming,
    finishReason: assistantMetadata.value?.finishReason as string | null | undefined,
  }),
);

/** 折叠区内的组（前缀） */
const historyGroups = computed(() => fold.value.historyGroups);

/** 折叠区外的组（锚点及其后） */
const tailGroups = computed(() => fold.value.tailGroups);

/** 折叠入口和停止提示共用已落库的用时；历史数据没有用时时只显示状态。 */
const finishedDuration = computed(() => formatTurnDuration(props.turn?.metadata?.totalDurationMs, t));
const workedLabel = computed(() => finishedDuration.value
  ? t('chat.turn.workedFor', { duration: finishedDuration.value })
  : t('chat.turn.worked'));
const stoppedLabel = computed(() => finishedDuration.value
  ? t('chat.turn.manuallyTerminatedAfter', { duration: finishedDuration.value })
  : t('chat.turn.manuallyTerminated'));

const historyKey = computed(() => disclosureKey(props.turn.id, WORK_HISTORY_KEY));

/** 用户对折叠区的显式选择；undefined = 未操作过，按派生值（默认收起） */
const historyOverride = computed(() => getDisclosure(historyKey.value));

// 仅在允许折叠时使用：默认收起，用户点开后尊重其选择。
const historyOpen = computed(() => historyOverride.value ?? false);

/**
 * 折叠区不跳过高度动画。
 *
 * 分组层有「估算行数超阈值就瞬时展开」的优化（避免逐帧重排大子树），这里刻意不照搬：
 * 折叠区里的分组默认是**收起**的，它们的工具行/思考内容根本不挂载，真实 DOM 很浅；
 * 用 estimateGroupLines 去估会把"没渲染的行"也数进去，得出一个虚高的阈值判断，
 * 结果长回合几乎永远命中 → 展开没有任何过渡，点一下内容瞬间蹦出来。
 */
/** 收起且不在动画中 → 不挂载子树（与分组共用同一条判定） */
const historyMounted = computed(() => {
  if (!lazyGroupsEnabled) return true;
  return shouldMountGroupBody({
    isCollapsible: true,
    isExpanded: historyOpen.value,
    isAnimating: historyAnimating.value,
  });
});

const markHistoryAnimating = (): void => {
  historyAnimating.value = true;
  if (historyAnimationTimer !== null) clearTimeout(historyAnimationTimer);
  historyAnimationTimer = setTimeout(() => {
    historyAnimationTimer = null;
    historyAnimating.value = false;
  }, WORK_HISTORY_ANIMATION_MS + ANIMATION_SETTLE_MS);
};

const toggleHistory = (): void => {
  const next = !historyOpen.value;
  setDisclosure(historyKey.value, next);
  // 收起时必须让内容多留一会儿：动画结束前摘掉子树，0fr 会当场塌掉。
  if (!next) markHistoryAnimating();
  perfCount('turn.expand');
};

// ============================================
const userContent = computed(() => {
  const bundle = user.value;
  if (!bundle) return '';
  // 跨块聚合文本（用户消息可能含多个 text 块 + image/file 块，文本块 content 拼接）
  // 注入块不入正文：origin='system'（系统提示，对用户不可见）与 kb-ref（KB 引用，chips 单独渲染）
  return bundle.blocks
    .filter((b) => !b.origin && !b.kbRefs)
    .map((b) => b.content || '')
    .filter((t) => t.length > 0)
    .join('\n');
});
/** 气泡 HTML：command 徽标 + 引用 chip（连续 `> ` 行折叠成 chip） */
const userContentHtml = computed(() => renderUserTextHtml(userContent.value));
// KB 引用 chips 数据源：kb-ref 块明细优先，历史数据回退 metadata（归一化见 collectReferencedKbs）
const referencedKbs = computed(() => collectReferencedKbs(user.value));
// 跨块聚合附件（所有 image/file 块的 files 并集，供文件列表渲染）
const userFiles = computed(() => {
  const bundle = user.value;
  if (!bundle) return [];
  return bundle.blocks.flatMap((b) => b.files ?? []);
});
// 用户消息视图（跨块聚合文本+附件，供复制/编辑等旧消费方按单对象访问）
const userView = computed(() => toUserMessageView(user.value));

// P5c：通知类回合（process_monitor/sub_agent）——数据保持 role='user' 不动，
// 渲染分流到 EventCard 时间卡片（压缩卡同款分隔线样式），不占用用户气泡容器。
// 判定统一走 utils/jobNotice（与后端 buildSource 的词表一一对应，有单测兜住）。
const isNotificationTurn = computed(() =>
  isJobNoticeSource(user.value?.source?.kind),
);

/** 通知消息按 block 拆分：每个 block 用自己的 source（混合批次不再共用第一个 source）。 */
const notificationBlocks = computed(() => {
  const bundle = user.value;
  if (!bundle) return [];
  return bundle.blocks.map((block) => ({
    ...bundle,
    source: block.source ?? bundle.source,
    blocks: [block],
  }));
});

const userTime = computed(() => {
  return {
    firendly: formatTime(user.value?.createdAt || '', 'friendly'),
    full: formatTime(user.value?.createdAt || '', 'full'),
  };
});

/** metadata.type 的旧系统消息词表；bot/bot-admin 等来源不应命中（它们只是消息来源标识） */
const SYSTEM_MESSAGE_TYPES = new Set(['scheduler', 'sub_agent', 'system']);

const isSystemMessage = computed(() => {
  const type = user.value?.metadata?.type;
  return typeof type === 'string' && SYSTEM_MESSAGE_TYPES.has(type);
});

const systemMessageLabel = computed(() => {
  const meta = user.value?.metadata;
  const type = meta?.type || '';
  switch (type) {
    case 'scheduler': return t('chat.turn.systemMessageScheduler');
    case 'sub_agent': return t('chat.turn.systemMessageSubAgent');
    default: return t('chat.turn.systemMessage');
  }
});

// ============================================
// Assistant 部分
// ============================================
/**
 * 回合级元信息（Turn/Message/ContentBlock 模型下，回合的结束原因等元数据统一在 turn.metadata）：
 * - 历史：replayer turn/finish 折叠合并（finishReason/errorDetail/usage/modelName）
 * - 流式：turn_start 写 modelName、turn_end 写 finishReason/errorDetail/usage
 * 流式瞬态（重试提示等）为回合级 turn.state，不挂消息 metadata（v1.9 迁移）。
 * 审批卡/询问卡为会话级全局卡（SessionCards.vue），不再挂回合（sessionId 唯一锚点）。
 */
const assistantMetadata = computed<Record<string, unknown> | null>(() => {
  const turnMeta = props.turn?.metadata || {};
  return {
    ...turnMeta,
  };
});

// 错误卡片形态：网络中断类（新 finishReason=network_error，或历史遗留的裸传输错误
// errorDetail="terminated"/UND_ERR_*）显示友好提示，其余走通用 API 错误卡
const errorAlertKind = computed<"network" | "generic">(() => {
  const meta = assistantMetadata.value;
  if (!meta) return "generic";
  if (meta.finishReason === "network_error") return "network";
  const detail = String(meta.errorDetail ?? "");
  return /^terminated$|^fetch failed$|ECONNRESET|UND_ERR_SOCKET/i.test(detail)
    ? "network"
    : "generic";
});

const streamingState = computed(() => ({
  // 回合级工作态：turn_start 置位、turn_end 复位（turn.state.isWorking，
  // 纯前端瞬态视图态）。历史加载的回合无此字段 = 非工作态。
  isStreaming: props.turn?.state?.isWorking ?? false,
}));

// ── 自动朗读：仅在本回合从「进行中」变为「结束」时触发一次 ──────────
const wasStreaming = ref(streamingState.value.isStreaming);
watch(
  () => streamingState.value.isStreaming,
  (streaming) => {
    const previous = wasStreaming.value;
    wasStreaming.value = streaming;
    if (props.preview || !previous || streaming) return;
    const settings = speechSettings.value;
    // 默认关闭时 ttsEnabled=false，这里直接短路，不会产生任何朗读/网络请求
    if (!settings?.ttsEnabled || !settings.ttsAutoRead) return;
    if (!ttsReady.value) return;
    if (!usesBackendTtsEngine.value && !browserTtsSupported) return;
    // 后台标签页不自动出声，避免用户切走后被突然朗读
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    const text = assistantSpeechText.value;
    if (!text) return;
    void speak(props.turn.id, text);
  },
);

// 离开该回合（切换会话/消息被回收）时停止本回合的朗读
onBeforeUnmount(() => {
  if (isSpeaking(props.turn.id)) {
    stopSpeaking();
  }
});

// LLM 流重试瞬态（回合级 turn.state.retry，retry 事件标记，重试成功输出/turn_end 清除）
const retryState = computed<{
  message?: string;
  attempt?: string;
  source?: string;
} | null>(() => {
  const retry = props.turn?.state?.retry;
  if (!retry) return null;
  const sourceLabel =
    retry.retrySource === 'stream_recovery'
      ? '流中断恢复'
      : retry.retrySource === 'output_continuation'
        ? '继续生成'
        : retry.retrySource === 'transport'
          ? '网络重试'
          : '重试';
  const attempt = `${retry.retryAttempt}/${retry.retryMaxAttempts}`;
  return {
    message:
      retry.message ||
      `${sourceLabel}，正在重试 ${attempt}...`,
    attempt,
    source: retry.retrySource,
  };
});

const currentModelName = computed(() => {
  const modelName = assistantMetadata.value?.modelName;
  return typeof modelName === "string" && modelName
    ? getModelDisplayName(modelName)
    : "unknown";
});

const displayName = computed(() => {
  return props.agentName || currentModelName.value;
});

const modelAvatarPath = computed(() => {
  const modelName = assistantMetadata.value?.modelName;
  if (typeof modelName !== "string" || !modelName) return undefined;
  const parts = modelName.split("/");
  const providerName = parts.length > 1 ? parts[0] : undefined;
  return getModelAvatarPath(modelName, providerName) || undefined;
});

const assistantTime = computed(() => {
  // 事件卡块不参与：回合首个块若是压缩卡/通知，时间会被它带偏
  const cache = activeContents.value.filter((c) => !isEventBlock(c));
  // 取第一个带时间的块（通常就是首个块）：合成块/旧数据缺 createdAt 时不能连带
  // 整条消息的时间一起空掉，更不能回退成"当前时间"
  const stamped = cache.find((c) => !!c.createdAt);
  if (!stamped) {
    return { firendly: '', full: '' };
  }
  return {
    firendly: formatTime(stamped.createdAt || '', 'friendly'),
    full: formatTime(stamped.createdAt || '', 'full'),
  };
});

/**
 * 工作时长（ms）：单一来源，两态取值由秒表统一切换——
 * - 流式期间：从 turn.state.startedAt 锚点跳动（live 为本地收包时钟，重放为
 *   turn/start 事件的落盘时间，故切会话/刷新不归零；此刻服务端耗时尚未产生，
 *   metadata.totalDurationMs 为 undefined）
 * - 回合结束：自动切到服务端落库真值 turn.metadata.totalDurationMs
 *   （SSE turn_end 与历史事件页 turn/finish 同源 → 刷新后仍可展示）
 */
const { elapsedMs: durationMs } = useElapsedTicker(
  () => props.turn?.state?.startedAt ?? null,
  () => streamingState.value.isStreaming,
  () => props.turn?.metadata?.totalDurationMs ?? null,
);

const formatDuration = (ms: number): string => {
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  const rest = Math.floor(s % 60);
  return `${m}m ${rest}s`;
};

const durationText = computed(() => {
  const ms = durationMs.value;
  if (ms === null || ms === undefined) return null;
  return formatDuration(ms);
});

const tokenUsage = computed(() => {
  if (!props.turn.messages || props.turn.messages.length === 0) return null;
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let totalTokens = 0;
  // usage 已在折叠器写入 assistant bundle.metadata（消息级，不再逐块求和）
  for (const m of props.turn.messages) {
    if (isDiscardedBundle(m)) continue;
    const usage = m.metadata?.usage;
    if (usage) {
      totalPromptTokens += usage.promptTokens || 0;
      totalCompletionTokens += usage.completionTokens || 0;
      totalTokens += usage.totalTokens || 0;
    }
  }
  if (totalTokens === 0) return null;
  return { promptTokens: totalPromptTokens, completionTokens: totalCompletionTokens, totalTokens };
});

// ============================================
// 图片预览
// ============================================
const attachmentPreviewList = computed(() => {
  const files = userFiles.value || [];
  // 仅可内联的位图进入大图预览（svg/ico 等 image/* 前缀但不渲染的类型排除），
  // 绝对化后取原图 url（无缩略图路径时回退）
  return files
    .filter((f) => isVisionImageMediaType(f.type))
    .map((f) => toResourceUrl(f.url || f.previewUrl));
});

/**
 * 打开大图预览（用户上传附件）。
 * 按附件对象在「图片子集」里的位置取索引——不能直接用列表下标：
 * 同一条消息现在可以同时有图片和普通文件（类型限制已取消），
 * 用外层下标会让预览取错图、甚至越界。
 */
const handleImageClick = (file: FileAttachment) => {
  const images = (userFiles.value || []).filter((f) => isVisionImageMediaType(f.type));
  const index = images.indexOf(file);
  if (index < 0) return;
  imageViewer.open(attachmentPreviewList.value, index);
};

/**
 * 正文 Markdown 图片的预览。
 *
 * 图片地址是 blob（正文 img.src），生命周期绑会话；查看器是全局单例，
 * 本组件被折叠/重建都不会把预览带走。
 */
const handleMarkdownImagePreview = (urls: string[], index: number) => {
  imageViewer.open(urls, index);
};

</script>

<style scoped>
.turn-wrapper {
  width: 100%;
  margin-top: 20px;
  margin-bottom: 25px;
  /* 离屏回合跳过布局与绘制 —— **只在拖拽/缩放期间生效**（见文件末尾的 gd-resizing 规则）。
     ------------------------------------------------------------------
     为什么不是常驻：`content-visibility: auto` 下，向上滚动经过「从未渲染过」的回合时，
     它们按 `contain-intrinsic-size` 的估算值参与布局（本应用回合中位数 ~1700px），
     真正进入视口后撑开，把视口里的内容整体顶走 —— 表现为向上滚动时内容跳动。
     实测（40 个约 1700px 的回合，滚到底后向上滚 3000px）：
       - 无 content-visibility：scrollHeight 恒定 3556，零跳动；
       - 固定 800px 估算：scrollHeight 19297 → 6554（变化 12743px）；
       - `auto 800px`：与固定估算完全相同（19297 → 6554）。
     `auto` 关键字只能让「渲染过」的元素记住真实尺寸，对从未渲染的元素无效，
     因此无法解决向上滚动场景。

     为什么拖拽期间可以：拖拽分割条/缩放窗口时用户不会同时滚动，估算值不会被看到；
     而这些操作恰恰是「每帧重绘视口外内容」代价最贵的时刻。把降级限定在那一刻，
     既拿到性能收益，又完全避开滚动跳动。

     实现见本文件末尾的 `html.gd-resizing .turn-wrapper` 规则。 */
  box-sizing: content-box;
  padding-inline: 4px;
  margin-inline: -4px;
  transition: opacity 0.3s ease;
}

/* 由全列表的逻辑末项决定，虚拟窗口的最后一个 DOM 节点不一定是对话末尾。 */
.turn-wrapper--last {
  min-height: 40vh;
}

.turn-wrapper.animate-in {
  animation: turn-enter 0.4s cubic-bezier(0.22, 1, 0.36, 1);
}

/* 拖拽/缩放**真正产生位移**后：视口外回合跳过布局与绘制。
   ------------------------------------------------------------------
   devtools trace 实测拖拽分割条时，聊天滚动内容的绘制区高度是视口的 3.8 倍
   （1129×5312，视口 1392），Paint 中位 8.5ms/帧，是帧预算里最大的单项，
   且成本随会话长度线性增长。降级后视口外回合不再参与绘制。

   **两个前提，缺一不可**：

   1. **必须挂 gd-resizing-moved，不能挂 gd-resizing**。
      cv 会改变布局高度，若在 pointerdown 就启用，用户只是按住还没拖动时内容就会塌陷。
      实测按住不动一圈 40 回合（每个真实高度约 1486px）：
        scrollHeight 60245 → 35469（少 24776px），可见内容整轮后退。

   2. **必须由 turnHeightFreeze 预先冻结每个回合的真实高度**（写内联
      contain-intrinsic-size，见 composables/turnHeightFreeze.ts）。
      cv 隐含 `contain: layout`，会阻止子元素 margin 折叠出父元素——即使不改宽度，
      同一个回合在 cv 开/关两态下高度也不同。实测 40 回合：
        只挂 cv：scrollHeight 20728 → 30562（涨 9834px），可见内容跳走
        先冻结再挂 cv：heightDelta = 0、可见回合与滚动位置都不变
      代价是一次全量读高度（300 回合约 1.3ms），只在手势产生位移时执行一次。

   为什么用固定估算作兜底而非 `auto`：`auto` 只对「cv 生效期间渲染过」的元素记忆
   尺寸，首次进入 cv 状态时无效；内联冻结值优先于此处的 800px，此值只服务于
   拖拽期间新挂载的回合。

   A/B 对照：localStorage['gd:turn-cv']='0' 时 .turn-wrapper--no-cv 命中 :not() 被排除。 */
html.gd-resizing-moved .turn-wrapper:not(.turn-wrapper--no-cv) {
  content-visibility: auto;
  contain-intrinsic-size: 800px;
}

@keyframes turn-enter {
  from {
    opacity: 0;
    transform: translateY(120px) scale(0.95);
  }

  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}


/* 消息卡片 */
.message-item__card {
  font-size: var(--gd-size-text-base);
  max-width: 100%;
}

/* 用户消息气泡 */
.user-section {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
}

.user-section .message-item__card {

  background-color: var(--gd-color-bubble-user-bg);

  color: var(--gd-color-bubble-user-text);

  padding: 5px 12px;

  border-radius: 16px;

  border: 1px solid var(--gd-color-bubble-user-border);

}

.user-section .message-item__wrapper {
  align-items: flex-end;
  max-width: 80%;
}

/* 助手消息气泡 */
.assistant-section {
  margin-top: 8px;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
}

/* 通知回合：上面是胶囊（chip 无气泡内距），8px 会让胶囊与头像行贴在一起 */
.assistant-section--after-notice {
  margin-top: 16px;
}

.assistant-section .message-item__card {
  background: var(--gd-color-bubble-assitant-bg);
  color: var(--gd-color-bubble-assitant-text);
  margin-right: auto;
  width: 100%;
  padding: 0;
  box-shadow: none;
  border: none;
}

.assistant-section .message-item__wrapper {
  align-items: flex-start;
  width: 100%;
}

/* 消息文本：字号/行高取自 markdown.css 的 --gd-md-* 体系（唯一旋钮 --gd-md-font-size），
   用户气泡与助手正文共用，避免同一份文字有两处尺寸真相 */
.message-item__text {
  font-size: var(--gd-md-font-size);
  line-height: var(--gd-md-line-height);
  color: inherit;
  max-width: 100%;
  vertical-align: middle;
}

.user-section .message-item__text {
  margin: 0;
  /* break-all 仍遵守标点禁则，连续的「！」等无可用断点时允许在气泡边界换行。 */
  overflow-wrap: anywhere;
}

/* 用户气泡里的引用 chip（v-html 内容，需 :deep 穿透）。
   单行省略 + 浅色主色底；white-space: nowrap 覆盖父级 break-all。 */
:deep(.user-quote) {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: min(100%, 360px);
  padding: 0 6px;
  margin: 0 2px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--gd-color-primary) 12%, transparent);
  color: var(--gd-color-text);
  font-size: 0.92em;
  line-height: 1.6;
  vertical-align: bottom;
  white-space: nowrap;
}

:deep(.user-quote__icon) {
  flex: none;
  color: var(--gd-color-primary);
}

:deep(.user-quote__text) {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  word-break: normal;
  color: var(--gd-color-text-gray);
}

.message-item__wrapper {
  padding: 8px 0;
}

/* 助手正文块的底部留白。
   本组件不直接渲染正文（由 ProcessGroupView 承担），scoped 规则够不到子组件内部，
   所以用 :deep 穿透——这是既有视觉（正文与后续元素 8px 间距）的唯一来源。 */
:deep(.assistant-section .message-item__text) {
  margin-bottom: 8px;
}

/* 系统消息 */
.system-message-header {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 6px;
}

.system-message-icon {
  color: var(--gd-color-warning);
}

.system-message-label {
  font-size: 12px;
  color: var(--gd-color-text-gray);
  font-weight: 500;
}

.system-message-divider {
  height: 1px;
  background-color: var(--gd-color-border);
  margin: 8px 0;
}

.system-message-body {
  font-size: 14px;
  color: var(--gd-color-text);
}

/* ── 工作段折叠（「已工作 N 秒」）─────────────────────────────────
   分组标题（.process-group__header）与正文排版随 ProcessGroupView 一起搬走了；
   这里只保留折叠区自己用到的入口行样式与高度动画。

   入口行复用 __header 的类名，但样式在 scoped 下不跨组件生效，
   因此同一套规则在这里再声明一次（属性完全一致，避免两处视觉漂移）。 */
.work-history {
  margin: 16px 0;
  transition: margin-bottom 0.2s cubic-bezier(0.25, 0.8, 0.35, 1);
}

.work-history:first-child {
  margin-top: 0;
}

/* 没有末尾答复时，与下方终止提示的 8px 上边距合计 16px。
   展开后若末项是正文，延续正文之间的 8px；若后接计划卡，其上边距仍为 16px。 */
.work-history:last-child,
.work-history:has(> .work-history__collapsible.is-expanded .work-history__inner > .message-item__text:last-child) {
  margin-bottom: 8px;
}

.work-history .process-group__header {
  display: flex;
  align-items: center;
  max-width: 100%;
  border-radius: 6px;
  cursor: pointer;
  /* 只过渡文字色：过渡背景会在扫光类移除时把整行背景从实色淡出造成闪底 */
  transition: color 0.2s ease;
  user-select: none;
}

/* 行悬停高亮：整行文字提亮（text-fill 可继承，子文本随之变亮） */
.work-history .process-group__header:hover {
  color: var(--gd-color-text);
  -webkit-text-fill-color: var(--gd-color-text);
}

.work-history .process-group__header:hover .group-header-icon {
  color: var(--gd-color-text);
}

/* 与 .process-group__collapsible 同一套高度动画（150ms，超出阈值瞬时） */
/* 展开/收起动画：高度用 grid-template-rows 0fr→1fr 插值，内容同时淡入，
   让"点一下内容就蹦出来"变成明显的展开过程。
   200ms + ease-out：比线性更快进入可见区域，收尾柔和；与 JS 的
   WORK_HISTORY_ANIMATION_MS（控制卸载时机）必须保持一致。 */
.work-history__collapsible {
  display: grid;
  grid-template-rows: 0fr;
  transition: grid-template-rows 0.2s cubic-bezier(0.25, 0.8, 0.35, 1);
}

.work-history__collapsible.is-expanded {
  grid-template-rows: 1fr;
}

.work-history__body {
  min-height: 0;
  overflow: hidden;
  /* 高度插值之外再叠一层淡入：纯高度动画在内容稀疏时看着仍像"瞬间出现"，
     透明度让眼睛先看到"有东西在展开"。收起时反向淡出，与 0fr 同步归零。 */
  opacity: 0;
  transition: opacity 0.16s ease-out;
}

.work-history__collapsible.is-expanded .work-history__body {
  opacity: 1;
}

/* 与平铺态共用块布局：过程组的 16px 与正文的 8px 外边距自然合并。
   用 flex + gap 会阻止合并，让过程组前后的间距不一致。 */
.work-history__inner {
  /* 入口行的间距随内容一起收起，不给 0fr 容器撑出高度。 */
  padding-top: 8px;
}

/* 到最终答复的间距已由 .work-history 提供，不再叠加末项的外边距。 */
.work-history__inner > :deep(:last-child) {
  margin-bottom: 0;
}

/* 折叠区内的组内容不套遮罩：折叠区本身就是「被收起来的历史」，
   再叠一层上下 16px 的渐变会让组内最后一行文字看起来被切掉半截。 */
.work-history__inner :deep(.process-group__body-scroll) {
  -webkit-mask-image: none;
  mask-image: none;
}

/* A/B 开关（gd:lazy-groups=0）关闭延迟挂载时，收起态让子树退出布局与绘制 */
.turn-wrapper--eager-groups .work-history__body {
  content-visibility: hidden;
}

.turn-wrapper--eager-groups .work-history__collapsible.is-expanded .work-history__body {
  content-visibility: visible;
}

/* A/B 开关（gd:lazy-groups=0）下，分组收起态也要退出布局与绘制。
   规则必须写在父组件：.turn-wrapper--eager-groups 挂在父根元素上，子组件 scoped 够不到。 */
.turn-wrapper--eager-groups :deep(.process-group__body) {
  content-visibility: hidden;
}

.turn-wrapper--eager-groups :deep(.process-group__collapsible.is-expanded .process-group__body) {
  content-visibility: visible;
}

/* 知识库 */
.knowledge-base-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.max-iterations-notice {
  margin-top: 12px;
}
/* 收起态分组标题：仅本地、已完成工具的文件名可点；hover 用主题色 + 下划线提示 */
.group-file-chip.is-openable {
  cursor: pointer;
}

.group-file-chip.is-openable:hover .group-file-chip__name {
  color: var(--gd-color-primary);
  text-decoration: underline;
  text-underline-offset: 2px;
}
</style>
