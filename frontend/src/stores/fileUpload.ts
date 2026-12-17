// stores/fileUpload.ts
import { defineStore } from 'pinia'
import { ref, type Ref } from 'vue'
import type { AxiosError } from 'axios'
import type { KBFile } from './knowledgeBase'
import { t } from '@/locales'

import { generateUuid } from '@/utils/uuid'
import { toast } from '@/components/ui/toastService';

/**
 * 文件上传任务(仅负责上传阶段)
 */
export interface UploadTask {
    id: string // 临时 ID(用于前端追踪)
    fileId: string // 数据库文件 ID(上传完成后更新)
    fileName: string
    fileSize: number
    fileType: string
    fileExtension?: string
    status: 'queued' | 'uploading' | 'uploaded' | 'failed'  // 只包含上传阶段的状态
    /** 同名/同内容已存在时的服务端策略（默认 keep-both，覆盖=overwrite） */
    onDuplicate?: 'overwrite' | 'keep-both' | 'skip'
    progress: number
    currentStep: string | null
    errorMessage: string | null
    uploadedAt: string
    processedAt: string | null
    knowledgeBaseId: string
    timerId?: ReturnType<typeof setTimeout>
    rawFile?: File // 原始文件对象(用于延迟上传)
    relativePath?: string // 相对路径(用于文件夹上传)
    createdAt: number // 创建时间戳(用于队列排序)
    serverFileRecord?: KBFile // 后端返回的完整文件记录
    onProgressUpdate?: (status: UploadTask) => void  // 进度更新回调
}

/**
 * 文件上传 Store
 * 
 * 专门处理文件上传和进度轮询
 */
