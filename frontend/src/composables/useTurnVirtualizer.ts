import { computed, onBeforeUnmount, onMounted, onUpdated, ref, watch, type Ref } from 'vue'
import { observeElementOffset, observeElementRect, useVirtualizer, type Range, type VirtualItem, type VirtualizerOptions } from '@tanstack/vue-virtual'
import type { Turn } from '@/types/message'
import { isHiddenBlock } from '@/utils/messageUtils'
import { isInTurnJobNoticeBundle } from '@/utils/jobNotice'
import { isResizeActivityActive } from '@/composables/useResizeActivity'
import { nestedScrollerConsumesWheel } from '@/composables/useScrollAnchor'
import { useSpeechSynthesis } from '@/composables/useSpeechSynthesis'

/** 只从宿主读滚动元素，所有写操作经过 ScrollContainer 记账。 */
export interface TurnScrollPort {
  getScrollElement(): HTMLElement | null
  applyScrollTop(top: number): void
  isFollowing(): boolean
}

export interface TurnListOptions {
  virtual: boolean
  turns: Turn[]
  container: TurnScrollPort | null
  /** 恢复、换模式、前插期间，先按逻辑位置开窗，再等新总高度提交后写滚动。 */
  targetId: string | null
  estimate: (turn: Turn) => number
  measured: (id: string, height: number) => void
}

/** 行间距与列表尾距相同；尾行在文档流中时也必须预留这段空间。 */
export const TURN_GAP_PX = 25
const OVERSCAN = 2

/** 窗口外只保留交互中的行。稀疏行不扩大中间的窗口，也不参与大纲高亮。 */
export function turnRange(range: Range, target: number | undefined, pins: Iterable<number>): number[] {
  const start = Math.max(0, (target ?? range.startIndex) - range.overscan)
  const end = Math.min(range.count - 1, (target ?? range.endIndex) + range.overscan)
  const indexes = new Set<number>()
  for (let index = start; index <= end; index++) indexes.add(index)
  for (const index of pins) if (index >= 0 && index < range.count) indexes.add(index)
  return [...indexes].sort((a, b) => a - b)
}

