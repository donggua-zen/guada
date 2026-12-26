<template>
    <div class="flex flex-col h-full min-h-0 flex-1 bg-(--gd-color-bg)">
        <!-- 标题栏 -->
        <div
            class="shrink-0 flex items-center justify-between px-4 py-2 border-b border-gray-100 dark:border-[#2e3035]">
            <div class="flex items-center gap-2 min-w-0">
                <!-- 预览/源码切换只用于 Markdown 和 SVG；HTML 文件标签始终是源码编辑器。 -->
                <div v-if="canTogglePreview"
                    class="flex items-center gap-0.5 bg-gray-100/80 dark:bg-[#242529] rounded-md p-0.5 shrink-0">
                    <button class="preview-mode-btn" :class="{ 'is-active': renderMode === 'rendered' }" v-tooltip="t('chat.workspace.preview')"
                        @click="renderMode = 'rendered'">
                        <span class="w-4 h-4"><Eye20Regular v-if="renderMode !== 'rendered'" />
                            <Eye20Filled v-else /></span>
                    </button>
                    <button class="preview-mode-btn" :class="{ 'is-active': renderMode === 'source' }" v-tooltip="t('chat.workspace.source')"
                        @click="renderMode = 'source'">
                        <span class="w-4 h-4"><Code20Regular v-if="renderMode !== 'source'" />
                            <Code20Filled v-else /></span>
                    </button>
                </div>

                <span class="font-medium text-gray-600 dark:text-[#8b8d95] truncate ml-2">
                    {{ tab.name }}
                </span>
                <!-- 保存状态 -->
                <span v-if="saveStatus === 'saving'" class="text-xs text-gray-400 ml-1">{{ t('chat.workspace.saving') }}</span>
                <span v-else-if="saveStatus === 'unsaved'" class="text-xs text-amber-500 ml-1">{{ t('chat.workspace.unsaved') }}</span>
                <!-- 外部冲突提示 -->
                <span v-if="externalConflict" class="text-xs text-red-500 ml-2">{{ t('chat.workspace.fileModifiedExternal') }}</span>
            </div>

            <!-- 右侧操作区（右对齐，与 GitChangesPanel 头部同款按钮） -->
            <div class="flex items-center gap-1 shrink-0">
                <button v-if="isHtmlFile && !props.tab.outsideWorkspace" type="button" class="preview-tool-btn"
                    v-tooltip="t('chat.workspace.openHtmlInBrowser')" :aria-label="t('chat.workspace.openHtmlInBrowser')"
                    :disabled="!canOpenHtml" @click="handleOpenHtml">
                    <Globe16Regular class="w-4 h-4" />
                </button>
                <!-- 手动刷新预览按钮 -->
                <button class="preview-tool-btn" v-tooltip="t('chat.workspace.refreshPreview')" @click="handleManualRefresh">
                    
                        <ArrowClockwise20Regular class="w-4 h-4"  />
                    
                </button>
                <!-- 目录树显隐开关（每个文件标签独立记忆，样式与 Git 审阅面板一致） -->
                <!-- eslint-disable vue/no-mutating-props -- tab 对象即标签缓存实体，属性写入是本面板与缓存同步的既定模式 -->
                <button v-tooltip:bottom="treeVisible ? t('chat.workspace.collapseTree') : t('chat.workspace.expandTree')" class="preview-tool-btn" :class="{ 'preview-tool-btn--active': treeVisible }"
                        @click="props.tab.treeVisible = !treeVisible">
                        
                            <TextboxAlignTopRotate9020Regular class="w-5 h-5"  />
                        
                    </button>
                <!-- eslint-enable vue/no-mutating-props -->
            </div>
        </div>

        <!-- 左：文件内容区（弹性） | 右：目录树 pane2（仅激活面板 + 全局开关开启时渲染） -->
        <div class="flex-1 flex overflow-hidden w-full min-h-0 p-1" @contextmenu.prevent="handleContextMenu($event)">
            <div class="flex-1 min-w-0 flex flex-col overflow-hidden">
            <!-- 空态标签（path 为空）：新建标签页提示 -->
            <div v-if="!selectedFile && props.tab.type === 'file'" class="flex items-center justify-center h-full w-full">
                <div class="text-center">
                    <p class="text-gray-400 dark:text-gray-500 text-sm">{{ t('chat.workspace.newTabHint') }}</p>
                </div>
            </div>

            <div v-else-if="previewLoading" class="flex items-center justify-center h-full w-full">
                
                    <ArrowSync16Regular class="w-5 h-5 animate-spin" />
                
            </div>

            <!-- 图片预览（blob：token 走请求头，不进 URL） -->
            <img v-else-if="previewType === 'image' && currentAssetUrl && !previewError" :src="currentAssetUrl" @error="onImageError"
                class="image-preview w-full h-full object-contain p-2" :alt="t('chat.workspace.imageAlt')" />

            <!-- 视频预览（raw-file 走 Range/206，可拖进度条） -->
            <video v-else-if="previewType === 'video' && assetPreviewUrl && !previewError" ref="mediaElRef"
                :src="assetPreviewUrl" controls playsinline preload="metadata"
                class="w-full h-full object-contain p-2" @error="onMediaError" />

            <!-- 音频预览（无画面：文件图标 + 原生播放器） -->
            <div v-else-if="previewType === 'audio' && assetPreviewUrl && !previewError"
                class="w-full h-full flex items-center justify-center">
                <div class="flex flex-col items-center gap-3 px-6 max-w-full">
                    <img :src="getFileIcon(props.tab.name!)" class="w-12 h-12" alt="" />
                    <span class="text-sm text-gray-600 dark:text-[#8b8d95] truncate max-w-full">{{ props.tab.name }}</span>
                    <audio ref="mediaElRef" :src="assetPreviewUrl" controls class="w-[420px] max-w-full"
                        @error="onMediaError" />
                </div>
            </div>

            <!-- PDF 预览（浏览器内置阅读器） -->
            <iframe v-else-if="previewType === 'pdf' && assetPreviewUrl && !previewError" :src="assetPreviewUrl"
                class="w-full border-0" style="height: 100%;" />

            <!-- 工作区外的本地文件（file:// 绝对路径）：不做内容预览，只给「用系统程序打开」。
                 图片/音视频/pdf 由上面的直出分支接管；直出失败（previewError）时让位给
                 下方统一错误态，才能给出「在资源管理器中打开」的修复入口 -->
            <div v-else-if="props.tab.outsideWorkspace && !previewError"
                class="w-full h-full flex items-center justify-center">
                <div class="text-center px-4">
                    <p class="text-gray-400 dark:text-gray-500 text-sm">{{ t('chat.workspace.outsideWorkspace') }}</p>
                    <p class="text-gray-400 dark:text-gray-500 text-xs mt-1 break-all">{{ props.tab.path }}</p>
                    <GdButton v-if="isElectron" @click="handleOpenWithSystemApp" size="small" class="mt-3">
                        {{ t('chat.workspace.openWithSystemApp') }}
                    </GdButton>
                </div>
            </div>

            <!-- 不支持的文件 -->
            <div v-else-if="previewType === 'unsupported' && !previewError"
                class="w-full h-full flex items-center justify-center">
                <div class="text-center">
                    <p class="text-gray-400 dark:text-gray-500 text-sm">
                        {{ binaryNotPreviewable
                            ? t('chat.workspace.binaryNotPreview')
                            : isUnplayableMediaFile(currentExtension)
                                ? t('chat.workspace.mediaNotPlayable')
                                : t('chat.workspace.unsupportedPreview') }}
                    </p>
                    <GdButton v-if="isElectron" @click="handleOpenInFileManager" size="small" class="mt-3">
                        {{ t(isMac ? 'chat.workspace.openInFinder' : 'chat.workspace.openInExplorer') }}
                    </GdButton>
                </div>
            </div>

            <!-- 错误 / 文本内容 -->
            <template v-else>
                <!-- 文件不存在 -->
                <div v-if="fileNotFound" class="w-full h-full flex items-center justify-center p-4">
                    <div class="text-center">
                        <p class="text-gray-400 dark:text-gray-500 text-sm">{{ t('chat.workspace.fileNotFound') }}</p>
                        <GdButton @click="emit('close')" size="small" class="mt-3">
                            {{ t('chat.workspace.closeTab') }}
                        </GdButton>
                    </div>
                </div>
                <!-- 其他错误 -->
                <div v-else-if="previewError" class="w-full h-full flex items-center justify-center p-4">
                    <div class="text-center">
                        <p class="text-gray-400 dark:text-gray-500 text-sm">{{ previewError }}</p>
                        <GdButton v-if="isElectron" @click="handleOpenInFileManager" size="small" class="mt-3">
                            {{ t(isMac ? 'chat.workspace.openInFinder' : 'chat.workspace.openInExplorer') }}
                        </GdButton>
                    </div>
                </div>
                <template v-else-if="previewType === 'text'">
                    <!-- SVG 渲染模式：<img> 加载（SVG 作为图片不执行脚本），切换按钮与 Markdown 同一套。
                         必须带 assetPreviewUrl 守卫：否则会先以 src="" 挂载，空 src 会触发一次 error 事件把预览打回错误态 -->
                    <img v-if="isSvgFile && renderMode === 'rendered' && currentAssetUrl && !previewError"
                        :src="currentAssetUrl" @error="onImageError"
                        class="image-preview w-full h-full object-contain p-2" :alt="t('chat.workspace.imageAlt')" />

                    <!-- Markdown 渲染模式（iframe srcdoc + <base> 让浏览器原生解析相对路径） -->
                    <iframe v-else-if="isMarkdownFile && renderMode === 'rendered'" :srcdoc="markdownDocument?.srcdoc ?? ''"
                        ref="markdownIframeRef" @load="onMarkdownIframeLoad"
                        class="w-full border-0" style="height: 100%;background-color: transparent !important;
    color-scheme: light; /* 强制使用浅色模式以确保透明生效 */" allowtransparency="true" sandbox="allow-scripts" />

                    <!-- Markdown/SVG 的源码和所有普通文本（包括 HTML）统一使用 CodeMirror。 -->
                    <template v-else>
                        <!-- 外部冲突横幅 -->
                        <div v-if="externalConflict" class="conflict-banner">
                            <span class="conflict-banner-text">{{ t('chat.workspace.externalConflictHint') }}</span>
                            <button class="conflict-banner-btn" @click="handleConflictReload">{{ t('chat.workspace.externalConflictReload') }}</button>
                            <button class="conflict-banner-btn primary" @click="handleConflictSave">{{ t('chat.workspace.externalConflictSave') }}</button>
                        </div>
                        <CodeMirrorEditor v-if="selectedFile" ref="editorRef" :model-value="editContent"
                            :extension="selectedFile.extension" @update:model-value="handleEditorChange" @save="handleSaveFile" />
                    </template>
                </template>
            </template>
            </div>

            <!-- 右侧目录树：仅在激活面板渲染（v-if 于 panel-hidden 之外，非激活面板不持有树 DOM） -->
            <WorkspaceTreePanel v-if="props.isActive && treeVisible"
                :session-id="props.sessionId" @insert-to-input="emit('insert-to-input', $event)" />
        </div>

        <!-- 右键上下文菜单 -->
        <HtmlLinkMenu v-if="htmlMenu" :target="htmlMenu" @close="htmlMenu = null" />
        <ContextMenu :visible="contextMenuVisible" :x="contextMenuX" :y="contextMenuY"
            :items="contextMenuItems" @close="contextMenuVisible = false" />
    </div>
