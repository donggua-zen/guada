<template>
  <GdPopover
    :show="show"
    :anchor-el="anchorEl"
    :position="position ?? null"
    :width="272"
    :max-height="420"
    align="start"
    prefer-below
    placement="right"
    :spacing="8"
    popper-class="sidebar-nav-popover"
    :pause-auto-close="mode === 'customize'"
    @update:show="handlePopoverShowChange"
    @mouseenter="emit('hover-enter')"
    @mouseleave="emit('hover-leave')"
  >
    <!-- 更多：收纳未直接显示的入口，并提供自定义入口 -->
    <div v-if="mode === 'more'" class="px-0.5 py-0.5">
      <div
        v-if="moreItems.length === 0"
        class="px-2.5 py-2 text-xs text-(--gd-color-text-subtle)"
      >
        {{ t('ui.sidebar.allEntriesVisible') }}
      </div>
      <div v-else class="space-y-0.5">
        <button
          v-for="item in moreItems"
          :key="item.key"
          type="button"
          class="sidebar-nav-panel-item flex w-full items-center gap-2 px-2.5 py-1.5 rounded-lg cursor-pointer text-left"
          :class="activeKey === item.key
            ? 'bg-(--gd-color-sidebar-bg-active) text-(--gd-color-sidebar-text-active)'
            : 'text-(--gd-color-text) hover:bg-(--gd-color-sidebar-bg-hover) hover:text-(--gd-color-sidebar-text-hover)'"
          @click="handleSelect(item.key)"
        >
          <component :is="item.icon" v-bind="item.iconProps || {}" class="w-4 h-4 shrink-0" />
          <span class="text-sm font-medium flex-1 truncate">{{ item.label }}</span>
          <span v-if="item.badge" class="sidebar-nav-badge" :aria-label="String(item.badge)">
            {{ item.badge > 99 ? '99+' : item.badge }}
          </span>
        </button>
      </div>

      <div class="my-1 border-t border-(--gd-color-border)"></div>

      <button
        type="button"
        class="sidebar-nav-panel-item flex w-full items-center gap-2 px-2.5 py-1.5 rounded-lg cursor-pointer text-left text-(--gd-color-text) hover:bg-(--gd-color-sidebar-bg-hover) hover:text-(--gd-color-sidebar-text-hover)"
        @click="startCustomize"
      >
        <SettingsIcon class="w-4 h-4 shrink-0" />
        <span class="text-sm font-medium flex-1 truncate">{{ t('ui.sidebar.customizeSidebar') }}</span>
      </button>
    </div>

    <!-- 自定义：勾选直接显示、拖拽排序；点击「完成」一次性提交 -->
    <div v-else class="px-0.5 py-0.5">
      <div class="flex items-center justify-between gap-2 px-2 py-1.5">
        <span class="text-sm font-medium text-(--gd-color-text)">
          {{ t('ui.sidebar.customizeSidebar') }}
        </span>
        <button
          type="button"
          class="sidebar-nav-done text-sm font-medium"
          :disabled="saving"
          @click="handleDone"
        >
          {{ t('ui.sidebar.done') }}
        </button>
      </div>

      <draggable
        v-model="draftItems"
        item-key="key"
        handle=".sidebar-nav-drag"
        :animation="160"
        class="space-y-0.5"
      >
        <template #item="{ element }">
          <div class="sidebar-nav-customize-row flex items-center gap-2 px-2 py-1.5 rounded-lg">
            <GdCheckbox
              :model-value="!isHidden(element.key)"
              :aria-label="t('ui.sidebar.showInSidebar', { name: element.label })"
              @update:model-value="setVisible(element.key, $event)"
            />
            <component :is="element.icon" v-bind="element.iconProps || {}" class="w-4 h-4 shrink-0 text-(--gd-color-text)" />
            <span class="text-sm font-medium flex-1 truncate text-(--gd-color-text)">{{ element.label }}</span>
            <span
              class="sidebar-nav-drag flex w-4 h-4 shrink-0 items-center justify-center"
              role="img"
              :aria-label="t('ui.sidebar.dragToReorder', { name: element.label })"
            >
              <ReOrderDotsVertical20Regular class="w-4 h-4" />
            </span>
          </div>
        </template>
      </draggable>
    </div>
  </GdPopover>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import draggable from 'vuedraggable'
import { ReOrderDotsVertical20Regular } from '@vicons/fluent'
import GdPopover from '@/components/ui/GdPopover.vue'
import GdCheckbox from '@/components/ui/GdCheckbox.vue'
import SettingsIcon from '@/assets/icons/sidebar/settings.svg?component'
import { toast } from '@/components/ui/toastService'
import { useSidebarNavStore } from '@/stores/sidebarNav'
import {
  mergeSidebarNavPreference,
  type SidebarNavPreference,
} from '@/utils/sidebarNav'
import type { SidebarNavItem } from '@/composables/useSidebarNavItems'

