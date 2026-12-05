<script setup lang="ts">
/**
 * 全局图片查看器宿主。
 *
 * 挂在 App 根部（与 GdDialogHost / GdToastHost 同级），全应用只有一个实例。
 * 查看器内部用 `<Teleport to="body">`，所以放哪都不影响层叠；关键是它不再
 * 隶属任何对话容器，容器卸载不会把它带走。
 */
import { storeToRefs } from 'pinia'
import { useImageViewerStore } from '@/stores/imageViewer'
import GdImageViewer from './GdImageViewer.vue'

const store = useImageViewerStore()
const { visible, urls, index } = storeToRefs(store)

function handleVisible(value: boolean): void {
  if (value) visible.value = true
  else store.close()
}
</script>

<template>
  <GdImageViewer
    :visible="visible"
    :urls="urls"
    :initial-index="index"
    @update:visible="handleVisible"
    @close="store.close()"
  />
</template>