/** 每个 ChatTurnList 自持，跨会话由组件 key 释放。宿主的 sticky 输入框仍在列表之后。 */
export function useTurnVirtualizer(props: TurnListOptions, host: Ref<HTMLElement | null>) {
  const { speakingTurnId } = useSpeechSynthesis()
  const margin = ref(0)
  const interactionIds = ref<string[]>([])
  const scrollElement = () => props.container?.getScrollElement() ?? null
  let reportOffset: ((top: number, scrolling: boolean) => void) | undefined
  let reading: { id: string; start: number; scrollTop: number } | null = null

  // 滚轮的每格原生动画会持续多帧。中途写 scrollTop 会中断合成器滚动或插入
  // 一个静止帧。手势期间只平移行坐标与总高度，停下后才一次性把偏差交给容器。
  // 虚拟坐标 = 浏览器 scrollTop + held；屏幕上的行顶 = start - margin - held。
  const held = ref(0)
  let userMoving = false
  let settleTop: number | null = null
  let stopNavigation: (() => void) | undefined
  function markUserScroll() {
    stopNavigation?.()
    userMoving = true
  }

  // 必须在触达物理或逻辑顶点前归还滚动空间。等 scrollTop 已钳到 0 再回写会吞掉滚轮余量。
  function atHeldBoundary(top: number, height: number) {
    return held.value !== 0 && Math.min(top, top + held.value) <= height
  }

  function releaseOffset(top: number) {
    userMoving = false
    if (!held.value) return
    settleTop = top + held.value
    held.value = 0
  }

  // 切模式、翻页和显式导航有自己的锚点事务，不得再补一次旧手势的位移。
  watch([() => props.virtual, () => props.targetId, scrollElement], () => {
    stopNavigation?.()
    userMoving = false
    settleTop = null
    held.value = 0
    reading = null
  })

  // 相同顺序的快照替换只更新行内容。getItemKey 必须在同长度换序时也换引用，
  // 而 token、焦点和临时保护行变化不能导致全量重建前缀尺寸。
  const order = computed((old?: { ids: string[]; positions: Map<string, number> }) => {
    const ids = props.virtual ? props.turns.map(t => t.id) : []
    if (old && old.ids.length === ids.length && old.ids.every((id, i) => id === ids[i])) return old
    return { ids, positions: new Map(ids.map((id, i) => [id, i])) }
  })
  const keyForIndex = computed(() => {
    const { ids } = order.value
    return (i: number) => ids[i]!
  })
  const working = computed(() => props.virtual ? props.turns.filter(t => t.state?.isWorking).map(t => t.id) : [])
  const options = computed<VirtualizerOptions<HTMLElement, HTMLElement>>(() => {
    const { ids, positions } = order.value
    const target = props.targetId == null ? undefined : positions.get(props.targetId)
    const protectedIndexes: number[] = []
    if (props.virtual) {
      for (const id of [...interactionIds.value, ...working.value, speakingTurnId.value]) {
        const index = id ? positions.get(id) : undefined
        if (index !== undefined) protectedIndexes.push(index)
      }
    }
    return {
      enabled: props.virtual,
      count: ids.length,
      getItemKey: keyForIndex.value,
      getScrollElement: scrollElement,
      estimateSize: index => props.estimate(props.turns[index]!),
      overscan: OVERSCAN,
      gap: TURN_GAP_PX,
      paddingStart: props.virtual && props.turns[0]?.kind === 'turn' ? 20 : 0,
      paddingEnd: ids.length ? TURN_GAP_PX : 0,
      scrollMargin: margin.value,
      anchorTo: 'start',
      followOnAppend: false,
      // 行变高会修改父 sizer，再触发 ScrollContainer 的 RO。逐帧批处理行的异步
      // 通知，避免在同一轮 RO 交付中反向改祖先尺寸；新挂载行仍可同步首测。
      useAnimationFrameWithResizeObserver: true,
      // 不使用库的命令式滚动。Vue 的 options watch 先于 sizer patch，
      // 此时用旧 scrollHeight 写新偏移会被浏览器截断；包含 attach 的初次写入也要禁止。
      scrollToFn: () => {},
      observeElementRect,
      useScrollendEvent: true, // Chromium 用原生 scrollend；不支持的环境由库的静默计时兜底。
      observeElementOffset(instance, notify) {
        reportOffset = notify
        const cleanup = observeElementOffset(instance, (offset, scrolling) => {
          const logical = offset + held.value
          if (!scrolling || atHeldBoundary(offset, instance.scrollRect?.height ?? 0)) {
            releaseOffset(offset)
          }
          notify(Math.max(0, logical), scrolling)
          if (settleTop === null) remember(offset)
        })
        return () => {
          reportOffset = undefined
          cleanup?.()
        }
      },
      rangeExtractor(range) {
        const anchorIndex = target === undefined && reading ? positions.get(reading.id) : undefined
        return turnRange(range, target, anchorIndex === undefined ? protectedIndexes : [...protectedIndexes, anchorIndex])
      },
      measureElement(el, entry, instance) {
        const id = el.dataset.turnId!
        const height = entry?.borderBoxSize?.[0]?.blockSize ?? el.getBoundingClientRect().height
        // v-show 隐藏或面板关闭不能污染实测缓存。
        if (!(height > 0)) return instance.itemSizeCache.get(id) ?? props.estimate(props.turns[Number(el.dataset.index)]!)
        if (!isResizeActivityActive()) props.measured(id, height)
        return height
      },
    }
  })
  const engine = useVirtualizer<HTMLElement, HTMLElement>(options)
  engine.value.shouldAdjustScrollPositionOnItemSizeChange = () => false

  const items = computed(() => props.virtual ? engine.value.getVirtualItems() : [])
  const rowOrigin = computed(() => margin.value + held.value)
  const total = computed(() => props.virtual ? Math.max(0, engine.value.getTotalSize() - held.value) : 0)

  const readingId = ref<string | null>(null)
  function updateOutline(scrollTop: number) {
    if (!props.virtual) return
    const instance = engine.value
    const bottom = scrollTop + (instance.scrollRect?.height ?? 0)
    for (const row of instance.getVirtualItems()) {
      if (row.end <= scrollTop || row.start >= bottom) continue
      const user = props.turns[row.index]?.messages?.find(m => m.role === 'user' && !isHiddenBlock(m))
      if (!user || isInTurnJobNoticeBundle(user)) continue
      readingId.value = user.messageId
      break
    }
  }

  function remember(scrollTop: number) {
    const logical = Math.max(0, scrollTop + held.value)
    // 在读取 getVirtualItems（会缓存 rangeExtractor 结果）前先更新受保护的阅读行。
    if (!props.virtual || props.targetId || props.container?.isFollowing()) {
      reading = null
    } else {
      const item = engine.value.getVirtualItemForOffset(logical)
      // 位于间距时锚定下一行；之前那一行的尾部仍可能异步增高。
      const first = item && item.end <= logical
        ? engine.value.getVirtualItemForOffset(item.end + TURN_GAP_PX + 1) ?? item : item
      reading = first ? { id: String(first.key), start: first.start, scrollTop } : null
    }
    updateOutline(logical)
  }

  /** 布局写入与窗口更新必须落在同一轮提交，不能空等下一帧的原生 scroll。 */
  function syncOffset() {
    const el = scrollElement()
    if (!props.virtual || !el) return
    const logical = Math.max(0, el.scrollTop + held.value)
    if (engine.value.scrollOffset !== logical) reportOffset?.(logical, userMoving)
    remember(el.scrollTop)
  }

  /** 大纲近跳沿当前窗口滚动。返回 null 时交给宿主按 ID 直接开窗，不遍历中间行。 */
  function animateNearby(id: string): Promise<boolean> | null {
    stopNavigation?.()
    const port = props.container
    const el = scrollElement()
    if (!props.virtual || props.targetId || !port || !el?.clientHeight) return null
    // 只在已挂载的邻域内动画；即使是相邻回合，一篇长回答也可能隔着十几屏。
    const targetTop = () => {
      const row = items.value.find(item => item.key === id)
      if (!row) return null
      return Math.max(0, Math.min(row.start - held.value, el.scrollHeight - el.clientHeight))
    }
    const target = targetTop()
    if (target === null) return null
    const distance = Math.abs(target - el.scrollTop)
    if (distance > el.clientHeight * 2) return null
    if (distance <= 1) return Promise.resolve(true)

    const duration = 180 + 70 * distance / el.clientHeight
    return new Promise<boolean>(resolve => {
      let started: number | undefined
      const controller = new AbortController()
      let frame: number
      let previous = 0
      function finish(arrived: boolean) {
        cancelAnimationFrame(frame)
        controller.abort()
        stopNavigation = undefined
        resolve(arrived)
      }
      const step = (now: number) => {
        const top = targetTop()
        if (top === null || port.isFollowing() || !el.isConnected) return finish(false)
        // 只在主动导航时逐帧推进。每帧重新取目标，兼容上方行刚完成测高和滚轮偏移结算。
        started ??= now
        const progress = Math.min(1, (now - started) / duration)
        const fraction = 1 - ((1 - progress) / (1 - previous)) ** 3
        port.applyScrollTop(el.scrollTop + (top - el.scrollTop) * fraction)
        syncOffset()
        if (progress >= 1) return finish(true)
        previous = progress
        frame = requestAnimationFrame(step)
      }
      stopNavigation = () => finish(false)
      for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
        el.addEventListener(type, stopNavigation, { passive: true, capture: true, signal: controller.signal })
      }
      frame = requestAnimationFrame(step)
    })
  }

  // 必须在 sizer 的 DOM patch 之前抵消偏差。否则上方行从估高缩短时，浏览器
  // 会先钳制 scrollTop（接近底部时尤其明显），这时再补就已经打断原生滚动。
  watch(items, rows => {
    const anchor = reading
    if (!userMoving || !anchor || settleTop !== null || props.targetId || props.container?.isFollowing()) return
    const current = rows.find(row => row.key === anchor.id)
    if (!current) return
    const delta = current.start - anchor.start
    if (Math.abs(delta) < 0.5) return
    const el = scrollElement()
    if (!el || !el.clientHeight || Math.abs(el.scrollTop - anchor.scrollTop) > 1) return
    held.value += delta
    if (atHeldBoundary(el.scrollTop, el.clientHeight)) {
      releaseOffset(el.scrollTop)
      return
    }
    syncOffset()
  }, { flush: 'pre' })

  // 不依赖整列表的高度变化：上方增高与下方缩短相抵时，阅读行仍需要补偿。
  function alignReading(rows: VirtualItem[]) {
    const el = scrollElement()
    if (!el || !el.clientHeight || props.targetId || props.container?.isFollowing()) {
      reading = null
      return
    }
    const anchor = reading
    // 上方超长行缩短时，浏览器可能先把 scrollTop 钳到新的上限。此时应以
    // 钳制前的阅读位置为基准补偿，不能把这次自动回退误判为用户滚动。
    const clamped = anchor && anchor.scrollTop > el.scrollTop &&
      Math.abs(el.scrollTop + el.clientHeight - el.scrollHeight) <= 1
    if (!anchor || (!clamped && Math.abs(el.scrollTop - anchor.scrollTop) > 1)) {
      remember(el.scrollTop)
      return
    }
    const current = rows.find(row => row.key === anchor.id)
    if (!current) {
      remember(el.scrollTop)
      return
    }
    const target = anchor.scrollTop + current.start - anchor.start
    if (Math.abs(target - el.scrollTop) < 0.5) return
    props.container?.applyScrollTop(target)
    syncOffset()
  }

  let attached = new WeakMap<HTMLElement, number>()
  function commitRows() {
    const root = host.value
    if (!props.virtual || !root) return
    if (settleTop !== null) {
      // 此时总高度和所有行已恢复到正常坐标。与滚动回写同帧提交，画面位置不变。
      const top = settleTop
      settleTop = null
      if (!props.targetId) props.container?.applyScrollTop(Math.max(0, top))
      syncOffset()
    } else {
      alignReading(items.value)
    }
    measureRows(root)
  }

  function measureRows(root: HTMLElement, force = false) {
    const instance = engine.value
    instance.measureElement(null) // 只清理已脱离文档的旧行
    for (const node of root.children) {
      if (!(node instanceof HTMLElement) || !node.dataset.turnId) continue
      const index = Number(node.dataset.index)
      if (!force && attached.get(node) === index) continue
      // 滚动中 TanStack 只登记 RO，首个异步回调还会被延到下一帧。此时刚从上方
      // 挂进来的长回复若仍从估算的 top 排版，会穿过后续回合盖住视口。仅对新挂载
      // 的节点用同一测量函数预填一次真实尺寸；后续高度变化仍由库的 RO 接管。
      if (instance.isScrolling && !attached.has(node) && node.isConnected) {
        instance.resizeItem(index, instance.options.measureElement(node, undefined, instance))
      }
      attached.set(node, index)
      instance.measureElement(node)
    }
  }

  /**
   * 骨架下的恢复不是用户滚动。旧内容移除或容器钳位产生的 scroll 也会令库进入
   * isScrolling，跳过新行的同步首测。只在首屏定位前结束这次布局滚动，并补测
   * 当前小窗口；正常手势继续走异步 RO，不能逐帧读布局或提前结算 held。
   */
  function measureForReveal() {
    const root = host.value
    const el = scrollElement()
    if (!props.virtual || !root || !el?.clientHeight || userMoving || held.value || settleTop !== null) return
    if (engine.value.isScrolling) reportOffset?.(el.scrollTop, false)
    measureRows(root, true)
  }

  function readInteractions() {
    const root = host.value
    if (!root || !props.virtual) return
    const idOf = (node: Node | null | undefined) => {
      if (!node || !root.contains(node)) return undefined
      const element = node instanceof Element ? node : node.parentElement
      return element?.closest<HTMLElement>('[data-turn-id]')?.dataset.turnId
    }
    const selected = document.getSelection()
    const ids = new Set<string>()
    const focused = idOf(document.activeElement)
    if (focused) ids.add(focused)
    if (selected?.rangeCount && !selected.isCollapsed && (idOf(selected.anchorNode) || idOf(selected.focusNode))) {
      const range = selected.getRangeAt(0)
      for (const node of root.children) {
        if (node instanceof HTMLElement && node.dataset.turnId && range.intersectsNode(node)) ids.add(node.dataset.turnId)
      }
    }
    const prev = interactionIds.value
    if (prev.length !== ids.size || !prev.every(id => ids.has(id))) interactionIds.value = [...ids]
  }

  watch([host, () => props.virtual, scrollElement], ([root, active, el], _, cleanup) => {
    reading = null
    attached = new WeakMap()
    if (!active || !root || !el) return
    function updateMargin() {
      if (!root || !el || !el.clientHeight) return
      margin.value = root.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop
    }
    updateMargin()
    readInteractions()
    syncOffset()
    // 已挂载行由库逐行观测。屏外行的上一次尺寸仅作估计，回到窗口后重测。
    const observer = new ResizeObserver(updateMargin)
    observer.observe(root)
    // 连续滚轮输入接近顶部时，在输入交付后的下一帧归还多屏的差值。
    // 与 wheel 同帧回写时 Chromium 偶尔会继续追赶校准前的旧目标。
    let wheelFrame: number | undefined
    const onWheel = (event: WheelEvent) => {
      if (!userMoving || held.value <= 0 || event.deltaY >= 0 || event.ctrlKey || event.defaultPrevented) return
      const height = el.clientHeight
      if (!height || held.value <= height || el.scrollTop > 2 * height || nestedScrollerConsumesWheel(event.target, el, event.deltaY)) return
      if (wheelFrame !== undefined) cancelAnimationFrame(wheelFrame)
      wheelFrame = requestAnimationFrame(() => {
        wheelFrame = requestAnimationFrame(() => {
          wheelFrame = undefined
          if (userMoving && held.value > height && el.scrollTop <= 2 * height) releaseOffset(el.scrollTop)
        })
      })
    }
    el.addEventListener('wheel', onWheel, { passive: true })
    document.addEventListener('selectionchange', readInteractions)
    document.addEventListener('focusin', readInteractions)
    document.addEventListener('focusout', readInteractions)
    cleanup(() => {
      observer.disconnect()
      if (wheelFrame !== undefined) cancelAnimationFrame(wheelFrame)
      el.removeEventListener('wheel', onWheel)
      document.removeEventListener('selectionchange', readInteractions)
      document.removeEventListener('focusin', readInteractions)
      document.removeEventListener('focusout', readInteractions)
      interactionIds.value = []
    })
  }, { flush: 'post' })
  onMounted(commitRows)
  onUpdated(commitRows)
  onBeforeUnmount(() => {
    stopNavigation?.()
    reportOffset = undefined
  })
  return { items, total, rowOrigin, readingId, syncOffset, measureForReveal, markUserScroll, animateNearby }
}
