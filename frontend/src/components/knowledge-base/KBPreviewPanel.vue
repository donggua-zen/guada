<!-- 知识库右栏：文件预览面板（未选中时空态）
     布局约定：信息与视图切换**压在同一行**，预览区只留内容，不再有额外的 Tab 行。 -->
<template>
  <div class="flex flex-col h-full min-h-0">
    <!-- 未选中：空态 + 当前目录统计 -->
    <div v-if="!node" class="flex-1 flex flex-col items-center justify-center px-6 text-center">
      <Document24Regular class="size-10 text-gray-300 dark:text-[#4a4c52]" />
      <p class="mt-3 text-sm text-(--gd-color-text)">{{ t('knowledge.preview.pickFile') }}</p>
      <p class="mt-1 text-xs text-(--gd-color-text-gray)">{{ t('knowledge.preview.pickFileHint') }}</p>
      <p v-if="folderNode || hasRootItems" class="mt-4 text-xs text-(--gd-color-text-disabled)">
        {{ t('knowledge.preview.folderSummary', { folders: stats.folders, files: stats.files }) }}
      </p>
    </div>

    <template v-else>
      <!-- 单行：文件名 + 状态 + 元信息 + 视图切换 + 操作（树行只有 26px，放不下的都收在这里）。
           行高对齐工作区文件预览的标题栏（26px 控件 + py-2 + 1px 边框 = 43px），
           且必须与 KBTreePanel 的工具条一致——两栏并排时底部两条分隔线要对齐。 -->
      <div class="shrink-0 flex items-center gap-2 h-[43px] px-2 min-w-0 border-b border-(--gd-color-border) dark:border-[#2e3035]">
        <span class="truncate min-w-0 text-sm font-medium text-(--gd-color-text)" v-tooltip="node.file.displayName">
          {{ node.file.displayName }}
        </span>
        <GdTag :type="statusType" size="small">{{ statusText }}</GdTag>
        <GdTag v-if="node.file.chunkStrategyOutdated" type="warning" size="small">
          {{ t('knowledge.file.outdatedChunkStrategyShort') }}
        </GdTag>

        <!-- 元信息：窄栏时优先被截断，给切换与操作留位置 -->
        <span class="truncate min-w-0 text-xs text-(--gd-color-text-gray)">
          {{ t('knowledge.preview.size') }} {{ formatSize(node.file.fileSize) }}
          · {{ t('knowledge.preview.chunks') }} {{ node.file.totalChunks }}
          · {{ t('knowledge.preview.tokens') }} {{ node.file.totalTokens }}
        </span>

        <span class="flex-1" />

        <!-- 视图切换与信息同排：省掉一整行 Tab 栏。
             只有一个开关：md 是「渲染 / 源码 / 分块」，其它文件是「原文预览 / 分块」。 -->
        <GdViewSwitch
          class="shrink-0"
          :model-value="view"
          :items="viewItems"
          size="small"
          @update:model-value="handleViewChange"
        />

        <GdButton
          v-if="canRetry"
          size="small"
          :loading="retrying"
          @click="handleRetry"
        >
          <template #icon><ArrowClockwise16Regular class="size-4" /></template>
          {{ t('knowledge.tree.retry') }}
        </GdButton>
      </div>

      <!-- 补向量进度：从「仅关键词」启用模型后，后台给历史分块补向量 -->
      <div v-if="backfill.state === 'running'"
        class="shrink-0 px-3 pt-1 text-xs text-(--gd-color-text-gray)">
        {{ t('knowledge.setup.backfillRunning', { done: backfill.done, total: backfill.total }) }}
      </div>

      <!-- 错误提示：只在有内容时占一行，避免挤占上面的单行 -->
      <div v-if="node.file.errorMessage" class="shrink-0 px-3 pt-1 text-xs text-(--gd-color-error, #d03050)" v-tooltip="node.file.errorMessage">
        {{ node.file.errorMessage }}
      </div>

      <!-- 预览主体（与弹窗共用一份实现）。
           四周都不留内边距：滚动条位置与对话区一致（对话区滚动容器 right/bottom 都贴容器边缘）。 -->
      <div class="flex-1 min-h-0">
        <KBPreviewBody ref="bodyRef" :kb-id="kbId" :file="node.file" :tab="previewTab" :render-mode="renderMode" />
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowClockwise16Regular, Document24Regular } from '@vicons/fluent'
import GdTag from '@/components/ui/GdTag.vue'
import GdButton from '@/components/ui/GdButton.vue'
import GdViewSwitch from '@/components/ui/GdViewSwitch.vue'
import KBPreviewBody from './KBPreviewBody.vue'
import { isMarkdownFile } from './preview-kind'
import { apiService } from '@/services/ApiService'
import type { KBBackfillStatus } from '@/services/modules/knowledge-base.api'
import { useKbTreeStore } from '@/stores/kbTree'

