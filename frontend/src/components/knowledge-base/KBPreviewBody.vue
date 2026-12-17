<!-- 知识库文件预览的**内容主体**：原文 / 分块 双视图。
     只有一处外壳（KBPreviewPanel 右栏）在用，但内容与外壳刻意分离：
     外壳负责"视图状态、文件信息、取数时机"，这里只管渲染与分块翻页。 -->
<template>
  <div class="kb-preview-body">
    <!-- ══ 原文预览 Tab ══ -->
    <div v-show="tab === 'original'" class="original-pane">
      <div v-if="originalLoading" class="loading-container text-center py-8">
        <ArrowSync16Regular class="text-2xl text-gray-400 dark:text-[#6b6d75] size-4 animate-spin mx-auto" />
        <p class="mt-2 text-gray-500 dark:text-[#8b8d95]">{{ t('knowledge.chunks.loading') }}</p>
      </div>
      <div v-else-if="originalError" class="text-center py-8">
        <Document24Regular class="text-2xl text-gray-400 dark:text-[#6b6d75] size-4 mx-auto" />
        <p class="mt-2 text-gray-500 dark:text-[#8b8d95]">{{ originalError }}</p>
      </div>

      <!-- PDF：Chromium 内置 PDF Viewer（iframe 指向 raw 端点，sendFile 自带 Range） -->
      <iframe v-else-if="previewKind === 'pdf' && rawUrl" :src="rawUrl"
        class="w-full border-0 rounded-lg bg-gray-100 dark:bg-[#2a2c30] h-full"
        v-tooltip="file?.displayName ?? ''" />

      <!-- 位图：点击进全屏查看器（缩放/拖拽/旋转/键盘），与正文图片同一套交互 -->
      <div v-else-if="previewKind === 'image' && rawUrl"
        class="h-full overflow-auto text-center flex items-center justify-center">
        <img :src="rawUrl" class="kb-preview-image max-w-full max-h-full mx-auto rounded-lg object-contain"
          :alt="file?.displayName" v-tooltip="t('knowledge.preview.imageZoomHint')"
          @click="openImageViewer" @error="onImageError" />
      </div>

      <!-- 视频：raw 端点自带 Range/206，可直接拖进度条。
           注：知识库目前没有视频入库路径（上传白名单与后端解析都未支持视频），
           这条分支是为后端支持后准备的，届时前端无需改动。 -->
      <video v-else-if="previewKind === 'video' && rawUrl" :src="rawUrl"
        controls playsinline preload="metadata"
        class="w-full h-full object-contain p-2 bg-black/5 dark:bg-black/20 rounded-lg"
        v-tooltip="file?.displayName ?? ''" @error="onMediaError" />

      <!-- 音频：无画面，给文件图标 + 文件名 + 原生播放器 -->
      <div v-else-if="previewKind === 'audio' && rawUrl"
        class="h-full flex items-center justify-center">
        <div class="flex flex-col items-center gap-3 px-6 max-w-full">
          <img :src="audioIcon" class="w-12 h-12" alt="" />
          <span class="text-sm text-(--gd-color-text-gray) truncate max-w-full">{{ file?.displayName }}</span>
          <audio :src="rawUrl" controls class="w-[420px] max-w-full" @error="onMediaError" />
        </div>
      </div>

      <!-- Markdown 渲染态：iframe 铺满容器，滚动在 iframe 内部（滚动条贴容器右缘）。
           源码态**不在这里滚**：交给外层 `.original-scroll` 统一滚，见 source-flat。 -->
      <div
        v-else-if="previewKind === 'markdown'"
        class="original-scroll"
        :class="showSource ? '' : 'original-scroll--frame'"
      >
        <!-- 源码态：外层包一层负责横向内边距（ReadOnlyCodeView 的根元素就是 .ro-code-view，
             直接给它传 class 会与「后代」选择器不匹配，实测内边距不生效）。 -->
        <div v-if="showSource" class="source-flat">
          <ReadOnlyCodeView :content="originalText" :extension="file?.fileExtension" />
        </div>
        <iframe
          v-else-if="markdownSrcDoc"
          ref="mdFrameRef"
          :srcdoc="markdownSrcDoc"
          sandbox="allow-scripts"
          class="kb-md-frame"
          v-tooltip="file?.displayName ?? ''"
        />
      </div>

      <!-- 文本/代码原文：等宽 pre-wrap -->
      <div v-else-if="previewKind === 'text'" class="original-scroll">
        <div class="reading-column">
          <div class="original-text text-sm text-gray-800 dark:text-[#e8e9ed]">{{ originalText }}</div>
        </div>
      </div>

      <!-- docx/xlsx/其余：回退去重叠解析文本 -->
      <template v-else-if="previewKind === 'fallback'">
        <div
          class="mb-2 px-2 py-1.5 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded text-xs text-amber-700 dark:text-amber-400 flex items-center gap-1.5 flex-shrink-0">
          <span>⚠</span>
          <span>{{ t('knowledge.chunks.fallbackNotice') }}</span>
        </div>
        <div v-if="previewText && isMarkdownLikeText" class="original-scroll">
          <div class="reading-column">
            <MarkdownContent class="markdown-text" :content="previewText" />
          </div>
        </div>
        <div v-else-if="previewText" class="original-scroll">
          <div class="reading-column">
            <div class="original-text text-sm text-gray-800 dark:text-[#e8e9ed]">{{ previewText }}</div>
          </div>
        </div>
      </template>

      <!-- 未选中文件 -->
      <div v-else class="text-center py-8 text-sm text-gray-500 dark:text-[#8b8d95]">
        {{ t('knowledge.chunks.noFileSelected') }}
      </div>
    </div>

    <!-- ══ 分块 Tab ══ -->
    <div v-show="tab === 'chunks'" class="chunks-pane">
      <div class="chunks-scroll">
        <div v-if="chunkStrategyOutdated"
          class="mb-3 px-2 py-1.5 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded text-xs text-amber-700 dark:text-amber-400 flex items-center gap-1.5">
          <span>⚠</span>
          <span>{{ t('knowledge.file.outdatedChunkStrategy') }}</span>
        </div>
        <div v-if="chunksLoading" class="loading-container text-center py-8">
          <ArrowSync16Regular class="text-2xl text-gray-400 dark:text-[#6b6d75] size-4 animate-spin mx-auto" />
          <p class="mt-2 text-gray-500 dark:text-[#8b8d95]">{{ t('knowledge.chunks.loading') }}</p>
        </div>
        <div v-else-if="chunks.length === 0" class="no-chunks-container text-center py-8">
          <Document24Regular class="text-2xl text-gray-400 dark:text-[#6b6d75] size-4 mx-auto" />
          <p class="mt-2 text-gray-500 dark:text-[#8b8d95]">{{ t('knowledge.chunks.empty') }}</p>
        </div>
        <div v-else class="chunks-container">
          <div v-for="(chunk, index) in chunks" :key="chunk.id"
            class="chunk-item mb-4 p-4 bg-gray-50 dark:bg-[#2a2c30] rounded-lg border border-gray-200 dark:border-[#2e3035]">
            <div class="chunk-header flex justify-between items-center mb-2">
              <span class="chunk-index text-sm font-mono text-gray-500 dark:text-[#8b8d95]">
                #{{ (currentPage - 1) * pageSize + index + 1 }}
              </span>
              <div class="flex items-center gap-2">
                <span class="chunk-meta text-xs text-gray-400 dark:text-[#6b6d75]">
                  {{ t('knowledge.chunks.index') }}: {{ chunk.chunkIndex }}, {{ t('knowledge.chunks.tokenCount') }}: {{ chunk.tokenCount }}
                </span>
                <button type="button" class="copy-btn" v-tooltip="t('knowledge.chunks.copy')"
                  @click="copyChunk(chunk.content)">
                  <Copy20Regular class="size-3.5" />
                </button>
              </div>
            </div>
            <div class="chunk-content text-sm text-gray-800 dark:text-[#e8e9ed] whitespace-pre-wrap font-mono">
              {{ chunk.content }}
            </div>
          </div>
        </div>
      </div>

      <!-- 分页控件：固定在内容区底部，不随滚动 -->
      <div v-if="chunks.length > 0" class="flex justify-between items-center pt-2 flex-shrink-0">
        <div class="text-sm text-gray-500 dark:text-[#8b8d95]">
          {{ t('knowledge.chunks.pagination', { total: totalChunks, start: Math.min(totalChunks, (currentPage - 1) * pageSize + 1), end: Math.min(totalChunks, currentPage * pageSize) }) }}
        </div>
        <GdPagination v-model="currentPage" :page-size="pageSize" :total="totalChunks"
          hide-on-single-page @change="handlePageChange" />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { getErrorMessage } from '@/utils/errorMessage'
