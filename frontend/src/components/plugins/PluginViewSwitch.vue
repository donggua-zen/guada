<template>
    <GdViewSwitch :model-value="modelValue" :items="items" :size="size"
        @update:model-value="emit('update:modelValue', $event)" />
</template>

<script setup lang="ts">
import GdViewSwitch from '../ui/GdViewSwitch.vue'
import type { PluginViewSwitchItem } from './pluginList.types'

/** @deprecated 新代码请使用 GdViewSwitch；保留旧入口与插件工具栏样式的加载行为。 */
withDefaults(defineProps<{
    modelValue: string
    items: PluginViewSwitchItem[]
    size?: 'small' | 'medium'
}>(), { size: 'medium' })
const emit = defineEmits<{ 'update:modelValue': [value: string] }>()
</script>

<style>
/* ── 插件页工具栏体系（视图条 / 筛选行 / 搜索 / 说明钮）
   与 PluginViewSwitch 同生命周期加载，Skills 与 MCP 两个 tab 共用一套几何 ── */
.plugins-view-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    min-height: 40px;
    margin-bottom: 8px;
    /* 窄屏时不把切换条压到逐字换行：整条工具栏换行，右侧动作落到下一行 */
    flex-wrap: wrap;
}

.plugins-view-bar__left {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    flex-wrap: wrap;
    /* 视图切换 + 项目下拉是一组，作为整体优先保留 */
    flex: 1 1 auto;
}

.plugins-view-bar__right {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
    margin-left: auto;
}

.plugins-view-info {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--gd-color-text-gray);
    cursor: pointer;
    transition: background-color 0.15s, color 0.15s;
}

.plugins-view-info:hover {
    background-color: var(--gd-color-sidebar-bg-hover);
    color: var(--gd-color-text);
}

.plugins-filter-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    /* 上下对称留白：之前只有下边距，筛选行贴着上方标题/视图条显得拥挤 */
    margin-top: 12px;
    margin-bottom: 12px;
}

.plugins-filter-row__spacer {
    flex: 1;
}

.plugins-chip {
    padding: 4px 12px;
    border: 0;
    border-radius: 999px;
    background: transparent;
    font-size: calc(var(--gd-size-text-base) - 1px);
    line-height: 18px;
    color: var(--gd-color-text-gray);
    cursor: pointer;
    transition: background-color 0.15s, color 0.15s;
}

.plugins-chip:hover {
    background-color: var(--gd-color-surface-subtle-hover);
    color: var(--gd-color-text);
}

.plugins-chip.is-active {
    background-color: var(--gd-color-sidebar-bg-active);
    color: var(--gd-color-text);
}

.plugins-chip__count {
    margin-left: 4px;
    font-size: calc(var(--gd-size-text-base) - 3px);
    line-height: 14px;
    color: var(--gd-color-text-disabled);
}

.plugins-search {
    width: 240px;
}

/* ── 视图切换淡入 ──
   v-show 从 none 恢复时动画会重新播放，因此不需要 Transition/重建组件。
   加载态统一复用 .plugins-skeleton，不再额外维护进度条。 */
.plugins-view-fade {
    animation: plugins-view-fade-in 180ms ease-out;
}

@keyframes plugins-view-fade-in {
    from {
        opacity: 0;
        transform: translateY(4px);
    }

    to {
        opacity: 1;
        transform: translateY(0);
    }
}

/* ── 首次进入市场的占位行：几何对齐 PluginListRow（py-2.5 px-2 / gap-3 / 40px 头像 / 20px+16px 两行）
   pulse 只动 opacity，与 MessageSkeleton 同一手法 */
.plugins-skeleton {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
    padding: 10px 8px;
    border-radius: 8px;
    animation: plugins-skeleton-pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite;
}

.plugins-skeleton__avatar {
    width: 40px;
    height: 40px;
    flex-shrink: 0;
    border-radius: 12px;
    background-color: color-mix(in srgb, var(--gd-color-text) 10%, var(--gd-color-bg));
}

.plugins-skeleton__lines {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
}

.plugins-skeleton__line {
    width: 100%;
    height: 16px;
    border-radius: 4px;
    background-color: color-mix(in srgb, var(--gd-color-text) 10%, var(--gd-color-bg));
}

.plugins-skeleton__line--name {
    width: 45%;
    height: 14px;
}

@keyframes plugins-skeleton-pulse {

    0%,
    100% {
        opacity: 1;
    }

    50% {
        opacity: 0.5;
    }
}

/* 标签统一规则原先挂在 .el-tag 上（Element Plus 卸载后恒不匹配）。
   GdTag 自带 data-type/data-effect 三态配方，这里不再重复定义。 */
</style>