</template>

<script setup lang="ts">
import { getApiErrorStatus, getErrorMessage } from '@/utils/errorMessage'
import { decidePreviewRefresh } from '@/utils/previewRefresh'
import { recordMarkdownScroll, consumeMarkdownScrollRestore } from '@/composables/useMarkdownScrollState'
import { ref, shallowRef, computed, watch, onMounted, onBeforeUnmount } from 'vue'
import { notifyHtmlSaved, openHtmlInBrowser, resolveHtmlLink } from '@/utils/htmlBrowser'
import HtmlLinkMenu, { type HtmlLinkTarget } from '@/components/ui/HtmlLinkMenu.vue'
import { openModal } from '@/components/ui/modalService'

import GdButton from '@/components/ui/GdButton.vue';
import { toast } from '@/components/ui/toastService';

import { useI18n } from 'vue-i18n'
import { apiService } from '@/services/ApiService'
import { Eye20Filled, Eye20Regular, Code20Filled, Code20Regular, ArrowClockwise20Regular, TextboxAlignTopRotate9020Regular, DocumentCopy16Regular, Add16Regular, Copy16Regular, ArrowSync16Regular, Globe16Regular } from '@vicons/fluent'
import { useStorage } from '@vueuse/core'
import { Finder, WindowsExplorer } from '@/components/icons'
import { writeTextToClipboard } from '@/utils/clipboard'
import { toResourceUrl } from '@/utils/url'
import { resolveMarkdownImageTarget } from '@/utils/markdownImages'
import { loadImageObjectUrl } from '@/utils/markdownImageLoader'
import { isAbsoluteLocalPath, toSessionAttachmentStoragePath, toWorkspaceRelative } from '@/utils/localPath'
import { usePreviewMarkdown, buildMarkdownSrcDoc } from '@/composables/useMarkdown'
import { useTheme } from '@/composables/useTheme'
import { getPreviewKind, isUnplayableMediaFile, type FilePreviewKind } from '@/composables/useHighlight'
import { getFileIcon } from '@/composables/useFileIcon'
import CodeMirrorEditor from './CodeMirrorEditor.vue'
import ContextMenu, { type ContextMenuItem } from '@/components/ui/ContextMenu.vue'
import WorkspaceTreePanel from './WorkspaceTreePanel.vue'
import { useWorkspaceTreeStore } from '@/stores/workspaceTree'
import { useTabStore } from '@/stores/tab'
import type { UnifiedTab } from '@/composables/usePreviewTabCache'

interface SelectedFile {
    name: string
    path: string
    extension: string
    size: number
    content: string
    mimeType: string
}

export interface SnipData {
    path: string
    fileName: string
    startLine?: number
    endLine?: number
    content: string  // base64-encoded (truncated head + notice for large selections)
    label: string
}

const props = defineProps<{
    sessionId: string
    tab: UnifiedTab
    isActive: boolean
    contentVersion: number
    workspacePath: string | null
}>()

const emit = defineEmits<{
    close: []
    'insert-to-input': [path: string]
    'insert-snip': [data: SnipData]
}>()

const isElectron = typeof window !== 'undefined' && window.electronAPI !== undefined
// macOS 的「文件管理器」是访达（Finder），文案需与 Windows 区分
const isMac = isElectron && window.electronAPI?.platform === 'darwin'
const { t } = useI18n()