import { onBeforeUnmount, onMounted, ref, computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowSync16Regular, Document24Regular, Copy20Regular } from '@vicons/fluent'
import type { KBFile } from '@/stores/knowledgeBase'
import type { KBChunk } from '@/services/modules/knowledge-base.api'
import { toast } from '@/components/ui/toastService'
import { writeTextToClipboard } from '@/utils/clipboard'
import { openInExternalBrowser } from '@/utils/browserUtils'
import { apiService } from '@/services/ApiService'
import { useImageViewerStore } from '@/stores/imageViewer'
import { getFileIconByExt } from '@/composables/useFileIcon'
import { useTheme } from '@/composables/useTheme'
import { buildMarkdownSrcDoc, createMarkedInstance } from '@/composables/useMarkdown'
import GdPagination from '@/components/ui/GdPagination.vue'
import MarkdownContent from '@/components/ui/MarkdownContent.vue'
import ReadOnlyCodeView from '@/components/ui/ReadOnlyCodeView.vue'
import {
  isMarkdownFile,
  isUnplayableMedia,
  normalizeExt,
  resolveKbPreviewKind,
  type KbPreviewKind,
} from './preview-kind'


/**
 * 知识库文件预览主体（原文 / 分块）
 *
 * 刻意与外壳分离：本组件只管"按给定的视图取数 + 渲染 + 分块翻页"，
 * 视图状态（渲染/源码/分块）、文件信息与"何时取数"都由 KBPreviewPanel 决定。
 *
 * **完全受控**：既不自己管当前视图（由外壳给 `tab` / `renderMode`），
 * 也不自己监听文件变化（由外壳调 `open()`）。这样"切换视图"与"换文件"
 * 都只有一条加载路径，不会出现重复请求或状态错位。
 *
 * 高度由外壳决定（右栏 `flex-1`），本组件只负责填满 + 内部滚动。
 */
