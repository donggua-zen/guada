<!-- components/KBFileUploader.vue -->
<template>
    <div class="">
        <!-- 上传按钮组 -->
        <div class="flex gap-2 items-center">
            <!-- 触发器可隐藏：知识库把「新建文件夹 / 上传文件 / 上传文件夹」放到了左树工具条，
                 本组件仍负责选择器、冲突对话框与上传队列，只是不再自己显示这三个按钮。 -->
            <template v-if="!hideTriggers">
                <!-- 新建文件夹按钮 -->
                <GdButton class="upload-btn" size="small" @click="showCreateFolderDialog = true">
                    <FolderAdd16Regular class="btn-icon" />
                    {{ t('knowledge.upload.newFolder') }}
                </GdButton>

                <!-- 上传文件按钮 -->
                <GdButton class="upload-btn" size="small" @click="triggerFileInput">
                    <DocumentAdd16Regular class="btn-icon" />
                    {{ t('knowledge.upload.uploadFile') }}
                </GdButton>

                <!-- 上传文件夹按钮 -->
                <GdButton class="upload-btn" size="small" @click="triggerFolderInput">
                    <FolderAdd16Regular class="btn-icon" />
                    {{ t('knowledge.upload.uploadFolder') }}
                </GdButton>
            </template>

            <!-- 文件/文件夹选择器：始终存在（外部通过 openFilePicker/openFolderPicker 触发） -->
            <input ref="fileInputRef" type="file" multiple :accept="ALLOWED_FILE_EXTENSIONS" @change="handleFileSelect"
                class="hidden" />
            <input ref="folderInputRef" type="file" webkitdirectory directory multiple @change="handleFolderSelect"
                class="hidden" />

            <!-- 上传任务按钮(仅在有任务时显示) -->
            <GdButton v-if="uploadTasks.length > 0" size="small" @click="emit('show-upload-task')" class="upload-btn">
                <ArrowUpload16Regular class="btn-icon" />
                {{ t('knowledge.upload.uploadTask') }}
                <span v-if="uploadTasks.length" class="ml-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--gd-color-warning)] px-1 text-[11px] leading-none text-white">{{ uploadTasks.length }}</span>
            </GdButton>
        </div>

        <!-- 新建文件夹对话框 -->
        <GdDialog v-model="showCreateFolderDialog" :title="t('knowledge.upload.newFolderTitle')" size="xs" :close-on-click-modal="false" append-to-body>
            <GdInput
                v-model="newFolderName"
                :placeholder="t('knowledge.upload.folderNamePlaceholder')"
                @keyup.enter="confirmCreateFolder"
            />
            <template #footer>
                <GdButton @click="showCreateFolderDialog = false">{{ t('common.cancel') }}</GdButton>
                <GdButton type="primary" @click="confirmCreateFolder" :loading="createFolderLoading">{{ t('common.ok') }}</GdButton>
            </template>
        </GdDialog>

        <!-- 冲突处理对话框 -->
        <GdDialog v-model="showConflictDialog" :title="t('knowledge.upload.conflictTitle')" size="md" :close-on-click-modal="false">
            <div class="space-y-4">
                <p class="text-sm text-gray-600 dark:text-gray-400">
                    {{ t('knowledge.upload.conflictDesc') }}
                </p>

                <div class="max-h-80 overflow-y-auto space-y-2">
                    <div v-for="conflict in conflicts" :key="conflict.relativePath"
                        class="flex items-center gap-3 p-3 bg-gray-50 dark:bg-gray-800 rounded border border-gray-200 dark:border-gray-700">
                        <span :class="conflict.type === 'directory' ? 'text-yellow-500' : 'text-blue-500'"><Folder20Regular v-if="conflict.type === 'directory'" />
                            <Document20Regular v-else /></span>
                        <div class="flex-1 min-w-0">
                            <div class="text-sm font-medium text-gray-900 dark:text-gray-100 truncate">
                                {{ conflict.originalName }}
                            </div>
                            <div class="text-xs text-gray-500 dark:text-gray-400">
                                {{ conflict.type === 'directory' ? t('knowledge.upload.conflictDir') : t('knowledge.upload.conflictFile') }}{{ t('knowledge.upload.conflictExists') }}
                            </div>
                            <div v-if="conflictMode === 'keep-both'" class="text-xs text-green-600 dark:text-green-400 mt-1">
                                {{ t('knowledge.upload.conflictRenameTo', { name: conflict.suggestedName }) }}
                            </div>
                        </div>
                    </div>
                </div>

                <div class="mt-4">
                    <GdRadioGroup v-model="conflictMode">
                        <GdRadio value="overwrite">
                            <div class="flex flex-col">
                                <span class="font-medium">{{ t('knowledge.upload.conflictOverwrite') }}</span>
                                <span class="text-xs text-gray-500">{{ t('knowledge.upload.conflictOverwriteDesc') }}</span>
                            </div>
                        </GdRadio>
                        <GdRadio value="keep-both">
                            <div class="flex flex-col">
                                <span class="font-medium">{{ t('knowledge.upload.conflictKeepBoth') }}</span>
                                <span class="text-xs text-gray-500">{{ t('knowledge.upload.conflictKeepBothDesc') }}</span>
                            </div>
                        </GdRadio>
                    </GdRadioGroup>
                </div>
            </div>

            <template #footer>
                <div class="flex justify-end gap-3">
                    <GdButton @click="showConflictDialog = false">{{ t('common.cancel') }}</GdButton>
                    <GdButton type="primary" @click="handleConflictConfirm">{{ t('common.ok') }}</GdButton>
                </div>
            </template>
        </GdDialog>

        <!-- 添加资料（虚线投放区）：选完/拖完即走同一条上传队列 -->
        <KBUploadDialog
            v-model="uploadDialogVisible"
            :mode="uploadDialogMode"
            :target-path="currentFolderPath"
            @pick="handleDialogPick"
            @drop="handleDialogDrop"
        />
    </div>
