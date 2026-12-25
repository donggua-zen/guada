<template>
  <div
    class="message-actions flex flex-nowrap gap-0 text-sm w-full mt-3 text-gray-500 items-center min-w-0 whitespace-nowrap"
    :class="[isAssistant ? 'justify-start -translate-x-1' : 'justify-end translate-x-1', syncLocked ? 'pointer-events-none opacity-50' : '']"
    :aria-disabled="syncLocked || undefined">

    <div v-tooltip="t('chat.messageActions.copy')" class="message-action-button" @click="$emit('copy')">
        <TurnActionIcon name="copy" class="w-4 h-4" />
      </div>

    <template v-if="!isAssistant && allowGenerate">
      <div v-tooltip="t('chat.messageActions.edit')" class="message-action-button" @click="$emit('generate')">
          <TurnActionIcon name="edit" class="w-4 h-4" />
        </div>
    </template>

    <template v-if="isAssistant && isLast">
      <div v-tooltip="t('chat.messageActions.regenerate')" class="message-action-button" @click="$emit('regenerate')">
          <TurnActionIcon name="regenerate" class="w-4 h-4" />
        </div>
    </template>

    <template v-if="isAssistant">
      <!-- 朗读：默认关闭；空闲扬声器，等待 4 根脉冲条，播放中 5 根波形条（不显示停止方块） -->
      <button
        v-if="canSpeak"
        v-tooltip="speechPhase ? t('chat.messageActions.stopReading') : t('chat.messageActions.readAloud')"
        type="button"
        class="message-action-button read-aloud-button"
        :data-read-aloud="speechPhase ?? 'idle'"
        :aria-label="speechPhase ? t('chat.messageActions.stopReading') : t('chat.messageActions.readAloud')"
        :aria-busy="speechPhase === 'loading' || undefined"
        @click="$emit('speak')"
      >
        <span
          v-if="speechPhase"
          class="read-aloud-bars"
          :class="speechPhase === 'loading' ? 'is-loading' : 'is-playing'"
          aria-hidden="true"
        >
          <i v-for="bar in barCount" :key="bar" />
        </span>
        <TurnActionIcon v-else name="speaker" class="w-4 h-4" />
      </button>
      <!-- 真 button 而非 div：让 .message-action-button 预置的 disabled: 工具类生效 -->
      <button v-tooltip="branching ? t('chat.messageActions.branching') : t('chat.messageActions.branchFromHere')" type="button" class="message-action-button"
          :disabled="branching || branchDisabled" @click="handleBranch">
          <ArrowSync16Regular v-if="branching" class="w-4 h-4 animate-spin" />
          <TurnActionIcon v-else name="branch" class="w-4 h-4" />
        </button>
    </template>

    <DropdownMenu @command="handleCommand">
        <!-- v-tooltip 必须挂在真实元素上：DropdownMenu 是 div + Teleport 双根，
             运行时指令挂在组件上无法定位根元素（Vue 会告警且 tooltip 失效） -->
        <div v-tooltip="t('chat.messageActions.more')" class="message-action-button">
          <TurnActionIcon name="more" class="w-4 h-4 pointer-events-none" />
        </div>
      <template #dropdown>
        <DropdownMenuItem command="delete">
          <TurnActionIcon name="delete" class="w-4 h-4 mr-2" />
          {{ t('chat.messageActions.deleteTurn') }}
        </DropdownMenuItem>
      </template>
    </DropdownMenu>

    <!-- 用量：只常显总量，明细走 tooltip（窄屏优先截断这一段） -->
    <div v-if="isAssistant && tokenUsage" v-tooltip="tokenDetail" class="ml-2 flex min-w-0 items-center gap-1 text-xs text-gray-500 dark:text-gray-400 min-w-0">
        <TurnActionIcon name="usage" class="w-4 h-4 shrink-0" />
        <span class="truncate">{{ tokenSummary }}</span>
      </div>

    <template v-if="isAssistant">
      <div v-if="durationText" class="ml-2 flex shrink-0 items-center justify-center text-gray-500">
        <TurnActionIcon name="clock" class="w-4 h-4 mr-1" />
        <span class="text-xs">{{ durationText }}</span>
      </div>
      <span class="ml-2 shrink-0 text-xs text-gray-500" v-tooltip="props.timeFull">{{ props.timeFriendly }}</span>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import DropdownMenu from '../../ui/DropdownMenu.vue';
import DropdownMenuItem from '../../ui/DropdownMenuItem.vue';
import { formatCompactTokens } from '@/utils/usageFormat';
import { formatTurnDuration } from '@/utils/turnDuration';

import TurnActionIcon from '../../icons/TurnActionIcon.vue';
import { ArrowSync16Regular } from '@vicons/fluent';

const { t } = useI18n();

