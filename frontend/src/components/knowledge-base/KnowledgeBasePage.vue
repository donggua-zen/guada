<template>
  <div class="h-full w-full flex flex-col min-h-0">
    <PageHeader :title="t('knowledge.page.title')" />
    <!-- 视图模式：卡片列表 -->
    <div v-if="viewMode === 'list'" class="flex-1 flex flex-col overflow-hidden">
      <!-- 标题区（固定不滚动） -->
      <div class="shrink-0 flex items-center justify-between gap-4 mb-8 mt-2 px-4 w-full md:max-w-260 md:mx-auto">
            <div class="min-w-0">
              <h1 class="text-xl font-bold text-gray-900 dark:text-[#e8e9ed]">{{ t('knowledge.page.title') }}</h1>
              <p class="text-sm text-gray-500 dark:text-[#8b8d95] mt-1">{{ t('knowledge.page.subtitle') }}</p>
            </div>
            <div class="flex items-center gap-2 shrink-0">
              <GdInput v-model="searchKeyword" :placeholder="t('knowledge.page.searchPlaceholder')" clearable size="small" style="width: 160px;">
                <template #prefix>
                  <Search16Regular class="size-4"  />
                </template>
              </GdInput>
              <GdButton @click="handleOpenDocs">
                <template #icon><Document16Regular /></template>
                {{ t('knowledge.page.docs') }}
              </GdButton>
              <GdButton type="primary" @click="handleOpenCreate">
                <template #icon><Add16Regular class="size-4" /></template>
                {{ t('knowledge.page.createKb') }}
              </GdButton>
            </div>
          </div>

      <!-- 内容区（独立滚动） -->
      <div class="flex-1 overflow-auto pb-4" style="scrollbar-gutter: stable both-edges;">
        <div class="py-3 px-4 w-full md:max-w-260 md:mx-auto">
          <div class="mb-3">
            <KBSetupStatus :embedding-state="modelsState" :embedding-status="panelEmbedding.status"
              :model-name="currentEmbedding.model?.modelName" :has-current-kb="!!currentKB"
              :ocr-state="ocrState" :ocr-status="ocrStatus" :ocr-provider="ocrProvider"
              @configure="openKnowledgeSettings" @refresh="refreshSetup" @edit-model="currentKB && handleEdit(currentKB)" />
          </div>
          <!-- 知识库卡片网格 -->
          <div v-if="filteredKnowledgeBases.length > 0" class="grid gap-y-4 gap-x-3" style="grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));">
            <div v-for="kb in filteredKnowledgeBases" :key="kb.id"
              class="kb-card flex flex-col overflow-hidden p-2.5 rounded-[var(--gd-size-surface-radius)] border border-(--gd-color-surface-border) bg-(--gd-color-surface) transition-all hover:bg-(--gd-color-surface-hover) hover:shadow-sm cursor-pointer"
              @click="handleSelectKB(kb)">
              <!-- Header: icon + name + tag -->
              <div class="flex items-center gap-2.5 mb-3">
                <CardAvatar :name="kb.name" />
                <h3 class="font-semibold text-gray-900 dark:text-[#e8e9ed] truncate flex-1 min-w-0" style="font-size: var(--gd-size-text-sm);">
                  {{ kb.name }}
                </h3>
              </div>

              <!-- Description -->
              <div class="text-gray-400 dark:text-[#6b6d75] line-clamp-2 h-[2.5rem]" style="font-size: calc(var(--gd-size-text-base) - 2px);">
                {{ kb.description || t('knowledge.page.noDescription') }}
              </div>

              <!-- Footer: edit/delete + enter button -->
              <div class="flex items-center justify-end gap-2 mt-3">
                <GdButton link size="small" @click.stop="handleEdit(kb)">{{ t('common.edit') }}</GdButton>
                <GdButton link size="small" type="danger" @click.stop="handleDelete(kb)">{{ t('common.delete') }}</GdButton>
                <GdButton link size="small" type="primary" @click.stop="handleSelectKB(kb)">{{ t('knowledge.page.enter') }}</GdButton>
              </div>
            </div>
          </div>

          <!-- 空状态 -->
          <div v-else-if="!store.loading" class="rounded-[var(--gd-size-surface-radius)] border border-(--gd-color-surface-border) bg-(--gd-color-surface) p-12 text-center">
            
              <BookOpen48Regular class="text-gray-300 dark:text-[#3e4046] mb-3 w-12 h-12 mx-auto"  />
            
            <p class="text-lg text-gray-500 dark:text-[#8b8d95]">{{ searchKeyword ? t('knowledge.page.notFound') : t('knowledge.page.empty') }}</p>
            <p class="text-sm mt-1 text-gray-400 dark:text-[#6b6d75]">{{ searchKeyword ? t('knowledge.page.notFoundHint') : t('knowledge.page.emptyHint') }}</p>
          </div>
        </div>
      </div>
    </div>

    <!-- 视图模式：知识库详情 -->
    <div v-else class="flex-1 flex flex-col overflow-hidden">
      <!-- 顶部：返回 / 知识库名 / 上传工具条
           高度逐像素对齐工作区文件预览的标题栏（FilePreviewPanel 用 px-4 py-2 + 26px 控件，
           合计 26 + 8×2 + 1px 边框 = 43px；这里 border-box 定高，所以写 43px）。 -->
      <div class="shrink-0 flex items-center gap-3 px-2 h-[43px] border-b border-(--gd-color-border) dark:border-[#2e3035]">
        <GdButton link @click="backToList"
          class="flex items-center gap-1 text-gray-900 dark:text-[#e8e9ed] hover:text-(--gd-color-primary) font-medium">

            <ArrowLeft24Filled class="w-[22px] h-[22px]"  />

          <span class="text-base">{{ t('knowledge.page.backToList') }}</span>
        </GdButton>
        <GdDivider direction="vertical" />
        <span class="font-semibold text-gray-800 dark:text-[#e8e9ed] text-base truncate">{{ currentKB?.name }}</span>
        <!-- 使用准备：只把**未就绪**项挤进这一行（已配置的不占位、不展开） -->
        <KBSetupStatus variant="inline" :embedding-state="modelsState" :embedding-status="currentEmbedding.status"
          :model-name="currentEmbedding.model?.modelName" :has-current-kb="!!currentKB"
          :ocr-state="ocrState" :ocr-status="ocrStatus" :ocr-provider="ocrProvider"
          @configure="openKnowledgeSettings" />
        <span class="flex-1" />
        <!-- 只保留"上传任务"入口（有任务时才出现）；新建文件夹/上传/搜索都在左树工具条上 -->
        <KBFileUploader v-if="store.activeKnowledgeBaseId" ref="uploaderRef" hide-triggers
          :kb-id="store.activeKnowledgeBaseId" :current-folder-path="uploadTargetPath"
          :target-folder-id="uploadTargetId" :get-current-files="getUploadTargetFiles"
          :before-upload="checkUploadSetup" @uploaded="handleUploadComplete"
          @show-upload-task="showUploadTaskModal = true" @folder-created="handleFolderCreated" />
      </div>

      <!-- 使用准备引导已并入标题行（见上方 KBSetupStatus variant="inline"），不再单独占一块 -->

      <!-- 桌面：左树（可拖宽）+ 右内容。
           右侧与底部都不留内边距：预览滚动条要与对话区同位置——实测对话区滚动容器
           right/bottom 都等于窗口边缘（1280/720，间隙 0），这里留 8px 会让整条滚动条内缩。 -->
      <div v-if="!isMobileDevice && store.activeKnowledgeBaseId" class="flex-1 min-h-0 pl-2">
        <GdSplitpanes
          :pane1-px="treePx"
          :min-pane1-size="MIN_TREE_WIDTH"
          :min-pane2-size="MIN_CONTENT_WIDTH"
          @pane1-resized="onTreeResized"
        >
          <template #pane1>
            <div class="h-full min-h-0 pr-1">
              <KBTreePanel
                :kb-id="store.activeKnowledgeBaseId"
                @retry="handleRetryFile"
                @delete="handleDeleteNode"
                @upload-to="handleUploadTo"
                @upload-file="uploaderRef?.openUploadDialog('file')"
                @upload-folder="uploaderRef?.openUploadDialog('folder')"
                @search="showSearchDialog = true"
                @file-open="handleFileOpen"
              />
            </div>
          </template>
          <template #pane2>
            <div class="flex flex-col h-full min-h-0">
              <div class="flex-1 min-h-0">
                <KBPreviewPanel
                  ref="previewRef"
                  :kb-id="store.activeKnowledgeBaseId"
                  @retry="handleRetryFile"
                />
              </div>
            </div>
          </template>
        </GdSplitpanes>
      </div>

      <!-- 移动端：全屏两态（树 / 内容），避免窄屏被分栏挤死 -->
      <div v-else-if="isMobileDevice && store.activeKnowledgeBaseId" class="flex-1 min-h-0 flex flex-col">
        <template v-if="mobileView === 'tree'">
          <div class="flex-1 min-h-0">
            <KBTreePanel
              :kb-id="store.activeKnowledgeBaseId"
              @retry="handleRetryFile"
              @delete="handleDeleteNode"
              @upload-to="handleUploadTo"
              @upload-file="uploaderRef?.openUploadDialog('file')"
              @upload-folder="uploaderRef?.openUploadDialog('folder')"
              @search="showSearchDialog = true"
              @file-open="handleFileOpen"
            />
          </div>
        </template>
        <template v-else>
          <div class="shrink-0 flex items-center gap-2 px-2 py-1.5 border-b border-(--gd-color-border) dark:border-[#2e3035]">
            <GdButton link @click="mobileView = 'tree'">
              <template #icon><ArrowLeft24Filled class="w-5 h-5" /></template>
              {{ t('knowledge.preview.backToTree') }}
            </GdButton>
            <span class="truncate text-sm">{{ kbTree.selectedNode?.file.displayName }}</span>
          </div>
          <div class="flex-1 min-h-0 pb-2">
            <KBPreviewPanel
              ref="previewRef"
              :kb-id="store.activeKnowledgeBaseId"
              @retry="handleRetryFile"
            />
          </div>
        </template>
      </div>
    </div>
  </div>

  <!-- 创建/编辑知识库对话框 -->
  <GdDialog v-model="showKbDialog" :title="dialogMode === 'create' ? t('knowledge.page.createTitle') : t('knowledge.page.editTitle')" size="md" :close-on-click-modal="false" append-to-body>
    <div class="flex flex-col gap-3">
      <GdFormField :label="t('knowledge.page.kbName')" label-width="140px" required>
        <GdInput v-model="dialogForm.name" :placeholder="t('knowledge.page.kbNamePlaceholder')" maxlength="255" show-word-limit />
      </GdFormField>

      <GdFormField :label="t('common.description')" label-width="140px">
        <GdInput v-model="dialogForm.description" type="textarea" :rows="3" :placeholder="t('knowledge.page.descriptionPlaceholder')"
          maxlength="2000" show-word-limit />
      </GdFormField>

      <!-- 不再标 required：不选 = 「仅关键词」模式（可用，只是没有语义召回） -->
      <GdFormField :label="t('knowledge.page.embeddingModel')" label-width="140px">
        <div class="w-full space-y-2">
          <GdSelect v-model="dialogForm.embeddingModelId" :placeholder="t('knowledge.page.embeddingModelPlaceholder')"
            :disabled="modelsState !== 'loaded'" class="w-full">
            <!-- 显式提供"仅关键词"选项：不选模型不再是不可达状态 -->
            <GdOption :label="t('knowledge.setup.keywordOnlyOption')" :value="''" />
            <GdOption v-if="dialogForm.embeddingModelId && dialogEmbedding.status === 'unavailable'"
              :label="t('knowledge.setup.modelUnavailable', { name: dialogEmbedding.model?.modelName || t('knowledge.setup.selectedModel') })"
              :value="dialogForm.embeddingModelId" disabled />
            <template v-for="provider in embeddingProviders" :key="provider.id">
              <GdOption :label="provider.name" :value="provider.id" disabled />
              <GdOption v-for="model in provider.models" :key="model.id" :label="model.modelName" :value="model.id" />
            </template>
          </GdSelect>
          <p class="text-xs text-(--gd-color-text-secondary)" role="status">
            {{ t(modelsState === 'loading' ? 'knowledge.setup.loading' : modelsState === 'error' ? 'knowledge.setup.modelsLoadFailed' : dialogEmbedding.status === 'unavailable' ? 'knowledge.setup.modelUnavailableHint' : !dialogForm.embeddingModelId ? 'knowledge.setup.keywordOnlyHint' : 'knowledge.setup.embeddingHint') }}
          </p>
          <div class="flex gap-3">
            <GdButton link size="small" @click="openKnowledgeSettings('providers')">{{ t(embeddingProviders.length ? 'knowledge.setup.manageEmbedding' : 'knowledge.setup.addEmbedding') }}</GdButton>
            <GdButton v-if="modelsState === 'error'" link size="small" @click="refreshSetup">{{ t('knowledge.setup.refresh') }}</GdButton>
          </div>
        </div>
      </GdFormField>

      <GdDivider />

      <!-- 分块大小配置 -->
      <GdFormField :label="t('knowledge.page.chunkMaxSize')" label-width="140px">
        <GdInputNumber v-model="dialogForm.chunkMaxSize" :min="100" :max="5000" :step="100" class="w-full" />
      </GdFormField>

      <GdFormField :label="t('knowledge.page.chunkOverlapSize')" label-width="140px">
        <GdInputNumber v-model="dialogForm.chunkOverlapSize" :min="0" :max="500" :step="10" class="w-full" />
      </GdFormField>

      <GdFormField :label="t('knowledge.page.chunkMinSize')" label-width="140px">
        <GdInputNumber v-model="dialogForm.chunkMinSize" :min="10" :max="500" :step="10" class="w-full" />
      </GdFormField>

      <GdDivider />

      <!-- 混合检索权重：语义召回与关键词召回的占比 -->
      <GdFormField :label="t('knowledge.page.semanticWeight')" label-width="140px">
        <GdSlider v-model="dialogForm.semanticWeight" :min="0" :max="1" :step="0.05" show-input />
      </GdFormField>

      <GdFormField :label="t('knowledge.page.keywordWeight')" label-width="140px">
        <GdSlider v-model="dialogForm.keywordWeight" :min="0" :max="1" :step="0.05" show-input />
      </GdFormField>

      <div class="text-xs text-gray-500 dark:text-gray-400 -mt-2 mb-2 pl-[140px]">
        {{ t('knowledge.page.fusionWeightHint') }}
      </div>
    </div>

    <template #footer>
      <div class="flex justify-end gap-3">
        <GdButton @click="showKbDialog = false">{{ t('common.cancel') }}</GdButton>
        <GdButton type="primary" @click="handleKbSave" :loading="store.loading"
          :disabled="modelsState !== 'loaded'">
          {{ dialogMode === 'create' ? t('common.create') : t('common.save') }}
        </GdButton>
      </div>
    </template>
  </GdDialog>

  <GdDialog v-model="showOcrUploadDialog" :title="t('knowledge.setup.ocrRequiredTitle')" size="sm" append-to-body :close-on-click-modal="false">
    <p class="text-sm text-(--gd-color-text-secondary)">{{ t(ocrUploadHasImages ? 'knowledge.setup.imageOcrWarning' : 'knowledge.setup.pdfOcrWarning') }}</p>
    <template #footer>
      <div class="flex flex-wrap justify-end gap-2">
        <GdButton @click="finishOcrUpload('cancel')">{{ t('common.cancel') }}</GdButton>
        <GdButton @click="finishOcrUpload('configure')" :type="ocrUploadCanContinue ? 'default' : 'primary'">{{ t('knowledge.setup.configureOcr') }}</GdButton>
        <GdButton v-if="ocrUploadCanContinue" type="primary" @click="finishOcrUpload('continue')">{{ t(ocrUploadHasImages ? 'knowledge.setup.uploadOtherFiles' : 'knowledge.setup.continueUpload') }}</GdButton>
      </div>
    </template>
  </GdDialog>

  <!-- 知识库检索弹窗（原右栏 Tab 改为弹窗，把整行空间让给预览） -->
  <KBSearchDialog v-model="showSearchDialog" :knowledge-bases="store.knowledgeBases"
    :default-kb-id="store.activeKnowledgeBaseId" @result-click="handleSearchResultClick" />

  <!-- 上传任务弹窗 -->
  <UploadTaskModal v-model="showUploadTaskModal" :upload-tasks="uploadTasksList" @retry="handleRetryFile"
    @delete="handleUploadTaskDelete" />
