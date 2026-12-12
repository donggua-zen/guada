<template>
  <!-- Windows 与集成标题行统一为 40px；macOS/Linux 保留原 36px。 -->
  <div v-if="isElectron"
    class="custom-titlebar flex items-center justify-between h-9 sidebar-transparent-bg select-none drag-region"
    :class="{ 'custom-titlebar--win': isWindowsTitlebar, 'mac-traffic-light-padding': isMac && !isFullscreen }">
    <!-- 左侧：应用标题 + 菜单按钮 -->
    <TitlebarLeftPanel :compact="isWindowsTitlebar" />

    <!-- Windows 登录/鉴权页同样使用自绘按钮，其他平台保留系统控制。 -->
    <WindowControls class="mr-2" />
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import TitlebarLeftPanel from './TitlebarLeftPanel.vue'
import WindowControls from './WindowControls.vue'
import { useFullscreen } from '@/composables/useFullscreen'
import { useWindowControlsTheme } from '@/composables/useWindowControlsTheme'
import { isWindowsTitlebar } from '@/composables/useWindowsTitlebar'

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