/**
 * 目录树显隐：每文件标签独立记忆（tab.treeVisible，随标签缓存持久化）。
 * - 用户手动设置过 → 始终用该值（之后打开文件也不覆盖用户选择）；
 * - 从未设置（undefined）→ 按标签状态推导：空白标签展开（便于从树里选文件），
 *   已打开文件的标签自动收起（给预览让出宽度）。
 * 推导式（不写回状态）：点了文件后 path 变为非空即自动收起，刷新后同一规则重算，无需事件监听。
 */
const treeVisible = computed(() => props.tab.treeVisible ?? !props.tab.path)

// ── 预览状态 ──

const selectedFile = ref<SelectedFile | null>(null)
const editContent = ref('') // CodeMirror 编辑内容（source 模式）
/** 编辑器实例：右键"加入会话"要从 CodeMirror 状态取选区（原生 Selection 取不到编辑器选区） */
const editorRef = ref<{ getSelectionInfo: () => { text: string; startLine: number; endLine: number } | null } | null>(null)
const saveStatus = ref<'saved' | 'saving' | 'unsaved'>('saved')
const externalConflict = ref(false) // 外部修改冲突（用户有未保存编辑时外部文件变化）

const fileContent = ref('')
const previewLoading = ref(false)
const previewError = ref('')
const fileNotFound = ref(false)
const previewType = ref<FilePreviewKind | null>(null)
/** 兜底文案分流：后缀探测判定为二进制（区别于"已知不支持的后缀"） */
const binaryNotPreviewable = ref(false)
/** 图片/音视频/pdf/svg 渲染态共用的直出 URL（raw-file 或 Electron 本地 file://） */
const assetPreviewUrl = ref('')
/**
 * 图片专用的 blob URL。
 *
 * 图片走「取字节 → blob」而不是把地址交给 <img>：请求由 axios 发出，
 * 浏览器自动携带 HttpOnly 会话 Cookie（iframe/img 直连也一样能带 Cookie，
 * 但 blob 便于复用正文图片的缓存与失败校验）。
 *
 * 音视频/PDF 用 raw-file 直出：它们依赖 Range/206 边下边播，
 * blob 必须把整个文件读进内存，大文件会直接卡死页面。
 */
const imageBlobUrl = ref('')
/** Markdown 渲染时 <base> 指向的目录地址（含预览票据） */
const markdownBaseUrl = ref('')
const fileContentHash = ref('')
/** SSE 静默刷新时不显示加载占位，但不能同时用尚未校验的旧版本保存并打开。 */
const refreshingText = ref(false)
/** 手动刷新计数：并入直出 URL 的版本参数，使元素真正重新请求（缓存击穿） */
const localRefreshCount = ref(0)
/** <video>/<audio> 元素引用（切走标签时暂停，避免隐藏面板继续出声） */
const mediaElRef = ref<HTMLMediaElement | null>(null)

function handleEditorChange(content: string): void {
    editContent.value = content
    if (!isHtmlFile.value) return
    const dirty = content !== fileContent.value
    // 首次编辑就固定临时标签，避免另一条聊天文件链接复用它而丢掉草稿。
    if (dirty && props.tab.isPreview) useTabStore().pinTab(props.tab.key)
    if (saveStatus.value !== 'saving') saveStatus.value = dirty ? 'unsaved' : 'saved'
}

// 缓存的工作目录绝对路径（用于 Electron file:// URL 拼接）
const cachedWorkspacePath = ref<string | null>(props.workspacePath)
const treeStore = useWorkspaceTreeStore()

watch(() => props.workspacePath, (val) => {
    if (val) cachedWorkspacePath.value = val
})

// 预览/源码模式：全局查看偏好（localStorage 持久化），只对 Markdown 和 SVG 生效。
// 必须双向同步：面板实例随文件标签常驻，若只写回不监听，各标签会冻结在挂载那一刻的模式，
// 表现为"同一类文件在不同标签里行为不一致"。
const globalDefaultMode = useStorage<'rendered' | 'source'>('filePreviewMode', 'rendered')
const renderMode = ref<'rendered' | 'source'>(globalDefaultMode.value)
watch(renderMode, (mode) => { globalDefaultMode.value = mode })
watch(globalDefaultMode, (mode) => { renderMode.value = mode })

// Markdown iframe ref
const markdownIframeRef = ref<HTMLIFrameElement | null>(null)

// 懒加载标记
const hasLoaded = ref(false)
const isStale = ref(false)

// ── 右键上下文菜单 ──

const contextMenuVisible = ref(false)
const contextMenuX = ref(0)
const contextMenuY = ref(0)
const contextMenuItems = shallowRef<ContextMenuItem[]>([])
const htmlMenu = shallowRef<HtmlLinkTarget | null>(null)

// Markdown iframe 选区文本（由 iframe postMessage 同步）
const iframeSelection = ref('')

// ── 依赖初始化 ──

const { parseMarkdown } = usePreviewMarkdown()

// ── 计算属性 ──

const isHtmlFile = computed(() => {
    if (!selectedFile.value) return false
    const ext = (selectedFile.value.extension || '').toLowerCase()
    return ext === '.html' || ext === '.htm'
})

const isMarkdownFile = computed(() => {
    if (!selectedFile.value) return false
    const ext = (selectedFile.value.extension || '').toLowerCase()
    return ext === '.md' || ext === '.markdown'
})

const isSvgFile = computed(() => {
    if (!selectedFile.value) return false
    return (selectedFile.value.extension || '').toLowerCase() === '.svg'
})

const canTogglePreview = computed(() => isMarkdownFile.value || isSvgFile.value)
const canOpenHtml = computed(() => isHtmlFile.value && props.isActive && !!props.sessionId
    && !props.tab.outsideWorkspace && !!props.tab.path && selectedFile.value?.path === props.tab.path
    && previewType.value === 'text' && !previewLoading.value && !refreshingText.value
    && !previewError.value && !fileNotFound.value && !isStale.value
    && !externalConflict.value && saveStatus.value !== 'saving')

/** 当前生效的后缀：探测回填后以 selectedFile 为准，未加载时退回标签值 */
const currentExtension = computed(() => selectedFile.value?.extension || props.tab.extension || '')

/**
 * 直出资源型预览（不走文本接口）：图片/音视频/pdf，以及 SVG 的渲染态。
 * 这些类型内容变更时只能重建 URL（raw-file 直出），不能调文本接口刷新。
 */
const isAssetPreview = computed(() => previewType.value !== 'text'
    || (isSvgFile.value && renderMode.value === 'rendered'))

const markdownHtml = computed(() => {
    if (!selectedFile.value || !fileContent.value) return ''
    return parseMarkdown(fileContent.value)
})

const { isDark: isDarkMode } = useTheme()

const markdownDocument = computed(() => {
    // 不透明源 iframe 的相对资源通过带票据的 <base> 加载；链接操作只取原始属性。
    if (!markdownHtml.value || !props.sessionId || !markdownBaseUrl.value) return null

    // iframe 导航前后 WindowProxy 可相同。给每份 srcdoc 单独的脚本许可和消息标记，
    // 只信任该文档内置脚本从真实手势发出的消息，不信任 Markdown 自带的脚本。
    const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('')
    const srcdoc = buildMarkdownSrcDoc(markdownHtml.value, markdownBaseUrl.value, isDarkMode.value, '', nonce)
    return { nonce, srcdoc }
})

// ── 工具方法 ──

function hashString(str: string): string {
    let hash = 0
    for (let i = 0; i < str.length; i++) {
        const char = str.charCodeAt(i)
        hash = ((hash << 5) - hash) + char
        hash = hash & hash
    }
    return hash.toString(16)
}

