<template>
  <div v-if="images.length" class="tool-image-grid" :class="{ 'tool-image-grid--after': after }">
    <img v-for="(img, index) in images" :key="img.url || img.previewUrl || index"
      :src="thumbSrc[index]" :alt="img.name || 'image'"
      class="tool-image-thumb" decoding="async" @click="open(index)" />
  </div>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue';
import { useImageViewerStore } from '@/stores/imageViewer';
import type { FileRef } from '@/types/stream/content-block.types';
import { resolveMarkdownImageTarget } from '@/utils/markdownImages';
import {
  loadImageObjectUrl,
  peekImageObjectUrl,
  type ImageFetchTarget,
} from '@/utils/markdownImageLoader';

/**
 * 工具产出图片缩略图（tool-result.images）。
 * 由调用方决定位置：通用 IO 行放在"输出"段内；定制卡片行放在卡片之后。
 * 点击缩略图打开大图预览（原图优先，缺失时回退缩略图）。
 *
 * 取图改为 blob：此前 `toResourceUrl` 会把 `?token=<JWT>` 拼进 URL，
 * 工具产图与正文图片同样存在凭证泄漏问题，这里一并收敛。
 *
 * 生命周期绑会话（见 markdownImageLoader 说明）：卡片卸载不释放 blob，
 * 只有离开会话时才整批回收，所以这里不需要引用计数。
 */
const props = defineProps<{
  images: FileRef[];
  /** 挂在定制卡片之后时补上间距（通用 IO 输出区内不需要） */
  after?: boolean;
}>();

const imageViewer = useImageViewerStore()

/** 每张图的 blob URL（与 images 下标对齐） */
const thumbSrc = ref<string[]>([]);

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
    // 命中缓存同步返回；未命中则取字节（同会话同路径只请求一次）
    next[i] = peekImageObjectUrl(target) ?? (await loadImageObjectUrl(target).catch(() => ''));
  }
  thumbSrc.value = next;
}

watch(
  () => props.images,
  () => {
    thumbSrc.value = [];
    void hydrate();
  },
  { immediate: true, deep: false },
);

const open = (index: number): void => {
  // 工具产出的一组图片交给全局查看器：本网格被折叠/卸载都不影响预览。
  // thumbSrc 里可能有空串（取字节失败的图），过滤后下标会前移，需要重算。
  const usable: string[] = []
  let start = 0
  thumbSrc.value.forEach((url, i) => {
    if (!url) return
    if (i === index) start = usable.length
    usable.push(url)
  })
  imageViewer.open(usable, start)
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
