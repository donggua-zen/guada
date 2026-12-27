<template>
  <!-- 常驻标题栏和悬浮侧栏共用同一个图标、命中盒与提示样式。 -->
  <button type="button" class="header-icon-btn sidebar-toggle" :aria-label="label" v-tooltip:bottom="label">
    <LeftBarIcon class="w-5 h-5" />
  </button>
</template>

<script setup lang="ts">
import LeftBarIcon from '@/assets/icons/misc/left-bar.svg?component'

defineProps<{ label: string }>()
</script>

<style scoped>
.sidebar-toggle {
  -webkit-app-region: no-drag;
}
</style>