</template>

<script setup lang="ts">
import { getErrorMessage } from '@/utils/errorMessage'
import { ref, computed, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { DocumentAdd16Regular, FolderAdd16Regular, ArrowUpload16Regular, Folder20Regular, Document20Regular } from '@vicons/fluent'

import GdButton from '@/components/ui/GdButton.vue';
import GdRadio from '@/components/ui/GdRadio.vue';
import GdRadioGroup from '@/components/ui/GdRadioGroup.vue';
import { toast } from '@/components/ui/toastService';
import GdInput from '@/components/ui/GdInput.vue';

import { useFileUploadStore } from '@/stores/fileUpload'
import { useKnowledgeBaseStore } from '@/stores/knowledgeBase'
import type { UploadTask } from '@/stores/fileUpload'
import type { KBFile } from '@/stores/knowledgeBase'
import GdDialog from '@/components/ui/GdDialog.vue'
import KBUploadDialog from './KBUploadDialog.vue'

/**
 * 上传冲突信息
 */
interface UploadConflict {
    type: 'file' | 'directory'
    originalName: string          // 原始名称
    suggestedName: string         // 建议的新名称（加时间戳）
    relativePath: string          // 完整相对路径
    existingItem?: KBFile         // 已存在的文件/目录信息
}

interface Props {
    kbId: string
    currentFolderPath?: string | null  // 当前文件夹路径（上传落点，拼 relativePath 用）
    /** 当前目标文件夹 id（新建文件夹的 parentFolderId；null = 根） */
    targetFolderId?: string | null
    /** 隐藏「新建文件夹 / 上传文件 / 上传文件夹」三个触发器（由外部工具条代管） */
    hideTriggers?: boolean
    getCurrentFiles?: () => KBFile[]  // 获取当前目录文件列表的函数（可选）
    beforeUpload?: (files: File[]) => Promise<File[] | null>
}

const props = defineProps<Props>()
const emit = defineEmits<{
    (e: 'uploaded', task: UploadTask): void
    (e: 'show-upload-task'): void  // 新增: 触发显示上传任务弹窗
    (e: 'folder-created'): void  // 新增: 文件夹创建成功事件
}>()

const { t } = useI18n()

const uploadStore = useFileUploadStore()
const kbStore = useKnowledgeBaseStore()
const fileInputRef = ref<HTMLInputElement>()
const folderInputRef = ref<HTMLInputElement>()  // 新增: 文件夹输入框引用

// 新建文件夹相关状态
const showCreateFolderDialog = ref(false)
const newFolderName = ref('')
const createFolderLoading = ref(false)

// 冲突处理相关状态
const showConflictDialog = ref(false)
const conflictMode = ref<'overwrite' | 'keep-both'>('keep-both')
const pendingFiles = ref<Array<{ file: File, relativePath: string }>>([])
const conflicts = ref<UploadConflict[]>([])

// 定义允许的文件扩展名(与 ChatInput 保持一致)
const ALLOWED_EXTENSIONS = [
    '.txt', '.md', '.js', '.ts', '.html', '.css', '.json', '.xml', '.csv', '.log',
    '.py', '.java', '.cpp', '.c', '.go', '.rs', '.php', '.rb', '.sql', '.sh',
    '.bat', '.yml', '.yaml', '.ini', '.conf', '.properties', '.vue', '.toml',
    '.env', '.cfg', '.config', '.reg', '.pem', '.tex', '.rst', '.adoc', '.org',
    '.swift', '.kt', '.scala', '.dart', '.ex', '.r', '.jl', '.ps1', '.vbs', '.fish',
    '.j2', '.ejs', '.hbs', '.lock', '.patch', '.diff', '.ics', '.vcf', '.srt',
    '.proto', '.graphql', '.sol', '.pdf',
    '.docx',  // Word 文档
    '.xlsx',  // Excel 文档
    '.png', '.jpg', '.jpeg', '.bmp', // 后端支持的 OCR 图片格式
    '.dts', '.dtsi'   // 设备树源文件
]

// HTML input accept 属性格式(逗号分隔)
const ALLOWED_FILE_EXTENSIONS = ALLOWED_EXTENSIONS.join(',')

// ========== Computed ==========
const uploadTasks = computed(() =>
    uploadStore.getTasksByKB(props.kbId)
)

// ========== 工具函数 ==========

/**
 * 生成时间戳后缀（格式：YYYYMMDDHHmm）
 */
function generateTimestampSuffix(): string {
    const now = new Date()
    const year = now.getFullYear()
    const month = String(now.getMonth() + 1).padStart(2, '0')
    const day = String(now.getDate()).padStart(2, '0')
    const hour = String(now.getHours()).padStart(2, '0')
    const minute = String(now.getMinutes()).padStart(2, '0')
    return `${year}${month}${day}${hour}${minute}`
}

/**
 * 为“都保留”模式生成新名称
 * @param name 原始名称
 * @param isDirectory 是否为目录
 * @returns 重命名后的名称
 */
function renameForKeepBoth(name: string, isDirectory: boolean): string {
    const timestamp = generateTimestampSuffix()
    
    if (isDirectory) {
        return `${name}_${timestamp}`
    } else {
        // 文件：在扩展名前插入时间戳
        const lastDotIndex = name.lastIndexOf('.')
        if (lastDotIndex === -1) {
            return `${name}_${timestamp}`
        }
        const baseName = name.substring(0, lastDotIndex)
        const extension = name.substring(lastDotIndex)
        return `${baseName}_${timestamp}${extension}`
    }
}

/**
 * 检测上传冲突
 * @param filesToUpload 待上传的文件列表
 * @param currentItems 当前目录下的文件/目录列表
 * @returns 冲突列表（已去重）
 */
function detectUploadConflicts(
    filesToUpload: Array<{ file: File, relativePath: string }>,
    currentItems: KBFile[]
): UploadConflict[] {
    const conflicts: UploadConflict[] = []
    const checkedPaths = new Set<string>()  // 用于去重
    
    for (const { relativePath } of filesToUpload) {
        // 提取需要检查的名称和路径
        let checkName: string
        let checkPath: string  // 用于去重的键
        let isDirectory = false
        
        if (relativePath.includes('/')) {
            // 文件夹上传：只检查顶级目录
            const parts = relativePath.split('/')
            checkName = parts[0]
            checkPath = checkName  // 用顶级目录名作为键
            isDirectory = true
        } else {
            // 单文件上传：检查文件名
            checkName = relativePath
            checkPath = relativePath  // 用完整路径作为键
            isDirectory = false
        }
        
        // 跳过已检查的路径
        if (checkedPaths.has(checkPath)) {
            continue
        }
        checkedPaths.add(checkPath)
        
        // 检查当前目录是否存在同名项
        const existingItem = currentItems.find(item => 
            item.displayName === checkName && 
            item.isDirectory === isDirectory
        )
        
        if (existingItem) {
            conflicts.push({
                type: isDirectory ? 'directory' : 'file',
                originalName: checkName,
                suggestedName: renameForKeepBoth(checkName, isDirectory),
                relativePath: checkPath,  // 存储检查路径，而非原始文件路径
                existingItem
            })
        }
    }
    
    return conflicts
}

/**
 * 应用冲突解决方案（重命名）
 * @param filesToUpload 待上传的文件列表
 * @param conflicts 冲突列表
 * @param mode 冲突处理模式
 * @returns 处理后的文件列表（包含重命名后的 File 对象）
 */
function applyConflictResolution(
    filesToUpload: Array<{ file: File, relativePath: string }>,
    conflicts: UploadConflict[],
    mode: 'overwrite' | 'keep-both'
): Array<{ file: File, relativePath: string }> {
    if (mode === 'overwrite') {
        // 覆盖：文件名保持不变，由服务端删除旧条目后重建（onDuplicate=overwrite）
        return filesToUpload
    }
    
    // 构建冲突映射：checkPath → newName
    const conflictMap = new Map<string, string>()
    conflicts.forEach(conflict => {
        conflictMap.set(conflict.relativePath, conflict.suggestedName)
        console.log(`[DEBUG] 添加冲突映射: ${conflict.relativePath} → ${conflict.suggestedName}`)
    })
    
    console.log('[DEBUG] conflictMap:', Array.from(conflictMap.entries()))
    
    const result = filesToUpload.map(({ file, relativePath }) => {
        console.log(`[DEBUG] 处理文件: ${relativePath}`)
        
        // 提取检查路径
        let checkPath: string
        let newName: string | null = null
        
        if (relativePath.includes('/')) {
            const parts = relativePath.split('/')
            checkPath = parts[0]
            console.log(`[DEBUG]   → 文件夹，checkPath: ${checkPath}`)
        } else {
            checkPath = relativePath
            console.log(`[DEBUG]   → 单文件，checkPath: ${checkPath}`)
        }
        
        if (conflictMap.has(checkPath)) {
            // 需要重命名
            newName = conflictMap.get(checkPath)!
            console.log(`[DEBUG]   → 检测到冲突，重命名为: ${newName}`)
            
            if (relativePath.includes('/')) {
                // 文件夹：替换顶级目录名
                const parts = relativePath.split('/')
                parts[0] = newName  // 只替换第一层
                const newPath = parts.join('/')
                console.log(`[DEBUG]   → 新路径: ${newPath}`)
                
                // 关键修复:对于文件夹中的文件，不需要修改 File.name
                // 因为后端会根据 relativePath 创建目录结构
                // File.name 保持原样即可
                return { file, relativePath: newPath }
            } else {
                // 单文件：直接使用新名称
                console.log(`[DEBUG]   → 新路径: ${newName}`)
                
                // 关键修复:创建新的 File 对象，使用重命名后的文件名
                const renamedFile = new File([file], newName, { type: file.type })
                return { file: renamedFile, relativePath: newName }
            }
        }
        
        console.log(`[DEBUG]   → 无冲突，保持原路径`)
        return { file, relativePath }
    })
    
    console.log('[DEBUG] applyConflictResolution 完成，返回:', result.map(f => f.relativePath))
    return result
}

// ========== Methods ==========

/**
 * 触发文件选择
 */
function triggerFileInput() {
    fileInputRef.value?.click()
}

/**
 * 触发文件夹选择
 */
function triggerFolderInput() {
    folderInputRef.value?.click()
}

/** 供外部（左树工具条"添加资料"下拉 / 目录树右键"上传到此处"）触发 */
defineExpose({
    openFilePicker: triggerFileInput,
    openFolderPicker: triggerFolderInput,
    /** 打开「添加本地文件」弹窗（mode 决定"点击选择"走文件还是文件夹） */
    openUploadDialog,
})

// ── 添加资料弹窗 ──
const uploadDialogVisible = ref(false)
const uploadDialogMode = ref<'file' | 'folder'>('file')

function openUploadDialog(mode: 'file' | 'folder'): void {
    uploadDialogMode.value = mode
    uploadDialogVisible.value = true
}

/** 弹窗里点"添加文件 / 点击选择" → 打开对应系统选择器 */
function handleDialogPick(): void {
    if (uploadDialogMode.value === 'folder') triggerFolderInput()
    else triggerFileInput()
}

/**
 * 拖拽投放：只处理文件（拖文件夹需要 entry 遍历，交给选择器）。
 * 过滤与拼路径复用与选择器同一套规则，然后走同一条上传队列。
 */
async function handleDialogDrop(files: File[]): Promise<void> {
    uploadDialogVisible.value = false

    const filesWithPath = files
        .filter(file => {
            const fileName = file.name.toLowerCase()
            return ALLOWED_EXTENSIONS.some(ext => fileName.endsWith(ext))
        })
        .map(file => ({
            file,
            relativePath: props.currentFolderPath
                ? `${props.currentFolderPath}/${file.name}`
                : file.name,
        }))

    if (filesWithPath.length === 0) {
        toast.warning(t('knowledge.upload.unsupportedFormat'))
        return
    }
    await uploadFilesWithPaths(filesWithPath)
}

/**
 * 处理文件选择(普通文件上传)
 */
async function handleFileSelect(event: Event) {
    const input = event.target as HTMLInputElement
    if (!input.files || input.files.length === 0) return
    // 选完就关掉「添加本地文件」弹窗（取消选择时保持打开）
    uploadDialogVisible.value = false

    // 过滤文件,只保留允许的格式
    const filesWithPath = Array.from(input.files)
        .filter(file => {
            const fileName = file.name.toLowerCase()
            const hasAllowedExtension = ALLOWED_EXTENSIONS.some(ext => fileName.endsWith(ext))
            return hasAllowedExtension
        })
        .map(file => {
            // 关键修复:拼接当前文件夹路径
            const relativePath = props.currentFolderPath 
                ? `${props.currentFolderPath}/${file.name}`
                : file.name
            return {
                file,
                relativePath
            }
        })

    // 计算被过滤掉的文件数量
    const filteredCount = input.files.length - filesWithPath.length

    if (filesWithPath.length === 0) {
        toast.warning(t('knowledge.upload.unsupportedFormat'))
        input.value = ''
        return
    }

    if (filteredCount > 0) {
        // toast.info(`检测到 ${input.files.length} 个文件，其中 ${filteredCount} 个不支持的格式已过滤，将上传 ${filesWithPath.length} 个文件...`)
        console.log(`检测到 ${input.files.length} 个文件，其中 ${filteredCount} 个不支持的格式已过滤，将上传 ${filesWithPath.length} 个文件...`)
    } else {
        // toast.info(`检测到 ${filesWithPath.length} 个文件，开始依次上传...`)
        console.log(`检测到 ${filesWithPath.length} 个文件，开始依次上传...`)
    }

    await uploadFilesWithPaths(filesWithPath)

    // 清空input,允许重复选择同一文件
    input.value = ''
}

/**
 * 处理文件夹选择(保留目录结构)
 */
async function handleFolderSelect(event: Event) {
    const input = event.target as HTMLInputElement
    if (!input.files || input.files.length === 0) return
    // 选完就关掉「添加本地文件」弹窗（取消选择时保持打开）
    uploadDialogVisible.value = false

    // 过滤文件,只保留允许的格式
    // 用模块级 ALLOWED_EXTENSIONS：这里此前又抄了一份，且漏了 .dts/.dtsi，
    // 导致"文件夹上传"会静默跳过设备树源文件（单个文件上传却能过）。
    const filesWithPath = Array.from(input.files)
        .filter(file => {
            const fileName = file.name.toLowerCase()
            const hasAllowedExtension = ALLOWED_EXTENSIONS.some(ext => fileName.endsWith(ext))
            return hasAllowedExtension
        })
        .map(file => {
            // 获取浏览器提供的相对路径
            const browserRelativePath = file.webkitRelativePath || file.name
            
            // 关键修复:拼接当前文件夹路径
            const relativePath = props.currentFolderPath
                ? `${props.currentFolderPath}/${browserRelativePath}`
                : browserRelativePath
            
            return {
                file,
                relativePath
            }
        })

    // 计算被过滤掉的文件数量
    const filteredCount = input.files.length - filesWithPath.length

    if (filesWithPath.length === 0) {
        toast.warning(t('knowledge.upload.unsupportedFormat'))
        input.value = ''
        return
    }

    if (filteredCount > 0) {
        // toast.info(`检测到 ${input.files.length} 个文件，其中 ${filteredCount} 个不支持的格式已过滤，将上传 ${filesWithPath.length} 个文件...`)
        console.log(`检测到 ${input.files.length} 个文件，其中 ${filteredCount} 个不支持的格式已过滤，将上传 ${filesWithPath.length} 个文件...`)
    } else {
        // toast.info(`检测到 ${filesWithPath.length} 个文件，开始依次上传...`)
        console.log(`检测到 ${filesWithPath.length} 个文件，开始依次上传...`)
    }

    await uploadFilesWithPaths(filesWithPath)

    // 清空input,允许重复选择同一文件夹
    input.value = ''
}

/**
 * 统一上传逻辑(带相对路径)
 */
async function uploadFilesWithPaths(filesWithPath: Array<{ file: File, relativePath: string }>) {
    if (props.beforeUpload) {
        const approvedFiles = await props.beforeUpload(filesWithPath.map(item => item.file))
        if (!approvedFiles?.length) return
        const approved = new Set(approvedFiles)
        filesWithPath = filesWithPath.filter(item => approved.has(item.file))
        if (!filesWithPath.length) return
    }
    // 关键修复:上传前检查冲突
    if (props.getCurrentFiles) {
        const currentItems = props.getCurrentFiles()
        const detectedConflicts = detectUploadConflicts(filesWithPath, currentItems)
        
        if (detectedConflicts.length > 0) {
            // 发现冲突，显示对话框让用户选择
            console.log(`[DEBUG] 检测到 ${detectedConflicts.length} 个冲突`)
            conflicts.value = detectedConflicts
            pendingFiles.value = filesWithPath
            showConflictDialog.value = true
            return  // 等待用户选择后再继续
        }
    }
    
    // 没有冲突，直接上传
    await executeUpload(filesWithPath, 'keep-both')
}

/**
 * 执行实际上传
 * @param filesWithPath 文件列表
 * @param mode 冲突处理模式
 */
async function executeUpload(
    filesWithPath: Array<{ file: File, relativePath: string }>,
    mode: 'overwrite' | 'keep-both'
) {
    let successCount = 0
    let failCount = 0

    // 触发显示上传任务弹窗
    emit('show-upload-task')

    for (const { file, relativePath } of filesWithPath) {
        try {
            // 验证文件大小
            const maxSize = 1024 * 1024 * 1024 // 1GB
            if (file.size > maxSize) {
                toast.warning(t('knowledge.upload.fileTooLarge', { path: relativePath }))
                failCount++
                continue
            }

            // 冲突模式必须传给服务端：只在前端"算一下"等于没生效（历史 bug 的根源）
            await uploadStore.uploadToKnowledgeBaseWithPath(
                props.kbId,
                file,
                relativePath,
                (task) => {
                    // 进度更新回调
                    if (task.status === 'uploaded') {
                        // toast.success(`${task.fileName} 处理完成`)
                        emit('uploaded', task)
                        successCount++
                    } else if (task.status === 'failed') {
                        toast.error(`${task.fileName} 处理失败：${task.errorMessage}`)
                        failCount++
                    }
                },
                mode,
            )
        } catch (error) {
            console.error(`${relativePath} 上传失败:`, error)
            toast.error(t('knowledge.upload.uploadFailed', { path: relativePath }))
            failCount++
        }
    }
}

/**
 * 处理冲突确认
 */
async function handleConflictConfirm() {
    showConflictDialog.value = false
    
    console.log('[DEBUG] ===== 开始处理冲突 =====')
    console.log('[DEBUG] 冲突列表:', conflicts.value)
    console.log('[DEBUG] 待处理文件:', pendingFiles.value.map(f => f.relativePath))
    console.log('[DEBUG] 用户选择的模式:', conflictMode.value)
    
    // 应用冲突解决方案
    const resolvedFiles = applyConflictResolution(
        pendingFiles.value,
        conflicts.value,
        conflictMode.value
    )
    
    console.log('[DEBUG] 重命名后的文件:', resolvedFiles.map(f => f.relativePath))
    console.log('[DEBUG] 冲突处理模式:', conflictMode.value)
    console.log('[DEBUG] 重命名后的文件数:', resolvedFiles.length)
    
    // 执行上传
    await executeUpload(resolvedFiles, conflictMode.value)
    
    // 清空状态
    pendingFiles.value = []
    conflicts.value = []
}

/**
 * 确认创建文件夹
 */
async function confirmCreateFolder() {
    if (!newFolderName.value || !newFolderName.value.trim()) {
        toast.warning(t('knowledge.upload.folderNameEmpty'))
        return
    }

    // 前端验证
    const validation = validateFileName(newFolderName.value.trim())
    if (!validation.valid) {
        toast.warning(validation.message || '')
        return
    }

    createFolderLoading.value = true
    try {
        // 目标目录由调用方给出（树选中项）。此前这里恒传 null，导致在任何子目录里
        // 新建文件夹都落到根目录——左树右内容上线后必须按选中目录创建。
        await kbStore.createFolder(
            props.kbId,
            newFolderName.value.trim(),
            props.targetFolderId ?? null,
        )
        
        toast.success(t('knowledge.upload.folderCreateSuccess'))
        showCreateFolderDialog.value = false
        newFolderName.value = ''
        
        // 通知父组件刷新
        emit('folder-created')
    } catch (error) {
        toast.error(getErrorMessage(error) || t('knowledge.upload.folderCreateFailed'))
    } finally {
        createFolderLoading.value = false
    }
}

/**
 * 验证文件或文件夹名称
 */
function validateFileName(name: string): { valid: boolean; message?: string } {
    if (!name || name.trim() === '') {
        return { valid: false, message: t('knowledge.upload.nameEmpty') }
    }

    if (name.length > 255) {
        return { valid: false, message: t('knowledge.upload.nameTooLong') }
    }

    // 不允许的字符：/ \ : * ? " < > | 以及控制字符
    const invalidChars = /[\\/:*?"<>|\x00-\x1f\x7f]/
    if (invalidChars.test(name)) {
        return { 
            valid: false, 
            message: t('knowledge.upload.nameInvalidChars')
        }
    }

    // Windows 保留名称检查
    const reservedNames = [
        'CON', 'PRN', 'AUX', 'NUL',
        'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
        'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
    ]
    if (reservedNames.includes(name.toUpperCase())) {
        return { valid: false, message: t('knowledge.upload.nameReserved', { name }) }
    }

    // 不允许以空格或点号开头/结尾
    if (name.startsWith(' ') || name.endsWith(' ') || 
        name.startsWith('.') || name.endsWith('.')) {
        return { valid: false, message: t('knowledge.upload.nameStartEnd') }
    }

    return { valid: true }
}

// ========== Lifecycle ==========
onUnmounted(() => {
    // 组件卸载时的清理工作(如需要)
})
</script>

<style scoped>
/* 所有样式已使用 Tailwind CSS */

/* 上传按钮图标样式 */
.upload-btn :deep(.btn-icon) {
    width: 18px;
    height: 18px;
    margin-right: 6px;
    display: inline-block;
    vertical-align: middle;
}
</style>
