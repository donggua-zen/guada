<template>
  <div class="w-full flex flex-col items-center">
    <!-- 输入框区域：只读模式（子代理会话）仍渲染输入区外壳——承载停止按钮；
         内部按 readonly 禁用矩阵收口：编辑器不可编辑、模型选择/拖拽入口守卫、发送禁用。 -->
    <div
      data-gd-slot="composer-card"
      class="input-area p-[12px_8px_10px_8px] min-h-[108px] w-full bg-(--gd-color-input-bg) border border-(--gd-color-input-border) rounded-(--gd-size-rounded-radius) transition-[border-color,background-color] duration-150"
      :class="[styleClass, { 'drag-over': isDragOver }, { 'bg-(--gd-color-input-bg)': !backdrop }, { 'bg-(--gd-color-input-bg)/60 backdrop-blur-xl ': backdrop }]"
      @dragover.prevent @dragenter.prevent="handleDragEnter" @dragleave.prevent="handleDragLeave"
      @drop.prevent="handleDrop">
      <!-- 文件列表显示区域 -->
      <div class="file-list flex flex-wrap gap-2 mb-3" v-if="uploadFiles.length > 0">
        <FileItem v-for="file in uploadFiles" :key="file.id" :name="file.displayName" :type="file.fileType"
          :ext="file.fileExtension" :size="file.fileSize"
          :preview-url="file.fileType === 'image' ? previewUrls.get(file.id) : undefined" closable
          :clickable="!!(file.isPasted && file.originalContent && file.fileType === 'file')"
          :upload-progress="file.uploadProgress" :upload-status="file.uploadStatus" :upload-error="file.uploadError"
          @close="removeFile(file.id)" @click="showFilePreview(file)">
        </FileItem>
      </div>

      <!-- 已选知识库 + 附加连接标签显示区域（同一排） -->
      <div class="kb-list flex flex-wrap gap-2 mb-1.5 mx-1.5"
        v-if="selectedKnowledgeBases.length > 0 || selectedAttachmentTags.length > 0">
        <GdTag v-for="kb in selectedKnowledgeBases" :key="`kb-${kb.id}`"
          :closable="!props.readonly && !props.configLocked" type="info"
          @close="removeKnowledgeBase(kb.id)" class="text-xs">
          <span class="flex items-center gap-1">
            <BookSearch24Regular class="w-3.5 h-3.5" />
            {{ kb.name }}
          </span>
        </GdTag>
        <GdTag v-for="tag in selectedAttachmentTags" :key="`att-${tag.typeId}-${tag.id}`" closable type="info"
          @close="removeAttachmentTag(tag.typeId, tag.id)" class="text-xs">
          <span class="flex items-center gap-1">
            <Cloud24Regular class="w-3.5 h-3.5" />
            {{ tag.name }}
          </span>
        </GdTag>
      </div>

      <!-- Tiptap 编辑器（替换 textarea） -->
      <div ref="editorContainerRef" class="editor-container">
        <component :is="EditorContent" :editor="editor" class="message-editor" />
        <!-- 命令选择弹窗 -->
        <CommandPicker v-if="commandPickerVisible" ref="commandPickerRef" :visible="commandPickerVisible"
          :items="commandsCache[commandTrigger]" :query="pickerQuery" :selected-index="selectedIndex"
          :trigger="commandTrigger" @select="selectCommand" @close="closeCommandPicker"
          @update:selected-index="selectedIndex = $event" />
      </div>

      <!-- 隐藏的文件输入框：文件侧不设 accept（任意格式都能作为路径引用附上） -->
      <input type="file" ref="fileInputRef" style="display: none" multiple @change="handleInputChange">
      <input type="file" ref="imageInputRef" style="display: none" multiple :accept="IMAGE_PICKER_ACCEPT"
        @change="handleInputChange">
      <div class="input-actions w-full flex justify-between">
        <div class="tools left-tools flex gap-0.5 items-center">
          <!-- 附件/图片/知识库按钮 -->
          <template v-if="!props.readonly">
            <button ref="attachButtonRef" class="tool-btn" @click.stop="toggleAttachPopover">
              <Add16Filled class="w-4 h-4" />
            </button>
            <AttachmentPopover v-model:visible="attachPopoverVisible" :anchor-el="attachButtonRef"
              :knowledge-bases="knowledgeBases" :selected-kb-ids="props.config?.knowledgeBaseIds || []"
              :knowledge-base-disabled="props.configLocked"
              :selected-attachments="props.config?.attachments || {}" @select-image="triggerImageInput"
              @select-file="triggerFileInput" @toggle-kb="toggleKnowledgeBaseSelection"
              @toggle-attachment="toggleAttachmentSelection" />
          </template>
          <slot name="buttons"></slot>
          <!-- 运行模式按钮 -->
          <template v-if="!props.readonly">
            <button ref="sandboxModeButtonRef" class="tool-btn" :class="{ 'run-mode-unrestricted': isUnrestrictedMode }"
              @click.stop="toggleSandboxModePopover">
              <component :is="sandboxModeIcon" class="w-4 h-4"
                :class="isUnrestrictedMode ? '' : 'text-gray-600'" />
              <span class="run-mode-label text-xs font-medium">{{ sandboxModeLabel }}</span>
            </button>
            <SandboxModePopover v-model:visible="sandboxModePopoverVisible" :anchor-el="sandboxModeButtonRef"
              :current-value="currentSandboxMode" :plan-enabled="planModeEnabled" @select="handleSandboxModeChange"
              @toggle-plan="handlePlanModeToggle" />
            <!-- 计划模式退出按钮：**只在计划模式开启时存在**（按钮可见 = 计划模式开，故不再需要高亮表达状态）。
                 入口在安全档位弹窗里（计划模式项）；此处 hover 图标变 × 表示"点击即退出"。 -->
            <button v-if="planModeEnabled" v-tooltip="t('chat.input.planModeOff')" class="tool-btn plan-mode-btn" @click.stop="exitPlanMode">
                <Lightbulb24Regular class="plan-mode-icon-default w-4 h-4" />
                <Dismiss16Regular class="plan-mode-icon-hover w-4 h-4" />
                <span class="plan-mode-label text-xs font-medium">{{ t('chat.input.planMode') }}</span>
              </button>
            <!-- <GdDivider direction="vertical"></GdDivider> -->
          </template>


        </div>
        <div class="right-actions flex items-center gap-1">
          <!-- 上下文用量环保持可用；窄容器按档位让上限、模型选择让位 -->
          <div class="right-actions-before-slot">
            <slot name="right-actions-before" />
          </div>
          <!-- 模型选择按钮 -->
          <button ref="modelButtonRef" @click.stop="openModelPanel" class="model-selector-btn"
            :class="{ 'is-open': modelButtonExpanded, 'cursor-not-allowed': props.readonly || props.configLocked }"
            :aria-disabled="props.readonly || props.configLocked"
            v-tooltip="modelButtonTitle" :style="{ width: modelButtonWidth }">
            <span class="text-sm font-medium truncate flex-1 min-w-0"
              style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">{{
                currentModelNameOnly }}</span>
            <span v-if="currentThinkingLabel" class="text-xs text-gray-400 shrink-0 ml-1">{{ currentThinkingLabel
            }}</span>
          </button>
          <!-- 会话设置按钮 -->
          <button v-if="!props.readonly" v-tooltip="t('chat.input.tokenLimit')" ref="settingsButtonRef" class="tool-btn token-limit-control" @click.stop="toggleSettingsPopover">
              <span class="text-xs font-medium">{{ maxTokensLabel }}</span>
            </button>
          <MaxTokensPopover v-model:visible="settingsPopoverVisible" :anchor-el="settingsButtonRef"
            :current-value="props.config?.maxTokensLimit ?? null" @change="handleMaxTokensChange" />
          <!-- 语音输入：默认关闭，仅在设置里启用且配置供应商后由组件内部渲染 -->
          <VoiceInputButton v-if="!props.readonly" @text="insertText" />
          <!-- 停止/发送按钮（单按钮）：流式中无输入=停止，有输入/附件=发送（投递时机由排队项按钮选择） -->
          <button v-if="streaming && !inputContent.trim() && uploadFiles.length === 0" v-tooltip="props.stopping ? t('chat.input.stopping') : t('chat.input.stopGenerating')" class="send-btn stop-btn" :disabled="props.stopping" @click="abortResponse">
              <SpinnerIcon v-if="props.stopping" class="w-4 h-4 animate-spin" />
              <Stop24Filled v-else class="w-4.5 h-4.5" />
            </button>
          <button v-else class="send-btn" @click="sendMessage"
              v-tooltip="props.syncLocked ? t('chat.panel.syncingData') : sendBusy ? t('chat.input.sending') : t('chat.input.send')"
              :class="{ 'send-btn--pending': sendBusy, 'send-btn--sync-only': props.syncLocked && canSendDraft }"
              :aria-busy="sendBusy || undefined" :disabled="sendDisabled">
              <!-- 发送中：转圈 loading（与 GdButton 的 loading 同款视觉），
                   避免"文本不清空 = 点击没生效"的错觉 -->
              <SpinnerIcon v-if="sendBusy" class="w-4 h-4 animate-spin" />
              <Send24Filled v-else class="w-4.5 h-4.5" />
            </button>
        </div>
      </div>

      <!-- 模型选择器弹窗 -->
      <ModelSelectorPanel v-model:visible="modelPanelVisible" :anchor-el="modelButtonRef" :models="models"
        :providers="providers" :current-model-id="props.config?.modelId || null"
        :model-source="props.config?.modelSource ?? null"
        :source-hint="modelSourceHint"
        :thinking-effort-options="thinkingEffortOptions" :thinking-effort-value="localThinkingEffort"
        :thinking-effort-disabled="props.readonly || props.configLocked" :thinking-effort-explicit="thinkingEffortChosen"
        @select="handleModelSelect" @select-default="handleSelectDefault" @favorite-changed="handleFavoriteChanged"
        @select-thinking-effort="handleThinkingEffortChange" />

      <!-- 粘贴文本预览弹窗 -->
      <GdDialog v-model="previewDialogVisible" :title="t('chat.input.previewTitle', { name: previewFileName })"
        size="md" :close-on-click-modal="false" destroy-on-close @close="closeFilePreview">
        <pre class="pasted-preview-text">{{ previewContent }}</pre>
        <template #footer>
          <GdButton @click="closeFilePreview">{{ t('common.close') }}</GdButton>
        </template>
      </GdDialog>
    </div>
  </div>
</template>


<script setup lang="ts">
import SpinnerIcon from '@/assets/icons/ui/spinner.svg?component'
import { getErrorMessage } from '@/utils/errorMessage'
import { ref, watch, computed, nextTick, onUnmounted, onMounted, reactive, type PropType } from 'vue'
import { useI18n } from 'vue-i18n'
import { useResizeObserver } from '@vueuse/core'

