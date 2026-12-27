<template>
  <!-- 两种模式共用同一 keyed slot：切换时保住屏内的 TurnItem（选区、朗读、组内滚动）。
       普通模式不增加逐行包装；虚拟模式的行本身就是测量壳。 -->
  <div ref="host" :data-turn-list="virtual ? 'virtual' : 'legacy'" :style="listStyle">
    <template v-for="row in rows" :key="row.turn.id">
      <slot :turn="row.turn" :index="row.index" :attrs="row.attrs" />
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, type CSSProperties } from 'vue'
import { TURN_GAP_PX, useTurnVirtualizer, type TurnListOptions } from '@/composables/useTurnVirtualizer'

const props = defineProps<TurnListOptions>()
const host = ref<HTMLElement | null>(null)
const { items, total, rowOrigin, readingId, syncOffset, measureForReveal, markUserScroll, animateNearby } = useTurnVirtualizer(props, host)

// 贴底窗口从最后一行向前找连续区间，整段参与自然布局。冷启动时上一行的实测高度
// 可能比估值晚一帧；让浏览器排相邻行，不用过期的 start 把下一行压进上一行正文。
// 遇到离散保护行即停。上翻阅读仍只让逻辑末项自然撑高，历史锚点由虚拟器补偿。
const flowStart = computed(() => {
  const windowRows = items.value
  let first = windowRows.length - 1
  if (windowRows[first]?.index !== props.turns.length - 1) return null
  if (props.container?.isFollowing()) {
    while (first > 0 && windowRows[first - 1]!.index + 1 === windowRows[first]!.index) first--
  }
  return windowRows[first]!
})

const listStyle = computed<CSSProperties>(() => {
  if (!props.virtual) return { display: 'contents' }
  if (!flowStart.value) return { position: 'relative', height: `${total.value}px` }
  return {
    position: 'relative',
    paddingTop: `${Math.max(0, flowStart.value.start - rowOrigin.value)}px`,
    paddingBottom: `${TURN_GAP_PX}px`,
  }
})

const rows = computed(() => {
  if (!props.virtual) return props.turns.map((turn, index) => ({ turn, index, attrs: {} }))
  const first = flowStart.value?.index
  return items.value.map(({ index, start }) => ({
    turn: props.turns[index]!, index,
    attrs: {
      'data-index': index,
      // 行间距不参与 border-box 测高；与虚拟坐标的 gap 同源，切换时不重复计入。
      style: first !== undefined && index >= first
        ? { position: 'relative', display: 'flow-root', marginTop: index === first ? 0 : `${TURN_GAP_PX}px`, marginBottom: 0 }
        : { position: 'absolute', top: `${start - rowOrigin.value}px`, left: 0, marginTop: 0, marginBottom: 0 },
    },
  }))
})

defineExpose({ readingId, syncOffset, measureForReveal, markUserScroll, animateNearby, virtualCount: computed(() => items.value.length) })
</script>
