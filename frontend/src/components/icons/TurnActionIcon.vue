<template>
  <!-- 为操作栏原生 16px 绘制，避免混合尺寸图标缩放导致线宽不一致。 -->
  <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"
    fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"
    aria-hidden="true" focusable="false" :data-turn-action-icon="name">
    <template v-if="name === 'copy'">
      <path :d="copyIconPath" />
      <rect v-bind="copyIconRect" />
    </template>
    <path v-else-if="name === 'regenerate'" d="M13.1 6A5.25 5.25 0 1 0 13.2 9.5M13.5 2.5v4h-4" />
    <template v-else-if="name === 'branch'">
      <path d="M4.5 5v6M4.5 9h4a3 3 0 0 0 3-3V5" />
      <circle cx="4.5" cy="3.5" r="1.5" />
      <circle cx="11.5" cy="3.5" r="1.5" />
      <circle cx="4.5" cy="12.5" r="1.5" />
    </template>
    <g v-else-if="name === 'more'" fill="currentColor" stroke="none">
      <circle cx="3.5" cy="8" r=".875" />
      <circle cx="8" cy="8" r=".875" />
      <circle cx="12.5" cy="8" r=".875" />
    </g>
    <path v-else-if="name === 'usage'" d="M2.5 3.5v9a1 1 0 0 0 1 1h10M6 10V7M9.5 10V3M13 10V5" />
    <template v-else-if="name === 'clock'">
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 4.5V8l2.5 1.5" />
    </template>
    <path v-else-if="name === 'speaker'" d="M7.75 2.5 4 6H2v4h2l3.75 3.5zM10.25 5.5c1.35 1.4 1.35 3.6 0 5M12 3.25c2.6 2.65 2.6 6.85 0 9.5" />
    <path v-else-if="name === 'edit'" d="m9.5 3.5 3 3M3 10l7.5-7.5a1.4 1.4 0 0 1 2 0l1 1a1.4 1.4 0 0 1 0 2L6 13l-3.5.5z" />
    <path v-else-if="name === 'delete'" d="M2.5 4.5h11M6 4.5v-2h4v2M4 4.5l.5 8a1 1 0 0 0 1 1h5a1 1 0 0 0 1-1l.5-8M6.5 7.5v3M9.5 7.5v3" />
  </svg>
</template>

<script setup lang="ts">
import { copyIconPath, copyIconRect } from './codeActionIcons';

defineProps<{
  name: 'copy' | 'regenerate' | 'branch' | 'more' | 'usage' | 'clock' | 'speaker' | 'edit' | 'delete';
}>();
</script>