import type { UploadResponse } from '@/types/service'
import type { ChatFileView, ComposerQuoteSpan } from '@/types/session'
import type { KnowledgeBase } from '@/stores/knowledgeBase'
import type { FileRefType } from '@/types/stream/content-block.types';
import type { SkillCommand } from '@/types/skills';
import { Editor, EditorContent } from '@tiptap/vue-3';
import StarterKit from '@tiptap/starter-kit';
import Placeholder from '@tiptap/extension-placeholder';
import FileItem from '../ui/FileItem.vue';
import GdDialog from '../ui/GdDialog.vue';
import AttachmentPopover from './chat-input/AttachmentPopover.vue';
import VoiceInputButton from './chat-input/VoiceInputButton.vue';
import MaxTokensPopover from './chat-input/MaxTokensPopover.vue';
import SandboxModePopover from './chat-input/SandboxModePopover.vue';
import ModelSelectorPanel from './chat-input/ModelSelectorPanel.vue';
import { CommandNode } from './chat-input/commandNode';
import { QuoteNode } from './chat-input/quoteNode';
import { projectQuoteSpans, restoreComposerHtml, sameQuoteSpans, validateQuoteSpans } from '@/utils/composerQuote';
import CommandPicker from './chat-input/CommandPicker.vue';
import { getDefaultThinkingEffort, getModelThinkingEfforts, getThinkingEffortLabel } from '@/utils/modelUtils';
import { toResourceUrl } from '@/utils/url';
import { isVisionImageMediaType, RASTER_IMAGE_EXTENSIONS } from '@/utils/media-type';
import { extensionFromName, planAttachment, type AttachmentPlan } from '@/utils/attachment-classify';
import { planClipboardPaste, type ClipboardPastePayload } from '@/utils/clipboard-paste';
import type { EditorHandler } from '@/utils/ContextMenuManager';
import {

  Send24Filled, Stop24Filled, BookSearch24Regular, Cloud24Regular,
  ClipboardTask24Regular, ShieldLock24Regular, ShieldError16Regular, Add16Filled,
  Lightbulb24Regular, Dismiss16Regular
} from '@vicons/fluent'
import { apiService } from '@/services/ApiService';
import { useModelCatalog } from '@/composables/useModelCatalog';
import { useSpeechCatalog } from '@/composables/useSpeechCatalog';
import { useCapabilitiesStore } from '@/stores/capabilities';
import GdButton from '@/components/ui/GdButton.vue';
import GdTag from '@/components/ui/GdTag.vue';
import { toast } from '@/components/ui/toastService';


/** File object managed by ChatInput (created via createFileObject) */
interface ChatFile {
  id: number
  /** 完整文件名（含扩展名）—— FileRef.name 的来源 */
  fileName: string
  fileSize: number
  fileExtension: string
  /** 视图归类：'image'（可预览的位图）| 'file'（其余一律走路径引用） */
  fileType: 'image' | 'file'
  displayName: string
  /**
   * 待上传的原始 File。Electron 下仍保留（图片要上传；非图片虽不上传，
   * 但保留 File 便于「既无本机路径又需要上传」的兜底，如粘贴生成的 Blob 文件）。
   */
  file?: File
  isPasted: boolean
  originalContent?: string
  /** 上传进度（0-100），由发送时的上传流程真实驱动 */
  uploadProgress: number
  uploadStatus: 'queued' | 'uploading' | 'uploaded' | 'failed' | undefined
  /** 上传失败原因（uploadStatus='failed' 时展示） */
  uploadError?: string
  /** 已上传/编辑回填的引用锚点（图片为全局附件目录，普通文件为工作目录相对路径） */
  url?: string
  /** 预览路径（仅图片） */
  previewUrl?: string
  /** Electron 本机绝对路径（非图片附件，不经上传） */
  localPath?: string
  /**
   * 用户原始本机绝对路径（Electron 图片才有）。
   * 只作为「模型可见的路径提示」随 FileRef 发出去，不参与上传与展示。
   */
  originalPath?: string
  /** 引用形态，随上传响应/编辑回填带出；缺省按 store 解释 */
  refType?: FileRefType
}

/** Chat session config passed from parent */
interface ChatConfig {
  modelId?: string | null
  /** Bot 会话模型来源：session=用户选择，bot/agent=运行时跟随默认 */
  modelSource?: 'session' | 'bot' | 'agent' | null
  thinkingEffort?: string
  workspacePath?: string | null
  maxTokensLimit?: number | null
  knowledgeBaseIds?: string[]
  sandboxMode?: string
  /** 计划模式（协作状态，正交于 sandboxMode；开启后后端强制只读） */
  planEnabled?: boolean
  attachments?: Record<string, string[]>
}

/** File with optional _originalContent attached by paste handler */
type FileWithContent = File & { _originalContent?: string }

const { t } = useI18n()

// 聊天附件单文件上限（MB）——与后端 CHAT_UPLOAD_MAX_MB / upload-limits.ts 的默认值保持一致。
// 前端只做"别让用户白等一场"的前置拦截，真正的权威校验在服务端。
// 注意：只对**真正要上传**的文件生效；Electron 下非图片附件只发本机路径、
// 字节不出本机，不受此限额约束（判据见 planAttachment.needsUpload）。
const CHAT_UPLOAD_MAX_MB = 100

// 响应式数据
const fileInputRef = ref<HTMLInputElement | null>(null);
const imageInputRef = ref<HTMLInputElement | null>(null);
// 编辑器容器：右键菜单处理器按实例作用域查找挂载点，避免多实例注册到别的编辑器
const editorContainerRef = ref<HTMLElement | null>(null);
let fileIdCounter = 0;
const isDragOver = ref(false);
// 模型选择器相关：复用 useModelCatalog 进程内缓存（与定时任务编辑器共享同一份「可用模型 -> 供应商」视图）
const { models, providers, ensureLoaded: ensureModelsLoaded } = useModelCatalog();
// 弹窗触发按钮引用
const modelButtonRef = ref<HTMLElement | null>(null);
// Token 上限 popover
const settingsButtonRef = ref<HTMLElement | null>(null);
const settingsPopoverVisible = ref(false);
// 知识库选择器相关
const knowledgeBases = ref<KnowledgeBase[]>([]); // 知识库列表
// 附加连接(插件注册的附件类型)相关
const attachmentTypes = ref<Array<{ id: string; label: string; icon: string; pluginId: string; _items?: Array<{ id: string; name: string; description?: string }> }>>([]);

// Tiptap 编辑器相关
const editor = ref<Editor>();
const commandPickerVisible = ref(false);
const pickerQuery = ref('');
const selectedIndex = ref(0);
const commandsCache = reactive<{ slash: SkillCommand[]; mention: SkillCommand[] }>({
  slash: [],
  mention: [],
});
// 插件启停会改变技能命令目录：收到 plugins_changed 时清缓存，下次触发 / 重新拉取
let offPluginsChanged: (() => void) | null = null;
const commandTrigger = ref<'slash' | 'mention'>('slash');
const editorContent = ref('');

// 命令选择弹窗 ref
const commandPickerRef = ref<InstanceType<typeof CommandPicker>>();

// 弹窗面板状态（模型和知识库使用弹窗样式）
const modelPanelVisible = ref(false)
const modelButtonExpanded = ref(false)
const modelButtonWidth = ref<string | undefined>()
const attachPopoverVisible = ref(false)
const attachButtonRef = ref<HTMLElement | null>(null)

// 常量定义
// 图片选择器的 accept 列表：只是给系统文件对话框加个过滤器，不是准入策略。
// 内容与后端 RASTER_IMAGE_EXTENSIONS 同源（见 utils/media-type.ts 的镜像契约测试）。
// 文件选择器**不设 accept**：普通文件对模型只是一个路径引用，限制可附类型没有意义。
const IMAGE_PICKER_ACCEPT = RASTER_IMAGE_EXTENSIONS.map((ext) => `.${ext}`).join(',');

const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/bmp': 'bmp',
  'image/svg+xml': 'svg', 'image/webp': 'webp', 'text/plain': 'txt', 'text/html': 'html',
  'text/css': 'css', 'application/javascript': 'js', 'application/json': 'json',
  'text/csv': 'csv', 'application/xml': 'xml'
};

// 配置
const showButtons = reactive({
  thinkingButton: false,
  webSearchButton: true,
  tokensButton: true,
});

// 图片预览 URL 字典（与 file 对象解耦；key = 文件 id，新选文件为 number、编辑回填为 string。
// key 理论上可为 undefined（历史回填无 id 的项），写入侧有 id === undefined 守卫）
const previewUrls = ref(new Map<number | string | undefined, string>());

/**
 * 把 props.files 中的两种附件形态统一为 ChatFile 视图对象（模板只认 ChatFile 字段）：
 * - 新选/粘贴文件：createFileObject 产出的 ChatFile，原样透传
 * - 编辑回填：消息束聚合出的 FileAttachment 投影 {id, name, url, type(MIME), ext, size, previewUrl}
 *   → 补齐 displayName/fileType/fileExtension/fileSize 视图字段
 * 仅映射元数据，不复制 file/File 引用；发送链路（toPayloadFileRefs）本就双形态兼容，不受影响。
 */
function toChatFileView(file: ChatFileView): ChatFileView {
  if (file.displayName !== undefined && file.fileType !== undefined) return file;
  const isImage = isVisionImageMediaType(file.type);
  return {
    ...file,
    displayName: file.displayName ?? file.name ?? file.fileName,
    fileType: file.fileType ?? (isImage ? 'image' : 'file'),
    fileExtension: file.fileExtension ?? file.ext,
    fileSize: file.fileSize ?? file.size ?? 0,
  };
}

/**
 * 附件列表的**真实状态源**。
 *
 * 旧实现把列表存在 uploadFiles 这个 computed 的缓存值里（getter 返回
 * props.files.map(...) 的副本，选择文件时往副本里 push）：附件是否还在，
 * 取决于 computed 有没有被重新求值——任何一次依赖变化（props.files 更新、
 * getter 内的预览图写入触发自失效）都会让已选附件凭空消失。
 * 现在列表是本组件的 ref，props.files 只在“外部真的换了列表”时同步进来。
 *
 * ⚠ 本块必须在 defineProps 之后：下面带 immediate 的 props 同步 watch 在
 * setup 期间同步求值，放前面会命中 TDZ（Cannot access 'props' before initialization）。
 */
