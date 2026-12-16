<template>
  <!-- Windows 与集成标题行统一为 40px；macOS/Linux 保留原 36px。 -->
  <div v-if="isElectron" ref="titlebarRef"
    class="custom-titlebar flex items-center justify-between h-9 sidebar-transparent-bg select-none drag-region"
    :class="{ 'custom-titlebar--win': isWindowsTitlebar, 'mac-traffic-light-padding': isMac && !isFullscreen }">
    <!-- 左侧：应用标题 + 菜单按钮 -->
    <div ref="leftRef" class="flex shrink-0 items-center">
      <TitlebarLeftPanel :compact="isWindowsTitlebar" />
    </div>

    <!-- 插件标题栏图标：紧贴窗口控制按钮左侧 -->
    <TitlebarPluginIcons
      v-if="showPluginIcons"
      :max-width="pluginBarMaxWidth"
      class="ml-auto mr-2"
    />

    <!-- Windows 登录/鉴权页同样使用自绘按钮，其他平台保留系统控制。 -->
    <div ref="rightRef" class="flex shrink-0 items-center">
      <WindowControls class="mr-2" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useElementSize } from '@vueuse/core'
import TitlebarLeftPanel from './TitlebarLeftPanel.vue'
import TitlebarPluginIcons from './plugins/TitlebarPluginIcons.vue'
import WindowControls from './WindowControls.vue'
import { useFullscreen } from '@/composables/useFullscreen'
import { useWindowControlsTheme } from '@/composables/useWindowControlsTheme'
import { isWindowsTitlebar } from '@/composables/useWindowsTitlebar'

withDefaults(
  defineProps<{
    /** 主窗口显示插件标题栏图标；登录/鉴权页不显示 */
    showPluginIcons?: boolean
  }>(),
  {
    showPluginIcons: false,
  },
)

defineEmits(['openGuide'])

// 全屏（macOS 隐藏红绿灯）时取消为其预留的左侧留白
const { isFullscreen } = useFullscreen()
useWindowControlsTheme()

const isElectron = computed(() => {
  return typeof window !== 'undefined' && window.electronAPI !== undefined
})

const isMac = computed(() => {
  return isElectron.value && window.electronAPI?.platform === 'darwin'
})

const titlebarRef = ref<HTMLElement | null>(null)
const leftRef = ref<HTMLElement | null>(null)
const rightRef = ref<HTMLElement | null>(null)
const { width: titlebarWidth } = useElementSize(titlebarRef)
const { width: leftWidth } = useElementSize(leftRef)
const { width: rightWidth } = useElementSize(rightRef)

/** 至少给拖拽留出的空白宽度 */
const TITLEBAR_PLUGIN_DRAG_RESERVE = 96

const pluginBarMaxWidth = computed(() => {
  const width =
    titlebarWidth.value ||
    (typeof window !== 'undefined' ? window.innerWidth : 0)
  if (!width) return 0
  return Math.max(
    0,
    Math.round(
      width -
        leftWidth.value -
        rightWidth.value -
        16 -
        TITLEBAR_PLUGIN_DRAG_RESERVE,
    ),
  )
})
</script>

<style scoped>
.custom-titlebar--win {
  height: 40px;
  flex-shrink: 0;
}

.drag-region {
  -webkit-app-region: drag;
}

/* macOS 红绿灯按钮占用左上角约 70px，左侧留白避免遮挡 */
.mac-traffic-light-padding {
  padding-left: 78px;
}
</style>
