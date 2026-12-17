<!-- 条目属性：文件名 / 路径 / 大小 / 分块 / 状态等只读信息 -->
<template>
  <GdDialog
    :model-value="modelValue"
    :title="t('knowledge.props.title')"
    size="md"
    :close-on-click-modal="true"
    append-to-body
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div v-if="node" class="props-grid">
      <span class="props-label">{{ t('knowledge.props.name') }}</span>
      <span class="props-value break-all">{{ node.file.displayName }}</span>

      <span class="props-label">{{ t('knowledge.props.type') }}</span>
      <span class="props-value">
        {{ node.file.isDirectory
          ? t('knowledge.props.typeFolder')
          : (node.file.fileExtension ? node.file.fileExtension.toUpperCase() : t('knowledge.props.typeUnknown')) }}
      </span>

      <span class="props-label">{{ t('knowledge.props.path') }}</span>
      <span class="props-value break-all">{{ pathLabel }}</span>

      <template v-if="!node.file.isDirectory">
        <span class="props-label">{{ t('knowledge.props.size') }}</span>
        <span class="props-value">{{ formatSize(node.file.fileSize) }}</span>

        <span class="props-label">{{ t('knowledge.props.chunks') }}</span>
        <span class="props-value">{{ node.file.totalChunks }}</span>

        <span class="props-label">{{ t('knowledge.props.tokens') }}</span>
        <span class="props-value">{{ node.file.totalTokens }}</span>
      </template>
      <template v-else>
        <span class="props-label">{{ t('knowledge.props.children') }}</span>
        <span class="props-value">
          {{ node.loaded ? t('knowledge.props.childCount', { n: node.children.length }) : t('knowledge.props.childCountUnknown') }}
        </span>
      </template>

      <span class="props-label">{{ t('knowledge.props.status') }}</span>
      <span class="props-value">
        {{ t(`knowledge.status.${node.file.processingStatus}`) }}
        <template v-if="isProcessing">（{{ node.file.progressPercentage }}%<template v-if="node.file.currentStep"> · {{ node.file.currentStep }}</template>）</template>
      </span>

      <template v-if="node.file.chunkStrategyOutdated">
        <span class="props-label">{{ t('knowledge.props.strategy') }}</span>
        <span class="props-value text-(--gd-color-warning)">{{ t('knowledge.file.outdatedChunkStrategyShort') }}</span>
      </template>

      <template v-if="node.file.errorMessage">
        <span class="props-label">{{ t('knowledge.props.error') }}</span>
        <span class="props-value text-(--gd-color-error, #d03050) break-all">{{ node.file.errorMessage }}</span>
      </template>

      <span class="props-label">{{ t('knowledge.props.uploadedAt') }}</span>
      <span class="props-value">{{ formatTime(node.file.uploadedAt) }}</span>

      <span class="props-label">{{ t('knowledge.props.processedAt') }}</span>
      <span class="props-value">{{ formatTime(node.file.processedAt) }}</span>

      <span class="props-label">{{ t('knowledge.props.id') }}</span>
      <span class="props-value font-mono text-xs break-all">{{ node.id }}</span>
    </div>

    <template #footer>
      <div class="flex w-full justify-end">
        <GdButton @click="emit('update:modelValue', false)">{{ t('common.close') }}</GdButton>
      </div>
    </template>
  </GdDialog>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import GdDialog from '@/components/ui/GdDialog.vue'
import GdButton from '@/components/ui/GdButton.vue'
import type { KbTreeNode } from '@/stores/kbTree'

const props = defineProps<{
  modelValue: boolean
  node: KbTreeNode | null
}>()

const emit = defineEmits<{ 'update:modelValue': [value: boolean] }>()
const { t } = useI18n()

const pathLabel = computed(() => {
  const p = props.node?.file.relativePath
  return p ? `/${p}` : t('knowledge.upload.rootPath')
})

const isProcessing = computed(() => {
  const s = props.node?.file.processingStatus
  return s === 'processing' || s === 'pending' || s === 'queued' || s === 'uploading'
})

function formatSize(bytes: number): string {
  const size = Number(bytes ?? 0)
  if (!size) return '—'
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  if (size < 1024 * 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`
  return `${(size / 1024 / 1024 / 1024).toFixed(2)} GB`
}

/** ISO → 本地时间；空值给破折号（新建文件夹/未处理完） */
function formatTime(value: string | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString()
}
</script>

<style scoped>
/* 两列：左标签固定宽，右值自适应并可换行（长路径/错误信息不撑破弹窗） */
.props-grid {
  display: grid;
  grid-template-columns: 84px minmax(0, 1fr);
  gap: 8px 12px;
  font-size: 13px;
  align-items: start;
}

.props-label {
  color: var(--gd-color-text-gray);
  white-space: nowrap;
}

.props-value {
  color: var(--gd-color-text);
  min-width: 0;
}
</style>