const props = defineProps({
  value: { type: String, default: '' },
  files: { type: Array as PropType<ChatFileView[]>, default: () => [] },
  /**
   * 输入框引用 chip 的 span（与 value 配套）。
   * 父组件切会话/队列回填时带上，本组件按 span 精确重建 chip；
   * 缺省时退化为纯文本恢复。
   */
  quotes: { type: Array as PropType<ComposerQuoteSpan[]>, default: () => [] },
  streaming: { type: Boolean, default: false },
  /** 停止请求已发出、等待回合收尾：停止按钮转圈并禁用，避免重复点击 */
  stopping: { type: Boolean, default: false },
  /**
   * 父组件发送中（附件上传完、等服务端确认接收）。
   * 本组件不再自行清空输入：只有父组件在服务端确认后清空 v-model 值；
   * 此 prop 期间发送按钮转 loading 且禁止重复发送。
   */
  sendPending: { type: Boolean, default: false },
  /** 会话历史正在同步：禁止发送/附件上传，避免基于旧消息发起操作 */
  syncLocked: { type: Boolean, default: false },
  readonly: { type: Boolean, default: false },
  /** Bot 会话：模型/思考强度/知识库由 Bot 配置统一决定，输入区只展示不可改 */
  configLocked: { type: Boolean, default: false },
  /** 辅助对话面板：不展示 /side、/btw（不允许再开下一层） */
  disableSideChat: { type: Boolean, default: false },
  /** 个人助理页：命令选择器展示 /new */
  assistantMode: { type: Boolean, default: false },
  /** 只读模式占位文案覆盖（Bot 会话等旁路宿主用；缺省用子代理文案） */
  readonlyPlaceholder: { type: String, default: null },
  buttons: { type: Object as PropType<Record<string, boolean>>, default: () => ({}) },
  class: { type: String, default: '' },
  sessionId: { type: [String, Number], default: null },
  agentId: { type: String, default: null },
  // 模式：create 为创建会话模式，chat 为对话模式
  mode: { type: String, default: 'chat' },
  backdrop: { type: Boolean, default: false },
  /**
   * 附件上传器。存在时：点发送先上传待上传附件（带真实进度），成功才 emit('send')。
   * 缺省（如 create 模式尚无会话）则跳过上传，由父组件在会话就绪后统一上传。
   */
  uploader: {
    type: Object as PropType<{
      upload: (
        sessionId: string,
        file: File,
        onProgress?: (percent: number) => void,
      ) => Promise<UploadResponse>
    }>,
    default: undefined,
  },
  config: {
    type: Object as PropType<ChatConfig>,
    default: () => ({
      modelId: null,
      thinkingEffort: undefined,
      workspacePath: null,
      maxTokensLimit: null,
      knowledgeBaseIds: [],
    })
  },
});

const localFiles = ref<ChatFileView[]>([]);

/** 同引用说明是父组件把本组件 emit 出去的数组原样传回来，此时不能覆盖本地状态 */
watch(
  () => props.files,
  (incoming) => {
    if (incoming === localFiles.value) return;
    localFiles.value = (incoming ?? []).map(toChatFileView);
  },
  { immediate: true },
);

/** 提交新的附件列表：更新本地状态并同步父组件（替换旧的 push/赋值分裂写法） */
function commitFiles(next: ChatFileView[]) {
  localFiles.value = next;
  emit('update:files', next);
}

const uploadFiles = computed(() => localFiles.value);

/**
 * 图片预览 URL 的生命周期维护。
 * 从 computed getter 里搬出来：在 getter 内写响应式 Map 属于自失效副作用，
 * 会让 getter 返回新副本，是上面那类"附件消失"问题的来源之一。
 */
watch(
  localFiles,
  (files) => {
    files.forEach((file) => {
      if (file.id === undefined) return;
      if (file.fileType !== 'image' || previewUrls.value.has(file.id)) return;
      if (file.file) {
        // 本地文件（粘贴/新选择）：用 blob URL 预览
        previewUrls.value.set(file.id, URL.createObjectURL(file.file));
      } else if (file.previewUrl || file.url) {
        // 已上传文件（如编辑消息回填）：相对存储路径绝对化后预览
        // （Electron 拼动态端口绝对 URL，Web 走 /uploads 同源代理，与 TurnItem 展示同路径）
        previewUrls.value.set(file.id, toResourceUrl(file.previewUrl || file.url || ''));
      }
    });

    // 清理不再存在的文件的预览 URL
    const currentFileIds = new Set(files.map((f) => f.id));
    previewUrls.value.forEach((url, fileId) => {
      if (!currentFileIds.has(fileId)) {
        if (url?.startsWith('blob:')) {
          URL.revokeObjectURL(url);
        }
        previewUrls.value.delete(fileId);
      }
    });
  },
  { immediate: true },
);

// 计算属性
const styleClass = computed(() => {
  // 输入区阴影弱化，聚焦不再加重（层次感交给边框）
  return 'shadow-[0_2px_10px_rgba(0,0,0,0.04)] dark:shadow-none ' + props.class;
});

const inputContent = computed({
  get: () => props.value,
  set: (value) => emit('update:value', value)
});

/**
 * 将纯文本中的 [/type:name ...] 标记转换为 HTML 标签
 * 供 Tiptap 解析为 Command 节点
 * 支持任意 key="value" 属性对（label, path, start, end, content, head, tail 等）
 */
const parseCommandTags = (text: string): string => {
  if (!text) return text;
  // 匹配 [/type:name key="val" key="val" ...] 或 [@type:name ...]
  return text.replace(
    /\[([\/@])([a-zA-Z][\w\-\/]*):([\w-]+)((?:\s+\w+="[^"]*")*)\s*\]/g,
    (_match, prefix, provider, name, attrsStr) => {
      const attrs: Record<string, string> = { label: '' };
      if (attrsStr) {
        const attrRegex = /(\w+)="([^"]*)"/g;
        let m: RegExpExecArray | null;
        while ((m = attrRegex.exec(attrsStr)) !== null) {
          attrs[m[1]] = m[2];
        }
      }
      const displayText = attrs.label || `${prefix}${name}`;
      const dataAttrs = Object.entries(attrs)
        .filter(([k]) => k !== 'label')
        .map(([k, v]) => ` data-${k}="${v}"`)
        .join('');
      return `<span data-type="command" data-provider-id="${provider}" data-name="${name}" data-label="${attrs.label || ''}" data-trigger="${prefix}"${dataAttrs} class="command-badge" contenteditable="false">${displayText}</span>`;
    }
  );
};

/**
 * 纯文本正文 → Tiptap HTML：command 标签转徽标、换行转 <br>。
 * 引用 chip 由 restoreComposerHtml 单独插入，不走这里。
 */
const renderPlainText = (text: string): string =>
  parseCommandTags(text).replace(/\n/g, '<br>');

watch(() => props.value, (val) => {
  if (editor.value && editor.value.getText() !== val) {
    // 先校验 span：错位/污染的 span 不使用，退化为纯文本恢复
    const spans = validateQuoteSpans(val, props.quotes);
    editor.value.commands.setContent(restoreComposerHtml(val, spans, renderPlainText), { emitUpdate: false });
    // 引用边界归一化可能让文本与外部值有微小差异（如首尾换行），同步回去避免下次重复 setContent
    const normalized = editor.value.getText();
    if (normalized !== val) {
      emit('update:value', normalized);
      const nextSpans = projectQuoteSpans(editor.value.state.doc, normalized);
      if (!sameQuoteSpans(nextSpans, props.quotes)) emit('update:quotes', nextSpans);
    }
  }
  // 外部恢复草稿/清空正文不会触发 onUpdate，内部缓存也要同步。
  editorContent.value = editor.value ? editor.value.getText() : val;
});

// 当前选中的模型
const currentModel = computed(() => {
  if (props.config?.modelId) {
    const model = models.value.find(m => m.id === props.config.modelId);
    return model;
  }
  return null;
});

// 思考档位标签显示：能力 = 档位菜单（空 = 不能思考）
watch(() => currentModel.value?.thinkingEfforts, (efforts) => {
  showButtons.thinkingButton = (efforts?.length ?? 0) > 0;
}, { immediate: true });

// 思考强度相关
// 用户是否显式选过档位：false = 跟随菜单默认（中间档），换模型时重新取默认
const thinkingEffortChosen = ref(false);
const localThinkingEffort = ref<string>('none');

// 运行模式相关
const sandboxModeButtonRef = ref<HTMLElement | null>(null);
const sandboxModePopoverVisible = ref(false);
const capabilities = useCapabilitiesStore();

// Windows 后端已取消 read-only 用户档位：历史会话/旧客户端的值在展示层收敛，
// 后端执行侧另有一道同样的归一化。
const currentSandboxMode = computed(() => capabilities.normalize(props.config?.sandboxMode));
const sandboxModeLabel = computed(() => {
  if (currentSandboxMode.value === 'read-only') return t('chat.input.runModeReadOnly');
  if (currentSandboxMode.value === 'workspace-write') return t('chat.input.runModeWorkspaceWrite');
  return t('chat.input.runModeFullAccess');
});
const sandboxModeIcon = computed(() => {
  if (currentSandboxMode.value === 'read-only') return ClipboardTask24Regular;
  if (currentSandboxMode.value === 'workspace-write') return ShieldLock24Regular;
  return ShieldError16Regular;
});
const isUnrestrictedMode = computed(() => currentSandboxMode.value === 'danger-full-access');

const toggleSandboxModePopover = () => {
  sandboxModePopoverVisible.value = !sandboxModePopoverVisible.value;
};

const handleSandboxModeChange = (mode: string) => {
  emit('config-change', { sandboxMode: mode });
};

// 计划模式（协作状态）：单键开关，无弹层——只有一个布尔，不需要选择面板
const planModeEnabled = computed(() => props.config?.planEnabled === true);

/** 安全档位弹窗里的「计划模式」项：正交开关，取反 */
const handlePlanModeToggle = () => {
  emit('config-change', { planEnabled: !planModeEnabled.value });
};

/** 输入区的计划按钮：只在开启时存在，点击即退出 */
const exitPlanMode = () => {
  emit('config-change', { planEnabled: false });
};

const thinkingEffortOptions = computed(() => {
  if (!currentModel.value) return [];
  return getModelThinkingEfforts(currentModel.value, providers.value);
});

/**
 * 把「显式选择 + 当前菜单」收敛为合法档位：
 * - 用户未选过 → 菜单的默认中间档（后端 defaultThinkingEffort 同规则）
 * - 选过的值不在菜单里（换模型后失效）→ 按后端 clampThinkingEffort 的规则调整
 */
const syncThinkingEffort = () => {
  const options = thinkingEffortOptions.value;
  if (options.length === 0) return;
  const current = localThinkingEffort.value;
  if (!thinkingEffortChosen.value) {
    localThinkingEffort.value = getDefaultThinkingEffort(options);
    return;
  }
  if (options.includes(current)) return;
  const nonOff = options.filter((e) => e !== 'none');
  localThinkingEffort.value =
    (current === 'none' ? nonOff[0] : nonOff[Math.floor(nonOff.length / 2)]) ?? 'none';
};

watch(thinkingEffortOptions, syncThinkingEffort, { immediate: true });

