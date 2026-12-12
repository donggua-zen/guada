<template>
  <!-- 右侧面板开关：不用实心底或彩色图形，箭头方向表达展开/收起。 -->
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <path d="M15 4v16" />
    <path :d="expanded ? 'M7 9l3 3-3 3' : 'M10 9l-3 3 3 3'" />
  </svg>
</template>

<script setup lang="ts">
defineProps<{ expanded?: boolean }>()
</script>
