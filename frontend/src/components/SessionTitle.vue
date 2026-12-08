<template>
  <div
    ref="wrapEl"
    class="session-title-wrap"
    :class="{ 'is-scrolling': isScrolling }"
    :style="{ '--title-reserve': `${reserveRightPx}px` }"
  >
    <div ref="textEl" class="session-title-text" :style="scrollStyle">
      {{ title }}
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onBeforeUnmount } from 'vue'

const props = defineProps<{
  title: string
  /** 标题右侧预留宽度（px）：尾部渐隐 + 滚动停止位置 */
  reserveRightPx?: number
  /** 是否处于滚动查看全文状态（由父级 item 的 hover 驱动，覆盖整个 item 含更多按钮区） */
  scrollActive?: boolean
}>()

/** 右侧预留宽度：默认 10px（标题自身尾部渐隐），不覆盖行尾时间/more 槽 */
const reserveRightPx = computed(() => Math.max(0, props.reserveRightPx ?? 10))

/** 恒定滚动速度（px/s），与标题长度无关；时长 = 滚动距离 / 速度 */
const SCROLL_SPEED = 20

/** hover 后延迟启动滚动（ms），避免鼠标快速划过时标题闪动 */
const SCROLL_DELAY_MS = 300

const wrapEl = ref<HTMLElement | null>(null)
const textEl = ref<HTMLElement | null>(null)
const isScrolling = ref(false)
const scrollDist = ref(0)
let scrollTimer: ReturnType<typeof setTimeout> | null = null

/** 有效可视宽度 = 容器宽度 - 右侧预留（标题尾部渐隐区） */
function visibleWidth(): number {
  const wrap = wrapEl.value
  if (!wrap) return 0
  return Math.max(0, wrap.clientWidth - reserveRightPx.value)
}

/** 标题文本是否超出有效可视区（需要滚动） */
const overflows = computed(() => {
  const text = textEl.value
  if (!text) return false
  return text.scrollWidth > visibleWidth()
})

/** 滚动时通过 CSS 变量传入滚动距离与时长 */
const scrollStyle = computed(() => {
  if (!isScrolling.value) return undefined
  const duration = scrollDist.value / SCROLL_SPEED
  return {
    '--scroll-dist': `${scrollDist.value}px`,
    '--scroll-duration': `${duration.toFixed(1)}s`,
  }
})

/** 测量滚动距离：末尾停在右侧渐隐区之前，避免文字落入 mask 透明区 */
function measure() {
  const text = textEl.value
  if (!text) return
  scrollDist.value = Math.max(0, text.scrollWidth - visibleWidth())
}

function startScroll() {
  // hover 后延迟 100ms 再滚动，避免快速划过时闪动
  if (scrollTimer) {
    clearTimeout(scrollTimer)
    scrollTimer = null
  }
  scrollTimer = setTimeout(() => {
    measure()
    if (overflows.value && scrollDist.value > 0) {
      isScrolling.value = true
    }
  }, SCROLL_DELAY_MS)
}

function stopScroll() {
  if (scrollTimer) {
    clearTimeout(scrollTimer)
    scrollTimer = null
  }
  isScrolling.value = false
}

watch(
  () => props.scrollActive,
  (active) => {
    if (active) {
      startScroll()
    } else {
      stopScroll()
    }
  },
)

onBeforeUnmount(() => {
  if (scrollTimer) {
    clearTimeout(scrollTimer)
    scrollTimer = null
  }
})
</script>

<style scoped>
/* 容器：mask 固定在右缘（不随文本移动），文本在其内部滚动；遮罩始终保留 */
.session-title-wrap {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  /* 尾部渐隐宽度由父级通过 --title-reserve 控制；默认 10px 只做标题自身收边。
     行尾时间/more 槽在 flex 流里，不再需要为覆盖式按钮预留 36px。 */
  -webkit-mask-image: linear-gradient(to right,
    black 0%,
    black calc(100% - var(--title-reserve, 10px)),
    rgba(0, 0, 0, 0.5) calc(100% - var(--title-reserve, 10px) + 3px),
    transparent calc(100% - var(--title-reserve, 10px) + 7px));
  mask-image: linear-gradient(to right,
    black 0%,
    black calc(100% - var(--title-reserve, 10px)),
    rgba(0, 0, 0, 0.5) calc(100% - var(--title-reserve, 10px) + 3px),
    transparent calc(100% - var(--title-reserve, 10px) + 7px));
}

.session-title-text {
  display: block;
  width: max-content;
  white-space: nowrap;
  font-size: 0.875rem; /* text-sm */
  font-weight: 400;
  line-height: 1.25rem;
}

/* 滚动查看全文：文本在遮罩下向左滚动，滚到末尾停住；遮罩全程保留 */
.session-title-wrap.is-scrolling .session-title-text {
  animation: session-title-scroll var(--scroll-duration, 3s) linear forwards;
  will-change: transform;
}

@keyframes session-title-scroll {
  from {
    transform: translateX(0);
  }
  to {
    transform: translateX(calc(-1 * var(--scroll-dist)));
  }
}
</style>