// 初始化思考强度（读会话里保存的值；从未保存过 → 跟随菜单默认中间档）
const initThinkingEffort = () => {
  const saved = props.config?.thinkingEffort;
  if (saved) {
    thinkingEffortChosen.value = true;
    localThinkingEffort.value = saved;
  }
  syncThinkingEffort();
};

// 处理思考强度变更
const handleThinkingEffortChange = (effort: string) => {
  if (!effort) return;
  // 更新本地状态
  localThinkingEffort.value = effort;
  // 这是用户的显式选择：之后换模型时按"迁移"而非"跟随默认"处理
  thinkingEffortChosen.value = true;

  // 构建配置变更对象
  const configChanges = {
    thinkingEffort: effort, // 始终发送 effort 值，包括 'none'
  };

  console.log('Thinking effort changed:', configChanges);
  emit('config-change', configChanges);
};

const currentModelNameOnly = computed(() => {
  const model = currentModel.value;
  return model ? model.modelName.split("/").pop() : t('chat.input.selectModel');
});

/** Bot 会话：当前模型是运行时跟随 Bot/智能体默认时给出提示 */
const modelSourceHint = computed(() => {
  if (props.config?.modelSource === 'bot') return t('chat.input.followBotDefault');
  if (props.config?.modelSource === 'agent') return t('chat.input.followAgentDefault');
  return '';
});

const modelButtonTitle = computed(() => {
  const base = modelSourceHint.value
    ? `${currentModelNameOnly.value} · ${modelSourceHint.value}`
    : currentModelNameOnly.value;
  return props.configLocked
    ? `${base} · ${t('chat.input.configLockedHint')}`
    : modelSourceHint.value
      ? base
      : undefined;
});

const currentThinkingLabel = computed(() => {
  if (!showButtons.thinkingButton) return '';
  const effort = localThinkingEffort.value;
  return getThinkingEffortLabel(effort);
});

// 当前选中的知识库列表（根据 ID 从完整列表中过滤）
const selectedKnowledgeBases = computed(() => {
  const kbIds = props.config?.knowledgeBaseIds || [];
  return knowledgeBases.value.filter(kb => kbIds.includes(kb.id));
});

// 当前选中的附加连接标签（根据 ID 从附件类型列表中解析名称）
const selectedAttachmentTags = computed(() => {
  const attachments = props.config?.attachments || {};
  const tags: Array<{ typeId: string; id: string; name: string }> = [];
  for (const [typeId, itemIds] of Object.entries(attachments) as [string, string[]][]) {
    const typeInfo = attachmentTypes.value.find(t => t.id === typeId);
    if (!typeInfo) continue;
    for (const itemId of itemIds) {
      const item = typeInfo._items?.find(i => i.id === itemId);
      if (item) tags.push({ typeId, id: itemId, name: item.name });
    }
  }
  return tags;
});

// 移除单个附加连接标签
const removeAttachmentTag = (typeId: string, itemId: string) => {
  toggleAttachmentSelection(typeId, itemId);
};

// 已选知识库但列表为空时（刷新后），按需加载一次以恢复标签显示
// watch 定义移至 loadKnowledgeBases 之后，避免 immediate 时 TDZ 引用

// Token 上限标签
const maxTokensLabel = computed(() => {
  const v = props.config?.maxTokensLimit;
  if (!v) return t('chat.input.unlimited');
  if (v >= 1000000 && v % 1000000 === 0) return `${v / 1000000}M`;
  if (v >= 1000 && v % 1000 === 0) return `${v / 1000}K`;
  return t('chat.input.custom');
});

// 切换 Token 上限 popover
const toggleSettingsPopover = () => {
  settingsPopoverVisible.value = !settingsPopoverVisible.value;
};

// 处理 Token 上限变更
const handleMaxTokensChange = (val: number | null) => {
  emit('config-change', { maxTokensLimit: val });
};



const emit = defineEmits([
  'update:value',
  'update:files',
  'update:quotes',
  'send', 'abort',
  'focus', 'blur',
  'config-change'
]);

// 工具函数
const getFileNameWithoutExtension = (fileName: string) => {
  const lastDotIndex = fileName.lastIndexOf('.');
  return lastDotIndex > 0 ? fileName.substring(0, lastDotIndex) : fileName;
};

const getFileExtensionFromType = (mimeType: string) => {
  return MIME_TO_EXT[mimeType] || mimeType.split('/')[1] || 'file';
};

/**
 * 生成附件对象。分流与传输方式由 planAttachment 按真实类型判定（不看是从哪个入口选的）：
 * 位图走图片通道（上传 + 转码 + 内联给模型），其余走路径引用通道；
 * Electron 下后者只引用本机绝对路径，字节不出本机。
 */
const createFileObject = (file: File, plan: AttachmentPlan, localPath?: string): ChatFile => {
  const timestamp = Date.now();
  // 检测是否有通过粘贴附加的原始文本内容
  const hasOriginalContent = (file as FileWithContent)._originalContent;

  // 文件名缺失（粘贴的 Blob）时按 MIME 补一个，命名便于用户识别
  const fileName = file.name
    || `pasted-${timestamp}.${getFileExtensionFromType(file.type)}`;

  return {
    id: fileIdCounter++,
    fileName,
    fileSize: file.size,
    fileExtension: extensionFromName(file.name) || getFileExtensionFromType(file.type),
    fileType: plan.kind,
    displayName: file.name ? getFileNameWithoutExtension(file.name) : `pasted-${timestamp}`,
    file,
    // 标记是否为粘贴自动转换的文件（超长文本转成的 .txt）
    isPasted: !!hasOriginalContent,
    // 粘贴转换的原始文本内容（仅粘贴转文件时有值）
    originalContent: hasOriginalContent || undefined,
    // 本机绝对路径引用（Electron 非图片，不上传）
    localPath: plan.useLocalPath ? localPath : undefined,
    // 图片仍上传（转码 + 内联字节），但把原始路径一并带上：
    // 模型侧只把它当「路径提示」，字节仍读会话副本（拿不到本机路径时缺省）
    originalPath: plan.kind === 'image' && localPath ? localPath : undefined,
    // 上传进度状态（由发送时的上传流程真实驱动）
    uploadProgress: 0,
    uploadStatus: undefined, // 'queued' | 'uploading' | 'uploaded' | 'failed'
  };
};

// 打开模型面板
const MODEL_BUTTON_MAX_WIDTH = 200
const MODEL_BUTTON_TRANSITION_MS = 200
let modelTransitionTimer: ReturnType<typeof setTimeout> | null = null
let modelOpenFrame: number | null = null

function cancelModelTransition() {
  if (modelOpenFrame !== null) cancelAnimationFrame(modelOpenFrame)
  if (modelTransitionTimer !== null) clearTimeout(modelTransitionTimer)
  modelOpenFrame = null
  modelTransitionTimer = null
}

// 切会话或锁定配置时丢弃旧面板及其待执行的动效，不要用旧模型的测量宽度约束新会话。
watch(() => [props.sessionId, props.readonly, props.configLocked] as const, () => {
  if (!modelButtonExpanded.value && modelButtonWidth.value === undefined) return
  cancelModelTransition()
  modelPanelVisible.value = false
  modelButtonExpanded.value = false
  modelButtonWidth.value = undefined
}, { flush: 'sync' })

function measureModelButtonNaturalWidth(): number {
  const button = modelButtonRef.value as HTMLElement | null
  if (!button) return 80

  const clone = button.cloneNode(true) as HTMLElement
  clone.classList.remove('is-open')
  clone.style.position = 'fixed'
  clone.style.visibility = 'hidden'
  clone.style.pointerEvents = 'none'
  clone.style.width = 'auto'
  clone.style.maxWidth = `${MODEL_BUTTON_MAX_WIDTH}px`
  clone.style.left = '-9999px'
  document.body.appendChild(clone)
  // 动画端点向上取整，避免少半个像素就触发模型名省略。
  const width = Math.ceil(Math.min(MODEL_BUTTON_MAX_WIDTH, Math.max(80, clone.getBoundingClientRect().width)))
  clone.remove()
  return width
}

function collapseModelButton() {
  cancelModelTransition()
  modelButtonExpanded.value = false
  modelButtonWidth.value = `${measureModelButtonNaturalWidth()}px`
  modelTransitionTimer = setTimeout(() => {
    modelButtonWidth.value = undefined
    modelTransitionTimer = null
  }, MODEL_BUTTON_TRANSITION_MS)
}

const openModelPanel = () => {
  // 只读模式（子代理会话）：模型仅展示不可切换
  // Bot 会话：模型/思考强度由 Bot 配置统一决定，同样只展示
  if (props.readonly || props.configLocked) return
  if (modelPanelVisible.value) {
    modelPanelVisible.value = false
    return
  }

  const button = modelButtonRef.value as HTMLElement | null
  if (!button) return

  cancelModelTransition()
  // 从当前自适应宽度开始，再在下一帧过渡到最大宽度。
  modelButtonWidth.value = `${Math.ceil(button.getBoundingClientRect().width)}px`
  modelButtonExpanded.value = true
  modelOpenFrame = requestAnimationFrame(() => {
    modelOpenFrame = null
    modelButtonWidth.value = `${MODEL_BUTTON_MAX_WIDTH}px`
  })

  const openingSessionId = props.sessionId
  modelTransitionTimer = setTimeout(() => {
    modelTransitionTimer = null
    if (props.readonly || props.configLocked || props.sessionId !== openingSessionId) return
    modelPanelVisible.value = true
  }, MODEL_BUTTON_TRANSITION_MS)
};

// 缩窄跨档时锚点会 display:none；关闭对应弹层，避免弹到屏幕原点。
// 观察按钮实际尺寸，不在 JS 再维护一套断点；VueUse 随组件卸载清理。
useResizeObserver([modelButtonRef, settingsButtonRef], (entries) => {
  for (const entry of entries) {
    if (entry.contentRect.width > 0) continue
    if (entry.target === modelButtonRef.value) {
      modelPanelVisible.value = false
      if (modelButtonExpanded.value) collapseModelButton()
    } else if (entry.target === settingsButtonRef.value) {
      settingsPopoverVisible.value = false
    }
  }
})

// 外部点击或 ESC 关闭弹窗时，反向收起按钮
watch(modelPanelVisible, (val) => {
  if (!val && modelButtonExpanded.value) {
    collapseModelButton()
  }
})

