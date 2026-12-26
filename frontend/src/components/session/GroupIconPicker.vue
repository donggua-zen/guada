<template>
  <button ref="trigger" type="button" class="icon-trigger" :disabled="disabled"
    :title="t('ui.sidebar.groupIconPicker.change')" :aria-label="t('ui.sidebar.groupIconPicker.change')"
    :aria-expanded="open" :aria-controls="open ? panelId : undefined" aria-haspopup="dialog" @click.stop="toggle">
    <GroupIcon :icon="modelValue" class="size-4" />
  </button>

  <GdPopover v-model:show="open" :anchor-el="trigger" prefer-below :spacing="4"
    width="min(362px, calc(100vw - 20px))" max-height="calc(100dvh - 20px)" popper-class="group-icon-popover">
    <div :id="panelId" ref="panel" class="icon-picker" role="dialog" tabindex="-1"
      :aria-label="t('ui.sidebar.groupIconPicker.change')" @keydown="onKeydown">
      <div class="flex items-center justify-between">
        <GdViewSwitch v-model="tab" :items="tabs" size="small" />
        <GdButton size="tiny" round-full @click="choose(null)">{{ t('ui.sidebar.groupIconPicker.clear') }}</GdButton>
      </div>
      <GdInput ref="search" v-model="query" size="small" clearable autocomplete="off" :spellcheck="false"
        :placeholder="searchLabel" :aria-label="searchLabel" />

      <GroupEmojiGrid v-if="tab === 'emoji'" :query="filter" :selected="modelValue" @select="choose" />
      <template v-else>
        <div class="color-row" role="group" :aria-label="t('ui.sidebar.groupIconPicker.color')">
          <button v-for="color in GROUP_ICON_COLORS" :key="color" type="button" class="swatch"
            :title="t(`ui.sidebar.groupIconPicker.colors.${color}`)" :aria-label="t(`ui.sidebar.groupIconPicker.colors.${color}`)"
            :aria-pressed="selectedColor === color" :style="{ color: groupIconColor(color) }" @click="setColor(color)" />
        </div>
        <div ref="iconList" class="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <div v-if="filteredIcons.length" class="picker-grid" :style="{ color: groupIconColor(selectedColor) }">
            <button v-for="(option, index) in filteredIcons" :key="option.key ?? 'folder'" type="button" class="picker-choice"
              :title="option.label" :aria-label="option.label" :tabindex="index === 0 ? 0 : -1"
              :aria-pressed="!currentEmoji && currentIcon.key === option.key"
              @click="choose(encodeGroupIcon(option.key, selectedColor))">
              <component :is="option.component" class="size-5" />
            </button>
          </div>
          <div v-else class="picker-empty" role="status">{{ t('common.noResults') }}</div>
        </div>
      </template>
    </div>
  </GdPopover>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import GdButton from '@/components/ui/GdButton.vue'
import GdInput from '@/components/ui/GdInput.vue'
import GdPopover from '@/components/ui/GdPopover.vue'
import GdViewSwitch from '@/components/ui/GdViewSwitch.vue'
import GroupEmojiGrid from './GroupEmojiGrid.vue'
import GroupIcon from './GroupIcon.vue'
import { getGroupEmoji } from '@/utils/groupEmoji'
import {
  GROUP_ICON_COLORS,
  GROUP_ICON_OPTIONS,
  decodeGroupIcon,
  encodeGroupIcon,
  groupIconColor,
  type GroupIconColor,
} from '@/utils/groupIcon'

const props = defineProps<{ modelValue: string | null; disabled?: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [value: string | null] }>()
const { t, locale } = useI18n()
const trigger = ref<HTMLButtonElement>()
const panel = ref<HTMLElement>()
const search = ref<InstanceType<typeof GdInput>>()
const iconList = ref<HTMLElement>()
const panelId = useId()
const open = ref(false)
const tab = ref('icons')
const query = ref('')
const selectedColor = ref<GroupIconColor>('theme')
const currentEmoji = computed(() => getGroupEmoji(props.modelValue))
const currentIcon = computed(() => decodeGroupIcon(props.modelValue))
const tabs = computed(() => [
  { value: 'emoji', label: t('ui.sidebar.groupIconPicker.emoji') },
  { value: 'icons', label: t('ui.sidebar.groupIconPicker.icons') },
])
const searchLabel = computed(() => t(tab.value === 'icons'
  ? 'ui.sidebar.groupIconPicker.searchIcons'
  : 'ui.sidebar.groupIconPicker.searchEmoji'))
const filter = computed(() => query.value.trim().toLowerCase())
const icons = computed(() => GROUP_ICON_OPTIONS.map(option => {
  const name = option.key ? `ui.sidebar.groupIconNames.${option.key}` : 'ui.sidebar.groupIconDefault'
  const label = t(name)
  const alternate = t(name, {}, { locale: locale.value === 'zh-CN' ? 'en-US' : 'zh-CN' })
  return { ...option, label, search: `${option.key ?? ''} ${label} ${alternate} ${option.keywords}`.toLowerCase() }
}))
const filteredIcons = computed(() => icons.value.filter(item => item.search.includes(filter.value)))