const props = defineProps<{
  show: boolean
  mode: 'more' | 'customize'
  anchorEl: HTMLElement | null
  /** 右键菜单等无锚点入口直接指定展开位置（优先于 anchorEl） */
  position?: { left: number; top: number } | null
  /** 全部可自定义入口（按已保存偏好排好序） */
  items: SidebarNavItem[]
  /** 未直接显示、收进「更多」的入口 */
  moreItems: SidebarNavItem[]
  prefs: SidebarNavPreference
  activeKey: string
}>()

const emit = defineEmits<{
  (e: 'update:show', value: boolean): void
  (e: 'update:mode', value: 'more' | 'customize'): void
  (e: 'select', key: string): void
  (e: 'hover-enter'): void
  (e: 'hover-leave'): void
}>()

const { t } = useI18n()
const sidebarNavStore = useSidebarNavStore()

const draftOrder = ref<string[]>([])
const draftHidden = ref<Set<string>>(new Set())
const saving = ref(false)

/** 草稿列表：新到达的入口（例如刚启用的插件）自动补在末尾 */
const draftItems = computed<SidebarNavItem[]>({
  get: () => {
    const byKey = new Map(props.items.map((item) => [item.key, item]))
    const result: SidebarNavItem[] = []
    const seen = new Set<string>()
    for (const key of draftOrder.value) {
      const item = byKey.get(key)
      if (!item || seen.has(key)) continue
      seen.add(key)
      result.push(item)
    }
    for (const item of props.items) {
      if (seen.has(item.key)) continue
      seen.add(item.key)
      result.push(item)
    }
    return result
  },
  set: (next) => {
    draftOrder.value = next.map((item) => item.key)
  },
})

const initDraft = () => {
  draftOrder.value = props.items.map((item) => item.key)
  draftHidden.value = new Set(props.prefs.hidden)
}

// 进入自定义模式时始终从当前已保存偏好重新开始草稿（含父级直接切模式的情况）
watch(() => props.mode, (mode) => {
  if (mode === 'customize') initDraft()
}, { immediate: true })

const isHidden = (key: string): boolean => draftHidden.value.has(key)

const setVisible = (key: string, visible: boolean) => {
  const next = new Set(draftHidden.value)
  if (visible) next.delete(key)
  else next.add(key)
  draftHidden.value = next
}

const startCustomize = () => {
  initDraft()
  emit('update:mode', 'customize')
}

const handleSelect = (key: string) => {
  emit('update:mode', 'more')
  emit('update:show', false)
  emit('select', key)
}

const handleDone = async () => {
  if (saving.value) return
  saving.value = true
  try {
    const merged = mergeSidebarNavPreference(
      props.items.map((item) => item.key),
      { order: draftOrder.value, hidden: [...draftHidden.value] },
      props.prefs,
    )
    await sidebarNavStore.savePrefs(merged)
    emit('update:mode', 'more')
    emit('update:show', false)
  } catch (error) {
    console.error('保存侧边栏自定义配置失败:', error)
    toast.error(t('common.saveFailed'))
  } finally {
    saving.value = false
  }
}

/** 自定义模式暂停了 GdPopover 的自动关闭，这里补 Esc 取消 */
const handleKeydown = (event: KeyboardEvent) => {
  if (event.key !== 'Escape' || !props.show || props.mode !== 'customize' || saving.value) return
  event.preventDefault()
  emit('update:mode', 'more')
  emit('update:show', false)
}

/** 自定义模式的未保存草稿不会因点击外部而丢失 */
const handlePopoverShowChange = (value: boolean) => {
  if (!value && props.mode === 'customize') return
  emit('update:show', value)
}

onMounted(() => window.addEventListener('keydown', handleKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', handleKeydown))
</script>

<style scoped>
.sidebar-nav-panel-item {
  transition: background-color var(--gd-motion-duration-fast, 150ms) ease,
    color var(--gd-motion-duration-fast, 150ms) ease;
}

.sidebar-nav-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 9px;
  background-color: #fee2e2;
  color: #dc2626;
  font-size: 11px;
  font-weight: 600;
  line-height: 1;
  flex-shrink: 0;
}

.sidebar-nav-customize-row {
  transition: background-color var(--gd-motion-duration-fast, 150ms) ease;
}

.sidebar-nav-customize-row:hover {
  background-color: var(--gd-color-sidebar-bg-hover);
}

.sidebar-nav-done:focus-visible,
.sidebar-nav-panel-item:focus-visible {
  outline: 2px solid var(--gd-color-primary);
  outline-offset: 1px;
}

.sidebar-nav-done {
  color: var(--gd-color-primary);
  cursor: pointer;
}

.sidebar-nav-done:hover:not(:disabled) {
  opacity: 0.8;
}

.sidebar-nav-done:disabled {
  cursor: default;
  opacity: 0.5;
}

.sidebar-nav-drag {
  color: var(--gd-color-text-subtle);
  cursor: grab;
  touch-action: none;
}

.sidebar-nav-drag:active {
  cursor: grabbing;
}

.sidebar-nav-drag:hover {
  color: var(--gd-color-text);
}
</style>