// 处理模型选择
const handleModelSelect = (modelId: string) => {
  // 找到新模型对象
  const newModel = models.value.find(m => m.id === modelId);
  if (!newModel) {
    console.error('[ChatInput] Model not found:', modelId);
    return;
  }

  // 获取新模型的思考强度选项
  const options = getModelThinkingEfforts(newModel, providers.value);

  // 获取当前选择的思考强度
  const currentEffort = localThinkingEffort.value;

  // 智能迁移逻辑：
  let newThinkingEffort: string;

  if (!currentEffort) {
    // 规则0：从未显式选择 → 取新菜单的默认中间档（与后端 defaultThinkingEffort 一致）
    newThinkingEffort = getDefaultThinkingEffort(options);
  } else if (options.includes(currentEffort)) {
    // 规则1：如果当前值在新选项中仍然有效，保持不变
    newThinkingEffort = currentEffort;
  } else {
    // 规则2：当前值无效，需要重新选择
    const nonOffOptions = options.filter(e => e !== 'none');

    if (currentEffort === 'none') {
      // 原来是 off 但新选项不含 off → 选最小思考档
      newThinkingEffort = nonOffOptions.length > 0 ? nonOffOptions[0] : 'none';
    } else {
      // 原来的非 off 值失效 → 选中间值
      newThinkingEffort = nonOffOptions.length > 0 ? nonOffOptions[Math.floor(nonOffOptions.length / 2)] : 'none';
    }
  }

  // 更新本地思考强度状态
  localThinkingEffort.value = newThinkingEffort;

  // 构建配置变更对象
  const configChanges: { modelId: string; thinkingEffort?: string } = {
    modelId: modelId,
  };
  // 未显式选过档位时不落库：让会话保持"未设置"，由后端 defaultThinkingEffort 决定，
  // 否则会把跟随默认的中间档固化成一次"用户选择"，之后换模型不再跟随
  if (thinkingEffortChosen.value) {
    configChanges.thinkingEffort = newThinkingEffort;
  }

  emit('config-change', configChanges);
};

/** 恢复跟随 Bot/智能体默认：清空会话自选 modelId（不改变思考档位） */
const handleSelectDefault = () => {
  emit('config-change', { modelId: null });
};

// 处理收藏状态变化（同步更新本地模型数据）
const handleFavoriteChanged = (modelId: string, isFavorite: boolean) => {
  const model = models.value.find(m => m.id === modelId);
  if (model) {
    model.isFavorite = isFavorite;
  }
};

// 附件弹窗切换
const toggleAttachPopover = async () => {
  if (attachPopoverVisible.value) {
    attachPopoverVisible.value = false;
    return;
  }
  // Bot 会话知识库区块已隐藏，无需加载（也避免无效 id 清理回写配置）
  if (!props.configLocked) {
    try {
      await loadKnowledgeBases();
    } catch (error) {
      console.error('加载附件列表失败:', error);
    }
  }
  attachPopoverVisible.value = true;
};

// 切换知识库选中状态 - 立即同步到父组件
const toggleKnowledgeBaseSelection = (kbId: string) => {
  if (props.configLocked) return;
  const currentKbIds = props.config?.knowledgeBaseIds || [];
  const newKbIds = [...currentKbIds];
  const index = newKbIds.indexOf(kbId);

  if (index === -1) {
    // 添加知识库
    newKbIds.push(kbId);
  } else {
    // 移除知识库
    newKbIds.splice(index, 1);
  }

  // 立即触发配置变更事件
  emit('config-change', { knowledgeBaseIds: newKbIds });
};

// 切换附件选中状态 - 立即同步到父组件
const toggleAttachmentSelection = (typeId: string, itemId: string) => {
  const currentAttachments = { ...(props.config?.attachments || {}) };
  const ids = [...(currentAttachments[typeId] || [])];
  const index = ids.indexOf(itemId);

  if (index === -1) {
    ids.push(itemId);
  } else {
    ids.splice(index, 1);
  }

  if (ids.length === 0) {
    delete currentAttachments[typeId];
  } else {
    currentAttachments[typeId] = ids;
  }

  emit('config-change', { attachments: currentAttachments });
};



// 移除单个知识库
const removeKnowledgeBase = (kbId: string) => {
  if (props.configLocked) return;
  const currentKbIds = props.config?.knowledgeBaseIds || [];
  const newKbIds = currentKbIds.filter(id => id !== kbId);

  emit('config-change', { knowledgeBaseIds: newKbIds });  // 通知父组件保存配置
};

// 加载知识库列表
const loadKnowledgeBases = async () => {
  try {
    const response = await apiService.fetchKnowledgeBases();
    knowledgeBases.value = response.items || [];

    //  新增：自动清理本地存储中的无效知识库ID
    const localKbIds = props.config?.knowledgeBaseIds || [];
    if (localKbIds.length > 0 && knowledgeBases.value.length > 0) {
      // 过滤出有效的知识库ID
      const validKbIds = localKbIds.filter(id =>
        knowledgeBases.value.some(kb => kb.id === id)
      );

      // 如果本地存储中有无效的ID，自动清理它们
      if (validKbIds.length !== localKbIds.length) {
        // 通知父组件更新配置，清除无效的知识库ID
        emit('config-change', { knowledgeBaseIds: validKbIds });
      }
    }
  } catch (error) {
    console.error('获取知识库列表失败:', error);
  }
};

// 加载附件类型（插件 registerAttachmentType 注册，含可选项列表）
const loadAttachmentTypes = async () => {
  try {
    const types = await apiService.getAttachmentTypes();
    const results: typeof attachmentTypes.value = [];
    for (const t of types) {
      let items: Array<{ id: string; name: string; description?: string }> = [];
      try {
        const lists = await apiService.getPluginAttachments(t.pluginId);
        const found = lists.find(l => l.typeId === t.id);
        items = found?.items || [];
      } catch { }
      results.push({ ...t, _items: items });
    }
    attachmentTypes.value = results;
  } catch {
    attachmentTypes.value = [];
  }
};

// 已选知识库但列表为空时（刷新后），按需加载一次以恢复标签显示
watch(() => props.config?.knowledgeBaseIds, (kbIds) => {
  if (kbIds && kbIds.length > 0 && knowledgeBases.value.length === 0) {
    loadKnowledgeBases();
  }
}, { immediate: true });

// 已选附加连接但类型列表为空时（刷新后），按需加载一次以恢复标签显示
watch(() => props.config?.attachments, (attachments) => {
  if (attachments && Object.keys(attachments).length > 0 && attachmentTypes.value.length === 0) {
    loadAttachmentTypes();
  }
}, { immediate: true });

// 文件处理函数

/** 取该文件在 Electron 下的本机绝对路径（非 Electron 或拿不到时返回 undefined） */
const resolveLocalPath = (file: File): string | undefined => {
  if (!isElectron) return undefined;
  return window.electronAPI?.getPathForFile(file) || undefined;
};

/**
 * 处理一批文件：**不筛类型，只做分流**。
 *
 * 普通文件对模型只是一个路径引用，限制可附格式没有意义——所以这里不再有
 * 扩展名白名单。唯一按类型区分的是「是不是位图」：位图走图片通道
 * （上传到全局附件目录 + sharp 转码 + 内联字节），其余走路径引用通道。
 *
 * 图片与文件也不再互斥：后端按 mediaType 逐块落 image/file 块，两种块
 * 可以共存于同一条消息，模型侧分别投影（图片内联或占位、文件给路径）。
 *
 * 拦截只针对两种情况：
 * - **0 字节条目**：拖入文件夹时 dataTransfer.files 里就是这种（无内容、无扩展名）
 * - **超出上传限额**：仅对「字节要过网络」的文件生效（见 planAttachment.needsUpload）。
 *   Electron 下非图片附件只发本机路径、字节始终留在本机，本服务既不接收也不存储，
 *   拿上传限额去卡它是没有意义的——2GB 的本地压缩包照样可以附上。
 */
const processFiles = (files: File[]) => {
  const maxBytes = CHAT_UPLOAD_MAX_MB * 1024 * 1024;
  const added: ChatFile[] = [];
  const oversize: string[] = [];
  let emptyCount = 0;

  for (const file of files) {
    if (file.size === 0) {
      emptyCount++;
      continue;
    }
    const localPath = resolveLocalPath(file);
    const plan = planAttachment(file, { isElectron, localPath });
    if (plan.needsUpload && file.size > maxBytes) {
      oversize.push(file.name);
      continue;
    }
    added.push(createFileObject(file, plan, localPath));
  }

  if (oversize.length > 0) {
    toast.error(
      t('chat.input.fileTooLarge', { names: oversize.join('、'), max: CHAT_UPLOAD_MAX_MB }),
    );
  }
  if (emptyCount > 0) {
    toast.warning(t('chat.input.emptyFilesSkipped', { count: emptyCount }));
  }
  if (added.length > 0) {
    commitFiles([...localFiles.value, ...added]);
  }
};

// 事件处理函数：两个入口共用同一个处理——分流按文件真实类型判定，
// 与「从图片还是文件入口进来」无关（图片入口的 accept 只是文件对话框的过滤器）
const handleInputChange = (event: Event) => {
  const target = event.target as HTMLInputElement;
  processFiles(Array.from(target.files ?? []));
  target.value = '';
};

/** 从剪贴板读取统一 payload：文件 + 首选纯文本 + HTML（HTML 仅供表格判定/文本兜底） */
const readClipboardPayload = (data: DataTransfer): ClipboardPastePayload => {
  const files: File[] = Array.from(data.files ?? []);

  // 少数平台 files 为空，只能从 items 里取
  if (files.length === 0) {
    for (const item of Array.from(data.items ?? [])) {
      if (item.kind !== 'file') continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }

  let text = data.getData('text/plain') || '';
  const html = data.getData('text/html') || '';

  // 只有 HTML 表示时退化为纯文本，避免把标记当正文插进编辑器
  if (!text && html) {
    try {
      text = new DOMParser().parseFromString(html, 'text/html').body.textContent || '';
    } catch {
      text = '';
    }
  }

  return { files, text, html };
};

/** 插入纯文本：转义 HTML 标记并按换行拆 <br>，避免粘贴的代码被 Tiptap 当富文本解析 */
const insertPlainText = (text: string) => {
  if (!editor.value || !text) return;

  const escaped = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r?\n/g, '<br>');

  editor.value.chain().focus().insertContent(escaped).scrollIntoView().run();
};

/** 超长纯文本转 .txt 附件（复用 createFileObject 的 isPasted/originalContent 流程） */
const addPastedTextAttachment = (text: string) => {
  const blob = new Blob([text], { type: 'text/plain' });
  const file = new File([blob], `pasted_text_${Date.now()}.txt`, { type: 'text/plain' }) as FileWithContent;
  // 在 File 对象上挂载原始文本，供 createFileObject 检测并存储
  file._originalContent = text;
  processFiles([file]);
};

/** 统一落地剪贴板 payload：有文件时文件优先，只有纯文本时才进正文/转附件 */
const applyClipboardPaste = (payload: ClipboardPastePayload) => {
  const plan = planClipboardPaste(payload);

  if (plan.kind === 'files') {
    processFiles(plan.files);
  } else if (plan.kind === 'text-attachment') {
    addPastedTextAttachment(plan.text);
  } else if (plan.kind === 'text-inline') {
    insertPlainText(plan.text);
  }
};

