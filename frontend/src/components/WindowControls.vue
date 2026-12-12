<template>
  <!-- 真实 flex 子项：首帧就占宽。28px 按钮盒、16px 图标、2px 间距。 -->
  <div v-if="isWindowsTitlebar" class="window-controls" @dblclick.stop>
    <button type="button" :aria-label="t('ui.titlebar.minimize')" v-tooltip:bottom="t('ui.titlebar.minimize')" @click="api?.minimizeWindow()">
      <WindowMinimize />
    </button>
    <button type="button" :aria-label="maximizeLabel" v-tooltip:bottom="maximizeLabel" @click="api?.maximizeWindow()">
      <WindowRestore v-if="maximized" />
      <WindowMaximize v-else />
    </button>
    <button type="button" class="window-close" :aria-label="t('ui.titlebar.closeWindow')" v-tooltip:bottom="t('ui.titlebar.closeWindow')" @click="api?.closeWindow()">
      <WindowClose />
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { isWindowsTitlebar } from '@/composables/useWindowsTitlebar'
import WindowMinimize from '@/assets/icons/misc/window-minimize.svg?component'
import WindowMaximize from '@/assets/icons/misc/window-maximize.svg?component'
import WindowRestore from '@/assets/icons/misc/window-restore.svg?component'
import WindowClose from '@/assets/icons/misc/window-close.svg?component'

const { t } = useI18n()
const api = window.electronAPI
const maximized = ref(false)
const maximizeLabel = computed(() => t(maximized.value ? 'ui.titlebar.restoreWindow' : 'ui.titlebar.maximize'))
let unsubscribe: (() => void) | undefined
let disposed = false
let stateRevision = 0
onMounted(() => {
  if (!isWindowsTitlebar) return
  unsubscribe = api?.onMaximizedChange?.((value) => {
    stateRevision++
    maximized.value = value
  })
  const revision = stateRevision
  api?.isMaximized?.().then(value => {
    // 初始查询不能覆盖在其飞行期间收到的新状态。
    if (!disposed && revision === stateRevision) maximized.value = value
  }).catch(() => {})
})
onUnmounted(() => {
  disposed = true
  unsubscribe?.()
})
</script>

<style scoped>
.window-controls {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  gap: 2px;
  -webkit-app-region: no-drag;
}
.window-controls button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 6px;
  border: 0;
  border-radius: 8px;
  color: var(--window-control-color, var(--gd-color-text-gray));
  background: transparent;
  cursor: pointer;
  -webkit-app-region: no-drag;
}
.window-controls svg { width: 16px; height: 16px; }
.window-controls button:hover {
  background: var(--window-control-hover-bg, var(--gd-color-sidebar-bg-hover));
  color: var(--window-control-hover-color, var(--gd-color-text));
}
.window-controls button:focus-visible {
  outline: 2px solid var(--window-control-focus-color, var(--gd-color-primary));
  outline-offset: -2px;
}
.window-controls .window-close:hover { background: #c42b1c; color: #fff; }
</style>