const props = defineProps<{ kbId: string }>()
const emit = defineEmits<{
  retry: [fileId: string]
}>()

const { t } = useI18n()
const store = useKbTreeStore()

const bodyRef = ref<InstanceType<typeof KBPreviewBody> | null>(null)

// ── 补向量进度（后台任务，与本面板无直接关系，但用户需要看到它在跑） ──
const backfill = ref<KBBackfillStatus>({
  state: 'idle', done: 0, total: 0, failed: 0,
  startedAt: null, finishedAt: null, error: null,
})
let backfillTimer: ReturnType<typeof setInterval> | null = null

function stopBackfillPolling(): void {
  if (backfillTimer !== null) {
    clearInterval(backfillTimer)
    backfillTimer = null
  }
}

/** 只在有任务在跑时轮询；空闲状态一次请求就够 */
async function refreshBackfillStatus(): Promise<void> {
  if (!props.kbId) return
  try {
    backfill.value = await apiService.getKBEmbeddingBackfill(props.kbId)
  } catch {
    // 状态是锦上添花，失败不打扰用户
    return
  }
  if (backfill.value.state === 'running') {
    if (backfillTimer === null) {
      backfillTimer = setInterval(() => void refreshBackfillStatus(), 2000)
    }
  } else {
    stopBackfillPolling()
  }
}

onMounted(() => void refreshBackfillStatus())
onBeforeUnmount(stopBackfillPolling)
const retrying = ref(false)

/**
 * 当前视图。**一个状态管一个开关**：
 * - `original`：原文（md 时是渲染态）
 * - `source`  ：源码（仅 md）
 * - `chunks`  ：分块
 *
 * 之前是「渲染/源码」+「原文预览/分块」两个开关并排，既占宽又让人以为是两个维度；
 * 合并成一个后，md 就是三段、其它文件两段。
 */
type PreviewView = 'original' | 'source' | 'chunks'
const view = ref<PreviewView>('original')

/** 待跳转的分块（检索命中直达）：由 jumpToChunk 设置，随后选中触发的加载会消费它 */
const pendingJump = ref<{ fileId: string; chunkIndex: number } | null>(null)

const node = computed(() => store.selectedFileNode)
const folderNode = computed(() => store.selectedFolderNode)
const hasRootItems = computed(() => store.treeData.length > 0)
const stats = computed(() => store.countChildren(folderNode.value))

/** 当前文件是否为 Markdown（决定开关是两段还是三段） */
const isMarkdown = computed(() => isMarkdownFile(node.value?.file))

/** 开关项：md 三段（渲染 / 源码 / 分块），其它两段（原文预览 / 分块） */
const viewItems = computed(() =>
  isMarkdown.value
    ? [
        { value: 'original' as const, label: t('knowledge.preview.rendered') },
        { value: 'source' as const, label: t('knowledge.preview.source') },
        { value: 'chunks' as const, label: t('knowledge.chunks.tabChunks') },
      ]
    : [
        { value: 'original' as const, label: t('knowledge.chunks.tabOriginal') },
        { value: 'chunks' as const, label: t('knowledge.chunks.tabChunks') },
      ],
)