const props = defineProps<{
  /** 知识库 id（不再从全局 store 读，避免与"当前选中"耦合） */
  kbId: string
  file: KBFile | null
  /** 当前视图（外壳的分段开关决定） */
  tab: 'original' | 'chunks'
  /** Markdown 的呈现方式（外壳的「渲染 / 源码」开关决定；其它类型忽略） */
  renderMode?: 'rendered' | 'source'
}>()

const { t } = useI18n()
const imageViewer = useImageViewerStore()

// ── 状态 ──
// 原文预览（'none' 是 UI 态：还没选文件/还没加载，不进分流的类型里）
const previewKind = ref<KbPreviewKind | 'none'>('none')
const rawUrl = ref('')
const originalText = ref('')
const previewText = ref('')
const originalLoading = ref(false)
const originalError = ref('')

// 分块
const chunks = ref<KBChunk[]>([])
const chunksLoading = ref(false)
const totalChunks = ref(0)
const currentPage = ref(1)
const pageSize = ref(10)

const chunkStrategyOutdated = computed(() => props.file?.chunkStrategyOutdated === true)

/** 回退文本里 xlsx 由后端转成 Markdown 表格 → 走渲染；其余纯文本走 pre-wrap */
const isMarkdownLikeText = computed(() => {
  const ext = normalizeExt(props.file?.fileExtension)
  return ext === 'xlsx' || ext === 'xls'
})

