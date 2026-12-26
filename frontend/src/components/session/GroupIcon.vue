<template>
  <span v-if="emoji" class="group-emoji" aria-hidden="true">
    <span>{{ emoji.glyph }}</span>
  </span>
  <component v-else :is="icon.component" :style="{ color: groupIconColor(icon.color) }" />
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { getGroupEmoji } from '@/utils/groupEmoji'
import { decodeGroupIcon, groupIconColor } from '@/utils/groupIcon'

const props = defineProps<{ icon?: string | null }>()
const emoji = computed(() => getGroupEmoji(props.icon))
const icon = computed(() => decodeGroupIcon(props.icon))
</script>

<style scoped>
/* 和 SVG 共用调用方的尺寸、定位与 hover 淡出，字形随 14/16/20px 容器缩放。 */
.group-emoji {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  container-type: inline-size;
  font-family: 'Apple Color Emoji', 'Segoe UI Emoji', 'Noto Color Emoji', sans-serif;
  line-height: 1;
}
.group-emoji > span {
  font-size: 100cqw;
}
</style>