// ── 直出资源 URL（图片 / 音视频 / pdf / SVG 渲染态共用） ──

/** 确保已缓存工作目录绝对路径（绝对路径 → 工作区相对路径需要）
 *  兜底走 store 的会话级缓存：正常路径由父层 :workspace-path 传入，本函数只在为空时触发 */
async function ensureWorkspacePath(): Promise<string | null> {
    if (cachedWorkspacePath.value) return cachedWorkspacePath.value
    const path = await treeStore.ensureWorkspacePath(props.sessionId!)
    if (path) cachedWorkspacePath.value = path
    return cachedWorkspacePath.value
}

/**
 * 直出资源 URL：绝对路径按「工作区相对路径 / 会话附件」解析；相对路径走
 * 工作区 raw-file 端点。端点侧用 sendFile 提供 Range/206，故音视频可拖进度条、
 * 大文件按块加载；请求自动携带会话 Cookie，URL 里没有凭据。
 * `_v=` 版本参数用于外部变更/手动刷新后真正重新请求（URL 不变则元素不会重新加载）。
 */
function withVersion(url: string): string {
    const separator = url.includes('?') ? '&' : '?'
    return `${url}${separator}_v=${props.contentVersion}.${localRefreshCount.value}`
}

/**
 * 图片预览：取字节 → blob URL。
 *
 * 路径判定与非图片资源一致（绝对路径→工作区相对 / 会话附件；相对路径→工作区），
 * 只是产出换成 loader target，由 axios 携带会话 Cookie 取字节。
 */
async function resolveImageBlobUrl(filePath: string): Promise<string | null> {
    const plan = resolveMarkdownImageTarget(
        await toImageTargetPath(filePath),
        props.sessionId,
    )
    if (plan.target.kind !== 'blob') return null

    // 生命周期绑会话（与正文图片一致）：这里只取 URL，不持有/释放引用。
    // 切到别的会话时由 ChatPanel 统一回收。
    try {
        return await loadImageObjectUrl(plan.target)
    } catch (error) {
        console.warn('[FilePreviewPanel] 图片取字节失败', {
            path: filePath,
            error: error instanceof Error ? error.message : String(error),
        })
        return null
    }
}

/**
 * 把预览入参还原成 resolveMarkdownImageTarget 能识别的形态。
 *
 * 绝对路径优先还原成「会话附件引用」或「工作区相对路径」——直接喂绝对路径会让
 * 解析器走 workspace/raw-file 分支并在后端被路径牢笼拒绝。
 */
async function toImageTargetPath(filePath: string): Promise<string> {
    if (!isAbsoluteLocalPath(filePath)) return filePath

    // 会话数据目录下的图片：sessions/<id>/images|previews/...
    const storagePath = toSessionAttachmentStoragePath(filePath, props.sessionId)
    if (storagePath) return storagePath

    // 工作区内：还原成相对工作区的路径
    const wsPath = await ensureWorkspacePath()
    const relative = wsPath ? toWorkspaceRelative(filePath, wsPath) : null
    return relative ?? filePath
}

/** 清掉当前展示的图片地址（blob 由会话级缓存回收，这里只解绑元素） */
function releaseHeldImage() {
    imageBlobUrl.value = ''
}

/**
 * 当前应渲染的资源地址：图片取 blob，其余取直出 URL。
 * 模板统一用它，避免「图片忘了走 blob」这类分叉。
 */
const currentAssetUrl = computed(() => imageBlobUrl.value || assetPreviewUrl.value)

/**
 * 按类型取地址并落位。
 * - image → resolveImageBlobUrl（token 走请求头）
 * - 其它  → resolveAssetUrl（保留 Range/206 边下边播）
 */
async function applyAssetUrl(filePath: string, kind: FilePreviewKind | null): Promise<void> {
    releaseHeldImage()
    assetPreviewUrl.value = ''
    if (!kind) return

    if (kind === 'image') {
        imageBlobUrl.value = (await resolveImageBlobUrl(filePath)) ?? ''
        return
    }
    assetPreviewUrl.value = (await resolveAssetUrl(filePath)) ?? ''
}

/**
 * 直出资源 URL（音视频 / PDF / SVG 使用）。
 *
 * 请求自动携带会话 Cookie；这条链路不再向 URL 里拼任何凭据。
 * 音视频/PDF 保留 raw-file 直出，是因为它们依赖 Range/206 边下边播。
 */
async function resolveAssetUrl(filePath: string): Promise<string | null> {
    if (isAbsoluteLocalPath(filePath)) {
        // 绝对路径的前提是「已经拼好的本机路径」，再交给工作区接口只会拼出
        // `工作区/C:/...` 并被路径牢笼 403；先还原成相对路径。
        const wsPath = await ensureWorkspacePath()
        const workspaceRelative = wsPath ? toWorkspaceRelative(filePath, wsPath) : null
        if (workspaceRelative) {
            return withVersion(apiService.getWorkspaceRawFileUrl(props.sessionId, workspaceRelative))
        }
        // 会话附件（sessions/<id>/images|previews/...）走鉴权取图端点；
        // 其余本机路径在 Web 下浏览器无权访问，返回 null 落回提示。
        const storagePath = toSessionAttachmentStoragePath(filePath, props.sessionId)
        return storagePath ? withVersion(toResourceUrl(storagePath)) : null
    }
    return withVersion(apiService.getWorkspaceRawFileUrl(props.sessionId, filePath))
}

// ── 文件加载 ──

/** 加载代际：会话/路径变化后丢弃迟到的响应，避免旧会话内容写进当前面板 */
let loadGeneration = 0

/** 当前响应是否仍属于最新一次加载且会话未变 */
function isCurrentLoad(generation: number, sessionId: string): boolean {
    return generation === loadGeneration && sessionId === props.sessionId
}

async function loadFilePreview(): Promise<void> {
    // 新一次预览开始：作废所有在途加载（旧响应不得再回写状态）
    loadGeneration++
    refreshingText.value = false
    externalConflict.value = false
    saveStatus.value = 'saved'
    fileContent.value = editContent.value = ''
    // 空态标签（path 为空）：显示"新建标签页"提示，不加载内容
    if (!props.sessionId || props.tab.type !== 'file' || !props.tab.path) {
        selectedFile.value = null
        previewLoading.value = false
        previewError.value = ''
        fileNotFound.value = false
        previewType.value = null
        assetPreviewUrl.value = ''
        return
    }

    // 工作区外的本地文件（工具行绝对路径 / markdown 里的 file:// 绝对路径）：
    // 后端工作区接口必定 403，不发内容请求。图片/音视频/pdf 仍可直出预览——
    // 会话附件走鉴权端点，Electron 生产态任意本机路径走 file://；解析不出 URL
    // （如 Web 下的任意本机路径）才落回「无法预览」提示 + 用系统程序打开。
    if (props.tab.outsideWorkspace) {
        selectedFile.value = {
            name: props.tab.name!,
            path: props.tab.path!,
            extension: props.tab.extension!,
            size: props.tab.size ?? 0,
            content: '',
            mimeType: ''
        }
        previewLoading.value = false
        previewError.value = ''
        fileNotFound.value = false
        binaryNotPreviewable.value = false
        const kind = getPreviewKind(props.tab.extension ?? '')
        const assetKind = kind === 'image' || kind === 'audio' || kind === 'video' || kind === 'pdf'
            ? kind
            : null
        previewType.value = assetKind
        await applyAssetUrl(props.tab.path!, assetKind)
        // 拿不到可访问 URL：保持 previewType 为空，模板落到「无法预览」提示
        if (!currentAssetUrl.value) previewType.value = null
        return
    }

    const tab = props.tab
    selectedFile.value = {
        name: tab.name!,
        path: tab.path!,
        extension: tab.extension!,
        size: tab.size!,
        content: '',
        mimeType: ''
    }
    previewError.value = ''
    previewLoading.value = false
    fileContentHash.value = ''
    assetPreviewUrl.value = ''
    binaryNotPreviewable.value = false
    markdownBaseUrl.value = ''

    const kind = getPreviewKind(tab.extension ?? '')
    previewType.value = kind

    // 确定不支持的类型：直接落兜底 UI，不发任何请求
    if (kind === 'unsupported') return

    // 后缀缺失/不认识：让后端读文件头探测，据结果决定文本 / 真实资源类型 / 不支持
    if (kind === 'unknown') {
        await probeUnknownFile(tab.path!)
        return
    }

    // 图片 → blob（token 走请求头）；音视频 / pdf → raw-file 直出（保留 Range/206）
    if (kind !== 'text') {
        await applyAssetUrl(tab.path!, kind)
        return
    }

    if (isMarkdownFile.value || isSvgFile.value) {
        const generation = loadGeneration
        await prepareTextExtras(tab.path!)
        if (generation !== loadGeneration) return
    }
    await loadFileContent(tab.path!)
}