/** Markdown 源码态（外壳控制；非 markdown 类型时不生效） */
const showSource = computed(
  () => props.renderMode === 'source' && isMarkdownFile(props.file),
)

/** 音频分支要显示文件图标；视频不需要 */
const audioIcon = computed(() =>
  props.file ? getFileIconByExt(normalizeExt(props.file.fileExtension)) : '',
)

// ── Markdown 渲染（沙箱 iframe） ──
const mdFrameRef = ref<HTMLIFrameElement | null>(null)
const { isDark } = useTheme()
let markdownInstance: ReturnType<typeof createMarkedInstance> | null = null

/**
 * 渲染出的 HTML。
 *
 * 不传 `escapeHtml` → 原始 HTML 直通（与工作区同口径），安全性由沙箱 iframe 承担。
 * 相对路径（图片/链接）**不在这里解析**：交给 srcdoc 的 `<base href>`，
 * 浏览器自己拼成 `…/files/raw/<md 所在目录>/<相对路径>`（同工作区做法）。
 */
const markdownHtml = computed(() => {
  if (previewKind.value !== 'markdown' || !originalText.value) return ''
  if (!markdownInstance) markdownInstance = createMarkedInstance()
  return markdownInstance.parse(originalText.value) as string
})

/**
 * iframe 的 `<base href>`：**md 所在目录**的原件地址。
 *
 * 浏览器用它解析相对图片/链接，因此不需要"路径 → 条目 id"的反查，
 * 也不需要列目录匹配文件名。根目录下的 md 得到的是库根地址。
 */
const markdownBaseUrl = computed(() => {
  if (!props.kbId || !props.file) return ''
  const relativePath = props.file.relativePath ?? props.file.displayName ?? ''
  const dir = relativePath.includes('/')
    ? relativePath.slice(0, relativePath.lastIndexOf('/'))
    : ''
  return apiService.getKBFileRawByPathUrl(props.kbId, dir)
})

/**
 * 注入 iframe 的滚动条样式 —— **逐条对齐对话区的 `.scroll-container`**
 * （components/ui/ScrollContainer.vue）：8px 槽、track 2px 边距、滑块 1px 透明边框 +
 * 4px 圆角、默认透明、悬停才显色。iframe 不注入就是 Chromium 默认滚动条，
 * 位置、宽度、显隐都会跟对话区对不上。
 */
const KB_FRAME_SCROLLBAR_CSS = `
::-webkit-scrollbar { width: 8px; height: 8px; }
::-webkit-scrollbar-track { background-color: transparent; margin: 2px; }
::-webkit-scrollbar-thumb {
  min-height: 80px;
  background-color: var(--gd-md-scrollbar-thumb, rgba(128,128,128,0.5));
  border-radius: 4px;
  background-clip: content-box;
  border: 1px solid transparent;
}
::-webkit-scrollbar-corner { background: transparent; }
`

/** 完整 srcdoc：内联了项目样式（含 --gd-* 令牌与 .markdown-text 阅读列），自带代码块按钮。
 *  baseUrl = md 所在目录的原件地址，相对图片/链接由浏览器按它解析（同工作区）。 */
const markdownSrcDoc = computed(() =>
  markdownHtml.value
    ? buildMarkdownSrcDoc(markdownHtml.value, markdownBaseUrl.value, isDark.value, KB_FRAME_SCROLLBAR_CSS)
    : '',
)

/**
 * iframe 内的链接点击：srcdoc 里的脚本会 preventDefault 并 postMessage 出来
 * （沙箱里不能直接导航）。
 *
 * - `http(s)` → 外部浏览器；
 * - 库内相对链接（解析后落在本库 `/files/raw/` 下）→ 也走外部浏览器（原件可能是 pdf/图片，
 *   iframe 内导航会把预览页顶掉）；
 * - `#锚点` 忽略（srcdoc 脚本已 preventDefault，与工作区一致）。
 */
