<template>
  <div
    v-if="items.length"
    class="titlebar-plugin-icons no-drag flex items-center gap-1"
    :style="{ maxWidth: `${Math.max(0, maxWidth)}px` }"
  >
    <button
      v-for="item in visibleItems"
      :key="itemKey(item)"
      type="button"
      class="header-icon-btn titlebar-plugin-btn"
      v-tooltip:bottom="labelOf(item)"
      :aria-label="labelOf(item)"
      @click="activate(item.pluginId)"
    >
      <PluginSlotIcon
        :plugin-id="item.pluginId"
        :rev="iconRevOf(item)"
        :svg="iconSvgOf(item)"
        :size="16"
      />
    </button>

    <DropdownMenu v-if="overflow.hasOverflow" @command="activate">
      <button
        type="button"
        class="header-icon-btn titlebar-plugin-btn"
        v-tooltip:bottom="t('ui.titlebar.pluginMore')"
        :aria-label="t('ui.titlebar.pluginMore')"
      >
        <MoreHorizontal24Regular class="w-4 h-4" />
      </button>
      <template #dropdown>
        <DropdownMenuItem
          v-for="item in hiddenItems"
          :key="itemKey(item)"
          :command="item.pluginId"
        >
          <span class="flex min-w-0 items-center gap-2">
            <PluginSlotIcon
              :plugin-id="item.pluginId"
              :rev="iconRevOf(item)"
              :svg="iconSvgOf(item)"
              :size="16"
            />
            <span class="truncate">{{ labelOf(item) }}</span>
          </span>
        </DropdownMenuItem>
      </template>
    </DropdownMenu>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { MoreHorizontal24Regular } from '@vicons/fluent'

import DropdownMenu from '@/components/ui/DropdownMenu.vue'
import DropdownMenuItem from '@/components/ui/DropdownMenuItem.vue'
import PluginSlotIcon from '@/components/plugins/PluginSlotIcon.vue'
import { usePluginSlots, type SlotItem } from '@/stores/pluginSlots'
import { triggerPluginTitlebarAction } from '@/services/plugin-titlebar-actions'
import { computeTitlebarOverflow } from '@/utils/titlebarOverflow'

/**
 * 标题栏插件图标。
 *
 * 只消费 shell.titlebar slot 的 meta（label / icon），不加载插件 JS；
 * 图标点击交给插件 overlay 通过 host.registerTitlebarAction 注册的动作。
 * 放不下时折叠为“更多”下拉，菜单显示图标 + 名称。
 */
const props = withDefaults(
  defineProps<{
    /** 宿主为图标区预留的最大宽度（px） */
    maxWidth?: number
  }>(),
  {
    maxWidth: 0,
  },
)

const { t } = useI18n()
const slots = usePluginSlots()

const items = computed(() => slots.rawOf('shell.titlebar'))
const overflow = computed(() => computeTitlebarOverflow(items.value.length, props.maxWidth))
const visibleItems = computed(() => items.value.slice(0, overflow.value.visibleCount))
const hiddenItems = computed(() => items.value.slice(overflow.value.visibleCount))

function itemKey(item: SlotItem): string {
  return `${item.pluginId}:${item.component}`
}

function labelOf(item: SlotItem): string {
  return String(item.meta?.label || item.pluginId)
}

function iconRevOf(item: SlotItem): string {
  return String(item.iconRev || item.rev || '')
}

function iconSvgOf(item: SlotItem): string {
  return typeof item.meta?.iconSvg === 'string' ? item.meta.iconSvg : ''
}

function activate(pluginId: string): void {
  triggerPluginTitlebarAction(pluginId)
}
</script>

<style scoped>
.titlebar-plugin-icons {
  flex: none;
  min-width: 0;
  overflow: hidden;
  -webkit-app-region: no-drag;
}

.titlebar-plugin-btn {
  width: 28px;
  height: 28px;
  padding: 4px;
  box-sizing: border-box;
  flex: none;
  -webkit-app-region: no-drag;
}
</style>
