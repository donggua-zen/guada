<!-- 添加资料的弹窗：虚线上传区 + 说明 + 底部按钮。
     只负责"选/拖"这一步，真正的过滤、冲突检测与上传队列都在 KBFileUploader 里，
     所以这里不碰 File 数组的处理逻辑，只把选中的文件往上抛。 -->
<template>
  <GdDialog
    :model-value="modelValue"
    :title="t('knowledge.upload.dialogTitle')"
    size="md"
    :close-on-click-modal="true"
    append-to-body
    @update:model-value="emit('update:modelValue', $event)"
  >
    <button
      type="button"
      class="upload-drop-zone"
      :class="{ 'is-over': dragOver }"
      @click="emit('pick')"
      @dragover.prevent="dragOver = true"
      @dragenter.prevent="dragOver = true"
      @dragleave.prevent="dragOver = false"
      @drop.prevent="handleDrop"
    >
      <ArrowUpload20Regular class="size-5" />
      <span class="text-sm">{{ t('knowledge.upload.dropHint') }}</span>
    </button>

    <p class="mt-3 text-xs leading-relaxed text-(--gd-color-text-secondary)">
      {{ t('knowledge.upload.dropNote') }}
    </p>

    <template #footer>
      <!-- w-full 必须有：GdDialog 的 .l-dialog__footer 是 flex 且内容右对齐，
           不加宽度的话这层只会按内容收缩，整块被推到按钮旁边，而不是贴左下角。 -->
      <div class="flex w-full items-center justify-between gap-3">
        <!-- 左下角：本次上传的落点目录（选中目录 → 自身；未选中 → 库根） -->
        <div class="flex items-center gap-1.5 min-w-0 text-xs text-(--gd-color-text-gray)" v-tooltip="fullTargetLabel">
          <Folder16Regular class="size-3.5 shrink-0" />
          <span class="shrink-0">{{ t('knowledge.upload.targetPath') }}</span>
          <span class="truncate font-medium text-(--gd-color-text)">{{ targetLabel }}</span>
        </div>
        <div class="flex shrink-0 gap-2">
          <GdButton @click="emit('update:modelValue', false)">{{ t('common.close') }}</GdButton>
          <GdButton type="primary" @click="emit('pick')">{{ t('knowledge.upload.addFiles') }}</GdButton>
        </div>
      </div>
    </template>
  </GdDialog>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowUpload20Regular, Folder16Regular } from '@vicons/fluent'
import GdDialog from '@/components/ui/GdDialog.vue'
import GdButton from '@/components/ui/GdButton.vue'

const props = defineProps<{
  modelValue: boolean
  /** 当前模式（决定"点击选择"打开哪个选择器：文件 / 文件夹） */
  mode: 'file' | 'folder'
  /** 上传落点：选中目录的相对路径（空/未给 = 知识库根目录） */
  targetPath?: string | null
}>()

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  /** 请求打开系统选择器（由外壳按 mode 决定是文件还是文件夹） */
  pick: []
  /** 拖拽投放的文件（仅文件；拖文件夹请走选择器） */
  drop: [files: File[]]
}>()

const { t } = useI18n()
const dragOver = ref(false)

/** 落点显示文本：根目录给专门文案，否则显示相对路径（带前导 / 更像路径） */
const targetLabel = computed(() => {
  const path = (props.targetPath ?? '').trim()
  return path ? `/${path}` : t('knowledge.upload.rootPath')
})

/** tooltip 用完整文案，避免窄弹窗下路径被截断后看不出落在哪 */
const fullTargetLabel = computed(
  () => `${t('knowledge.upload.targetPath')} ${targetLabel.value}`,
)

function handleDrop(event: DragEvent): void {
  dragOver.value = false
  const files = Array.from(event.dataTransfer?.files ?? [])
  if (files.length === 0) return
  emit('drop', files)
}
</script>

<style scoped>
.upload-drop-zone {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  width: 100%;
  min-height: 168px;
  padding: 24px;
  border: 1px dashed var(--gd-color-border);
  border-radius: 8px;
  background: var(--gd-color-surface);
  color: var(--gd-color-text-secondary);
  cursor: pointer;
  transition: border-color 0.15s, background 0.15s, color 0.15s;
}

.upload-drop-zone:hover,
.upload-drop-zone.is-over {
  border-color: var(--gd-color-primary);
  background: var(--gd-color-sidebar-bg-hover);
  color: var(--gd-color-text);
}
</style>