watch(tab, () => { query.value = '' })
watch(filter, () => { if (iconList.value) iconList.value.scrollTop = 0 })

async function toggle() {
  if (open.value) return close()
  tab.value = currentEmoji.value ? 'emoji' : 'icons'
  selectedColor.value = GROUP_ICON_COLORS.find(color => color === currentIcon.value.color) ?? 'theme'
  query.value = ''
  open.value = true
  await nextTick()
  // 触摸设备打开时不唤起软键盘。
  if (window.matchMedia?.('(pointer: coarse)').matches) panel.value?.focus({ preventScroll: true })
  else search.value?.focus()
}

function close() {
  open.value = false
  trigger.value?.focus({ preventScroll: true })
}

function choose(value: string | null) {
  emit('update:modelValue', value)
  close()
}

function setColor(color: GroupIconColor) {
  selectedColor.value = color
  // 可以只改颜色；从表情切到图标时，等用户选定图形再替换表情。
  if (!currentEmoji.value) emit('update:modelValue', encodeGroupIcon(currentIcon.value.key, color))
}

// GdPopover 传送到 body，键盘事件不会经过外层对话框。网格只占一个 Tab 停靠点。
function onKeydown(event: KeyboardEvent) {
  const root = panel.value
  if (!root || event.isComposing) return
  if (event.key === 'Escape') {
    event.stopPropagation()
    close()
    return
  }
  const target = event.target as HTMLElement
  if (event.key === 'Tab') {
    const first = root.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
    const stops = root.querySelectorAll<HTMLElement>('input, button:not([tabindex="-1"])')
    const last = stops[stops.length - 1]
    if (event.shiftKey && (target === first || target === root)) {
      event.preventDefault()
      last?.focus()
    } else if (!event.shiftKey && (target === last || target.matches('.picker-choice'))) {
      event.preventDefault()
      first?.focus()
    }
    return
  }
  if (target instanceof HTMLInputElement) {
    const first = root.querySelector<HTMLButtonElement>('.picker-choice')
    if (event.key === 'ArrowDown') first?.focus()
    if (event.key === 'Enter' && filter.value) first?.click()
    return
  }
  if (!target.matches('.picker-choice')) return
  const delta = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -8, ArrowDown: 8 }[event.key]
  if (!delta) return
  event.preventDefault()
  const choices = Array.from(root.querySelectorAll<HTMLElement>('.picker-choice'))
  const next = choices.indexOf(target) + delta
  if (next < 0) search.value?.focus()
  else choices[next]?.focus()
}
</script>

<style scoped>
.icon-trigger {
  display: grid;
  place-items: center;
  width: 36px;
  height: 30px;
  margin-left: -10px;
  border-radius: 5px 0 0 5px;
  border-right: 1px solid var(--gd-color-field-outline-border);
  color: var(--gd-color-primary);
  background: var(--gd-color-field-bg);
  cursor: pointer;
}
.icon-trigger:hover, .icon-trigger[aria-expanded='true'] {
  background: var(--gd-color-field-bg-hover);
}
:global(.gd-popover.group-icon-popover) {
  background: var(--gd-color-surface);
  border-color: var(--gd-color-surface-border);
  box-shadow: var(--gd-dialog-shadow, 0 4px 18px #0002);
}
.icon-picker {
  display: flex;
  flex-direction: column;
  gap: 8px;
  height: min(346px, calc(50dvh - 40px));
  padding: 8px;
  color: var(--gd-color-text);
  outline: none;
}
.color-row, .icon-picker :deep(.picker-grid) {
  display: grid;
  grid-template-columns: repeat(8, minmax(0, 1fr));
}
.swatch {
  height: 34px;
  display: grid;
  place-items: center;
  cursor: pointer;
  border-radius: 8px;
}
.swatch::before {
  content: '';
  width: 24px;
  height: 24px;
  border-radius: 50%;
  background: currentColor;
}
.swatch:hover::before, .swatch[aria-pressed='true']::before {
  box-shadow: 0 0 0 2px var(--gd-color-surface), 0 0 0 4px color-mix(in srgb, currentColor 35%, transparent);
}
.icon-picker :deep(.picker-choice) {
  display: grid;
  place-items: center;
  height: 36px;
  margin-inline: 2px;
  border-radius: 8px;
  cursor: pointer;
}
.icon-picker :deep(.picker-choice:hover) { background: var(--gd-color-field-bg-hover); }
.icon-picker :deep(.picker-choice[aria-pressed='true']) { background: var(--gd-color-sidebar-bg-active); }
.icon-picker :deep(button:focus-visible), .icon-trigger:focus-visible {
  outline: 2px solid var(--gd-color-primary);
  outline-offset: -2px;
}
.icon-picker :deep(.picker-empty) {
  padding: 24px 0;
  text-align: center;
  font-size: 13px;
  color: var(--gd-color-text-gray);
}
/* 横屏低矮窗口没有足够的锚点上下空间，改用视口内浮层。 */
@media (max-height: 540px) {
  :global(.gd-popover.group-icon-popover) {
    top: max(10px, calc(50dvh - 178px)) !important;
    bottom: auto !important;
  }
  .icon-picker { height: min(346px, calc(100dvh - 30px)); }
}
</style>