/**
 * 粘贴入口（Ctrl+V 与右键菜单的原生粘贴共用）。
 *
 * 必须**同步**返回是否已处理：preventDefault 要在任何异步操作之前完成，
 * 同时 editorProps.handlePaste 依赖这个布尔值阻止 Tiptap/ProseMirror
 * 再按自己的规则插一份（否则会出现「附件有图片、正文也有文本」）。
 * 不再用 focused 守卫——paste 事件本来就只会派发到聚焦元素。
 */
const handlePaste = (event: ClipboardEvent): boolean => {
  if (props.readonly || !event.clipboardData) return false;

  const payload = readClipboardPayload(event.clipboardData);
  if (payload.files.length === 0 && !payload.text) return false;

  event.preventDefault();
  applyClipboardPaste(payload);
  return true;
};


// ==================== 拖拽上传 ====================
const isElectron = typeof window !== 'undefined' && window.electronAPI !== undefined;

let dragCounter = 0;

const handleDragEnter = () => {
  // 只读模式：不显示拖拽高亮态
  if (props.readonly) return;
  dragCounter++;
  isDragOver.value = true;
};

const handleDragLeave = () => {
  dragCounter--;
  if (dragCounter <= 0) {
    dragCounter = 0;
    isDragOver.value = false;
  }
};

const handleDrop = (event: DragEvent) => {
  // 只读模式（子代理会话）：不接收拖拽附件
  if (props.readonly) return;

  dragCounter = 0;
  isDragOver.value = false;

  const droppedFiles = event.dataTransfer?.files;
  if (!droppedFiles || droppedFiles.length === 0) return;

  // 逐个按真实类型分流：图片入图片通道、其余入路径通道，允许混在同一批（也允许与已有附件共存）
  processFiles(Array.from(droppedFiles));
};

// 内容预览相关（粘贴自动转换的文本文件预览）
const previewDialogVisible = ref(false);
const previewContent = ref('');
const previewFileName = ref('');

const showFilePreview = (file: ChatFileView) => {
  if (!file.isPasted || !file.originalContent) return;
  previewContent.value = file.originalContent;
  previewFileName.value = file.displayName ?? '';
  previewDialogVisible.value = true;
};

const closeFilePreview = () => {
  previewDialogVisible.value = false;
  previewContent.value = '';
  previewFileName.value = '';
};

const removeFile = (fileId: number | string | undefined) => {
  commitFiles(localFiles.value.filter(file => file.id !== fileId));
};

// UI 交互函数
const triggerFileInput = () => fileInputRef.value?.click();
const triggerImageInput = () => imageInputRef.value?.click();

/**
 * 上传待上传的附件（串行：保证服务端 createdAt 顺序与用户选择顺序一致）。
 *
 * 进度与失败状态写回对应的附件卡片（FileItem 的进度覆盖层/失败态就是为此准备的）。
 * 返回失败项；调用方在失败非空时**不发送消息、也不清空列表**，
 * 让用户可以只重试一次（失败项仍带 File，下次发送会重新上传）。
 */
async function uploadPendingFiles(pending: ChatFileView[]): Promise<ChatFileView[]> {
  const failed: ChatFileView[] = [];
  const { uploader, sessionId } = props;

  // create 模式尚无会话：服务端没有可落盘的工作目录，交给父组件在会话创建后上传
  if (!uploader || !sessionId) return failed;

  for (const item of pending) {
    if (!item.file) continue;
    patchFile(item.id, { uploadStatus: 'uploading', uploadProgress: 0, uploadError: undefined });
    try {
      const response = await uploader.upload(String(sessionId), item.file, (percent: number) => {
        patchFile(item.id, { uploadProgress: percent });
      });
      patchFile(item.id, { ...response, uploadProgress: 100, uploadStatus: 'uploaded' });
    } catch (error) {
      failed.push(item);
      patchFile(item.id, {
        uploadStatus: 'failed',
        uploadError: getErrorMessage(error),
      });
    }
  }
  return failed;
}

/** 就地更新某个附件并提交（commitFiles 会同步父组件，卡片据此显示进度/失败态） */
function patchFile(id: number | string | undefined, patch: Partial<ChatFileView>) {
  commitFiles(localFiles.value.map((f) => (f.id === id ? { ...f, ...patch } : f)));
}

/** 仍需上传的项：既无引用锚点（未上传），也无本机路径（Electron 非图片不走上传） */
const pendingUploadFiles = computed(() =>
  localFiles.value.filter((f) => !f.url && !f.localPath && f.file),
);

const sending = ref(false);

/** 同步历史只锁定操作；仅上传附件或等待发送确认时显示转圈。 */
const sendBusy = computed(() => sending.value || props.sendPending);
const canSendDraft = computed(() =>
  !props.readonly && !!props.config?.modelId && (!!inputContent.value.trim() || localFiles.value.length > 0),
);
const sendDisabled = computed(() => !canSendDraft.value || sendBusy.value || props.syncLocked);

const sendMessage = async () => {
  if (sendDisabled.value) return;

  // 不用 trim：父组件用 sentContent 与输入框当前值做严格比较来决定是否清空，
  // 这里必须原样上报 editor.getText()；引用节点的首尾换行对模型无害。
  const content = editor.value ? editor.value.getText() : inputContent.value;
  if (!content.trim() && localFiles.value.length === 0) {
    return;
  }

  sending.value = true;
  try {
    const failed = await uploadPendingFiles(pendingUploadFiles.value);
    if (failed.length > 0) {
      // 有附件没传上去就不发消息：否则用户以为附件发出去了，实际只发出半条。
      // 列表与正文都保留，用户可按发送键重试（失败项会重新上传）。
      toast.error(t('chat.input.uploadFailed'));
      return;
    }

    // 用上传前捕获的正文：上传期间用户可能继续敲字，不该混进这一条消息。
    // 发送后的清空不在这里做：父组件只有在服务端确认接收后才清空 v-model 值
    //（再由 props.value/files watcher 灌回编辑器与附件区）。失败时输入原样保留，
    // 用户不需要重新填写；等待期间由 sendPending 驱动按钮 loading 与防重发。
    emit('send', {
      content,
      files: localFiles.value,
      knowledgeBaseIds: props.config?.knowledgeBaseIds || [],
    });
  } finally {
    sending.value = false;
  }
};


const abortResponse = () => {
  emit('abort')
}


// ==================== 命令选择弹窗（斜杠/艾特） ====================
const openCommandPicker = async (query: string = '', trigger: 'slash' | 'mention' = 'slash') => {
  pickerQuery.value = query;
  selectedIndex.value = 0;
  commandTrigger.value = trigger;
  // 按需加载对应触发方式的命令
  await loadCommands(trigger);
  commandPickerVisible.value = true;
};

const closeCommandPicker = () => {
  commandPickerVisible.value = false;
  pickerQuery.value = '';
  selectedIndex.value = 0;
};

const checkCommandTrigger = () => {
  if (!editor.value) return;

  const { state } = editor.value;
  const { selection } = state;
  const { $from } = selection;

  const textBefore = $from.parent.textBetween(0, $from.parentOffset, '\n', '\n');

  // 检测 / 触发（斜杠命令）
  const lastSlashIndex = textBefore.lastIndexOf('/');
  if (lastSlashIndex >= 0) {
    const charBeforeSlash = textBefore[lastSlashIndex - 1];
    if (lastSlashIndex === 0 || charBeforeSlash === ' ' || charBeforeSlash === '\n') {
      const query = textBefore.slice(lastSlashIndex + 1);
      if (!query.includes(' ')) {
        openCommandPicker(query, 'slash');
        return;
      }
    }
  }

  // 检测 @ 触发（艾特命令）
  const lastAtIndex = textBefore.lastIndexOf('@');
  if (lastAtIndex >= 0) {
    const charBeforeAt = textBefore[lastAtIndex - 1];
    if (lastAtIndex === 0 || charBeforeAt === ' ' || charBeforeAt === '\n') {
      const query = textBefore.slice(lastAtIndex + 1);
      if (!query.includes(' ')) {
        openCommandPicker(query, 'mention');
        return;
      }
    }
  }

  closeCommandPicker();
};

const handlePickerKeydown = (e: KeyboardEvent): boolean => {
  if (!commandPickerVisible.value || !commandPickerRef.value) return false;

  switch (e.key) {
    case 'ArrowDown':
      e.preventDefault();
      commandPickerRef.value.moveDown();
      return true;
    case 'ArrowUp':
      e.preventDefault();
      commandPickerRef.value.moveUp();
      return true;
    case 'Enter':
      if (commandPickerRef.value.hasMatches()) {
        e.preventDefault();
        commandPickerRef.value.confirmSelection();
        return true;
      }
      // 无匹配项：关闭面板并放行 Enter。否则输入 `/compact`（列表尚未加载/无匹配）时
      // 回车被面板吞掉，消息发不出去。
      closeCommandPicker();
      return false;
    case 'Escape':
      e.preventDefault();
      closeCommandPicker();
      return true;
  }
  return false;
};

const selectCommand = (item: SkillCommand) => {
  if (!editor.value) return;

  const { state } = editor.value;
  const { selection } = state;
  const { $from } = selection;

  const textBefore = $from.parent.textBetween(0, $from.parentOffset, '\n', '\n');

  // 删除触发字符（/ 或 @）及其后的查询文本
  const triggerIndex = textBefore.lastIndexOf('/');
  const atIndex = textBefore.lastIndexOf('@');
  const delIndex = Math.max(triggerIndex, atIndex);

  if (delIndex >= 0) {
    const from = $from.start() + delIndex;
    const to = $from.pos;
    editor.value.chain().focus().deleteRange({ from, to }).run();
  }

  const providerId = item.providerId || 'skill';
  const name = item.name;
  const label = item.label || item.name;
  const trigger = commandTrigger.value === 'mention' ? '@' : '/';

  // 本地命令：插入纯文本（供用户继续补参数），不生成标签节点。
  // 发送时由 ChatPanel/后端识别并本地执行，命令文本不会进入对话历史。
  if (item.local === true) {
    editor.value
      .chain()
      .focus()
      .insertContent(`/${name} `)
      .run();
    closeCommandPicker();
    editorContent.value = editor.value.getText();
    return;
  }

  editor.value
    .chain()
    .focus()
    .insertContent({
      type: 'command',
      attrs: { providerId, name, label, trigger },
    })
    .run();

  closeCommandPicker();
  editorContent.value = editor.value.getText();
};

// ==================== 命令数据加载（按需 + 缓存） ====================
/**
 * 本地命令（picker 展示用）。
 * 选中后插入纯文本 `/compact `，真正执行由 ChatPanel / 后端在发送时拦截，
 * 不产生 `[/provider:name]` 标签、不写用户消息、不进 LLM 上下文。
 */