/** SVG 渲染按图片取字节，Markdown 的 <base> 指向带票据的目录地址。 */
async function prepareTextExtras(filePath: string): Promise<void> {
    if (isSvgFile.value) {
        // SVG 按图片处理（取字节 → blob）
        await applyAssetUrl(filePath, 'image')
    } else if (isMarkdownFile.value) {
        const file = selectedFile.value
        try {
            const fileUrl = await apiService.getWorkspaceHtmlPreviewUrl(props.sessionId, filePath)
            if (file !== selectedFile.value) return
            // base 指向 md 所在目录（去掉最后一段文件名）；相对图片原生加载，链接读取原始属性。
            markdownBaseUrl.value = fileUrl.replace(/[^/]+$/, '')
        } catch (error) {
            if (file !== selectedFile.value) return
            console.error('Failed to mint markdown preview ticket:', error)
            previewError.value = t('chat.workspace.loadFileFailed')
        }
    }
}

/**
 * 未知后缀探测：调后端嗅探文件头（sniff=1），据结果分流。
 * - 文本 → 按文本打开（无后缀的文本文件靠这一步救回，含 GBK 等非 UTF-8 编码）；
 * - 二进制但嗅出真实格式（png/pdf/mp4…）→ 落到对应预览形态；
 * - 其余二进制 → 兜底 UI，提示"二进制文件，不支持预览"。
 *
 * 探测响应本身就带内容，文本分支直接复用，不再发第二次内容请求。
 */
async function probeUnknownFile(filePath: string): Promise<void> {
    if (!props.sessionId) return
    const generation = ++loadGeneration
    const sessionId = props.sessionId
    previewLoading.value = true
    previewError.value = ''
    fileNotFound.value = false
    binaryNotPreviewable.value = false

    try {
        const response = await apiService.getWorkspaceFile(sessionId, filePath, { sniff: true })
        // 会话已切换（或又发起了新的加载）：丢弃迟到响应
        if (!isCurrentLoad(generation, sessionId)) return

        // 回填嗅探出的真实后缀：图标、预览/源码切换按钮都按它判断
        if (response.detectedExtension) {
            selectedFile.value!.extension = response.detectedExtension
        }

        if (!response.isBinary) {
            previewType.value = 'text'
            applyTextContent(response.content, response.mimeType)
            await prepareTextExtras(filePath)
            return
        }

        const detectedKind = response.detectedExtension
            ? getPreviewKind(response.detectedExtension)
            : 'unsupported'
        if (detectedKind === 'image' || detectedKind === 'audio' || detectedKind === 'video' || detectedKind === 'pdf') {
            previewType.value = detectedKind
            await applyAssetUrl(filePath, detectedKind)
            return
        }

        previewType.value = 'unsupported'
        binaryNotPreviewable.value = true
    } catch (error) {
        if (!isCurrentLoad(generation, sessionId)) return
        const status = getApiErrorStatus(error)
        const msg = getErrorMessage(error)
        if (status === 404 || msg.includes('not found') || msg.includes('does not exist') || msg.includes('ENOENT')) {
            fileNotFound.value = true
        } else if (msg.includes('File too large') || msg.includes('too large')) {
            previewError.value = t('chat.workspace.fileTooLarge')
        } else {
            previewError.value = t('chat.workspace.loadFileFailed')
        }
        console.error('Failed to probe file:', error)
    } finally {
        // 只清理本次加载的 loading：有更新的加载时保持它的状态；
        // 会话已切走但还没发起新加载时也应收起 spinner
        if (generation === loadGeneration) previewLoading.value = false
    }
}

/** 把已取回的内容写入面板状态（探测分支复用，避免重复请求） */
function applyTextContent(content: string, mimeType: string): void {
    fileContentHash.value = hashString(content)
    selectedFile.value!.content = content
    selectedFile.value!.mimeType = mimeType
    fileContent.value = content
    if (!externalConflict.value) {
        editContent.value = content
        saveStatus.value = 'saved'
    }
}

/** 只重建资源 URL（不发内容请求）：外部文件变更、手动刷新时用 */
async function refreshAssetUrl(): Promise<void> {
    if (!props.tab.path) return
    // 图片走 blob：改动后需重新取字节，不能靠换查询参数击穿缓存
    await applyAssetUrl(props.tab.path, previewType.value === 'text' ? null : previewType.value)
}

async function loadFileContent(filePath: string, force = false, skipLoading = false): Promise<void> {
    if (!props.sessionId) return
    const generation = ++loadGeneration
    const sessionId = props.sessionId

    refreshingText.value = true
    if (!skipLoading) {
        previewLoading.value = true
    }
    previewError.value = ''
    fileNotFound.value = false

    try {
        // 后缀不可信时继续让后端嗅探：否则刷新后 GBK 等非 UTF-8 文本会按 UTF-8 解出乱码
        const sniff = getPreviewKind(currentExtension.value) === 'unknown'
        const response = await apiService.getWorkspaceFile(sessionId, filePath, { sniff })
        // 会话已切换（或又发起了新的加载）：丢弃迟到响应
        if (!isCurrentLoad(generation, sessionId)) return

        if (!force && fileContentHash.value && hashString(response.content) === fileContentHash.value) return
        // 发出静默刷新后才开始编辑，迟到的响应也不能覆盖新输入。
        if (isHtmlFile.value && saveStatus.value === 'unsaved') {
            externalConflict.value = true
            return
        }
        applyTextContent(response.content, response.mimeType)
        // 不回写空后缀：探测回填的真实后缀（如无后缀的 .md）不能被覆盖掉
        if (response.extension) selectedFile.value!.extension = response.extension
    } catch (error) {
        if (!isCurrentLoad(generation, sessionId)) return
        if (isHtmlFile.value && saveStatus.value === 'unsaved') {
            externalConflict.value = true
            return
        }
        const status = getApiErrorStatus(error)
        const msg = getErrorMessage(error)
        if (status === 404 || msg.includes('not found') || msg.includes('does not exist') || msg.includes('ENOENT')) {
            fileNotFound.value = true
        } else if (msg.includes('File too large') || msg.includes('too large')) {
            previewError.value = t('chat.workspace.fileTooLarge')
        } else {
            previewError.value = t('chat.workspace.loadFileFailed')
        }
        console.error('Failed to load file:', error)
    } finally {
        if (generation === loadGeneration) {
            previewLoading.value = false
            refreshingText.value = false
        }
    }
}

