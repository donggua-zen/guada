<template>
  <!-- Windows/macOS 的内容首行承担拖窗；交互槽必须 no-drag。
       Windows 自绘窗口按钮作为真实 flex 子项，只在最右侧标题行显示。 -->
  <div data-gd-slot="titlebar" class="flex items-center justify-between gap-2 h-10 shrink-0"
    :class="{
      'drag-region': isMac || isWindowsTitlebar,
      'windows-titlebar-row': isWindowsTitlebar,
      'mac-sidebar-collapsed-padding': isMac && !layoutStore.sidebarEffectiveVisible && !isFullscreen,
    }">
    <!-- 左侧：侧边栏切换按钮 -->
    <div class="flex items-center justify-start no-drag ml-3">
      <div v-if="!hideSidebarToggle" v-tooltip:bottom="layoutStore.sidebarEffectiveVisible ? t('common.sidebar.collapse') : t('common.sidebar.expand')" class="header-icon-btn" @click="layoutStore.toggleSidebar()">
          <LeftBarIcon class="w-5 h-5" />
        </div>
    </div>

    <!-- 中间：标题区域 -->
    <div v-if="title || $slots.title || $slots['title-actions']" class="flex items-center flex-1 min-w-0">
      <slot name="title">
        <span class="text-sm font-semibold text-(--gd-color-text) m-0 truncate">{{ title }}</span>
      </slot>
      <!-- 标题后缀操作区（紧跟标题）：no-drag 收在组件内部，
           否则落在 .drag-region 上会被 Electron 当作窗口拖拽区、点击不生效 -->
      <div v-if="$slots['title-actions']" class="flex items-center min-w-0 ml-1 no-drag overflow-hidden">
        <slot name="title-actions" />
      </div>
    </div>

    <!-- 右侧：操作按钮组 -->
    <div class="flex items-center justify-end shrink-0 min-w-10 no-drag"
      :class="isWindowsTitlebar ? 'gap-0.5 mr-2' : 'gap-2 mr-3'">
      <slot name="actions" />
      <WindowControls v-if="!hideWindowControls" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { isWindowsTitlebar } from '@/composables/useWindowsTitlebar'
import WindowControls from './WindowControls.vue'
import { useLayoutStore } from '@/stores/layout'
import { useI18n } from 'vue-i18n'
import LeftBarIcon from '@/assets/icons/misc/left-bar.svg?component'
import { useFullscreen } from '@/composables/useFullscreen'

const { t } = useI18n()

const isElectron = typeof window !== 'undefined' && window.electronAPI !== undefined
const isMac = isElectron && window.electronAPI?.platform === 'darwin'

// 全屏（macOS 隐藏红绿灯）时取消为其预留的左侧留白
const { isFullscreen } = useFullscreen()

/**
 * 页面通用标题栏组件
 * 提供侧边栏切换、标题展示和操作按钮插槽
 * Windows 自绘按钮直接占据右侧布局空间，无测量避让。
 */
const layoutStore = useLayoutStore()

defineProps<{
  title?: string
  hideSidebarToggle?: boolean
  /** 聊天工作区展开时由右侧工具栏承载，避免出现两组窗口按钮。 */
  hideWindowControls?: boolean
}>()
</script>

<style scoped>
.drag-region {
  -webkit-app-region: drag;
}

.no-drag {
  -webkit-app-region: no-drag;
}

/* macOS：全局侧边栏折叠后红绿灯按钮会压在主内容区顶部，左侧预留空间避让 */
.mac-sidebar-collapsed-padding {
  padding-left: 78px;
}
</style>

<style>
.header-icon-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 4px;
    border-radius: 8px;
    color: var(--gd-color-text-gray);
    cursor: pointer;
    transition: all 0.2s;
    flex-shrink: 0;
}

.header-icon-btn:hover {
    background: var(--gd-color-sidebar-bg-hover);
    color: var(--gd-color-text);
}

.header-icon-btn.active {
    background: var(--gd-color-sidebar-bg-hover);
    color: var(--gd-color-text);
}
</style>
