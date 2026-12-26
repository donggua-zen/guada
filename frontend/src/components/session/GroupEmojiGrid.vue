<template>
  <div v-if="!query" class="flex items-center gap-1">
    <button v-for="section in sections" :key="section.category" type="button" class="category"
      :aria-pressed="section.category === active" :title="categoryName(section.category)"
      :aria-label="categoryName(section.category)" @click="jump(section.category)">
      <component :is="categoryIcons[section.category]" class="size-4" />
    </button>
  </div>
  <div ref="list" class="relative min-h-0 flex-1 overflow-y-auto overscroll-contain" @scroll.passive="onScroll">
    <section v-for="(section, index) in sections" :key="section.category" :data-category="section.category">
      <h4 v-if="!query" class="text-xs leading-6 font-medium text-(--gd-color-text-gray)">
        {{ categoryName(section.category) }}
      </h4>
      <div class="picker-grid">
        <button v-for="(item, itemIndex) in section.items" :key="item.key" type="button" class="picker-choice emoji"
          :title="label(item)" :aria-label="label(item)" :aria-pressed="selected === item.key"
          :tabindex="index === 0 && itemIndex === 0 ? 0 : -1" @click="emit('select', item.key)">
          {{ item.glyph }}
        </button>
      </div>
    </section>
    <div v-if="!sections.length" class="picker-empty" role="status">{{ t('common.noResults') }}</div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  AnimalCat16Regular, Clock16Regular, DrinkCoffee16Regular, Emoji16Regular, Flag16Regular,
  HandLeft16Regular, Heart16Regular, Lightbulb16Regular, SportSoccer16Regular, VehicleCar16Regular,
} from '@vicons/fluent'
import { GROUP_EMOJI_SECTIONS, recentGroupEmojis, type EmojiCategory, type GroupEmoji } from '@/utils/groupEmoji'

const props = defineProps<{ query: string; selected: string | null }>()
const emit = defineEmits<{ select: [value: string] }>()
const { t, locale } = useI18n()
const categoryIcons = {
  recent: Clock16Regular,
  faces: Emoji16Regular,
  people: HandLeft16Regular,
  nature: AnimalCat16Regular,
  food: DrinkCoffee16Regular,
  travel: VehicleCar16Regular,
  activities: SportSoccer16Regular,
  objects: Lightbulb16Regular,
  symbols: Heart16Regular,
  flags: Flag16Regular,
}
type Category = EmojiCategory | 'recent'
const categoryName = (category: Category) => t(`ui.sidebar.groupIconPicker.categories.${category}`)
const label = (item: GroupEmoji) => locale.value === 'zh-CN' ? item.zh : item.en
const recent = recentGroupEmojis()
const all = recent.length ? [{ category: 'recent' as const, items: recent }, ...GROUP_EMOJI_SECTIONS] : GROUP_EMOJI_SECTIONS
const list = ref<HTMLElement>()
const active = ref<Category>(all[0].category)

const sections = computed(() => {
  if (!props.query) return all
  // 搜索时合并分类、排除重复的最近项，粘贴带或不带变体选择符的表情都能命中。
  const needle = props.query.replace(/\ufe0f/g, '')
  const results = GROUP_EMOJI_SECTIONS.flatMap(section =>
    section.items.filter(item => item.glyph.replace(/\ufe0f/g, '') === needle || item.keywords.includes(needle)),
  )
  return results.length ? [{ category: 'faces' as const, items: results }] : []
})

watch(() => props.query, () => {
  if (list.value) list.value.scrollTop = 0
  active.value = all[0].category
})

function jump(category: Category) {
  const container = list.value
  const section = container?.querySelector<HTMLElement>(`[data-category="${category}"]`)
  if (container && section) container.scrollTop = section.offsetTop
  active.value = category
}

function onScroll() {
  const container = list.value
  if (!container || props.query) return
  // 最后一类不足一屏，滚到底也应正确高亮。
  const atEnd = container.scrollTop + container.clientHeight >= container.scrollHeight - 1
  for (const section of container.querySelectorAll<HTMLElement>('[data-category]')) {
    if (!atEnd && section.offsetTop > container.scrollTop + 2) break
    active.value = section.dataset.category as Category
  }
}
</script>

<style scoped>
.category {
  flex: 1;
  display: grid;
  place-items: center;
  height: 28px;
  color: var(--gd-color-text-gray);
  border-radius: 6px;
  cursor: pointer;
}
.category:hover, .category[aria-pressed='true'] {
  color: var(--gd-color-text);
  background: var(--gd-color-field-bg-hover);
}
.emoji {
  font-family: 'Apple Color Emoji', 'Segoe UI Emoji', 'Noto Color Emoji', sans-serif;
  font-size: 22px;
  line-height: 1;
}
</style>