const allLocalSlashCommandItems = (): SkillCommand[] => [
  {
    name: 'compact',
    label: 'compact',
    description: t('chat.command.compactDescription'),
    providerId: 'local',
    trigger: 'slash',
    local: true,
  },
  ...(props.assistantMode
    ? [
        {
          name: 'new',
          label: 'new',
          description: t('chat.command.newDescription'),
          providerId: 'local',
          trigger: 'slash' as const,
          local: true,
        },
      ]
    : []),
  {
    name: 'goal',
    label: 'goal',
    description: t('chat.command.goalDescription'),
    providerId: 'local',
    trigger: 'slash',
    local: true,
  },
  // 辅助对话：选中插入 `/side `，发送时由 ChatPanel 拦截并新建子会话
  // （`/btw` 是等价别名，保留两种用户习惯）
  {
    name: 'side',
    label: 'side',
    description: t('chat.command.sideDescription'),
    providerId: 'local',
    trigger: 'slash',
    local: true,
  },
  {
    name: 'btw',
    label: 'btw',
    description: t('chat.command.sideDescription'),
    providerId: 'local',
    trigger: 'slash',
    local: true,
  },
];

/**
 * 本地命令 picker 展示项。
 * 辅助对话面板自身不再展示「新建辅助对话」入口（后端也限制父类型为 web）。
 */
const localSlashCommandItems = (): SkillCommand[] => {
  const items = allLocalSlashCommandItems();
  return props.disableSideChat
    ? items.filter((item) => item.name !== 'side' && item.name !== 'btw')
    : items;
};

const loadCommands = async (trigger: 'slash' | 'mention') => {
  const local = trigger === 'slash' ? localSlashCommandItems() : [];
  try {
    const res = await apiService.fetchCommands(trigger, props.agentId || undefined);
    const fetched = res.items || [];
    commandsCache[trigger] = [
      ...local,
      ...(props.assistantMode && trigger === 'slash'
        ? fetched.filter((item) => item.providerId !== 'skill')
        : fetched),
    ];
  } catch (error) {
    console.error('获取命令列表失败:', error);
    // 命令列表接口失败时仍保留本地命令（/compact 不依赖后端注册表）
    commandsCache[trigger] = local;
  }
};


// 编辑器高度刻度：与样式 .message-editor .ProseMirror 的 min/max-height 必须同值，
// 三处（样式 + 本 watch + 编辑器 onUpdate）不一致会在首次输入时顶跳输入框（旧 52/58 混用即此病）。
// 最低 58：卡片总高 = 12(上内边距) + 58(编辑器) + 28(工具行) + 10(下内边距) + 2(边框) = 110px；
// 上限 240 = 10×24 行高，超出后编辑器内部滚动
const EDITOR_MIN_HEIGHT = 58;
const EDITOR_MAX_HEIGHT = 240;

// 编辑器高度自适应：内容撑开由 CSS 盒模型接管，这里只恒定下发 min/max 刻度——
// 内容实需高度低于最低刻度时被 min-height 兜住不压缩（scrollHeight 永不小于 min-height），
// 高于上限时 maxHeight 内部滚动，两者皆不需要 JS 逐帧算高
watch(editorContent, () => {
  nextTick(() => {
    const pmEl = document.querySelector('.message-editor .ProseMirror') as HTMLElement | null;
    if (pmEl) {
      pmEl.style.minHeight = `${EDITOR_MIN_HEIGHT}px`;
      pmEl.style.maxHeight = `${EDITOR_MAX_HEIGHT}px`;
    }
  });
});

// 监听思考强度配置变化，同步到本地状态
watch(() => props.config?.thinkingEffort, (newEffort) => {
  if (newEffort === undefined) {
    // 会话切换 / 远端清空：回到“跟随当前模型默认档位”，
    // 不能把上一个会话的显式选择残留到新会话（否则显示值与实际执行档位不一致）。
    thinkingEffortChosen.value = false;
    syncThinkingEffort();
    return;
  }
  thinkingEffortChosen.value = true;
  if (newEffort !== localThinkingEffort.value) {
    localThinkingEffort.value = newEffort;
  }
  syncThinkingEffort();
}, { immediate: true });

watch(() => props.buttons, (value) => {
  // 外部传入的按钮配置只影响非模型特性控制的按钮
  Object.keys(showButtons).forEach(key => {
    const k = key as keyof typeof showButtons;
    if (value && k in value) {
      showButtons[k] = value[k];
    }
  });
}, { immediate: true });

onMounted(() => {
  void capabilities.ensureLoaded();
  // 语音按钮显隐依赖 catalog；只读会话不渲染麦克风，但朗读按钮仍需此数据
  void useSpeechCatalog().ensureLoaded();
  void ensureModelsLoaded().catch((error) => console.error('获取模型列表失败:', error));
  initThinkingEffort(); // 初始化思考强度

  offPluginsChanged = apiService.onSessionEvent('plugins_changed', () => {
    commandsCache.slash = [];
    commandsCache.mention = [];
  });

  // 初始化 Tiptap 编辑器
  try {
    const tiptapEditor = new Editor({
      extensions: [
        StarterKit,
        CommandNode,
        QuoteNode,
        Placeholder.configure({
          // 只读模式（子代理会话）提示只读文案，不可输入；
          // showOnlyWhenEditable: false —— 默认 true 时不可编辑的编辑器不渲染占位装饰
          placeholder: props.readonly
            ? props.readonlyPlaceholder || t('chat.input.readonlyPlaceholder')
            : t('chat.input.editorPlaceholder'),
          showOnlyWhenEditable: false,
        }),
      ],
      content: restoreComposerHtml(
        props.value || '',
        validateQuoteSpans(props.value || '', props.quotes),
        renderPlainText,
      ),
      editable: !props.readonly,
      editorProps: {
        // 关闭 Chromium 拼写检查：Electron 默认带 en-US 词典，会在 Openharmony/mipi 等技术词下划红色波浪线
        attributes: { spellcheck: 'false', autocorrect: 'off', autocapitalize: 'off' },
        handleKeyDown: (_view, event) => {
          // 弹窗打开时拦截键盘事件
          if (commandPickerVisible.value) {
            if (['ArrowUp', 'ArrowDown', 'Enter', 'Escape'].includes(event.key)) {
              if (handlePickerKeydown(event)) return true;
              // Enter 且面板无匹配项：继续走下方正常发送逻辑
            }
          }
          // Shift+Enter 换行，Enter 发送消息
          if (event.key === 'Enter' && !event.shiftKey) {
            // 与点击共用 sendMessage 的禁用判断，同步期间也要拦住默认换行。
            event.preventDefault();
            sendMessage();
            return true;
          }
          // Shift+Enter 允许默认行为（换行）
          if (event.key === 'Enter' && event.shiftKey) {
            return false;
          }
          return false;
        },
        handlePaste: (_view, event) => {
          // 自定义粘贴处理：同步返回是否已处理，未处理时交回 Tiptap 默认行为
          return handlePaste(event);
        },
      },
      onUpdate: ({ editor: ed }) => {
        const content = ed.getText();
        editorContent.value = content;
        // 每次文档更新直接同步父层，避免相同文本被 ref/watch 去重后漏写草稿。
        if (inputContent.value !== content) {
          inputContent.value = content;
        }
        // 引用 chip 的 span 随文档变化同步给父层（切会话/编辑回填恢复用）
        const nextQuoteSpans = projectQuoteSpans(ed.state.doc, content);
        if (!sameQuoteSpans(nextQuoteSpans, props.quotes)) {
          emit('update:quotes', nextQuoteSpans);
        }
        checkCommandTrigger();
        nextTick(() => {
          const pmEl = document.querySelector('.message-editor .ProseMirror') as HTMLElement | null;
          if (pmEl) {
            // 与 mount 分支、editorContent watch 同值：三处不一致会在首次输入时把输入框顶跳 6px
            pmEl.style.minHeight = `${EDITOR_MIN_HEIGHT}px`;
            pmEl.style.maxHeight = `${EDITOR_MAX_HEIGHT}px`;
            // 自动滚动光标到可见区域（修复 Shift+Enter 换行时光标被遮挡）
            ed.commands.scrollIntoView();
          }
        });
      },
      onFocus: () => {
        emit('focus');
      },
      onBlur: () => {
        emit('blur');
        setTimeout(() => {
          if (!document.querySelector('.command-picker:hover')) {
            closeCommandPicker();
          }
        }, 200);
      },
    });
    editor.value = tiptapEditor;

    // 将编辑器处理器挂载到 DOM 元素，供全局右键菜单使用（解耦方式）。
    // 用组件内容器查找，避免多实例（多标签/子代理会话）时全局 querySelector 命中别的编辑器。
    const editorEl = (editorContainerRef.value?.querySelector('.message-editor') ?? null) as
      | (HTMLElement & { __editorHandler?: EditorHandler })
      | null;
    if (editorEl) {
      editorEl.__editorHandler = {
        getSelectionText: () => {
          return tiptapEditor.state.doc.textBetween(
            tiptapEditor.state.selection.from,
            tiptapEditor.state.selection.to,
            '',
          );
        },
        paste: (text: string) => {
          tiptapEditor.chain().focus().insertContent(text).scrollIntoView().run();
        },
        pasteFromClipboard: async () => {
          if (props.readonly) return;
          // 必须用 view.focus() 同步聚焦：Tiptap 的 focus 命令把真正的 DOM 聚焦推迟到
          // requestAnimationFrame，若直接 await IPC，原生 paste 可能落在 body 上而不是编辑器，
          // 表现为右键粘贴完全没反应。view.focus() 会同步 dom.focus() 并恢复选区。
          tiptapEditor.view.focus();
          await window.electronAPI?.clipboardIPC?.paste?.();
        },
        deleteSelection: () => {
          tiptapEditor.commands.deleteSelection();
        },
        selectAll: () => {
          tiptapEditor.commands.focus();
          tiptapEditor.commands.selectAll();
        },
      };
      editorEl.setAttribute('data-editor-handler', 'true');
    }
  } catch (err) {
    console.error('[ChatInput] Tiptap editor init failed:', err);
  }
});

// 清理事件监听器和预览 URL
onUnmounted(() => {
  offPluginsChanged?.();
  offPluginsChanged = null;
  cancelModelTransition()

  // 销毁编辑器
  if (editor.value) {
    editor.value.destroy();
  }

  // 清理所有预览 URL，防止内存泄漏
  previewUrls.value.forEach((url, _fileId) => {
    if (url?.startsWith('blob:')) {
      URL.revokeObjectURL(url);
    }
  });
  previewUrls.value.clear();
});

/**
 * 在光标处插入文本
 */
function insertText(text: string) {
  if (!editor.value || !text) return;
  editor.value.chain().focus().insertContent(text).scrollIntoView().run();
}

/**
 * 插入 snip 选区徽标
 */
