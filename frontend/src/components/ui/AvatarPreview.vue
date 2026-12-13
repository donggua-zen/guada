<template>
    <!-- fragment 根不会自动继承调用方的尺寸与 class -->
    <div v-bind="$attrs" class="avatar-upload-container flex flex-col items-center justify-center">
        <Avatar v-tooltip="t('common.avatarCrop.change')" class="avatar-preview w-20 h-20 cursor-pointer hover:opacity-80 transition-opacity"
            @click="avatarInput?.click()" :src="previewUrl || src" :type="type" :name="name" />
        <input ref="avatarInput" type="file" accept="image/*" hidden @change="handleAvatarChanged">
    </div>
    <GdDialog v-model="showCropModal" class="avatar-crop-dialog" :title="t('common.avatarCrop.title')"
        size="md" :close-on-click-modal="false" @closed="clearCrop">
        <div class="avatar-editor">
            <div class="crop-stage">
                <Cropper v-if="cropImageSrc" :key="cropImageSrc" ref="cropperAvatar" class="avatar-cropper"
                    :src="cropImageSrc" image-restriction="fit-area" default-boundaries="fill"
                    :stencil-props="{ aspectRatio: 1, movable: true, resizable: true }"
                    :canvas="{ width: 500, height: 500 }" :min-width="1" :min-height="1"
                    :transitions="false" :debounce="false" :transition-time="0" :round-result="false"
                    @change="syncCrop" @error="imageFailed" />
                <span v-if="!selection" class="crop-loading">{{ t('common.viewer.loading') }}</span>
            </div>
            <div class="crop-tools">
                <GdButton text circle :disabled="!selection || zoomPercent <= 100" :title="t('common.viewer.zoomOut')"
                    :aria-label="t('common.viewer.zoomOut')" @click="setZoom(zoomPercent - 25)">
                    <Subtract16Regular class="size-4" />
                </GdButton>
                <label class="min-w-0 flex-1">
                    <span class="sr-only">{{ t('common.avatarCrop.zoom') }}</span>
                    <GdSlider :model-value="zoomPercent" :min="100" :max="MAX_ZOOM" :show-tooltip="false"
                        :disabled="!selection" @update:model-value="setZoom" />
                </label>
                <GdButton text circle :disabled="!selection || zoomPercent >= MAX_ZOOM" :title="t('common.viewer.zoomIn')"
                    :aria-label="t('common.viewer.zoomIn')" @click="setZoom(zoomPercent + 25)">
                    <Add16Regular class="size-4" />
                </GdButton>
                <span class="crop-percent">{{ zoomPercent }}%</span>
                <GdButton text circle :disabled="!selection" :title="t('common.viewer.rotate')"
                    :aria-label="t('common.viewer.rotate')" @click="cropperAvatar?.rotate(90)">
                    <ArrowRotateClockwise16Regular class="size-4" />
                </GdButton>
                <GdButton text circle :disabled="!selection" :title="t('common.avatarCrop.reset')"
                    :aria-label="t('common.avatarCrop.reset')" @click="cropperAvatar?.reset()">
                    <ArrowCounterclockwise16Regular class="size-4" />
                </GdButton>
            </div>
        </div>
        <template #footer>
            <div class="flex items-center gap-2 w-full">
                <div class="crop-preview" :aria-label="t('common.avatarCrop.preview')" role="img">
                    <Preview v-if="selection" :image="selection.image" :coordinates="selection.coordinates"
                        :width="36" :height="36" />
                </div>
                <span class="preview-label">{{ t('common.avatarCrop.preview') }}</span>
                <GdButton class="ml-auto" @click="showCropModal = false">{{ t('common.cancel') }}</GdButton>
                <GdButton type="primary" :disabled="!selection" :loading="saving" @click="cropAvatar">
                    {{ t('common.avatarCrop.confirm') }}
                </GdButton>
            </div>
        </template>
    </GdDialog>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, watch } from 'vue'
import { Add16Regular, Subtract16Regular, ArrowRotateClockwise16Regular, ArrowCounterclockwise16Regular } from '@vicons/fluent'
import { Cropper, Preview, type CropperResult } from 'vue-advanced-cropper'
import 'vue-advanced-cropper/dist/style.css'
import { t } from '@/locales'
import Avatar from './Avatar.vue'
import GdDialog from './GdDialog.vue'
import GdButton from './GdButton.vue'
import GdSlider from './GdSlider.vue'
import { toast } from './toastService'

defineOptions({ inheritAttrs: false })
const props = defineProps<{
    src?: string
    type?: 'user' | 'assistant'
    name?: string
}>()
const emit = defineEmits<{ 'avatar-changed': [file: File] }>()

const avatarInput = ref<HTMLInputElement | null>(null)
const previewUrl = ref('')
const showCropModal = ref(false)
const cropImageSrc = ref('')
const cropFile = shallowRef<File | null>(null)
const cropperAvatar = ref<InstanceType<typeof Cropper> | null>(null)
const selection = shallowRef<CropperResult | null>(null)
const saving = ref(false)