/** 传给内容组件的两个维度（由上面的单一状态派生） */
const previewTab = computed<'original' | 'chunks'>(() =>
  view.value === 'chunks' ? 'chunks' : 'original',
)
const renderMode = computed<'rendered' | 'source'>(() =>
  view.value === 'source' ? 'source' : 'rendered',
)

const statusText = computed(() => {
  const s = node.value?.file.processingStatus ?? 'completed'
  return t(`knowledge.status.${s}`)
})

const statusType = computed<'primary' | 'success' | 'info' | 'warning' | 'danger'>(() => {
  const s = node.value?.file.processingStatus
  if (s === 'processing' || s === 'pending' || s === 'queued' || s === 'uploading') return 'primary'
  if (s === 'failed') return 'danger'
  return 'success'
})

const canRetry = computed(() => {
  const s = node.value?.file.processingStatus
  return s === 'failed' || s === 'completed'
})

function formatSize(bytes: number): string {
  const size = Number(bytes ?? 0)
  if (!size) return '—'
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  if (size < 1024 * 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`
  return `${(size / 1024 / 1024 / 1024).toFixed(2)} GB`
}

async function handleRetry(): Promise<void> {
  const current = node.value
  if (!current) return
  retrying.value = true
  try {
    emit('retry', current.id)
  } finally {
    retrying.value = false
  }
}

/**
 * 切换视图（唯一入口）。
 *
 * 只有**跨 Tab**（原文 ⇄ 分块）才需要重新取数；原文 ⇄ 源码共用同一份正文，
 * 换个渲染器即可，不触发请求。
 */
async function handleViewChange(value: string): Promise<void> {
  if (!viewItems.value.some((item) => item.value === value)) return
  const prevTab = previewTab.value
  view.value = value as PreviewView
  if (previewTab.value === prevTab) return
  await nextTick()
  // 显式带上目标 tab：不等 props 落地（理由见 KBPreviewBody.open 的注释）
  await bodyRef.value?.open(null, previewTab.value)
}

/**
 * 选中变化 → 驱动预览。
 *
 * 若是"检索命中直达分块"，pendingJump 会被消费并切到分块视图；
 * 否则沿用当前视图：**分块与文件无关，切文件保持**；源码只对 md 有意义，
 * 换文件时回落到原文（新文件可能不是 md）。
 *
 * `await nextTick()` 是必须的：要让新文件的 `file` prop 先落到子组件，
 * 再带着明确的 tab 调 `open()`。
 */
watch(
  () => store.selectedFileNode?.id,
  async (id) => {
    if (!id) return
    await nextTick()

    const jump = pendingJump.value
    if (jump && jump.fileId === id) {
      pendingJump.value = null
      view.value = 'chunks'
      await bodyRef.value?.open(jump.chunkIndex, 'chunks')
      return
    }

    const keepChunks = view.value === 'chunks'
    view.value = keepChunks ? 'chunks' : 'original'
    await bodyRef.value?.open(null, keepChunks ? 'chunks' : 'original')
  },
)

// 组件首次挂载时若已有选中（例如切换知识库后恢复），同样驱动一次
watch(
  () => props.kbId,
  async () => {
    await nextTick()
    if (store.selectedFileNode?.id) {
      view.value = 'original'
      await bodyRef.value?.open(null, 'original')
    }
  },
  { immediate: true },
)

/** 检索命中：选中该文件并直达指定分块 */
async function jumpToChunk(fileId: string, chunkIndex: number): Promise<void> {
  pendingJump.value = { fileId, chunkIndex }
  const already = store.selectedFileNode?.id === fileId
  store.selectFileById(fileId)

  // 选中未变化时 watch 不会触发，这里自己走一遍（并清掉 pendingJump 避免残留）
  if (already) {
    pendingJump.value = null
    view.value = 'chunks'
    await nextTick()
    await bodyRef.value?.open(chunkIndex, 'chunks')
  }
}

defineExpose({ jumpToChunk })
</script>