interface TokenUsageLike {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

const props = defineProps<{
  isAssistant: boolean;
  isLast: boolean;
  allowGenerate: boolean;
  timeFull: string;
  timeFriendly: string;
  /** 工作时长（ms）；与用量、时间同处一行，窄屏时让位给用量文案 */
  durationMs?: number | null;
  /** Token 用量：只常显总量，明细进 tooltip */
  tokenUsage?: TokenUsageLike | null;
  /** 本回合分支进行中：图标转圈且不可点 */
  branching?: boolean;
  /** 有任意分支在飞行中：禁用（防并发 fork） */
  branchDisabled?: boolean;
  /** 朗读按钮是否显示（默认关闭 / 无正文时为 false） */
  canSpeak?: boolean;
  /** 当前消息的朗读阶段：loading=等待首段音频，playing=正在播放 */
  speechPhase?: 'loading' | 'playing';
  /** 会话历史正在同步：隐藏/禁用到可能基于旧内容的操作 */
  syncLocked?: boolean;
}>();

const barCount = computed(() => (props.speechPhase === 'loading' ? 4 : 5));

// 时长文案与「已工作」折叠入口共用同一份实现：同一轮回复在两个位置必须同格式
const durationText = computed(() => formatTurnDuration(props.durationMs, t));

const tokenSummary = computed(() => {
  if (!props.tokenUsage) return '';
  return t('chat.messageActions.tokenUsage', {
    count: formatCompactTokens(props.tokenUsage.totalTokens),
  });
});

const tokenDetail = computed(() => {
  const usage = props.tokenUsage;
  if (!usage) return '';
  return t('chat.messageActions.tokenUsageDetail', {
    prompt: formatCompactTokens(usage.promptTokens),
    completion: formatCompactTokens(usage.completionTokens),
    total: formatCompactTokens(usage.totalTokens),
  });
});

const emit = defineEmits<{
  (e: 'copy'): void;
  (e: 'generate'): void;
  (e: 'regenerate'): void;
  (e: 'delete'): void;
  (e: 'branch'): void;
  (e: 'speak'): void;
}>();

const handleCommand = (command: string) => {
  if (props.syncLocked) return;
  if (command === 'delete') {
    emit('delete');
  }
};

// disabled 属性挡住鼠标，这里挡住键盘触发等边缘路径（双保险）
const handleBranch = () => {
  if (props.syncLocked || props.branching || props.branchDisabled) return;
  emit('branch');
};
</script>

<style scoped>
@reference "tailwindcss";

.message-action-button {
  @apply shrink-0 cursor-pointer flex items-center gap-1 py-1 px-1 rounded-md mr-1 hover:bg-(--gd-color-surface-hover) disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-gray-100 disabled:hover:text-gray-400 transition-transform duration-100;
}

/* 朗读控件：播放态用业务主色，波形可跨消息识别 */
.read-aloud-button[data-read-aloud='playing'] {
  color: var(--gd-color-primary);
}

.read-aloud-bars {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
}

.read-aloud-bars i {
  display: block;
  border-radius: 1px;
  background: currentColor;
}

.read-aloud-bars.is-loading {
  gap: 2px;
}

.read-aloud-bars.is-loading i {
  width: 2px;
  height: 5px;
  opacity: 0.3;
  animation: read-aloud-loading 1s ease-in-out infinite;
}

.read-aloud-bars.is-loading i:nth-child(2) {
  animation-delay: 0.15s;
}
.read-aloud-bars.is-loading i:nth-child(3) {
  animation-delay: 0.3s;
}
.read-aloud-bars.is-loading i:nth-child(4) {
  animation-delay: 0.45s;
}

.read-aloud-bars.is-playing {
  gap: 1.5px;
}

.read-aloud-bars.is-playing i {
  width: 1.5px;
  animation: read-aloud-wave 0.9s ease-in-out infinite;
}

.read-aloud-bars.is-playing i:nth-child(1),
.read-aloud-bars.is-playing i:nth-child(5) {
  height: 5px;
}
.read-aloud-bars.is-playing i:nth-child(2),
.read-aloud-bars.is-playing i:nth-child(4) {
  height: 9px;
}
.read-aloud-bars.is-playing i:nth-child(3) {
  height: 14px;
}

.read-aloud-bars.is-playing i:nth-child(2) {
  animation-delay: -0.72s;
}
.read-aloud-bars.is-playing i:nth-child(3) {
  animation-delay: -0.54s;
}
.read-aloud-bars.is-playing i:nth-child(4) {
  animation-delay: -0.36s;
}
.read-aloud-bars.is-playing i:nth-child(5) {
  animation-delay: -0.18s;
}

@keyframes read-aloud-loading {
  0%,
  60%,
  100% {
    opacity: 0.3;
  }
  30% {
    opacity: 1;
  }
}

@keyframes read-aloud-wave {
  0%,
  100% {
    transform: scaleY(1);
  }
  50% {
    transform: scaleY(0.4);
  }
}

@media (prefers-reduced-motion: reduce) {
  .read-aloud-bars i {
    animation: none;
  }
  .read-aloud-bars.is-loading i {
    opacity: 0.6;
  }
}
</style>