function onWindowMessage(event: MessageEvent): void {
  // 多实例（右栏 + 弹窗）各自监听，必须确认消息来自自己的 iframe
  if (mdFrameRef.value?.contentWindow !== event.source) return
  const data = event.data as { type?: string; url?: unknown } | null
  if (!data || data.type !== 'md-preview-link' || typeof data.url !== 'string') return
  const url = data.url.trim()
  if (!url || url.startsWith('#')) return
  if (/^https?:\/\//i.test(url)) {
    openInExternalBrowser(url)
    return
  }
  // 相对链接：按 base 解析成绝对地址，落在本库原件路由上就给外部浏览器打开
  try {
    const absolute = new URL(url, markdownBaseUrl.value || window.location.href)
    if (/^https?:$/i.test(absolute.protocol) && absolute.href.includes('/files/raw/')) {
      openInExternalBrowser(absolute.href)
    }
  } catch {
    /* 解析不了就当普通文本链接，忽略 */
  }
}

onMounted(() => window.addEventListener('message', onWindowMessage))
onBeforeUnmount(() => window.removeEventListener('message', onWindowMessage))

// ── 预览类型分流：统一走 preview-kind（与工作区同一套扩展名表，md/Office 在那边特判） ──

function resetState(): void {
  chunks.value = []
  totalChunks.value = 0
  currentPage.value = 1
  previewKind.value = 'none'
  rawUrl.value = ''
  originalText.value = ''
  previewText.value = ''
  originalError.value = ''
}

/**
 * 取数：按**外壳给定的 tab** 加载，分块视图支持直达某个 chunkIndex
 * （检索命中时用，按 chunkIndex 换算页码）。
 *
 * 本组件不监听 `props.tab`：外壳在切换胶囊时自己调 `open()`。这样"切换"与
 * "换文件"走同一条路径，不会出现一次切换触发两次加载。
 */
/**
 * 取数（唯一入口）。分块视图支持直达某个 chunkIndex（检索命中时用，按 chunkIndex 换算页码）。
 *
 * ## 为什么 `tab` 要显式传入，而不是读 `props.tab`
 *
 * 外壳改视图后会立刻调本方法，但**子组件的 props 要到父级重新渲染时才更新**。
 * 读 `props.tab` 会拿到上一次的值：在「分块」下切文件 → 外壳已把视图重置为原文 →
 * 这里仍按 chunks 走 → 正文没加载、界面停在空态（"未选择文件或知识库"）。
 * 显式传入把"我要按哪个 Tab 取数"变成入参，时序问题按构造消失。
 */
async function open(
  chunkIndex?: number | null,
  tab: 'original' | 'chunks' = props.tab,
): Promise<void> {
  resetState()
  if (tab === 'chunks') {
    currentPage.value = chunkIndex !== null && chunkIndex !== undefined && chunkIndex >= 0
      ? Math.floor(chunkIndex / pageSize.value) + 1
      : 1
    await loadChunks()
  } else {
    await loadOriginal()
  }
}