// ── 操作方法 ──

function handleManualRefresh(): void {
    if (!selectedFile.value || (isHtmlFile.value && saveStatus.value === 'saving')) return
    // 有未保存编辑：先标记冲突，不覆盖用户内容（与外部变更路径一致）
    if (saveStatus.value === 'unsaved') {
        externalConflict.value = true
        return
    }
    if (isAssetPreview.value) {
        localRefreshCount.value++ // URL 变了元素才会重新请求
        void refreshAssetUrl()
        return
    }
    // 工作区外文件的文本分支只有提示，没有可刷新的内容接口（避免白发一次必然 403 的请求）；
    // 图片/音视频/pdf 已在上面的直出分支处理
    if (props.tab.outsideWorkspace) return
    void loadFileContent(selectedFile.value.path, true)
}

function handleOpenHtml(): void {
    if (!canOpenHtml.value || !selectedFile.value) return
    const { path, name } = selectedFile.value
    const { sessionId } = props
    if (saveStatus.value === 'saved') {
        void openHtmlInBrowser(path, sessionId)
        return
    }

    const generation = loadGeneration
    const content = editContent.value
    const canSave = () => isCurrentLoad(generation, sessionId) && canOpenHtml.value
        && props.tab.path === path && editContent.value === content && saveStatus.value === 'unsaved'
    void openModal({
        title: t('chat.workspace.openHtmlInBrowser'),
        content: t('chat.workspace.htmlSaveBeforeOpen', { name }),
        icon: 'warning',
        size: 'xs',
        showCancel: true,
        confirmText: t('chat.workspace.htmlSaveAndOpen'),
        cancelText: t('common.cancel'),
        closeOnClickModal: false,
        // 等 openModal 返回时离场动画已结束；在确认按钮回调中同步预开 Web 标签。
        beforeConfirm: () => {
            if (canSave()) {
                void openHtmlInBrowser(path, sessionId, '', async () => {
                    if (!canSave() || !await handleSaveFile(content)) return false
                    return isCurrentLoad(generation, sessionId) && canOpenHtml.value && props.tab.path === path
                })
            }
            return true
        },
    })
}

/** Ctrl+S 和「保存并打开」共用；只有冲突横幅的显式覆盖操作允许写入冲突文件。 */
async function handleSaveFile(content: string, overwriteConflict = false): Promise<boolean> {
    const file = selectedFile.value
    const { sessionId, contentVersion } = props
    if (!file || !sessionId || file.path !== props.tab.path || props.tab.outsideWorkspace
        || saveStatus.value === 'saving') return false
    const html = isHtmlFile.value
    if (html && (refreshingText.value || (externalConflict.value && !overwriteConflict))) return false

    const generation = loadGeneration
    const current = () => file === selectedFile.value && props.tab.path === file.path
        && sessionId === props.sessionId && !props.tab.outsideWorkspace && (!html || generation === loadGeneration)
    const originalEdit = editContent.value
    saveStatus.value = 'saving'
    try {
        const result = await apiService.saveWorkspaceFile(sessionId, file.path, content)
        if (!current()) return false
        if (!result.success) throw new Error(t('chat.workspace.saveFailed'))
        if (html) {
            // 保存本身也会触发 SSE。写入期间不让静默刷新覆盖编辑器，收到变更后再核对磁盘。
            if (props.contentVersion !== contentVersion) {
                const version = props.contentVersion
                const disk = await apiService.getWorkspaceFile(sessionId, file.path)
                if (!current()) return false
                if (version !== props.contentVersion || disk.content !== content) {
                    saveStatus.value = 'unsaved'
                    externalConflict.value = true
                    return false
                }
            }
            file.content = fileContent.value = content
            fileContentHash.value = hashString(content)
            if (editContent.value === originalEdit) editContent.value = content
            notifyHtmlSaved(sessionId, file.path)
        }
        // 保存期间又有输入，不能丢弃新编辑或打开较早的磁盘版本。
        saveStatus.value = html && editContent.value !== content ? 'unsaved' : 'saved'
        externalConflict.value = false
        toast.success(t('chat.workspace.saveSuccess'))
        return saveStatus.value === 'saved'
    } catch (e) {
        if (!current()) return false
        saveStatus.value = 'unsaved'
        if (html && props.contentVersion !== contentVersion) externalConflict.value = true
        toast.error(getErrorMessage(e) || t('chat.workspace.saveFailed'))
        return false
    }
}

// 冲突处理：覆盖本地（放弃编辑，重新加载外部内容）
async function handleConflictReload(): Promise<void> {
    if (!selectedFile.value || saveStatus.value === 'saving') return
    externalConflict.value = false
    saveStatus.value = 'saved'
    await loadFileContent(selectedFile.value.path, true, false)
}

// 冲突处理：覆盖外部（保存当前编辑）
async function handleConflictSave(): Promise<void> {
    await handleSaveFile(editContent.value, true)
}

function onImageError(): void {
    // blob: 地址没有诊断价值（不指示是哪个文件），回落到当前预览路径
    const src = currentAssetUrl.value.startsWith('blob:')
        ? `${props.tab.path} (blob)`
        : currentAssetUrl.value
    console.error('[FilePreviewPanel] Image load failed, URL:', src)
    // 失败原因无法从 error 事件读出（解码不了 / 后端拒绝 / 文件已删），统一按"加载失败"提示；
    // 旧实现在 Web 下把任何失败都错报成"文件过大"
    previewError.value = t('chat.workspace.imageLoadFailed')
}

function onMediaError(): void {
    // 浏览器解不了该容器/编码，或后端拒绝（超上限等），统一提示
    previewError.value = t('chat.workspace.mediaPlaybackFailed')
}

/** 标签路径 → 本机绝对路径（复制路径 / 在文件管理器中打开需要）；失败返回 null 并提示。
 *  入参可能已是绝对路径（工作区外文件 / 会话附件），此时原样返回、不再拼工作目录。 */
async function resolveAbsolutePath(relativePath: string): Promise<string | null> {
    // 标签路径本身可能已是绝对路径（工作区外文件 / 会话附件）：原样返回。
    // 若再拼一次工作目录会得到 `D:/ws/C:/Users/...` 这种不存在的路径，
    // shell.showItemInFolder 对它静默无操作，表现为点按钮毫无反应。
    if (isAbsoluteLocalPath(relativePath)) return relativePath.replace(/\\/g, '/')
    if (!props.sessionId) return null
    const wsPath = await treeStore.ensureWorkspacePath(props.sessionId)
    if (!wsPath) {
        toast.error(t('chat.workspace.workspacePathError'))
        return null
    }
    const rel = relativePath.replace(/\\/g, '/')
    const separator = wsPath.endsWith('/') || wsPath.endsWith('\\') || rel.startsWith('/') ? '' : '/'
    return wsPath + separator + rel
}

/** 复制当前文件的绝对路径 */
async function handleCopyFilePath(): Promise<void> {
    if (!selectedFile.value) return
    const fullPath = await resolveAbsolutePath(selectedFile.value.path)
    if (!fullPath) return
    const ok = await writeTextToClipboard(fullPath)
    if (ok) toast.success(t('chat.workspace.pathCopied'))
    else toast.error(t('chat.workspace.copyFailed'))
}