export const useFileUploadStore = defineStore('fileUpload', () => {
    // ========== 状态 ==========

    /** 所有上传任务 */
    const uploadTasks: Ref<Map<string, UploadTask>> = ref(new Map())

    /** 最大并发上传数 */
    const MAX_CONCURRENT_UPLOADS = 3


    // ========== Actions ==========

    /**
     * 添加上传任务
     */
    function addUploadTask(task: Omit<UploadTask, 'status' | 'progress' | 'currentStep' | 'errorMessage'> & { rawFile?: File }) {
        const newTask: UploadTask = {
            ...task,
            status: 'queued', // 初始状态为排队中
            progress: 0,
            currentStep: t('chat.upload.waiting'),
            errorMessage: null
        }

        uploadTasks.value.set(task.id, newTask)

        return newTask
    }

    /**
     * 更新上传任务状态
     */
    function updateUploadStatus(
        taskId: string,
        updates: Partial<Pick<UploadTask, 'status' | 'progress' | 'currentStep' | 'errorMessage' | 'processedAt'>>
    ) {
        const task = uploadTasks.value.get(taskId)
        if (task) {
            Object.assign(task, updates)
        }
    }

    /**
     * 获取上传任务
     */
    function getUploadTask(fileId: string): UploadTask | undefined {
        return uploadTasks.value.get(fileId)
    }

    /**
     * 获取所有上传任务列表
     */
    function getAllUploadTasks(): UploadTask[] {
        return Array.from(uploadTasks.value.values())
    }

    /**
     * 获取指定知识库的上传任务
     */
    function getTasksByKB(knowledgeBaseId: string): UploadTask[] {
        return Array.from(uploadTasks.value.values()).filter(
            task => task.knowledgeBaseId === knowledgeBaseId
        )
    }

    /**
     * 清除上传任务
     */
    function clearUploadTask(taskId: string) {
        uploadTasks.value.delete(taskId)
    }


    /**
     * 获取当前正在上传的任务数量
     */
    function getUploadingCount(): number {
        return Array.from(uploadTasks.value.values()).filter(
            task => task.status === 'uploading'
        ).length
    }

    /**
     * 获取待上传队列中的任务
     */
    function getQueuedTasks(): UploadTask[] {
        return Array.from(uploadTasks.value.values()).filter(
            task => task.status === 'queued'
        ).sort((a, b) => {
            // 按创建时间排序
            return a.createdAt - b.createdAt
        })
    }

    /**
     * 处理上传队列,自动启动待上传的任务
     */
    function processUploadQueue() {
        const uploadingCount = getUploadingCount()
        const availableSlots = MAX_CONCURRENT_UPLOADS - uploadingCount

        if (availableSlots <= 0) {
            return // 没有可用槽位
        }

        const queuedTasks = getQueuedTasks()
        const tasksToStart = queuedTasks.slice(0, availableSlots)

        console.log(`[DEBUG] 处理上传队列: 当前上传 ${uploadingCount}/${MAX_CONCURRENT_UPLOADS}, 待上传 ${queuedTasks.length}, 准备启动 ${tasksToStart.length} 个`)

        // 启动待上传的任务
        tasksToStart.forEach(task => {
            if (task.rawFile) {
                console.log(`[DEBUG] 从队列启动上传: ${task.fileName}`)
                // 关键修复:使用任务中保存的回调函数
                executeUpload(task, task.rawFile, task.onProgressUpdate)
            }
        })
    }

    /**
     * 执行实际的上传操作
     */
    async function executeUpload(task: UploadTask, file: File, onProgressUpdate?: (status: UploadTask) => void) {
        const relativePath = task.relativePath || task.fileName
        await executeUploadWithPath(task, file, relativePath, onProgressUpdate)
    }

    /**
     * 执行带路径的上传
     */
    async function executeUploadWithPath(
        task: UploadTask,
        file: File,
        relativePath: string,
        onProgressUpdate?: (status: UploadTask) => void
    ) {
        try {
            // 更新状态为上传中
            updateUploadStatus(task.id, {
                status: 'uploading',
                progress: 0,
                currentStep: t('chat.upload.preparing')
            })
            onProgressUpdate?.(task)

            // 使用 axios 直接调用以获取上传进度
            const { default: axios } = await import('axios')
            const formData = new FormData()
            formData.append('file', file)
            formData.append('relativePath', relativePath) // 附加相对路径
            // 冲突策略随请求发送；缺省 keep-both（服务端还会对同名做自动改名）
            formData.append('onDuplicate', task.onDuplicate ?? 'keep-both')

            try {
                // 使用 apiService 的 baseURL 构造完整 URL
                const { apiService } = await import('@/services/ApiService')
                const uploadUrl = `${apiService.baseURL}/knowledge-bases/${task.knowledgeBaseId}/files/upload`
                
                const response = await axios.post(
                    uploadUrl,
                    formData,
                    {
                        headers: {
                            'Content-Type': 'multipart/form-data',
                        },
                        // 会话 Cookie 由浏览器自动携带（HttpOnly，页面拿不到）
                        withCredentials: true,
                        onUploadProgress: (progressEvent) => {
                            if (!progressEvent.total) return

                            const percentCompleted = Math.round(
                                (progressEvent.loaded * 100) / progressEvent.total
                            )

                            // 更新上传进度
                            updateUploadStatus(task.id, {
                                status: 'uploading',
                                progress: percentCompleted,
                                currentStep: t('chat.upload.uploading', { pct: percentCompleted })
                            })
                            onProgressUpdate?.(task)
                        }
                    }
                )

                // 上传成功,更新为真实 ID 和状态
                const taskToUpdate = uploadTasks.value.get(task.id)
                if (taskToUpdate) {
                    taskToUpdate.fileId = response.data.id
                    taskToUpdate.status = 'uploaded'
                    taskToUpdate.progress = 100
                    taskToUpdate.currentStep = t('chat.upload.completed')
                    taskToUpdate.serverFileRecord = response.data  // 保存后端返回的完整文件记录
                    onProgressUpdate?.(taskToUpdate)
                }

                // 内容重复提示：后端按 content_hash 判定（此前该字段只写不读，重复上传会
                // 重复解析/嵌入并让检索出重复条目）。默认策略仍会新建，所以这里只提示。
                if (response.data?.duplicateOf) {
                    toast.warning(t('knowledge.file.duplicateContent', { name: task.fileName }))
                }

                // 关键:上传完成后,处理队列中的下一个任务
                console.log(`[DEBUG] 上传完成: ${task.fileName}, 检查队列...`)
                setTimeout(() => processUploadQueue(), 100)
            } catch (error) {
                console.error('上传失败:', error)
                updateUploadStatus(task.id, {
                    status: 'failed',
                    errorMessage: (error as AxiosError<{ detail?: string }>).response?.data?.detail || t('common.uploadFailed')
                })
                onProgressUpdate?.(task)
                setTimeout(() => processUploadQueue(), 100)
                throw error
            }
        } catch (error) {
            console.error('执行上传失败:', error)
            throw error
        }
    }

    /**
     * 上传文件到知识库(支持并发控制)
     */
    async function uploadToKnowledgeBase(
        kbId: string,
        file: File,
        _onProgressUpdate?: (status: UploadTask) => void
    ) {
        try {
            // 从文件名提取扩展名
            const fileName = file.name
            const fileExtension = fileName.includes('.') ? fileName.split('.').pop()! : ''

            // 创建初始任务(queued 状态)
            const task = addUploadTask({
                id: generateUuid(),
                fileId: 'pending',
                fileName: fileName,
                fileSize: file.size,
                fileType: file.type || 'unknown',
                fileExtension: fileExtension,
                uploadedAt: new Date().toISOString(),
                processedAt: null,
                knowledgeBaseId: kbId,
                rawFile: file, // 保存原始文件用于后续上传
                createdAt: Date.now() // 记录创建时间
            })

            console.log(`[DEBUG] 添加上传任务: ${fileName}, 当前队列长度: ${uploadTasks.value.size}`)

            // 立即尝试处理队列(如果还有可用槽位,会立即开始上传)
            processUploadQueue()

            return task
        } catch (error) {
            console.error('添加上传任务失败:', error)
            throw error
        }
    }

    /**
     * 上传文件到知识库(带相对路径,支持并发控制)
     */
    async function uploadToKnowledgeBaseWithPath(
        kbId: string,
        file: File,
        relativePath: string,
        onProgressUpdate?: (status: UploadTask) => void,
        /**
         * 冲突策略。**必须显式传给服务端**：不传时后端默认 keep-both，
         * 用户在冲突弹窗里点"覆盖"就完全失效（历史 bug：表现为点了覆盖还是重复）。
         */
        onDuplicate: 'overwrite' | 'keep-both' | 'skip' = 'keep-both',
    ) {
        try {
            // 从文件名提取扩展名
            const fileName = file.name
            const fileExtension = fileName.includes('.') ? fileName.split('.').pop()! : ''

            // 创建初始任务(queued 状态),将 relativePath 绑定到任务上
            const task = addUploadTask({
                id: generateUuid(),
                fileId: 'pending',
                fileName: fileName,
                fileSize: file.size,
                fileType: file.type || 'unknown',
                fileExtension: fileExtension,
                uploadedAt: new Date().toISOString(),
                processedAt: null,
                knowledgeBaseId: kbId,
                rawFile: file,
                relativePath: relativePath,  // 关键:将路径绑定到任务
                createdAt: Date.now(), // 记录创建时间
                onDuplicate,
                onProgressUpdate  // 关键修复:保存回调函数
            })

            console.log(`[DEBUG] 添加上传任务(带路径): ${relativePath}`)

            // 关键修复:不再直接调用 executeUploadWithPath,而是加入队列
            // 立即尝试处理队列(如果还有可用槽位,会立即开始上传)
            processUploadQueue()

            return task
        } catch (error) {
            console.error('添加上传任务失败:', error)
            throw error
        }
    }

    /**
     * 获取上传统计信息
     */
    function getUploadStats(): {
        total: number
        queued: number
        uploading: number
        uploaded: number
        failed: number
    } {
        const allTasks = Array.from(uploadTasks.value.values())

        return {
            total: allTasks.length,
            queued: allTasks.filter(t => t.status === 'queued').length,
            uploading: allTasks.filter(t => t.status === 'uploading').length,
            uploaded: allTasks.filter(t => t.status === 'uploaded').length,  // 已上传完成
            failed: allTasks.filter(t => t.status === 'failed').length
        }
    }

    /**
     * 上传文件到会话(用于聊天消息中的文件,支持进度反馈)
     */
    async function uploadToSession(
        sessionId: string,
        file: File,
        onProgressUpdate?: (status: UploadTask) => void
    ) {
        try {
            // 从文件名提取扩展名
            const fileName = file.name
            const fileExtension = fileName.includes('.') ? fileName.split('.').pop()! : ''

            // 创建初始任务(queued 状态)
            const task = addUploadTask({
                id: generateUuid(),
                fileId: 'pending',
                fileName: fileName,
                fileSize: file.size,
                fileType: file.type || 'unknown',
                fileExtension: fileExtension,
                uploadedAt: new Date().toISOString(),
                processedAt: null,
                knowledgeBaseId: sessionId, // 这里复用字段存储 sessionId
                rawFile: file, // 保存原始文件用于后续上传
                createdAt: Date.now() // 记录创建时间
            })

            console.log(`[DEBUG] 添加会话文件上传任务: ${fileName}`)

            // 立即执行上传(会话文件不需要队列控制,直接上传)
            await executeSessionUpload(task, file, onProgressUpdate)

            return task
        } catch (error) {
            console.error('添加会话文件上传任务失败:', error)
            throw error
        }
    }

    /**
     * 执行会话文件上传(带进度反馈)
     */
    async function executeSessionUpload(
        task: UploadTask,
        file: File,
        onProgressUpdate?: (status: UploadTask) => void
    ) {
        try {
            // 更新状态为上传中
            updateUploadStatus(task.id, {
                status: 'uploading',
                progress: 0,
                currentStep: t('chat.upload.preparing')
            })
            onProgressUpdate?.(task)

            // 使用 axios 直接调用以获取上传进度
            const { default: axios } = await import('axios')
            const formData = new FormData()
            formData.append('file', file, file.name)

            // 使用 apiService 的 baseURL 构造完整 URL
            const { apiService } = await import('@/services/ApiService')
            const uploadUrl = `${apiService.baseURL}/sessions/${task.knowledgeBaseId}/files`

            const response = await axios.post(
                uploadUrl,
                formData,
                {
                    headers: {
                        'Content-Type': 'multipart/form-data',
                    },
                    // 会话 Cookie 由浏览器自动携带（HttpOnly，页面拿不到）
                    withCredentials: true,
                    onUploadProgress: (progressEvent) => {
                        if (!progressEvent.total) return

                        const percentCompleted = Math.round(
                            (progressEvent.loaded * 100) / progressEvent.total
                        )

                        // 更新上传进度
                        updateUploadStatus(task.id, {
                            status: 'uploading',
                            progress: percentCompleted,
                            currentStep: t('chat.upload.uploading', { pct: percentCompleted })
                        })
                        onProgressUpdate?.(task)
                    }
                }
            )

            // 上传成功,更新为真实 ID 和状态
            const taskToUpdate = uploadTasks.value.get(task.id)
            if (taskToUpdate) {
                taskToUpdate.fileId = response.data.id
                taskToUpdate.status = 'uploaded'
                taskToUpdate.progress = 100
                taskToUpdate.currentStep = t('chat.upload.completedShort')
                taskToUpdate.processedAt = new Date().toISOString()
                onProgressUpdate?.(taskToUpdate)

                // 延迟清除任务(让用户看到完成状态)
                setTimeout(() => {
                    clearUploadTask(task.id)
                }, 2000)
            }

            return response.data
        } catch (error) {
            console.error('会话文件上传失败:', error)
            updateUploadStatus(task.id, {
                status: 'failed',
                errorMessage: (error as AxiosError<{ detail?: string }>).response?.data?.detail || t('common.uploadFailed')
            })
            onProgressUpdate?.(task)
            throw error
        }
    }


    /**
     * 将上传任务转换为 KBFile 格式
     */
    function taskToFileRecord(task: UploadTask): KBFile {
        return {
            id: task.fileId,  // 关键修复:使用后端返回的真实 ID，而非临时 ID
            knowledgeBaseId: task.knowledgeBaseId,
            fileName: task.fileName,
            displayName: task.fileName,
            fileSize: task.fileSize,
            fileType: task.fileType,
            fileExtension: task.fileExtension || '',
            contentHash: '',  // 上传任务没有 contentHash
            relativePath: task.relativePath || null,  // 关键修复:使用任务的 relativePath
            parentFolderId: null,
            isDirectory: false,
            processingStatus: task.status as KBFile['processingStatus'],
            progressPercentage: task.progress,
            currentStep: task.currentStep,
            errorMessage: task.errorMessage,
            totalChunks: 0,
            totalTokens: 0,
            uploadedAt: task.uploadedAt,
            processedAt: task.processedAt
        }
    }



    // ========== 返回公共属性 ==========

    return {
        // State
        uploadTasks,

        // Actions
        addUploadTask,
        updateUploadStatus,
        getUploadTask,
        getAllUploadTasks,
        getTasksByKB,
        clearUploadTask,
        uploadToKnowledgeBase,
        uploadToKnowledgeBaseWithPath,
        uploadToSession,
        getUploadStats,
        taskToFileRecord,
    }
})
