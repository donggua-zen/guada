<template>
  <span
    v-if="inlineSvg"
    class="plugin-slot-icon"
    :style="boxStyle"
    aria-hidden="true"
    v-html="inlineSvg"
  />
  <img
    v-else-if="iconUrl && !failed"
    class="plugin-slot-icon object-contain"
    :src="iconUrl"
    :style="boxStyle"
    alt=""
    aria-hidden="true"
    draggable="false"
    @error="failed = true"
  />
  <PuzzlePiece20Regular v-else class="plugin-slot-icon" :style="boxStyle" />
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { PuzzlePiece20Regular } from '@vicons/fluent'

import { resolvePluginIconUrl } from '@/utils/pluginIcon'

/**
 * 插件 slot 图标：优先 meta.iconSvg（后端已清洗），否则 manifest 图标，
 * 加载失败回退拼图。标题栏和侧栏共用同一套取图规则。
 */
const props = withDefaults(
  defineProps<{
    pluginId: string
    rev?: string
    svg?: string
    size?: number
  }>(),
  {
    rev: '',
    svg: '',
    size: 16,
  },
)

const failed = ref(false)

watch(
  () => [props.pluginId, props.rev, props.svg],
  () => {
    failed.value = false
  },
)

const inlineSvg = computed(() => {
  const value = String(props.svg || '').trim()
  return value.startsWith('<svg') ? value : ''
})

const iconUrl = computed(() => resolvePluginIconUrl(props.pluginId, props.rev))

const boxStyle = computed(() => ({
  width: `${props.size}px`,
  height: `${props.size}px`,
}))
</script>

<style scoped>
.plugin-slot-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
}

.plugin-slot-icon :deep(svg) {
  width: 100%;
  height: 100%;
}
</style>