// ── 原文预览加载 ──
async function loadOriginal() {
  const file = props.file
  if (!file || !props.kbId) return

  previewKind.value = resolveKbPreviewKind(file)
  rawUrl.value = ''
  originalText.value = ''
  previewText.value = ''
  originalError.value = ''

  const kind = previewKind.value

  originalLoading.value = true
  try {
    if (kind === 'unsupported') {
      // 确定浏览器解不了：不发请求，直接给明确文案（区分"媒体容器不支持"与"格式不支持"）
      originalError.value = isUnplayableMedia(file)
        ? t('knowledge.preview.videoNotPlayable')
        : t('knowledge.preview.unsupportedPreview')
      return
    }

    if (kind === 'pdf' || kind === 'image' || kind === 'video' || kind === 'audio') {
      // 资源类直出 raw 端点（sendFile 自带 Range/206，音视频可拖进度条）
      rawUrl.value = apiService.getKBFileRawUrl(props.kbId, file.id)
      // 加载失败由 iframe/img/video 的 error 事件兜底；不主动探测状态码
    } else if (kind === 'markdown' || kind === 'text') {
      // 原文文本：fetch raw 端点（同源请求自动携带会话 Cookie）
      const url = apiService.getKBFileRawUrl(props.kbId, file.id)
      const resp = await fetch(url, { credentials: 'same-origin' })
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
      originalText.value = await resp.text()
    } else {
      // fallback：去重叠解析全文（docx/xlsx/无后缀等后端能解析出正文的格式）
      const data = await apiService.getKBFilePreviewText(props.kbId, file.id)
      previewText.value = data.text
      if (!data.text) originalError.value = t('knowledge.chunks.originalEmpty')
    }
  } catch (error) {
    console.error('加载原文预览失败:', error)
    originalError.value = getErrorMessage(error) || t('knowledge.chunks.originalLoadFailed')
  } finally {
    originalLoading.value = false
  }
}

function onImageError() {
  originalError.value = t('knowledge.chunks.imageLoadFailed')
  rawUrl.value = ''
}

/** 音视频解不了该容器/编码（或后端拒绝）时的统一兜底 */
function onMediaError() {
  originalError.value = t('knowledge.preview.mediaPlaybackFailed')
  rawUrl.value = ''
}

/** 点击图片 → 复用全局全屏查看器（缩放/拖拽/旋转/键盘都在那边） */
function openImageViewer() {
  if (!rawUrl.value) return
  imageViewer.open([rawUrl.value], 0)
}

// ── 分块加载 ──
async function loadChunks() {
  const file = props.file
  if (!file || !props.kbId) {
    toast.error(t('knowledge.chunks.noFileSelected'))
    return
  }

  // 已完成或处理失败的文件均可查看分块内容
  if (file.processingStatus !== 'completed' && file.processingStatus !== 'failed') {
    toast.warning(t('knowledge.chunks.fileNotReady'))
    return
  }

  chunksLoading.value = true
  try {
    const skip = (currentPage.value - 1) * pageSize.value
    const data = await apiService.getKBFileChunks(props.kbId, file.id, skip, pageSize.value)
    chunks.value = data
    totalChunks.value = file.totalChunks || 0
  } catch (error) {
    console.error('获取文件分块失败:', error)
    toast.error(getErrorMessage(error) || t('knowledge.chunks.loadFailed'))
    chunks.value = []
    totalChunks.value = 0
  } finally {
    chunksLoading.value = false
  }
}

async function handlePageChange(page: number) {
  currentPage.value = page
  await loadChunks()
}

async function copyChunk(content: string) {
  const ok = await writeTextToClipboard(content)
  if (ok) toast.success(t('knowledge.chunks.copySuccess'))
  else toast.error(t('knowledge.chunks.copyFailed'))
}

defineExpose({ open, reload: () => open() })
</script>