// 100% 表示整图适应当前画布，而非原始像素。按实际可见区同步滚轮、双指和旋转后的倍率。
const MAX_ZOOM = 800
function zoomOf({ image, visibleArea }: CropperResult): number {
    const turned = image.transforms.rotate % 180 !== 0
    const width = turned ? image.height : image.width
    const height = turned ? image.width : image.height
    return 100 * Math.max(width / visibleArea.width, height / visibleArea.height)
}
const zoomPercent = computed(() => selection.value ? Math.round(zoomOf(selection.value)) : 100)

function syncCrop(result: CropperResult) {
    if (!result.visibleArea || !result.coordinates.width) return
    // CropperResult.canvas 是惰性 getter；交互中只传坐标给 Preview，确认时才绘制导出画布。
    selection.value = result
    if (zoomOf(result) > MAX_ZOOM + 1) setZoom(MAX_ZOOM)
}

function setZoom(percent: number) {
    const result = selection.value
    if (!result) return
    const { left, top, width, height } = result.coordinates
    const target = Math.max(100, Math.min(MAX_ZOOM, percent))
    cropperAvatar.value?.zoom(target / zoomOf(result), { left: left + width / 2, top: top + height / 2 })
}

function clearCrop() {
    if (cropImageSrc.value) URL.revokeObjectURL(cropImageSrc.value)
    cropImageSrc.value = ''
    cropFile.value = null
    selection.value = null
    saving.value = false
}

function clearPreview() {
    // 只回收本组件创建的 URL，父组件传入的 src 由调用方管理。
    if (previewUrl.value) URL.revokeObjectURL(previewUrl.value)
    previewUrl.value = ''
}
watch(() => props.src, clearPreview)
onUnmounted(() => {
    clearCrop()
    clearPreview()
})

function handleAvatarChanged(event: Event) {
    const target = event.target as HTMLInputElement
    const file = target.files?.[0]
    target.value = ''
    if (!file) return
    if (!file.type.startsWith('image/')) {
        toast.error(t('common.avatarCrop.invalid'))
        return
    }
    if (file.size > 5 * 1024 * 1024) {
        toast.error(t('common.avatarCrop.tooLarge'))
        return
    }
    clearCrop()
    cropFile.value = file
    cropImageSrc.value = URL.createObjectURL(file)
    showCropModal.value = true
}

function imageFailed() {
    showCropModal.value = false
    toast.error(t('common.imageLoadFailed'))
}

function cropAvatar() {
    const file = cropFile.value
    if (!file || !selection.value || saving.value) return
    const canvas = cropperAvatar.value?.getResult().canvas
    if (!canvas) {
        toast.error(t('common.avatarCrop.failed'))
        return
    }
    saving.value = true
    canvas.toBlob(blob => {
        if (cropFile.value !== file || !showCropModal.value) return
        saving.value = false
        if (!blob) {
            toast.error(t('common.avatarCrop.failed'))
            return
        }
        // Canvas 不支持的输入格式（例如 GIF）会回退为 PNG，文件后缀和 MIME 跟随实际编码。
        const name = blob.type === file.type ? file.name : `${file.name.replace(/\.[^.]+$/, '')}.png`
        const croppedFile = new File([blob], name, { type: blob.type })
        clearPreview()
        previewUrl.value = URL.createObjectURL(croppedFile)
        emit('avatar-changed', croppedFile)
        showCropModal.value = false
    }, file.type, 0.9)
}
</script>

<style scoped>
/* 弹窗给出确定高度，裁剪画布只占工具条之外的剩余空间，绝不由原图比例撑开。 */
:global(.gd-dialog.avatar-crop-dialog) {
    height: min(640px, 85dvh);
}
.avatar-editor {
    display: flex;
    flex-direction: column;
    height: 100%;
    gap: 10px;
}
.crop-stage {
    flex: 1;
    min-height: 0;
    position: relative;
    overflow: hidden;
    border-radius: var(--gd-size-surface-radius, 8px);
    background: var(--gd-color-surface-subtle);
    touch-action: none;
}
.crop-stage .avatar-cropper {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
}
.crop-stage :deep(.vue-advanced-cropper__background) {
    background: var(--gd-color-surface-subtle);
}
.crop-stage :deep(.vue-advanced-cropper__foreground) {
    opacity: 0.4;
}
.crop-loading {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    background: var(--gd-color-surface-subtle);
    color: var(--gd-color-text-gray);
}
.crop-tools {
    display: flex;
    align-items: center;
    gap: 4px;
}
.crop-percent, .preview-label {
    color: var(--gd-color-text-gray);
    font-size: 12px;
}
.crop-percent {
    min-width: 4ch;
    font-variant-numeric: tabular-nums;
    text-align: center;
}
.crop-preview {
    width: 36px;
    height: 36px;
    flex-shrink: 0;
    border-radius: 8px;
    overflow: hidden;
    background: var(--gd-color-surface-subtle);
}
@media (max-width: 360px) {
    .preview-label { display: none; }
    .crop-tools { gap: 0; }
}
</style>
