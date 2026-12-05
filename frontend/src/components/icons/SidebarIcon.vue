<template>
  <svg class="gd-sidebar-icon" xmlns="http://www.w3.org/2000/svg" width="20" height="20"
    viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.25"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
    <template v-if="name === 'new-task'">
      <rect class="icon-plane" x="3" y="3" width="14" height="14" rx="3" />
      <path d="M10 6.5v7M6.5 10h7" />
    </template>
    <template v-else-if="name === 'agent'">
      <rect class="icon-plane" x="2.5" y="4" width="15" height="12" rx="2" />
      <circle cx="6.75" cy="8" r="1.5" />
      <path d="M4.75 13a2 2 0 0 1 4 0M11.5 7.25h3M11.5 10h3M11.5 12.75h2" />
    </template>
    <template v-else-if="name === 'bot'">
      <path d="M10 5V2.75M2.5 9v4M17.5 9v4" />
      <rect class="icon-plane" x="4.5" y="5" width="11" height="11" rx="3" />
      <path d="M8 13h4" />
      <circle class="icon-solid" cx="7.75" cy="9" r=".85" />
      <circle class="icon-solid" cx="12.25" cy="9" r=".85" />
    </template>
    <template v-else-if="name === 'knowledge'">
      <path class="icon-plane" d="M10 5.25C7.75 3.75 5 3.25 2.75 3.75v11c2.25-.5 5 0 7.25 1.5 2.25-1.5 5-2 7.25-1.5v-11c-2.25-.5-5 0-7.25 1.5Z" />
      <path d="M10 5.25v11M5.25 7.25l2.25.75M5.25 10.25l2.25.75" />
      <path class="icon-accent-plane" d="M13 4v5l1.25-1L15.5 9V3.65" />
    </template>
    <template v-else-if="name === 'plugins'">
      <path class="icon-plane" d="M6.5 3.5H4.75A1.25 1.25 0 0 0 3.5 4.75v3.5a2.25 2.25 0 1 1 0 4.5v2.5a1.25 1.25 0 0 0 1.25 1.25h3.5a2.25 2.25 0 1 1 4.5 0h2.5a1.25 1.25 0 0 0 1.25-1.25v-3.5a2.25 2.25 0 1 0 0-4.5V4.75a1.25 1.25 0 0 0-1.25-1.25H11a2.25 2.25 0 1 0-4.5 0Z" />
    </template>
    <template v-else-if="name === 'schedule'">
      <circle class="icon-plane" cx="10" cy="10" r="7" />
      <path d="M10 5.75V10l3 1.75" />
    </template>
    <template v-else-if="name === 'phone'">
      <rect class="icon-plane" x="5" y="2.5" width="10" height="15" rx="2" />
      <path d="M8.5 14.5h3" />
    </template>
    <template v-else-if="name === 'settings'">
      <path class="icon-plane" d="m8 2.75-.5 2-1.75 1-2-.5-2 3.5 1.5 1.5v1.5l-1.5 1.5 2 3.5 2-.5 1.75 1 .5 2h4l.5-2 1.75-1 2 .5 2-3.5-1.5-1.5v-1.5l1.5-1.5-2-3.5-2 .5-1.75-1-.5-2Z" transform="translate(1.2 0) scale(.88)" />
      <circle class="icon-cutout" cx="10" cy="9.5" r="2.5" />
    </template>
  </svg>
</template>

<script setup lang="ts">
// 审阅选定：20px 原生网格、1.25px 描边、中性灰浅双色。
// name 留作字符串，使侧栏的数据驱动导航与插件导航可以共用配置类型。
defineProps<{ name: string }>()
</script>

<style scoped>
/* 颜色全部取自 style.css 语义变量，并按项目惯例用 color-mix 派生浅填充：
   主题预设覆盖 --gd-color-text / --gd-color-sidebar-bg 后图标自动跟随，
   因此不需要硬编码灰阶，也不需要 html.dark 分支。 */
.gd-sidebar-icon {
  color: var(--gd-color-text-gray);
  display: block;
  flex-shrink: 0;
}

.icon-plane {
  fill: color-mix(in srgb, var(--gd-color-text) 9%, var(--gd-color-sidebar-bg));
}

.icon-accent-plane {
  fill: color-mix(in srgb, var(--gd-color-text) 20%, var(--gd-color-sidebar-bg));
}

.icon-solid {
  fill: currentColor;
  stroke: none;
}

.icon-cutout {
  fill: var(--gd-color-sidebar-bg);
}
</style>