<style scoped>
/* 外壳给高度，本组件填满并自管滚动（弹窗与右栏都能用） */
.kb-preview-body {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

.original-pane {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.chunks-pane {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.chunks-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}

/* 原文滚动容器：文本 / Markdown / 回退文本共用。
   滚动条样式照抄对话区 `.scroll-container`（8px 槽 + track 2px + 透明滑块），
   横向 padding 为 0 → 滚动条贴容器右缘。 */
.original-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 8px 0;
}

.original-scroll::-webkit-scrollbar {
  width: 8px;
  height: 8px;
}

.original-scroll::-webkit-scrollbar-track {
  background-color: transparent;
  margin: 2px;
}

.original-scroll::-webkit-scrollbar-thumb {
  min-height: 80px;
  background-color: var(--gd-md-scrollbar-thumb, rgba(128, 128, 128, 0.5));
  border-radius: 4px;
  background-clip: content-box;
  border: 1px solid transparent;
}

/* Markdown·渲染态专用：外层不滚（滚动在 iframe 内部），iframe 铺满。 */
.original-scroll--frame {
  padding: 0;
  overflow: hidden;
}

/* Markdown·源码态：`.ro-code` 自带 overflow:auto，会形成第二层滚动条
   （表现为一条与外层错位的半截滚动条 + 底部空白）。这里把它压平，
   只保留外层 `.original-scroll` 一层滚动，位置与渲染态一致。
   横向内边距加在**内容层**（不加载滚动容器上）：文字不贴死面板左缘，
   而滚动条仍在容器最右缘——渲染态的 iframe 内部 body 也是 16px。 */
.source-flat {
  /* 上下 8 + 滚动容器的 8 = 16，与渲染态 iframe 内 body 的 16px 一致；
     左右 16 让文字不贴死面板左缘。 */
  padding: 8px 16px;
}

.source-flat :deep(.ro-code-view) {
  height: auto;
  min-height: 0;
}

.source-flat :deep(.ro-code) {
  flex: none;
  overflow: visible;
}

/* Markdown 渲染态：iframe 自己滚（srcdoc 里 body 是 100% + overflow-y:auto），
   阅读列由 srcdoc 内的 `.markdown-text { max-width: var(--gd-chat-column-width) }` 负责。 */
.kb-md-frame {
  display: block;
  width: 100%;
  height: 100%;
  border: 0;
  background: transparent;
}

/* 阅读列：正文限宽并居中。
   不限制的话，右栏拉宽（或大窗预览）时正文会铺满整屏——一行七八十个汉字，
   眼睛无法在行间定位。宽度直接复用工作区/聊天正文同一个令牌（--gd-chat-column-width），
   面板本身比它窄时 `max-width` 不生效，等于没有副作用。
   横向内边距放这里（而不是滚动容器上）：内容不贴边，滚动条仍贴容器右缘。 */
.reading-column {
  max-width: var(--gd-chat-column-width, 744px);
  margin: 0 auto;
  padding-inline: 16px;
}

/* 原文纯文本：不套边框/底色（盒子已去掉），只保留等宽字体与内边距 */
.original-text {
  font-family: 'Monaco', 'Consolas', 'Courier New', monospace;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}

/* 可点击放大的图片：给出可点击的视觉暗示 */
.kb-preview-image {
  cursor: zoom-in;
}

.chunk-item {
  border: 1px solid var(--gd-color-border);
  border-radius: 8px;
  transition: all 0.2s ease;
}

.chunk-item:hover {
  border-color: var(--gd-color-primary);
  box-shadow: 0 2px 8px var(--gd-dialog-shadow, 0 0 10px rgba(0, 0, 0, 0.1));
}

.chunk-header {
  border-bottom: 1px solid var(--gd-color-border);
  padding-bottom: 0.5rem;
}

.chunk-content {
  font-family: 'Monaco', 'Consolas', 'Courier New', monospace;
  line-height: 1.6;
  padding: 0.75rem;
  background-color: var(--gd-color-surface);
  border-radius: 4px;
  white-space: pre-wrap;
  word-break: break-word;
}

.copy-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: none;
  background: transparent;
  cursor: pointer;
  color: var(--gd-color-text-gray, #999);
  border-radius: 5px;
  transition: background 0.15s, color 0.15s;
  flex-shrink: 0;
  padding: 0;
}

.copy-btn:hover {
  background: var(--gd-color-surface-hover, rgba(0, 0, 0, 0.06));
  color: var(--gd-color-text);
}

.chunk-index {
  font-weight: bold;
  color: var(--gd-color-text-gray);
}

.chunk-meta {
  color: var(--gd-color-text-disabled);
}

.loading-container {
  min-height: 200px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-direction: column;
}

.no-chunks-container {
  min-height: 200px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-direction: column;
}
</style>
