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
const { items, total, rowOrigin, readingId, syncOffset, markUserScroll, animateNearby } = useTurnVirtualizer(props, host)

// 只让逻辑末项撑高容器，不能把历史窗口的最后一个 DOM 节点当成对话末尾。
// 包括上翻时被保护的工作行；不按 isWorking 切换，避免收尾折叠时又等一帧测高。
const tail = computed(() => {
  const last = items.value[items.value.length - 1]
  return last?.index === props.turns.length - 1 ? last : null
})

const listStyle = computed<CSSProperties>(() => {
  if (!props.virtual) return { display: 'contents' }
  if (!tail.value) return { position: 'relative', height: `${total.value}px` }
  // 前缀仍用虚拟坐标。末项的真实增高随布局直接传给 ScrollContainer，绘制前即可贴底。
  return {
    position: 'relative',
    paddingTop: `${Math.max(0, tail.value.start - rowOrigin.value)}px`,
    paddingBottom: `${TURN_GAP_PX}px`,
  }
})

const rows = computed(() => {
  if (!props.virtual) return props.turns.map((turn, index) => ({ turn, index, attrs: {} }))
  return items.value.map(({ index, start }) => ({
    turn: props.turns[index]!, index,
    attrs: {
      'data-index': index,
      // flow-root 与绝对定位一样阻止子元素外距穿透，保证转为历史行时实测高度不变。
      style: index === tail.value?.index
        ? { position: 'relative', display: 'flow-root', marginTop: 0, marginBottom: 0 }
        : { position: 'absolute', top: `${start - rowOrigin.value}px`, left: 0, marginTop: 0, marginBottom: 0 },
    },
  }))
})

defineExpose({ readingId, syncOffset, markUserScroll, animateNearby, virtualCount: computed(() => items.value.length) })
</script>
