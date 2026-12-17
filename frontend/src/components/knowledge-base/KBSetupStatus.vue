<template>
  <!-- 内联形态：只列**未就绪**的项，一行放完、可点击直达配置（详情页标题区用）。
       已配置的项完全不占位——标题区不该被"一切正常"的信息占走。 -->
  <div v-if="variant === 'inline'" class="flex items-center gap-2 min-w-0 text-xs">
    <template v-if="inlineIssues.length > 0">
      <button
        v-for="issue in inlineIssues"
        :key="issue.key"
        type="button"
        class="setup-chip inline-flex items-center gap-1.5 rounded-md px-2 py-[3px] whitespace-nowrap"
        :style="chipStyle(issue.tone)"
        v-tooltip="issue.hint"
        @click="emit('configure', issue.tab)"
      >
        <span class="setup-dot" :style="dotStyle(issue.tone)"></span>
        <span class="font-medium">{{ issue.label }}</span>
        <span class="opacity-80">{{ t('knowledge.setup.goConfigure') }}</span>
      </button>
    </template>
    <span v-else-if="isLoading" class="text-(--gd-color-text-disabled)">{{ t('knowledge.setup.loading') }}</span>
  </div>

  <details v-else class="rounded-lg border border-(--gd-color-surface-border) bg-(--gd-color-surface) text-sm"
    :open="needsAttention">
    <summary class="cursor-pointer select-none px-3 py-2 text-(--gd-color-text)">
      <span class="font-medium">{{ t('knowledge.setup.title') }}</span>
      <span class="ml-3 inline-flex items-center gap-1.5 align-middle text-xs text-(--gd-color-text-secondary)">
        <span class="setup-dot" :style="dotStyle(embeddingTone)"></span>
        {{ t('knowledge.setup.embedding') }}
        <span class="setup-badge" :style="badgeStyle(embeddingTone)">{{ embeddingBadge }}</span>
      </span>
      <span class="ml-3 inline-flex items-center gap-1.5 align-middle text-xs text-(--gd-color-text-secondary)">
        <span class="setup-dot" :style="dotStyle(ocrTone)"></span>
        OCR
        <span class="setup-badge" :style="badgeStyle(ocrTone)">{{ ocrBadge }}</span>
      </span>
    </summary>

    <div class="border-t border-(--gd-color-surface-border) px-3 py-2.5 space-y-2.5">
      <!-- 嵌入模型 -->
      <div class="flex flex-wrap items-start justify-between gap-x-3 gap-y-1.5">
        <div class="min-w-0 flex-1">
          <p class="flex flex-wrap items-center gap-2 font-medium text-(--gd-color-text)">
            <span class="setup-badge shrink-0" :style="badgeStyle(embeddingTone)">{{ embeddingBadge }}</span>
            <span>{{ t('knowledge.setup.embedding') }}</span>
            <span v-if="embeddingStatus === 'configured' && modelName" class="font-normal text-(--gd-color-text-secondary) truncate">{{ modelName }}</span>
          </p>
          <p v-if="showEmbeddingHint" class="mt-1 text-xs leading-relaxed text-(--gd-color-text-secondary)">{{ embeddingHint }}</p>
        </div>
        <div class="flex shrink-0 flex-wrap gap-2">
          <GdButton v-if="embeddingStatus === 'unavailable' && hasCurrentKb" size="small" @click="emit('edit-model')">{{ t('knowledge.setup.selectAnotherModel') }}</GdButton>
          <GdButton size="small" @click="emit('configure', 'providers')">{{ t(embeddingStatus === 'keyword-only' ? 'knowledge.setup.addEmbedding' : 'knowledge.setup.manageEmbedding') }}</GdButton>
        </div>
      </div>

      <!-- OCR -->
      <div class="flex flex-wrap items-start justify-between gap-x-3 gap-y-1.5">
        <div class="min-w-0 flex-1">
          <p class="flex flex-wrap items-center gap-2 font-medium text-(--gd-color-text)">
            <span class="setup-badge shrink-0" :style="badgeStyle(ocrTone)">{{ ocrBadge }}</span>
            <span>{{ t('knowledge.setup.ocr') }}</span>
            <span v-if="ocrStatus === 'configured'" class="font-normal text-(--gd-color-text-secondary) truncate">{{ ocrProvider }}</span>
          </p>
          <p v-if="showOcrHint" class="mt-1 text-xs leading-relaxed text-(--gd-color-text-secondary)">{{ ocrHint }}</p>
        </div>
        <GdButton size="small" @click="emit('configure', 'ocr')">{{ t('knowledge.setup.configureOcr') }}</GdButton>
      </div>

      <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
        <p class="text-xs text-(--gd-color-text-secondary) opacity-80">{{ t('knowledge.setup.scopeHint') }}</p>
        <GdButton size="small" link :loading="isLoading" @click="emit('refresh')">{{ t('knowledge.setup.refresh') }}</GdButton>
      </div>
    </div>
  </details>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import GdButton from '@/components/ui/GdButton.vue'
