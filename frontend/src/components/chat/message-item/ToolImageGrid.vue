<template>
  <div v-if="images.length" class="tool-image-grid" :class="{ 'tool-image-grid--after': after }">
    <img v-for="(img, index) in images" :key="img.url || img.previewUrl || index"
      :src="thumbSrc[index]" :alt="img.name || 'image'"
      class="tool-image-thumb" decoding="async" @click="open(index)" />
    <GdImageViewer :visible="showViewer" :urls="viewerList"
      :initial-index="viewerIndex" @update:visible="showViewer = $event" @close="showViewer = false" />
  </div>
</template>

<script setup lang="ts">
import { ref, watch, onBeforeUnmount } from 'vue';
import GdImageViewer from '@/components/ui/GdImageViewer.vue';
import type { FileRef } from '@/types/stream/content-block.types';
import { resolveMarkdownImageTarget } from '@/utils/markdownImages';
import {
  loadImageObjectUrl,
  peekImageObjectUrl,
  releaseImageObjectUrl,
  type ImageFetchTarget,
} from '@/utils/markdownImageLoader';

/**
 * 工具产出图片缩略图（tool-result.images）。
 * 由调用方决定位置：通用 IO 行放在"输出"段内；定制卡片行放在卡片之后。
 * 点击缩略图打开大图预览（原图优先，缺失时回退缩略图）。
 *
 * 取图改为 blob：此前 `toResourceUrl` 会把 `?token=<JWT>` 拼进 URL，
 * 工具产图与正文图片同样存在凭证泄漏问题，这里一并收敛。
 */
const props = defineProps<{
  images: FileRef[];
  /** 挂在定制卡片之后时补上间距（通用 IO 输出区内不需要） */
  after?: boolean;
}>();

const showViewer = ref(false);
const viewerList = ref<string[]>([]);
const viewerIndex = ref(0);

/** 每张图的 blob URL（与 images 下标对齐） */
const thumbSrc = ref<string[]>([]);
/** 已持有的 loader 引用，卸载时逐个释放 */
const heldTargets: ImageFetchTarget[] = [];

function targetOf(image: FileRef, fallbackSession = ''): ImageFetchTarget | null {
  const raw = image.url || image.previewUrl;
  if (!raw) return null;
  const plan = resolveMarkdownImageTarget(raw, fallbackSession);
  return plan.target.kind === 'blob' ? plan.target : null;
}

async function hydrate() {
  const next: string[] = [];
  for (let i = 0; i < props.images.length; i += 1) {
    const image = props.images[i];
    const target = targetOf(image);
    // 外部地址/无地址：保持直连（不 fetch）
    if (!target) {
      next[i] = image.previewUrl || image.url || '';
      continue;
    }
    const cached = peekImageObjectUrl(target);
    if (cached) {
      next[i] = cached;
      continue;
    }
    heldTargets.push(target);
    try {
      next[i] = await loadImageObjectUrl(target);
    } catch {
      next[i] = '';
    }
  }
  thumbSrc.value = next;
}

function releaseAll() {
  while (heldTargets.length) {
    const target = heldTargets.pop();
    if (target) releaseImageObjectUrl(target);
  }
}

watch(
  () => props.images,
  () => {
    releaseAll();
    thumbSrc.value = [];
    void hydrate();
  },
  { immediate: true, deep: false },
);

onBeforeUnmount(releaseAll);

const open = (index: number): void => {
  viewerList.value = thumbSrc.value.filter((url) => !!url);
  if (viewerList.value.length === 0) return;
  viewerIndex.value = Math.min(
    Math.max(index, 0),
    viewerList.value.length - 1,
  );
  showViewer.value = true;
};
</script>

<style scoped>
.tool-image-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding: 4px 0 8px;
  max-height: 320px;
  overflow-y: auto;
}

.tool-image-grid--after {
  margin-top: 8px;
}

.tool-image-thumb {
  display: block;
  max-width: 160px;
  max-height: 120px;
  border: 1px solid var(--gd-color-border, rgba(0, 0, 0, 0.12));
  border-radius: 6px;
  object-fit: cover;
  cursor: zoom-in;
}
</style>
