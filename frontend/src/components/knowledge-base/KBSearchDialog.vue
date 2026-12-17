<!-- 知识库检索弹窗：右栏不再保留"检索"Tab，检索改由顶栏按钮唤起此弹窗。
     命中后关闭弹窗并把结果交给页面（展开树 + 选中文件 + 直达分块）。 -->
<template>
  <GdDialog
    v-model="showModal"
    :title="t('knowledge.page.tabSearch')"
    width="min(94vw, 1080px)"
    :close-on-click-modal="true"
  >
    <div class="search-dialog-body">
      <KBSearchPanel
        :knowledge-bases="knowledgeBases"
        :default-kb-id="defaultKbId"
        @result-click="handleResultClick"
      />
    </div>
  </GdDialog>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import GdDialog from '@/components/ui/GdDialog.vue'
import KBSearchPanel from './KBSearchPanel.vue'
import type { KnowledgeBase } from '@/stores/knowledgeBase'
import type { KBSearchResult } from '@/services/modules/knowledge-base.api'

const props = defineProps<{
  modelValue: boolean
  knowledgeBases: KnowledgeBase[]
  defaultKbId: string | null
}>()

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  'result-click': [result: KBSearchResult]
}>()

const { t } = useI18n()
const showModal = ref(false)

watch(() => props.modelValue, (value) => {
  showModal.value = value
})

watch(showModal, (value) => {
  emit('update:modelValue', value)
})

/** 命中即关窗：后续的展开/定位由页面处理，弹窗留着会挡住树与预览 */
function handleResultClick(result: KBSearchResult): void {
  showModal.value = false
  emit('result-click', result)
}
</script>

<style scoped>
/* 弹窗给固定高度，让结果列表自己滚动（与分块弹窗同一套思路：
   高度交给 viewport，内部 flex 链才解析得出来） */
.search-dialog-body {
  height: calc(85vh - 140px);
  min-height: 320px;
  display: flex;
  min-height: 0;
}
</style>