import type { EmbeddingSetupStatus, OcrSetupStatus, SetupLoadState } from '@/utils/knowledgeSetup'

const props = withDefaults(defineProps<{
  embeddingState: SetupLoadState
  embeddingStatus: EmbeddingSetupStatus
  modelName?: string
  hasCurrentKb: boolean
  ocrState: SetupLoadState
  ocrStatus: OcrSetupStatus
  ocrProvider: string
  /**
   * `panel`（列表页）：可展开的完整面板；
   * `inline`（详情页标题区）：只列未就绪项，一行内点掉。
   */
  variant?: 'panel' | 'inline'
}>(), { variant: 'panel' })
const emit = defineEmits<{
  configure: [tab: 'providers' | 'ocr']
  refresh: []
  'edit-model': []
}>()
const { t } = useI18n()

type Tone = 'success' | 'warning' | 'danger' | 'info'
const TONE_COLOR: Record<Tone, string> = {
  success: 'var(--gd-color-success)',
  warning: 'var(--gd-color-warning)',
  danger: 'var(--gd-color-danger)',
  info: 'var(--gd-color-info)',
}
// 语义色和主题文字色混合：浅色主题得到深色文字、深色主题得到浅色文字，
// 避免亮绿/亮黄直接配近白底导致对比度不足；边框再补一层轮廓。
function badgeStyle(tone: Tone) {
  const color = TONE_COLOR[tone]
  return {
    color: `color-mix(in srgb, ${color} 55%, var(--gd-color-text))`,
    backgroundColor: `color-mix(in srgb, ${color} 16%, var(--gd-color-surface))`,
  }
}
function dotStyle(tone: Tone) {
  return { backgroundColor: `color-mix(in srgb, ${TONE_COLOR[tone]} 80%, var(--gd-color-text))` }
}

const isLoading = computed(() => props.embeddingState === 'loading' || props.ocrState === 'loading')
/**
 * 是否需要"默认展开"面板。
 *
 * 仅关键词**不算**需要关注：库是可用的（关键词检索正常），默认展开只会造成
 * "每次进来都被提示配置"的干扰。用户仍可手动展开看到这一行。
 */
const needsAttention = computed(() => props.embeddingState === 'error' || props.ocrState === 'error'
  || (props.embeddingState === 'loaded' && props.embeddingStatus !== 'configured'
    && props.embeddingStatus !== 'keyword-only')
  || (props.ocrState === 'loaded' && props.ocrStatus !== 'configured'))

const embeddingTone = computed<Tone>(() => {
  if (props.embeddingState === 'error') return 'danger'
  if (props.embeddingState === 'loading') return 'info'
  if (props.embeddingStatus === 'configured') return 'success'
  // 仅关键词是可用的稳态：中性色（info），不要用警告色吓人
  return props.embeddingStatus === 'keyword-only' ? 'info' : 'warning'
})
const ocrTone = computed<Tone>(() => {
  if (props.ocrState === 'error') return 'danger'
  if (props.ocrState === 'loading') return 'info'
  if (props.ocrStatus === 'configured') return 'success'
  if (props.ocrStatus === 'disabled') return 'info'
  return 'warning'
})
const embeddingBadge = computed(() => {
  if (props.embeddingState === 'error') return t('knowledge.setup.loadFailed')
  if (props.embeddingState === 'loading') return t('knowledge.setup.loading')
  if (props.embeddingStatus === 'configured') return t('knowledge.setup.badgeReady')
  if (props.embeddingStatus === 'keyword-only') return t('knowledge.setup.badgeKeywordOnly')
  return t('knowledge.setup.badgeUnavailable')
})
const ocrBadge = computed(() => {
  if (props.ocrState === 'error') return t('knowledge.setup.loadFailed')
  if (props.ocrState === 'loading') return t('knowledge.setup.loading')
  if (props.ocrStatus === 'configured') return t('knowledge.setup.badgeReady')
  if (props.ocrStatus === 'disabled') return t('knowledge.setup.ocrDisabled')
  return t('knowledge.setup.badgeIncomplete')
})