</template>

<script setup lang="ts">
import GdButton from '@/components/ui/GdButton.vue';

import GdDivider from '@/components/ui/GdDivider.vue';
import GdSlider from '@/components/ui/GdSlider.vue';
import GdInputNumber from '@/components/ui/GdInputNumber.vue';
import GdSelect from '@/components/ui/GdSelect.vue';
import GdOption from '@/components/ui/GdSelectOption';
import GdInput from '@/components/ui/GdInput.vue';
import { getErrorMessage } from '@/utils/errorMessage'
import { nextTick, ref, reactive, onMounted, onUnmounted, computed, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import { useStorage } from '@vueuse/core'
import { useKnowledgeBaseStore } from '@/stores/knowledgeBase'
import { useFileUploadStore } from '@/stores/fileUpload'
import { useKbTreeStore } from '@/stores/kbTree'
import { isMobileDevice } from '@/composables/useDevice'
import type { KnowledgeBase, KBFile } from '@/stores/knowledgeBase'
import type { UploadTask } from '@/stores/fileUpload'
import type { KBSearchResult, KBSearchResultMetadata } from '@/services/modules/knowledge-base.api'
import { KBFileUploader, KBSearchDialog, UploadTaskModal, KBTreePanel, KBPreviewPanel } from './index'
import GdSplitpanes from '@/components/ui/GdSplitpanes.vue'
import { usePopup } from '@/composables/usePopup'
import { toast } from '@/components/ui/toastService';
import { BookOpen48Regular, ArrowLeft24Filled, Add16Regular, Search16Regular, Document16Regular } from '@vicons/fluent'
import PageHeader from '@/components/PageHeader.vue'
import { apiService } from '@/services/ApiService'
import { openInExternalBrowser } from '@/utils/browserUtils'
import { guideUrl } from '@/utils/guideLinks'
import CardAvatar from '@/components/ui/CardAvatar.vue'
import GdDialog from '@/components/ui/GdDialog.vue'
import KBSetupStatus from './KBSetupStatus.vue'
import { useKnowledgeSetup } from '@/composables/useKnowledgeSetup'
import { getKnowledgeSettingsLocation, getOcrFileRequirements } from '@/utils/knowledgeSetup'

// 初始化组合式函数
const { confirm } = usePopup()
const { t } = useI18n()
const store = useKnowledgeBaseStore()
const uploadStore = useFileUploadStore()
const kbTree = useKbTreeStore()
const route = useRoute()
const router = useRouter()

/** 左树宽度（像素，持久化）；右内容区保底宽度 */
const MIN_TREE_WIDTH = 220
const MIN_CONTENT_WIDTH = 360
const treePx = useStorage('guada-kb-tree-width-px', 260)

// ========== 状态 ==========
const showKbDialog = ref(false)
const showOcrUploadDialog = ref(false)
const ocrUploadHasImages = ref(false)
const ocrUploadCanContinue = ref(false)
let resolveOcrUpload: ((action: 'cancel' | 'configure' | 'continue') => void) | null = null
function finishOcrUpload(action: 'cancel' | 'configure' | 'continue') {
  const resolve = resolveOcrUpload
  resolveOcrUpload = null
  showOcrUploadDialog.value = false
  resolve?.(action)
}
watch(showOcrUploadDialog, open => { if (!open) finishOcrUpload('cancel') })
const dialogMode = ref<'create' | 'edit'>('create')
const showUploadTaskModal = ref(false)  // 上传任务弹窗
const showSearchDialog = ref(false)     // 检索弹窗（原右栏 Tab）
const viewMode = ref<'list' | 'detail'>('list')  // 视图模式：列表或详情
const mobileView = ref<'tree' | 'content'>('tree')  // 移动端两态
const searchKeyword = ref('')  // 知识库搜索关键词
const { modelsState, ocrState, ocrStatus, ocrProvider, embeddingProviders, embeddingStatus, refresh: refreshSetup } = useKnowledgeSetup()

// 上传任务列表(独立于文件列表)
const uploadTasksList = ref<KBFile[]>([])

// 上传任务轮询定时器
let uploadTaskPollingTimer: number | null = null

// 自动关闭弹窗定时器
let autoCloseModalTimer: number | null = null

const uploaderRef = ref<InstanceType<typeof KBFileUploader> | null>(null)
const previewRef = ref<InstanceType<typeof KBPreviewPanel> | null>(null)

// ========== 对话框表单（创建/编辑共用） ==========
const dialogForm = reactive({
  id: '',
  name: '',
  description: '',
  embeddingModelId: '',
  chunkMaxSize: 1000,
  chunkOverlapSize: 100,
  chunkMinSize: 50,
  semanticWeight: 0.3,
  keywordWeight: 0.7
})

// ========== 计算属性 ==========
/**
 * 当前选中的知识库对象
 */
const currentKB = computed(() => {
  if (viewMode.value !== 'detail' || !store.activeKnowledgeBaseId) return null
  return store.knowledgeBases.find(kb => kb.id === store.activeKnowledgeBaseId) || null
})
const currentEmbedding = computed(() => embeddingStatus(currentKB.value?.embeddingModelId))
const dialogEmbedding = computed(() => embeddingStatus(dialogForm.embeddingModelId))

/**
 * 列表页那块「使用准备」面板的嵌入状态。
 *
 * 面板讲的是**全局能力**（有可用的嵌入模型吗），而"仅关键词"是**单个库的模式**。
 * 没进入任何库时直接用 `currentEmbedding` 会把"没有激活的库"误显示成"仅关键词"，
 * 所以这里在无激活库时按"仓库里有没有可用嵌入模型"来判定。
 */
const panelEmbedding = computed(() => {
  if (currentKB.value) return currentEmbedding.value
  return embeddingProviders.value.length
    ? { status: 'configured' as const }
    : { status: 'keyword-only' as const }
})

/**
 * 过滤后的知识库列表（支持搜索）
 */
const filteredKnowledgeBases = computed(() => {
  if (!searchKeyword.value || !searchKeyword.value.trim()) {
    return store.knowledgeBases
  }
  const keyword = searchKeyword.value.toLowerCase().trim()
  return store.knowledgeBases.filter(kb =>
    kb.name?.toLowerCase().includes(keyword) ||
    kb.description?.toLowerCase().includes(keyword)
  )
})

/**
 * 上传落点：树里选中的目录 → 自身；选中的是文件 → 其父目录；未选中 → 根。
 *
 * 这是「上传到哪」的**单一真相**——旧实现靠模板里调用子组件方法拿当前目录，
 * 新建文件夹更是直接硬编码 null（永远建在根）。
 */
const uploadTargetId = computed(() => kbTree.selectedFolderNode?.id ?? null)
const uploadTargetPath = computed(() => kbTree.selectedFolderNode?.file.relativePath ?? null)

/** 上传冲突检测用：落点目录里已加载的条目 */
function getUploadTargetFiles(): KBFile[] {
  const node = kbTree.selectedFolderNode
  const list = node ? node.children : kbTree.treeData
  return list.map((n) => n.file)
}

// ========== Methods ==========

async function openKnowledgeSettings(tab: 'providers' | 'ocr') {
  const selected = showKbDialog.value ? dialogEmbedding.value : currentEmbedding.value
  await router.push(getKnowledgeSettingsLocation(tab, selected.providerId))
}

/** Check each selected batch before creating upload tasks; ordinary text never needs OCR. */
async function checkUploadSetup<T extends { name: string }>(files: T[]): Promise<T[] | null> {
  await refreshSetup()
  if (modelsState.value === 'error') {
    toast.warning(t('knowledge.setup.modelsLoadFailed'))
    return null
  }
  /**
   * 仅关键词模式（库没选嵌入模型）**放行上传**：后端会跳过向量化、照常写分块与 FTS，
   * 检索退化为关键词。以前这里一票否决，等于"没配模型就不能用知识库"。
   * 只有"选了模型但模型已失效"才拦（那种情况上传也处理不了）。
   */
  const keywordOnly = !currentKB.value?.embeddingModelId
  if (!keywordOnly && currentEmbedding.value.status !== 'configured') {
    const configure = await confirm(t('knowledge.setup.embedding'), t('knowledge.setup.modelUnavailableHint'), {
      type: 'warning', confirmText: t('knowledge.setup.manageEmbedding'), cancelText: t('common.cancel'),
    })
    if (configure) await openKnowledgeSettings('providers')
    return null
  }
  const requirements = getOcrFileRequirements(files.map(file => file.name))
  if (!requirements.hasImages && !requirements.hasPdf) return files
  if (ocrState.value === 'error') {
    toast.warning(t('knowledge.setup.ocrLoadFailed'))
    return null
  }
  if (ocrStatus.value === 'configured') return files

  // Mixed batches can still upload PDFs/text; image-only batches need OCR first.
  const canContinue = requirements.hasPdf || requirements.hasOtherFiles
  ocrUploadHasImages.value = requirements.hasImages
  ocrUploadCanContinue.value = canContinue
  const action = await new Promise<'cancel' | 'configure' | 'continue'>(resolve => {
    resolveOcrUpload = resolve
    showOcrUploadDialog.value = true
  })
  if (action === 'continue') return files.filter(file => !getOcrFileRequirements([file.name]).hasImages)
  if (action === 'configure') await openKnowledgeSettings('ocr')
  return null
}

/**
 * 选择知识库：进入详情视图并加载目录树
 */
async function handleSelectKB(kb: KnowledgeBase) {
  store.setActiveKnowledgeBase(kb.id)
  viewMode.value = 'detail'
  mobileView.value = 'tree'

  // 更新路由（使用 params）
  router.replace({ name: 'KnowledgeBase', params: { id: kb.id } })

  try {
    // 目录树：切库即重置（在途请求按代际丢弃）；同库重进则复用已加载的树
    kbTree.resetForKb(kb.id)
    await kbTree.loadRoot()
    // suspend() 会停掉轮询，回到详情视图时按当前树重算一次（处理中的文件继续刷新）
    kbTree.resumePolling()
  } catch (error) {
    console.error('加载目录树失败:', error)
    toast.error(t('knowledge.page.loadFileListFailed'))
  }
}

/**
 * 返回列表视图
 */
function backToList() {
  viewMode.value = 'list'
  kbTree.suspend()
  store.setActiveKnowledgeBase(null)
  router.replace({ name: 'KnowledgeBase' })
}

/**
 * 打开创建对话框
 */
function handleOpenCreate() {
  dialogForm.id = ''
  dialogForm.name = ''
  dialogForm.description = ''
  dialogForm.embeddingModelId = ''
  dialogForm.chunkMaxSize = 1000
  dialogForm.chunkOverlapSize = 100
  dialogForm.chunkMinSize = 50
  dialogForm.semanticWeight = 0.3
  dialogForm.keywordWeight = 0.7
  dialogMode.value = 'create'
  showKbDialog.value = true
}

/**
 * 保存知识库（创建/更新共用）
 */
async function handleKbSave() {
  // 验证必填字段
  if (!dialogForm.name.trim()) {
    toast.warning(t('knowledge.page.inputNameWarning'))
    return
  }

  if (modelsState.value !== 'loaded') {
    toast.warning(t('knowledge.setup.modelsLoadFailed'))
    return
  }
  // 不选模型 = 「仅关键词」模式（后端跳过向量化、检索只用 FTS），允许提交；
  // 但**选了**就必须可用，否则建出来是个永远搜不到语义的库。
  const originalKb = store.knowledgeBases.find(kb => kb.id === dialogForm.id)
  const assigningModel = dialogMode.value === 'create'
    ? !!dialogForm.embeddingModelId
    : dialogForm.embeddingModelId !== originalKb?.embeddingModelId
  if (assigningModel && dialogForm.embeddingModelId && dialogEmbedding.value.status !== 'configured') {
    toast.warning(t('knowledge.setup.modelUnavailableHint'))
    return
  }

  try {
    if (dialogMode.value === 'create') {
      // 创建
      const newKb = await store.createKnowledgeBase({
        name: dialogForm.name,
        description: dialogForm.description || undefined,
        embeddingModelId: dialogForm.embeddingModelId,
        chunkMaxSize: dialogForm.chunkMaxSize,
        chunkOverlapSize: dialogForm.chunkOverlapSize,
        chunkMinSize: dialogForm.chunkMinSize,
        semanticWeight: dialogForm.semanticWeight,
        keywordWeight: dialogForm.keywordWeight
      })

      toast.success(t('common.createSuccess'))
      showKbDialog.value = false

      // 刷新列表
      await store.fetchKnowledgeBases()

      // 创建成功后自动选中新建的知识库
      const createdKb = store.knowledgeBases.find(kb => kb.id === newKb.id)
      if (createdKb) {
        await handleSelectKB(createdKb)
      }
    } else {
      // 更新
      // 检测向量模型是否变更
      const currentKb = store.knowledgeBases.find(kb => kb.id === dialogForm.id)
      const modelChanged = currentKb && dialogForm.embeddingModelId && currentKb.embeddingModelId !== dialogForm.embeddingModelId

      if (modelChanged) {
        const confirmed = await confirm(
          t('knowledge.page.switchModelTitle'),
          t('knowledge.page.switchModelDesc'),
          { type: 'warning', confirmText: t('knowledge.page.switchModelConfirm'), cancelText: t('common.cancel') }
        )
        if (!confirmed) return
      }

      await store.updateKnowledgeBase(dialogForm.id, {
        name: dialogForm.name,
        description: dialogForm.description,
        embeddingModelId: dialogForm.embeddingModelId || undefined,
        chunkMaxSize: dialogForm.chunkMaxSize,
        chunkOverlapSize: dialogForm.chunkOverlapSize,
        chunkMinSize: dialogForm.chunkMinSize,
        semanticWeight: dialogForm.semanticWeight,
        keywordWeight: dialogForm.keywordWeight
      })

      toast.success(t('common.saveSuccess'))
      showKbDialog.value = false

      // 刷新列表
      await store.fetchKnowledgeBases()
    }
  } catch (error) {
    console.error('操作失败:', error)
    toast.error(getErrorMessage(error) || t('common.operationFailed'))
  }
}

/**
 * 编辑知识库
 */
function handleEdit(kb: KnowledgeBase) {
  Object.assign(dialogForm, {
    id: kb.id,
    name: kb.name,
    description: kb.description || '',
    embeddingModelId: kb.embeddingModelId || '',
    chunkMaxSize: kb.chunkMaxSize,
    chunkOverlapSize: kb.chunkOverlapSize,
    chunkMinSize: kb.chunkMinSize,
    // 老数据可能没有这两个字段（后端已给默认 0.3/0.7），这里兜底避免滑块拿到 undefined
    semanticWeight: typeof kb.semanticWeight === 'number' ? kb.semanticWeight : 0.3,
    keywordWeight: typeof kb.keywordWeight === 'number' ? kb.keywordWeight : 0.7
  })
  dialogMode.value = 'edit'
  showKbDialog.value = true
}

/**
 * 删除知识库
 */
async function handleDelete(kb: KnowledgeBase) {
  try {
    const confirmed = await confirm(
      t('knowledge.page.deleteKbTitle'),
      t('knowledge.page.deleteKbConfirm', { name: kb.name }),
      { type: 'warning' }
    )

    if (!confirmed) return

    // 记录当前删除的知识库 ID 和索引
    const deletedKbId = kb.id
    const currentIndex = store.knowledgeBases.findIndex(k => k.id === deletedKbId)

    // 执行删除
    await store.deleteKnowledgeBase(kb.id)
    toast.success(t('common.deleteSuccess'))

    // 删除后处理：自动选中下一个知识库
    handleAfterDelete(deletedKbId, currentIndex)
  } catch (error) {
    if (error !== 'cancel') {
      console.error('删除失败:', error)
      toast.error(getErrorMessage(error) || t('common.deleteFailed'))
    }
  }
}

/**
 * 删除知识库后的自动选中逻辑
 */
function handleAfterDelete(deletedKbId: string, currentIndex: number) {
  // 获取删除后的列表（从 store 中获取最新列表）
  const remainingKBs = store.knowledgeBases.filter(kb => kb.id !== deletedKbId)

  if (remainingKBs.length === 0) {
    // 如果列表为空，清空选中状态
    store.setActiveKnowledgeBase(null)
    router.replace({ name: 'KnowledgeBase' })
    return
  }

  // 计算应该选中的索引
  let nextIndex = currentIndex

  // 如果删除的是最后一个元素，则选中前一个
  if (currentIndex >= remainingKBs.length) {
    nextIndex = remainingKBs.length - 1
  }

  // 确保索引有效
  if (nextIndex < 0) {
    nextIndex = 0
  }

  // 选中下一个知识库
  const nextKb = remainingKBs[nextIndex]
  if (nextKb) {
    handleSelectKB(nextKb)
  }
}

/**
 * 上传完成：直接插进目标目录（不重载整棵树）
 */
async function handleUploadComplete(task: UploadTask) {
  const uploadedFile = uploadStore.taskToFileRecord(task)
  kbTree.insertNodes(uploadTargetId.value, [uploadedFile as unknown as KBFile])
}

/**
 * 新建文件夹成功：重拉目标目录（文件夹行由后端排序，前端插入更麻烦）
 */
async function handleFolderCreated() {
  await kbTree.refreshLevel(kbTree.selectedFolderNode)
}

/**
 * 树 → 上传器：把选择器指到指定目录（右键"上传到此处"）
 */
function handleUploadTo(folderId: string | null) {
  if (folderId) {
    const folder = kbTree.findNode(folderId)
    if (folder) {
      // 落点 = 选中目录；顺手展开，让上传完成后新条目可见
      kbTree.selectFolder(folderId)
      void kbTree.toggle(folder, true)
    }
  } else {
    kbTree.clearSelection()
  }
  // 右键"上传到此处"同样走添加资料弹窗（落点已由上面的选中决定）
  uploaderRef.value?.openUploadDialog('file')
}

/**
 * 树里打开文件：桌面由预览面板监听选中态自行加载；移动端切到内容态
 */
function handleFileOpen(_fileId: string) {

  if (isMobileDevice) mobileView.value = 'content'
}

/** 拖拽分栏：落定左树宽度 */
function onTreeResized(px: number) {
  treePx.value = Math.max(MIN_TREE_WIDTH, Math.round(px))
}

/**
 * 重新处理文件（树节点与预览面板都会触发；上传任务弹窗传的是 KBFile）
 */
async function handleRetryFile(target: KBFile | string) {
  const fileId = typeof target === 'string' ? target : target.id
  const node = kbTree.findNode(fileId)
  const displayName =
    node?.file.displayName ?? (typeof target === 'string' ? target : target.displayName)

  try {
    const approved = await checkUploadSetup([{ name: displayName }])
    if (!approved?.length) return
    const confirmed = await confirm(
      t('knowledge.page.retryFileTitle'),
      t('knowledge.page.retryFileConfirm', { name: displayName }),
      { type: 'warning' }
    )
    if (!confirmed) return
    if (!store.activeKnowledgeBaseId) return

    await apiService.retryKBFile(store.activeKnowledgeBaseId, fileId)
    toast.success(t('knowledge.page.retryStarted'))

    // 就地置 pending 并纳入轮询（store 内部会按集合启停定时器）
    kbTree.markPending(fileId)
  } catch (error) {
    if (error !== 'cancel') {
      console.error('重新处理失败:', error)
      toast.error(getErrorMessage(error) || t('knowledge.page.retryFailed'))
    }
  }
}

/**
 * 搜索命中：在左树定位到该文件并直达分块。
 *
 * 结果里带 `fileId` + `relativePath` + `chunkIndex`（后端 mergeMetadata 补的），
 * 所以不需要再按 id 取一次详情——直接逐级展开树、选中、再让预览面板跳到对应分块。
 */
async function handleSearchResultClick(result: KBSearchResult) {
  const meta: KBSearchResultMetadata = result?.metadata ?? {}
  const kbId = meta.knowledgeBaseId || store.activeKnowledgeBaseId
  const fileId = meta.fileId
  if (!kbId || !fileId) {
    toast.warning(t('knowledge.search.resultUnavailable'))
    return
  }

  try {
    // 结果可能来自别的库：切过去（树要按那个库重建）
    if (kbId !== store.activeKnowledgeBaseId) {
      const kb = store.knowledgeBases.find((item) => item.id === kbId)
      if (kb) await handleSelectKB(kb)
      else store.setActiveKnowledgeBase(kbId)
    }

    // 检索弹窗已关闭；移动端要切到内容态才看得到预览
    if (isMobileDevice) mobileView.value = 'content'

    const relativePath = typeof meta.relativePath === 'string' ? meta.relativePath : null
    const found = await kbTree.revealByRelativePath(relativePath)
    if (!found) {
      // 路径不可达（例如旧数据没记 relativePath）：退回按 id 选中已加载节点
      kbTree.selectFileById(fileId)
    } else if (found.id !== fileId) {
      kbTree.selectFileById(fileId)
    }

    await nextTick()
    const chunkIndex = typeof meta.chunkIndex === 'number' ? meta.chunkIndex : 0
    await previewRef.value?.jumpToChunk(fileId, chunkIndex)
  } catch (error) {
    toast.error(getErrorMessage(error) || t('knowledge.search.resultUnavailable'))
  }
}

/**
 * 删除条目（文件夹会递归删整棵子树）
 */
async function handleDeleteNode(nodeId: string, fallbackName?: string) {
  const node = kbTree.findNode(nodeId)
  const displayName = node?.file.displayName ?? fallbackName ?? ''
  const isDirectory = node?.file.isDirectory === true

  try {
    const confirmed = await confirm(
      isDirectory ? t('knowledge.page.deleteFolderTitle') : t('knowledge.page.deleteFileTitle'),
      isDirectory
        ? t('knowledge.page.deleteFolderConfirm', { name: displayName })
        : t('knowledge.page.deleteFileConfirm', { name: displayName }),
      { type: 'warning', danger: true }
    )
    if (!confirmed) return
    if (!store.activeKnowledgeBaseId) return

    await store.deleteFile(store.activeKnowledgeBaseId, nodeId)
    toast.success(t('common.deleteSuccess'))

    // 就地剪枝（含子树 + 预览清理），不重载整棵树
    kbTree.removeNode(nodeId)
  } catch (error) {
    if (error !== 'cancel') {
      console.error('删除失败:', error)
      toast.error(getErrorMessage(error) || t('common.deleteFailed'))
    }
  }
}

// ========== Lifecycle ==========
onMounted(async () => {
  await Promise.all([refreshSetup(), store.fetchKnowledgeBases()])

  // 从路由参数读取知识库 ID
  const kbIdFromRoute = route.params.id as string

  if (kbIdFromRoute && store.knowledgeBases.length > 0) {
    // 如果路由中有 ID,选择对应的知识库
    const kb = store.knowledgeBases.find(k => k.id === kbIdFromRoute)
    if (kb) {
      await handleSelectKB(kb)
    } else {
      // 如果 ID 无效,显示列表视图
      viewMode.value = 'list'
    }
  } else {
    // 默认显示列表视图
    viewMode.value = 'list'
  }

  // 关键优化:检查是否有上传任务，按需启动轮询
  checkAndStartUploadTaskPolling()
})

// 组件销毁：停掉两套定时器（处理状态轮询已收归 kbTree store）
onUnmounted(() => {
  finishOcrUpload('cancel')
  kbTree.suspend()
  stopUploadTaskPolling()
  // 收尾定时器也要清：组件卸载后再触发 refresh 会操作已销毁的引用
  completedTaskTimers.forEach((timer) => clearTimeout(timer))
  completedTaskTimers.clear()
  if (autoCloseModalTimer !== null) {
    clearTimeout(autoCloseModalTimer)
    autoCloseModalTimer = null
  }
})

/**
 * 检查并启动上传任务轮询（如果尚未启动）
 */
function checkAndStartUploadTaskPolling() {
  // 如果已经有轮询定时器，不重复启动
  if (uploadTaskPollingTimer !== null) {
    return
  }

  // 检查是否有活跃的上传任务
  if (!store.activeKnowledgeBaseId) return

  const tasks = uploadStore.getTasksByKB(store.activeKnowledgeBaseId)
  const hasActiveTasks = tasks.some(task =>
    task.status === 'queued' ||
    task.status === 'uploading'
  )

  if (hasActiveTasks) {
    startUploadTaskPolling()
  }
}

/**
 * 启动上传任务轮询
 */
function startUploadTaskPolling() {
  // 清除旧的定时器
  if (uploadTaskPollingTimer !== null) {
    clearInterval(uploadTaskPollingTimer)
  }

  // 每 500ms 刷新一次上传任务列表
  uploadTaskPollingTimer = window.setInterval(() => {
    refreshUploadTasksList()
  }, 500)

}

/**
 * 停止上传任务轮询
 */
function stopUploadTaskPolling() {
  if (uploadTaskPollingTimer !== null) {
    clearInterval(uploadTaskPollingTimer)
    uploadTaskPollingTimer = null
  }
}

/**
 * 刷新上传任务列表
 */
function refreshUploadTasksList() {
  if (!store.activeKnowledgeBaseId) return

  // 从 fileUpload store 获取当前知识库的上传任务
  const tasks = uploadStore.getTasksByKB(store.activeKnowledgeBaseId)

  // 完成/失败的任务**不立刻移除**：上传很快时窗口会瞬间变成"暂无上传任务"，
  // 观感像弹了个空窗。这里让它们带着 100% 进度停留 COMPLETED_TASK_LINGER_MS。
  scheduleCompletedTaskRemoval(tasks)

  // 展示 = store 里的全部任务（含刚完成的那些，进度条停在 100%）
  const displayTasks = tasks

  const oldLength = uploadTasksList.value.length
  const hasContentChange =
    oldLength !== displayTasks.length ||
    displayTasks.some((task, index) => task.id !== uploadTasksList.value[index]?.id)

  if (hasContentChange) {
    uploadTasksList.value = displayTasks.map(task => uploadStore.taskToFileRecord(task))
  }

  checkAndAutoCloseModal(tasks)

  // 还有排队/上传中的任务就继续轮询；否则停表（完成项由上面的定时器负责收尾）
  const hasActiveUploadTasks = tasks.some(task =>
    task.status === 'queued' || task.status === 'uploading'
  )

  if (!hasActiveUploadTasks && uploadTaskPollingTimer !== null) {
    stopUploadTaskPolling()
  }
}

/** 完成任务的保留时长（毫秒）：足够看清进度条走到 100%，又不至于拖着窗口 */
const COMPLETED_TASK_LINGER_MS = 3000
/** taskId → 收尾定时器（每个任务只挂一个） */
const completedTaskTimers = new Map<string, number>()

/**
 * 为已完成/失败的任务安排"宽限期后移除"。
 *
 * 必须用定时器而不是在这里同步删除：一旦没有活跃任务，上传轮询就停了，
 * 没有别的时机再来回收它们。
 */
function scheduleCompletedTaskRemoval(allTasks: UploadTask[]) {
  for (const task of allTasks) {
    if (task.status !== 'uploaded' && task.status !== 'failed') {
      // 任务被重试后又活了：取消待移除
      const pending = completedTaskTimers.get(task.id)
      if (pending !== undefined) {
        clearTimeout(pending)
        completedTaskTimers.delete(task.id)
      }
      continue
    }
    if (completedTaskTimers.has(task.id)) continue

    const timer = window.setTimeout(() => {
      completedTaskTimers.delete(task.id)
      uploadStore.clearUploadTask(task.id)
      // 移除后重算一次：若列表空了就把弹窗关掉（不再走"空状态"一帧）
      refreshUploadTasksList()
    }, COMPLETED_TASK_LINGER_MS)
    completedTaskTimers.set(task.id, timer)
  }
}

/**
 * 检查并自动关闭弹窗。
 *
 * 有任务（含宽限期内已完成的任务）就保持打开；列表真的空了立刻关窗——
 * 之前是"先清空再等 1 秒关闭"，那一秒里就会停在"暂无上传任务"的空状态上。
 */
function checkAndAutoCloseModal(allTasks: UploadTask[]) {
  if (allTasks.length > 0) {
    if (autoCloseModalTimer !== null) {
      clearTimeout(autoCloseModalTimer)
      autoCloseModalTimer = null
    }
    return
  }

  if (!showUploadTaskModal.value) return

  // 每次自动关闭都延时 1s，给用户"任务已全部完成"的收尾感（宽限期已在上一步给足）
  if (autoCloseModalTimer === null) {
    autoCloseModalTimer = window.setTimeout(() => {
      showUploadTaskModal.value = false
      autoCloseModalTimer = null
    }, 1000)
  }
}

/**
 * 打开使用说明文档
 */
const handleOpenDocs = () => {
  openInExternalBrowser(guideUrl('knowledge'))
}

/**
 * 上传任务弹窗里的删除：文件可能还没进树（目标目录未展开），
 * 所以带上任务里的显示名做兜底，删除后按 id 剪枝（不在树里就是 no-op）。
 */
async function handleUploadTaskDelete(file: KBFile) {
  await handleDeleteNode(file.id, file.displayName)
}

// 监听路由变化，处理 URL 中的 id 参数
watch(() => route.params.id, async (newKbId: string | string[] | undefined) => {
  // 如果是数组，取第一个值；如果是字符串直接使用；否则为 undefined
  const kbId = Array.isArray(newKbId) ? newKbId[0] : newKbId

  if (kbId && store.knowledgeBases.length > 0) {
    const kb = store.knowledgeBases.find(k => k.id === kbId)
    if (kb && store.activeKnowledgeBaseId !== kb.id) {
      await handleSelectKB(kb)
    }
  } else {
    // 如果没有 ID，返回列表视图
    viewMode.value = 'list'
    store.setActiveKnowledgeBase(null)
  }
})

// 监听 uploadStore 的任务变化，动态启动/停止轮询
watch(
  () => uploadStore.getTasksByKB(store.activeKnowledgeBaseId || '').length,
  (newCount) => {
    // 如果有活跃任务且轮询未启动，则启动
    if (newCount > 0 && uploadTaskPollingTimer === null) {
      checkAndStartUploadTaskPolling()
    }
  }
)
</script>

<style scoped>

</style>