/** 复制右键时选中的文本（保留原始缩进/换行，不做 trim） */
async function handleCopySelection(text: string): Promise<void> {
    const ok = await writeTextToClipboard(text)
    if (ok) toast.success(t('common.copySuccess'))
    else toast.error(t('common.copyFailed'))
}

/** 在系统文件管理器中打开并选中当前文件（Windows 资源管理器 / macOS 访达） */
async function handleOpenInFileManager(): Promise<void> {
    if (!selectedFile.value || !isElectron) return
    const fullPath = await resolveAbsolutePath(selectedFile.value.path)
    if (!fullPath) return
    try {
        // IPC 会校验文件是否存在：showItemInFolder 对不存在的路径静默无操作，
        // 必须把失败回传成 toast，否则用户看到的就是「点了没反应」
        const result = await window.electronAPI!.showItemInFolder(fullPath)
        if (!result?.success) {
            toast.error(result?.error || t('chat.workspace.openFailed'))
        }
    } catch (error) {
        console.error('[FilePreviewPanel] Open in file manager failed:', error)
        toast.error(t('chat.workspace.openFailed'))
    }
}

/**
 * 用系统默认程序打开工作区外的本地文件。
 *
 * tab.path 在这里已是绝对路径（file:// 解析而来），不经过工作区拼接，
 * 也不能走 resolveAbsolutePath（它按工作目录拼相对路径）。
 */
async function handleOpenWithSystemApp(): Promise<void> {
    if (!isElectron || !props.tab.path) return
    try {
        const result = await window.electronAPI!.openPath(props.tab.path)
        if (!result?.success) {
            toast.error(result?.error || t('chat.workspace.openFailed'))
        }
    } catch (error) {
        console.error('[FilePreviewPanel] Open with system app failed:', error)
        toast.error(t('chat.workspace.openFailed'))
    }
}

// ── Markdown iframe 消息处理 ──

function onMarkdownMessage(e: MessageEvent): void {
    if (!e.data || typeof e.data !== 'object') return
    // 仅处理来自当前面板 iframe 的消息
    if (!markdownIframeRef.value || e.source !== markdownIframeRef.value.contentWindow) return

    const data = e.data
    if (data.type === 'md-preview-link' || data.type === 'md-preview-contextmenu') {
        const path = selectedFile.value?.path
        if (!props.isActive || !path || path !== props.tab.path || props.tab.outsideWorkspace
            || !isMarkdownFile.value || renderMode.value !== 'rendered'
            || !markdownDocument.value || data.nonce !== markdownDocument.value.nonce) return

        const url = typeof data.url === 'string' ? data.url : ''
        const html = url ? resolveHtmlLink(url, path) : null
        if (data.type === 'md-preview-link') {
            if (!url || navigator.userActivation?.isActive === false) return
            if (html) void openHtmlInBrowser(html.path, props.sessionId, html.suffix)
            else void import('@/utils/workspacePreview').then(({ openLink }) => openLink(url))
            return
        }

        // 将 iframe 内坐标转换为父页面坐标。
        if (!Number.isFinite(data.x) || !Number.isFinite(data.y)) return
        const rect = markdownIframeRef.value.getBoundingClientRect()
        const x = rect.left + data.x
        const y = rect.top + data.y
        if (html) {
            contextMenuVisible.value = false
            htmlMenu.value = { ...html, sessionId: props.sessionId, x, y }
        } else {
            showContextMenu(x, y, typeof data.text === 'string' ? data.text : '')
        }
    } else if (data.type === 'md-preview-selection') {
        iframeSelection.value = data.text || ''
    } else if (data.type === 'md-preview-dismiss-menu') {
        // iframe 内的点击/滚动不会冒泡到父页面，需由此显式关闭菜单
        contextMenuVisible.value = false
        htmlMenu.value = null
    } else if (data.type === 'md-preview-scroll') {
        // 记录最后滚动位置：文档被 srcdoc 更新整体重建时用于 load 后恢复
        recordMarkdownScroll(selectedFile.value?.path || '', {
            top: Number(data.top) || 0,
            scrollHeight: Number(data.height) || 0,
        })
    }
}

/** iframe 文档（重新）加载完成：同文件的滚动记忆仍在则下发恢复，切文件/首次打开无记录自然回顶 */
function onMarkdownIframeLoad(): void {
    const restore = consumeMarkdownScrollRestore(selectedFile.value?.path || '')
    if (!restore) return
    markdownIframeRef.value?.contentWindow?.postMessage(
        { type: 'md-preview-restore-scroll', top: restore.top, height: restore.scrollHeight }, '*')
}

// ── 选区提取 + Snip 构建 ──

const MAX_SNIPPET_CONTENT = 2000
const SNIPPET_HEAD = 800

/** UTF-8 安全的 base64 编码 */
function encodeBase64(text: string): string {
    return btoa(unescape(encodeURIComponent(text)))
}

