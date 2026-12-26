<template>
    <div class="file-item flex items-center relative" :class="{ 'cursor-pointer': clickable }"
        @mouseenter="close_button_visible = true" @click="handleClick" @mouseleave="close_button_visible = false">
        <!-- 上传进度遮罩层：黑色遮罩的覆盖比例随进度从 100% 收到 0%（贴在顶边向上收起，图片自下而上露出） -->
        <div v-if="showProgressOverlay"
            class="upload-progress-overlay absolute inset-0 rounded-lg overflow-hidden z-10"
            role="progressbar" :aria-label="progressText" aria-valuemin="0" aria-valuemax="100"
            :aria-valuenow="progressPercentage">
            <div class="upload-progress-mask absolute inset-x-0 top-0 bg-black/60"
                :style="{ height: remainingPercentage + '%' }"></div>
        </div>

        <template v-if="type === 'image'">
            <div class="image-preview w-15 h-15 rounded-lg overflow-hidden">
                <img :src="previewUrl" class="w-full h-full object-cover" />
            </div>
        </template>
        <template v-else>
            <div
                class="flex items-center px-2 py-1.5  bg-gray-50 border rounded-lg transition-all duration-200 hover:bg-gray-100 hover:border-gray-300"
                :class="isFailed ? 'border-red-300 bg-red-50/60' : 'border-gray-200'">
                <div class="file-icon mr-2 text-gray-500 flex items-center w-8 h-8">
                    <img :src="fileIcon" class="w-full h-full">
                </div>
                <div class="file-info flex-1 min-w-32 max-w-40 ">
                    <div class="file-name text-sm font-medium truncate"
                        :class="isFailed ? 'text-red-600' : 'text-gray-700'">{{ name }}</div>
                    <div class="file-details text-xs" :class="isFailed ? 'text-red-500' : 'text-gray-500'">
                        <template v-if="isFailed">{{ uploadError || t('chat.input.uploadFailed') }}</template>
                        <template v-else>{{ detailsText }}</template>
                    </div>
                </div>
            </div>
        </template>
        <div v-if="closable && !isUploading"
            class="file-remove absolute -top-1 -right-1 w-4 h-4 rounded-full bg-red-500 text-white flex items-center justify-center cursor-pointer transition-all duration-200 hover:bg-red-600 hover:scale-110"
            v-show="close_button_visible" @click="removeFile">
            <CloseThinIcon width="14" height="14" />
        </div>
    </div>
</template>

<script setup lang="ts">
import CloseThinIcon from '@/assets/icons/ui/close-thin.svg?component'
import { ref, computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { getFileIconByExt } from '@/composables/useFileIcon'

// Props 类型化
const props = defineProps<{
    name?: string;
    type?: string;
    ext?: string;
    size?: number;
    previewUrl?: string;
    closable?: boolean;
    clickable?: boolean;
    uploadProgress?: number; // 上传进度 0-100
    uploadStatus?: 'queued' | 'uploading' | 'uploaded' | 'failed'; // 上传状态
    uploadError?: string; // 上传失败原因（uploadStatus='failed' 时展示）
}>()

// Emits 类型化
const emit = defineEmits<{
    close: []
    click: []
}>()
const close_button_visible = ref(false)
const { t } = useI18n()

// 计算属性：是否正在上传
const isUploading = computed(() => {
    return props.uploadStatus === 'uploading' || props.uploadStatus === 'queued'
})

// 计算属性：是否上传失败（失败项保留在列表里，可再次发送以重试）
const isFailed = computed(() => props.uploadStatus === 'failed')

// 计算属性：是否显示进度遮罩
const showProgressOverlay = computed(() => {
    return isUploading.value && props.uploadProgress !== undefined
})

// 计算属性：进度百分比（夹在 0–100，避免异常值把遮罩撑出界）
const progressPercentage = computed(() => {
    return Math.min(100, Math.max(0, props.uploadProgress ?? 0))
})

// 遮罩剩余比例：0% 时盖满缩略图，100% 时完全收起
const remainingPercentage = computed(() => {
    return 100 - progressPercentage.value
})

// 计算属性：进度文本
const progressText = computed(() => {
    if (props.uploadStatus === 'queued') {
        return t('ui.fileItem.waitingUpload')
    }
    return t('ui.fileItem.uploading', { progress: progressPercentage.value })
})

// 计算属性：根据文件类型返回对应的图标 - 类型化（统一走 vscode-icons 彩色图标体系）
const fileIcon = computed((): string => {
    const lowerType = props.ext?.toLowerCase() || ''
    return getFileIconByExt(lowerType)
})

// 格式化文件大小 - 类型化
const formatFileSize = (bytes: number | undefined): string => {
    if (!bytes || bytes === 0) return '0 B';
    const k = 1024;
    const sizes: string[] = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
};

// 副标题：扩展名 + 大小。无扩展名的文件（Makefile 之类）只显示大小，不留悬空分隔符
const detailsText = computed(() => {
    const size = formatFileSize(props.size);
    return props.ext ? `${props.ext} · ${size}` : size;
});

// 移除文件 - 类型化
const removeFile = (): void => {
    emit('close')
}

// 处理点击 - 类型化
const handleClick = (): void => {
    if (!props.clickable) return
    emit('click')
}
</script>

<style scoped>
.upload-progress-overlay {
    animation: fadeIn 0.2s ease-in;
}

.upload-progress-mask {
    transition: height 0.3s ease-out;
}

@keyframes fadeIn {
    from {
        opacity: 0;
    }

    to {
        opacity: 1;
    }
}
</style>