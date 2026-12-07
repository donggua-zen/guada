<template>
  <!--
    插件全局浮层（v4）：app 壳级 slot，跨路由常驻。

    - 容器铺满视口但 pointer-events:none，不拦截页面交互；
    - 插件根节点自行声明 pointer-events:auto；
    - 层级由 --gd-z-plugin-overlay 统一管理（内容之上、弹窗之下）。
  -->
  <div data-gd-slot="overlay" class="gd-plugin-overlay">
    <component
      v-for="item in items"
      :is="item.component"
      :key="item.pluginId + ':' + item.slotKey"
      v-bind="buildSlotProps(item, { pluginId: item.pluginId, sessionId, host })"
    />
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'

import { usePluginSlots } from '@/stores/pluginSlots'
import { usePluginHost } from '@/services/plugin-host'
import { useSessionStore } from '@/stores/session'
import { buildSlotProps } from '@/utils/pluginSlotProps'

const slots = usePluginSlots()
const host = usePluginHost()
const sessionStore = useSessionStore()

const sessionId = computed(() => sessionStore.activeSessionId ?? null)

/**
 * 正式名 `overlay`；`shell.overlay` 是 DSH 生态的历史别名，保留兼容。
 * 同一组件若两种名字都注册，只渲染一次。
 */
const items = computed(() => {
  const seen = new Set<string>()
  return [...slots.resolve('overlay'), ...slots.resolve('shell.overlay')].filter((item) => {
    const key = `${item.pluginId}:${item.slotKey}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
})
</script>

<style scoped>
.gd-plugin-overlay {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: var(--gd-z-plugin-overlay, 120);
}
</style>