/** 构造 SnipData */
function buildSnipData(selectedText: string, startLine?: number, endLine?: number): SnipData | null {
    if (!selectedFile.value) return null

    const path = selectedFile.value.path.replace(/\\/g, '/')
    const fileName = selectedFile.value.name
    const rangeLabel = startLine && endLine
        ? (startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`)
        : (startLine ? `L${startLine}` : '')
    const label = rangeLabel ? `${path}:${rangeLabel}` : path

    let payload: string
    if (selectedText.length <= MAX_SNIPPET_CONTENT) {
        payload = selectedText
    } else {
        const head = selectedText.substring(0, SNIPPET_HEAD)
        const fileRef = `file:${path}${rangeLabel ? `:${rangeLabel}` : ''}`
        payload = `${head}\n\n<system_reminder>The selected text has been truncated. If you need the full content, read the file at ${fileRef}.</system_reminder>`
    }

    const data: SnipData = {
        path,
        fileName,
        label,
        content: encodeBase64(payload),
    }

    if (startLine) data.startLine = startLine
    if (endLine) data.endLine = endLine

    return data
}

/** 显示右键上下文菜单 */
function showContextMenu(x: number, y: number, selectedText: string, startLine?: number, endLine?: number) {
    htmlMenu.value = null
    const hasSelection = selectedText.trim().length > 0
    const items: ContextMenuItem[] = []

    if (hasSelection) {
        // 最基础的复制，置顶；复制原始选区文本（不 trim），保留缩进与换行
        items.push({
            label: t('common.copy'),
            icon: Copy16Regular,
            onClick: () => handleCopySelection(selectedText),
        })
        items.push({
            label: t('chat.workspace.addSelectionToSession'),
            icon: DocumentCopy16Regular,
            divider: true,
            onClick: () => {
                const snip = buildSnipData(selectedText, startLine, endLine)
                if (snip) emit('insert-snip', snip)
            },
        })
        items.push({
            label: t('chat.workspace.addFileToSession'),
            icon: Add16Regular,
            onClick: () => {
                if (selectedFile.value) emit('insert-to-input', selectedFile.value.path)
            },
        })
    } else {
        items.push({
            label: t('chat.workspace.addFileToSession'),
            icon: Add16Regular,
            onClick: () => {
                if (selectedFile.value) emit('insert-to-input', selectedFile.value.path)
            },
        })
    }

    // 文件系统操作（与上面的"会话"操作分组）；空标签页没有文件，不展示
    if (selectedFile.value) {
        items.push({
            label: t('chat.workspace.copyPath'),
            icon: Copy16Regular,
            divider: true,
            onClick: handleCopyFilePath,
        })
        if (isElectron) {
            items.push({
                label: t(isMac ? 'chat.workspace.openInFinder' : 'chat.workspace.openInExplorerShort'),
                icon: isMac ? Finder : WindowsExplorer,
                onClick: handleOpenInFileManager,
            })
        }
    }

    contextMenuItems.value = items
    contextMenuX.value = x
    contextMenuY.value = y
    contextMenuVisible.value = true
}

/** 编辑器区域右键；Markdown iframe 内的右键由 postMessage 触发。 */
function handleContextMenu(event: MouseEvent) {
    // 编辑器选区优先：CodeMirror 自己管理选区，window.getSelection() 拿不到
    const info = editorRef.value?.getSelectionInfo()
    if (info && info.text.trim()) {
        showContextMenu(event.clientX, event.clientY, info.text, info.startLine, info.endLine)
        return
    }

    // 非编辑器区域（如 SVG 渲染态）仍支持"添加文件到会话"
    const selectedText = window.getSelection()?.toString() || ''
    showContextMenu(event.clientX, event.clientY, selectedText.trim() ? selectedText : '')
}

// ── 生命周期 ──

onMounted(() => {
    window.addEventListener('message', onMarkdownMessage)
    if (props.isActive) {
        hasLoaded.value = true
        loadFilePreview()
    }
})

onBeforeUnmount(() => {
    loadGeneration++
    selectedFile.value = null
    window.removeEventListener('message', onMarkdownMessage)
    // 释放图片 blob 引用：面板关闭后不再有消费者
    releaseHeldImage()
})

// ── Watch：懒加载 + 文件变更 ──

watch(() => props.isActive, async (active) => {
    if (!active) {
        htmlMenu.value = null
        contextMenuVisible.value = false
        // 非激活面板只是 CSS 隐藏、DOM 仍在：视频/音频不暂停会继续出声
        mediaElRef.value?.pause()
        return
    }

    if (!hasLoaded.value) {
        hasLoaded.value = true
        await loadFilePreview()
    } else if (isStale.value) {
        isStale.value = false
        if (isAssetPreview.value) await refreshAssetUrl()
        else await loadFileContent(props.tab.path!, false, true)
    }
})

watch(() => props.contentVersion, (newVer, oldVer) => {
    // 保存响应会核对写入期间发生的变更；此时开启新加载会抢先覆盖尚未提交的新编辑。
    if (isHtmlFile.value && saveStatus.value === 'saving') return
    // 注意不能用 oldVer === 0 当作「无需处理」：面板打开时该路径往往还没有变更记录（版本 0），
    // 此后第一次外部修改就是 0 → 1，丢弃它会让首个变更永远不刷新。是否已加载才是正确判据。
    const action = decidePreviewRefresh({
        hasLoaded: hasLoaded.value,
        newVersion: newVer,
        oldVersion: oldVer,
        saveStatus: saveStatus.value,
        isActive: props.isActive,
    })
    if (action === 'ignore') return
    if (action === 'conflict') {
        // 用户有未保存编辑 + 外部文件变化 → 冲突标记，不覆盖编辑内容
        externalConflict.value = true
        return
    }
    if (action === 'stale') {
        isStale.value = true
        return
    }
    // 直出资源（图片/音视频/pdf/SVG 渲染态）没有内容接口，只能重建 URL 让元素重新请求；
    // 文本类走内容接口并跳过 loading，避免每次外部写入都闪一下转圈
    if (isAssetPreview.value) void refreshAssetUrl()
    else loadFileContent(props.tab.path!, false, true)
})

// 切换会话、路径或工作区归属后，旧菜单、确认回调和在途响应都不能再操作当前文件。
watch([() => props.sessionId, () => props.tab.path, () => props.tab.outsideWorkspace], () => {
    htmlMenu.value = null
    contextMenuVisible.value = false
    isStale.value = false
    hasLoaded.value = props.isActive
    if (props.isActive) {
        void loadFilePreview()
    } else {
        loadGeneration++
        selectedFile.value = null
    }
})
</script>

<style>
/* 行号高亮布局：供 highlightCode() 的输出使用（chat 的消息代码块、diff 面板等同样依赖，
   故这里是全应用唯一定义处，不能随本面板的只读视图一起删除） */
.code-lines {
    display: flex;
    flex-direction: column;
    /* 与编辑模式（CodeMirror 14px）统一 */
    font-size: 14px;
}

.line {
    display: flex;
    align-items: stretch;
    min-height: 1.5em;
}

.line-num {
    display: flex;
    flex-shrink: 0;
    align-self: stretch;
    box-sizing: content-box;
    user-select: none;
    text-align: right;
    padding-right: 0.75em;
    color: #9ca3af;
    font-variant-numeric: tabular-nums;
    border-right: 1px solid #e5e7eb;
    /* sticky 固定行号：横向滚动时钉在左侧 */
    position: sticky;
    left: 0;
    z-index: 1;
    /* 背景色防止代码透过行号显示 */
    background: var(--gd-color-bg, #fff);
}

.dark .line-num {
    color: #4b5563;
    border-right-color: #374151;
    background: var(--gd-color-bg, #222);
}

.line-content {
    white-space: pre-wrap;
    word-break: break-all;
    padding-left: 1em;
    /* 桌面下保持 800px（换行对齐列）；移动端窄容器按 100% 收缩，文字自然折行 */
    min-width: min(800px, 100%);
}
</style>

<style scoped>
.conflict-banner {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 6px 12px;
    background: var(--gd-color-danger-bg, #fef0f0);
    border-bottom: 1px solid var(--gd-color-danger-border, #fde2e2);
    flex-shrink: 0;
}
.conflict-banner-text {
    flex: 1;
    font-size: 12px;
    color: var(--gd-color-danger, #f56c6c);
}
.conflict-banner-btn {
    padding: 3px 10px;
    font-size: 12px;
    border-radius: 4px;
    border: 1px solid var(--gd-color-border, #dcdfe6);
    background: var(--gd-color-surface, #fff);
    color: var(--gd-color-text, #333);
    cursor: pointer;
    white-space: nowrap;
}
.conflict-banner-btn:hover {
    border-color: var(--gd-color-primary, #409eff);
    color: var(--gd-color-primary, #409eff);
}
.conflict-banner-btn.primary {
    background: var(--gd-color-primary, #409eff);
    border-color: var(--gd-color-primary, #409eff);
    color: #fff;
}
.conflict-banner-btn.primary:hover {
    opacity: 0.85;
}

/* 预览/源码模式切换按钮 */
.preview-mode-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    border: none;
    border-radius: 4px;
    cursor: pointer;
    background: transparent;
    color: var(--gd-color-text-gray);
    transition: background 0.15s ease, color 0.15s ease;
    outline: none;
}

.preview-mode-btn:hover {
    background: var(--gd-color-sidebar-bg-hover);
}

.preview-mode-btn.is-active {
    color: var(--gd-color-text);
    background: var(--gd-color-bg);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06);
}

/* 头部工具按钮（与 GitChangesPanel 的 .git-tool-btn 同款：26px 方形圆角图标按钮） */
.preview-tool-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    border: none;
    border-radius: 8px;
    background: transparent;
    color: var(--gd-color-text-gray);
    cursor: pointer;
    flex-shrink: 0;
    transition: background 0.15s ease, color 0.15s ease;
}

.preview-tool-btn:hover:not(:disabled) {
    background: var(--gd-color-sidebar-bg-hover);
    color: var(--gd-color-text);
}

.preview-tool-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
}

/* 开关型按钮的开启态（目录树显隐开关） */
.preview-tool-btn--active {
    color: var(--gd-color-text);
    background: var(--gd-color-sidebar-bg-active);
}
</style>