const showEmbeddingHint = computed(() => props.embeddingState !== 'loaded' || props.embeddingStatus !== 'configured')
const showOcrHint = computed(() => props.ocrState !== 'loaded' || props.ocrStatus !== 'configured')
const embeddingHint = computed(() => t(
  props.embeddingState === 'error' ? 'knowledge.setup.modelsLoadFailed'
    : props.embeddingStatus === 'unavailable' ? 'knowledge.setup.modelUnavailableHint'
      : 'knowledge.setup.keywordOnlyHint',
))
const ocrHint = computed(() => t(props.ocrState === 'error' ? 'knowledge.setup.ocrLoadFailed' : 'knowledge.setup.ocrHint'))

/**
 * 内联形态要提示的项：**只列未就绪**，已配置的一律不出现。
 * 加载中且还没有结论时不占位（避免标题区闪一下再消失）。
 */
interface InlineIssue {
  key: 'embedding' | 'ocr'
  label: string
  hint: string
  tone: Tone
  tab: 'providers' | 'ocr'
}

const inlineIssues = computed<InlineIssue[]>(() => {
  const issues: InlineIssue[] = []

  if (props.embeddingState === 'error') {
    issues.push({
      key: 'embedding',
      label: t('knowledge.setup.embeddingMissing'),
      hint: t('knowledge.setup.modelsLoadFailed'),
      tone: 'danger',
      tab: 'providers',
    })
  } else if (props.embeddingState === 'loaded' && props.embeddingStatus !== 'configured') {
    const unavailable = props.embeddingStatus === 'unavailable'
    // 仅关键词是**可用稳态**：用中性色 + "可启用语义"的措辞，别当成故障
    issues.push({
      key: 'embedding',
      label: t(
        unavailable
          ? 'knowledge.setup.embeddingUnavailable'
          : 'knowledge.setup.badgeKeywordOnly',
      ),
      hint: t(
        unavailable
          ? 'knowledge.setup.modelUnavailableHint'
          : 'knowledge.setup.keywordOnlyHint',
      ),
      tone: unavailable ? 'warning' : 'info',
      tab: 'providers',
    })
  }

  if (props.ocrState === 'error') {
    issues.push({
      key: 'ocr',
      label: t('knowledge.setup.ocrMissing'),
      hint: t('knowledge.setup.ocrLoadFailed'),
      tone: 'danger',
      tab: 'ocr',
    })
  } else if (props.ocrState === 'loaded' && props.ocrStatus !== 'configured') {
    issues.push({
      key: 'ocr',
      label: t(props.ocrStatus === 'incomplete' ? 'knowledge.setup.ocrIncompleteShort' : 'knowledge.setup.ocrMissing'),
      hint: t('knowledge.setup.ocrHint'),
      tone: 'warning',
      tab: 'ocr',
    })
  }

  return issues
})

/** 内联 chip 的配色：与面板里的 badge 同一套语义色混色规则 */
function chipStyle(tone: Tone) {
  const color = TONE_COLOR[tone]
  return {
    color: `color-mix(in srgb, ${color} 55%, var(--gd-color-text))`,
    backgroundColor: `color-mix(in srgb, ${color} 12%, var(--gd-color-surface))`,
    border: `1px solid color-mix(in srgb, ${color} 35%, transparent)`,
  }
}
</script>

<style scoped>
.setup-dot {
  display: inline-block;
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 9999px;
}
.setup-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: 5px;
  font-size: 11px;
  /* 11 × 1.5 = 16.5 → 取整 */
  line-height: 16px;
  font-weight: 600;
}
</style>