function insertBadge(data: {
  path: string;
  fileName: string;
  startLine?: number;
  endLine?: number;
  content: string;
  label: string;
}) {
  if (!editor.value) return;
  editor.value
    .chain()
    .focus()
    .insertContent({
      type: 'command',
      attrs: {
        providerId: 'snip',
        name: 'quote',
        label: data.label,
        trigger: '/',
        path: data.path,
        start: data.startLine ? String(data.startLine) : '',
        end: data.endLine ? String(data.endLine) : '',
        content: data.content,
      },
    })
    .run();
  editorContent.value = editor.value.getText();
}

/** 聚焦编辑器（父组件在发送成功清空后调用，保持"发完接着写"的手感） */
function focusEditor() {
  editor.value?.commands.focus();
}

/**
 * 在光标处插入一个引用 chip。
 * 返回 false 表示只读/编辑器未就绪/文本为空，调用方据此决定是否收起浮层。
 */
function insertQuote(text: string): boolean {
  if (props.readonly || !editor.value || !text.trim()) return false;
  editor.value
    .chain()
    .focus()
    .insertContent({ type: 'quote', attrs: { text } })
    .run();
  editorContent.value = editor.value.getText();
  return true;
}

/** attachFiles：程序化附加文件（移动 App「分享到 GuaDa」），与选择 / 粘贴 / 拖入共用同一条分流管线 */
defineExpose({ insertText, insertBadge, insertQuote, attachFiles: processFiles, focus: focusEditor });
</script>
<style scoped>
/* 思考按钮激活状态 - 灯泡亮起 */
.thinking-active {
  color: #10b981 !important;
  filter: drop-shadow(0 0 4px rgba(16, 185, 129, 0.5));
}

.thinking-active-text {
  color: #10b981 !important;
  font-weight: 600;
}

/* 输入框区域样式 */
.input-area {
  position: relative;
  z-index: 10;
  /* 工具条按输入框自身宽度自适应（容器查询），窗口/浮窗/侧栏变窄都能命中 */
  container-type: inline-size;
  container-name: composer;
}

/* 拖拽悬停高亮 */
.input-area.drag-over {
  border-color: var(--gd-color-primary) !important;
  background-color: color-mix(in srgb, var(--gd-color-primary) 8%, var(--gd-color-input-bg)) !important;
}

/* Tiptap 编辑器样式 - 模拟 textarea */
:deep(.message-editor .ProseMirror) {
  width: 100%;
  /* 整数行高刻度：行高 24px（与 markdown 正文 --gd-md-line-height 同源）。
     最低 58px（≈2.4 行，刻意介于 2~3 行之间）：输入卡片总高
     12(上内边距)+58(编辑器)+28(工具行)+10(下内边距)+2(边框)=110px，
     落在 108~110 的目标区间；内容不足 58px 时被 min-height 兜住不再回缩。
     上限 240 = 10×24，超出后编辑器内部滚动（旧 240÷22.4=10.71 行的半行裁切已随行高整化消除）。
     此值必须与 script 里的 EDITOR_MIN_HEIGHT / EDITOR_MAX_HEIGHT 常量同值，
     三处不一致会在首次输入时顶跳输入框（旧 52/58 混用即此病）。 */
  min-height: 58px;
  max-height: 240px;
  border: none;
  resize: none;
  outline: none;
  font-size: var(--gd-size-text-base, 14px);
  line-height: calc(var(--gd-size-text-base) + 10px);
  padding: 0 8px;
  background: transparent;
  overflow-y: auto;
  box-sizing: border-box;
  transition: height 0.2s ease;
  color: inherit;
}

:deep(.message-editor .ProseMirror p) {
  margin: 0;
}

/* Placeholder 灰色提示文案样式 */
:deep(.message-editor .ProseMirror p.is-editor-empty:first-child::before) {
  content: attr(data-placeholder);
  float: left;
  color: var(--gd-color-field-text-placeholder);
  pointer-events: none;
  height: 0;
}

/* 编辑器容器 */
.editor-container {
  position: relative;
}

/* 命令徽标样式 */
:deep(.command-badge) {
  display: inline;
  font-size: 12px;
  line-height: inherit;
  cursor: pointer;
  user-select: none;
  background: var(--gd-color-sidebar-bg-active);
  color: var(--gd-color-text);
  padding: 0 8px;
  border-radius: 4px;
  margin-right: 4px;
}

/* 两组之间保留空隙，右组允许模型名收缩，图标按钮不能被 flex 挤扁。 */
.input-actions {
  gap: 8px;
}

.left-tools {
  display: flex;
  align-items: center;
  flex-shrink: 0;
}

.right-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
}

.right-tools {
  display: flex;
  align-items: center;
}

/* 右侧次要操作（父级插槽：上下文用量环等）——与右侧按钮组同轴对齐 */
.right-actions-before-slot {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}


/* 工具按钮 - 原生 button（12px：与模型选择器、工作目录条 chips 同字号） */
.tool-btn {
  color: var(--gd-color-text-gray);
  cursor: pointer;
  font-size: 12px;
  height: 28px;
  padding: 0 6px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  white-space: nowrap;
  flex-shrink: 0;
  transition: all 0.2s;
  background: transparent;
  border: none;
  border-radius: 6px;
  outline: none;
}

.tool-btn:hover {
  background: var(--gd-color-sidebar-bg-hover);
  color: var(--gd-color-text);
}

.tool-btn:active {
  background: var(--gd-color-sidebar-bg-active);
}

/* 计划模式激活态 - 琥珀色文字与图标（与自由编辑的红色警示区分：一个是协作状态，一个是风险档位） */
/* 计划模式按钮：hover 时图标由灯泡换成 ×（纯 CSS 切换 display，不引入 hover 状态、不触发重渲染）。
   按钮只在计划模式开启时渲染，故无需高亮表达状态——可见性本身就是状态。 */
.plan-mode-icon-hover {
  display: none;
}

.plan-mode-btn:hover .plan-mode-icon-default {
  display: none;
}

.plan-mode-btn:hover .plan-mode-icon-hover {
  display: block;
}

/* 自由编辑（danger-full-access）按钮 - 警示橙文字与图标（不加背景，hover 保持默认背景） */
.run-mode-unrestricted {
  color: var(--gd-color-permission-full) !important;
  font-weight: 500;
}

.run-mode-unrestricted:hover {
  color: var(--gd-color-permission-full) !important;
}

/* 模型选择器按钮 - 原生 button */
.model-selector-btn {
  cursor: pointer;
  height: 28px;
  padding: 0 8px;
  border: none;
  border-radius: 16px;
  background-color: transparent;
  color: var(--gd-color-text);
  display: flex;
  align-items: center;
  justify-content: center;
  max-width: 200px;
  min-width: 0;
  overflow: hidden;
  transition: all 0.2s;
  outline: none;
  font-size: 12px;
}

.model-selector-btn:hover {
  background: var(--gd-color-sidebar-bg-hover);
  color: var(--gd-color-text);
}

.model-selector-btn:active {
  background: var(--gd-color-sidebar-bg-active);
}

.model-selector-btn.is-open {
  width: 200px;
  max-width: 200px;
  background: var(--gd-color-sidebar-bg-active);
}

/* 发送按钮 - 原生 button */
.send-btn {
  cursor: pointer;
  width: 28px;
  height: 28px;
  border: none;
  border-radius: 50%;
  background-color: var(--gd-color-primary);
  color: var(--gd-color-primary-text);
  display: flex;
  align-items: center;
  justify-content: center;
  transition: all 0.2s;
  outline: none;
  flex-shrink: 0;
}

.send-btn:hover:not(:disabled) {
  background-color: var(--gd-color-primary-hover);
}

.send-btn:active:not(:disabled) {
  background-color: var(--gd-color-primary-active);
  transform: scale(0.92);
}

.send-btn:disabled {
  background-color: var(--gd-color-text-disabled);
  cursor: not-allowed;
  /* 禁用态可读性：主题色系的禁用底色只是"淡化的主题色"（如涂鸦本的
     米色、蒸汽朋克的黄铜色），看不出"关"。降不透明度 + 去饱和，
     任何主题下都能一眼区分 */
  opacity: 0.45;
  filter: saturate(0.4);
}

/* 发送中保留主色并转圈；草稿仅因同步暂时不能发时保留原色和箭头，避免闪灰。 */
.send-btn.send-btn--pending:disabled,
.send-btn.send-btn--sync-only:disabled {
  background-color: var(--gd-color-primary);
  color: var(--gd-color-primary-text);
  cursor: progress;
  opacity: 1;
  filter: none;
}

.send-btn.send-btn--pending.queue-btn:disabled {
  background-color: var(--gd-color-primary);
}

.send-btn.stop-btn {
  background-color: var(--gd-color-danger);
  color: var(--gd-color-danger-text);
}

.send-btn.stop-btn:hover {
  background-color: var(--gd-color-danger-hover);
}

.send-btn.stop-btn:active {
  background-color: var(--gd-color-danger-active);
}

/* 停止请求已发出：保持红底但转圈+禁用，明确「已收到、正在收尾」 */
.send-btn.stop-btn:disabled {
  cursor: progress;
  opacity: 0.75;
}

.send-btn.queue-btn {
  background-color: var(--gd-color-primary);
  position: relative;
}

.send-btn.queue-btn:hover:not(:disabled) {
  background-color: var(--gd-color-primary-hover);
}

/* ========== 粘贴文本预览弹窗样式 ========== */

.pasted-preview-text {
  margin: 0;
  padding: 16px;
  background: var(--gd-color-sidebar-bg-hover, #f5f7fa);
  border: 1px solid var(--gd-color-border, #e4e7ed);
  border-radius: 8px;
  font-size: 13px;
  /* 整数行高：13 × 1.7 = 22.1px 会让每行基线落在设备像素之间 */
  line-height: 22px;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: 'Cascadia Code', 'Fira Code', 'Consolas', 'Menlo', monospace;
  color: var(--gd-color-text, #303133);
}

/* 按输入框内容宽度逐级让位（不按 viewport，桌面窄栏同样生效）。
   520：收起权限/计划文案，模型名限宽；覆盖计划 + 语音 + 长文案组合。
   340：先隐藏上下文上限，保留用量环与模型选择。
   280：再隐藏模型选择，优先保证附件、权限、计划、语音及发送/停止。
   展开模型也保持同一上限，不能用 40vw 把窄聊天列再次撑开。 */
@container composer (max-width: 520px) {
  .right-actions .model-selector-btn,
  .right-actions .model-selector-btn.is-open {
    max-width: 96px;
  }

  .left-tools .run-mode-label,
  .left-tools .plan-mode-label {
    display: none;
  }
}

@container composer (max-width: 340px) {
  .right-actions .token-limit-control {
    display: none;
  }
}

@container composer (max-width: 280px) {
  .right-actions .model-selector-btn {
    display: none;
  }
}
</style>