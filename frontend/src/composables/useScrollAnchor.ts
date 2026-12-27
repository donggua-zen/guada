import { ref, type Ref } from 'vue'
import { perfStart } from '@/utils/perf'

/**
 * 聊天滚动底部锚定：following 表达用户滚动权，不是瞬时几何快照。
 *
 * - 用户位于底部 → following=true，新内容（流式 delta / 尺寸增长 / 新回合）自动贴底；
 * - 用户上滚离底 → following=false，流式增量不得拉回阅读位置，回到底部按钮出现；
 * - 用户手动滚回底部（或点按钮）→ 恢复跟随。
 *
 * 只有**真实用户滚动输入**可以改变 following；程序化贴底、布局重排和加载更多的
 * 高度补偿产生的 scroll 事件只更新几何账目。这条约束是本模块存在的唯一理由——
 * 旧实现用「scroll 事件里 scrollTop 回退超 10px」反推用户上滚，而内容增高的瞬间
 * ResizeObserver 会抢先贴底，用户上滚与内容增高落在同一帧时启发式直接失效。
 *
 * 普通列表和虚拟窗口共用同一写入口。虚拟器只测量和选窗：前插、恢复和行高
 * 补偿经宿主调用 applyScrollTop；以实际落点识别布局回声，不清除用户滚动意图。
 */

// ── 纯函数区（无 DOM 依赖，可直接单测） ──

/** 离底判定容差：小于该距离视为「在底部」。取值覆盖亚像素滚动与最后一行 padding。 */
export const BOTTOM_ANCHOR_EPSILON_PX = 28

/** 未观察滚动的判定容差：小于该值的 scrollTop 回退视为亚像素抖动，不算用户上滚。 */
export const UNOBSERVED_SCROLL_EPSILON_PX = 2

/** 用户滚动意图的存活窗口：wheel/touch/key 登记后超过该时长不再视为活跃意图。 */
export const USER_SCROLL_INTENT_TTL_MS = 1200

/** 布局滚动保护窗：本模块自身写入 scrollTop 时标记，窗内的 scroll 事件不改变 following。 */
export const LAYOUT_SCROLL_GUARD_MS = 250

/** 平滑贴底保护窗：smooth 动画会持续派发 scroll 事件，需覆盖整个动画期（约 300–500ms）。 */
export const SMOOTH_SCROLL_GUARD_MS = 800

export interface ScrollMetrics {
  /** 滚动容器 scrollTop。 */
  scrollTop: number
  /** 滚动容器可视高度（clientHeight）。 */
  viewportHeight: number
  /** 内容总高度（scrollHeight）。 */
  contentHeight: number
}

/** 距底部的剩余可滚动距离（内容不足一屏时为 0）。 */
export function distanceToBottom(metrics: ScrollMetrics): number {
  return Math.max(0, metrics.contentHeight - metrics.viewportHeight - metrics.scrollTop)
}

export function isAtBottom(
  metrics: ScrollMetrics,
  epsilonPx: number = BOTTOM_ANCHOR_EPSILON_PX,
): boolean {
  return distanceToBottom(metrics) <= epsilonPx
}

export type ScrollEventSource = 'user' | 'layout'

/**
 * scroll 事件后的滚动权裁决。布局/程序化 scroll 不得改变用户意图；只有用户输入
 * 才按最终落点决定是否跟随（落点在底部 ⇔ 跟随，无需区分上滚还是滚回）。
 */
export function resolveFollowingAfterScroll(input: {
  following: boolean
  metrics: ScrollMetrics
  source: ScrollEventSource
  epsilonPx?: number
}): boolean {
  if (input.source !== 'user') return input.following
  return isAtBottom(input.metrics, input.epsilonPx)
}

export type UserScrollIntent = 'none' | 'awayFromBottom' | 'towardBottom' | 'unknown'

/**
 * 内容变化 commit 贴底前，对账用户滚动意图。
 *
 * 跟随态由 scroll 事件驱动，但 scroll 事件在滚动发生后的下一渲染帧才派发：
 * 用户上滚（wheel）之后、事件派发之前，若恰好落进一个内容撑高的 commit
 * （流式 delta、ResizeObserver 测高修正、输入区尺寸变化），贴底动作会拿着
 * **过期的 following=true** 把 scrollTop 拽回底部，且回弹落点让随后的 scroll 事件
 * 把跟随判回 true——用户的上滚被整体吞掉（「resize/测高 commit 夺走滚动权」）。
 *
 * 对账规则（贴底动作之前执行，输入为 commit 时刻的实时指标）：
 * 1. 明确向上滚动 → 立即解除跟随，同帧布局 commit 也必须让位；
 * 2. 没有用户输入 → 原样保持 following，布局导致 scrollTop 回退不算上滚；
 * 3. 方向未知或向下的用户输入 → 落点在底则恢复跟随，明显回退则解除，其余保持。
 */
export function reconcileFollowingForContentAnchor(input: {
  following: boolean
  metrics: ScrollMetrics
  /** 组件最近一次「已账目」的 scrollTop——scroll 事件读取值，或程序化写入后的回读值；
   *  传 null 表示本次变化是本模块自身写入引起的，跳过未观察上滚检测。 */
  lastObservedScrollTop: number | null
  /** 当前 commit 前捕获到的用户滚动意图；省略时按旧的未知来源对账。 */
  userScrollIntent?: UserScrollIntent
  /** 记账以来视口是否变小（clientHeight 下降）：容器缩小会把 scrollTop 向下钳制，
   *  那不是用户上滚——直接把该轮变化排除出未观察上滚检测。 */
  viewportShrank?: boolean
  bottomEpsilonPx?: number
  scrollEpsilonPx?: number
}): boolean {
  const userScrollIntent = input.userScrollIntent ?? 'unknown'
  if (userScrollIntent === 'awayFromBottom') return false
  if (userScrollIntent === 'none') return input.following
  if (isAtBottom(input.metrics, input.bottomEpsilonPx ?? BOTTOM_ANCHOR_EPSILON_PX)) {
    return true
  }
  const unobservedUpscroll =
    !input.viewportShrank &&
    input.lastObservedScrollTop !== null &&
    input.metrics.scrollTop <
      input.lastObservedScrollTop - (input.scrollEpsilonPx ?? UNOBSERVED_SCROLL_EPSILON_PX)
  if (unobservedUpscroll) return false
  return input.following
}

/**
 * 内容收缩后的跟随态对账：折叠分组、删除消息等使内容变短，scrollTop 被浏览器
 * 向底部钳制。若钳制后落点已在底部，「用户离底阅读」的前提已消失 → 恢复跟随
 * （「回到底部」按钮随之消失）。仅适用于内容高度下降；增长路径由贴底分支处理，
 * 不能按落点对账——用户上滚后流式增长也会把落点留在原地（离底）以外的位置。
 */
export function resolveFollowingAfterContentShrink(input: {
  following: boolean
  metrics: ScrollMetrics
  /** 本次内容高度变化量（当前 - 上一次），负值 = 收缩。 */
  heightDelta: number
  bottomEpsilonPx?: number
}): boolean {
  if (input.following) return true
  if (input.heightDelta >= 0) return input.following
  return isAtBottom(input.metrics, input.bottomEpsilonPx ?? BOTTOM_ANCHOR_EPSILON_PX)
}

/** wheel 的 deltaY 与 scrollTop 同向：负值阅读更早内容，正值靠近底部。 */
export function wheelScrollIntent(deltaY: number): UserScrollIntent {
  if (deltaY < 0) return 'awayFromBottom'
  if (deltaY > 0) return 'towardBottom'
  return 'none'
}

/** touch 手指位移与 scrollTop 反向：手指下移表示阅读更早内容。 */
export function touchScrollIntent(previousClientY: number, nextClientY: number): UserScrollIntent {
  if (nextClientY > previousClientY) return 'awayFromBottom'
  if (nextClientY < previousClientY) return 'towardBottom'
  return 'none'
}

/** 键盘滚动意图；输入控件内的光标按键不属于滚动容器的滚动（写作区就在本容器内）。 */
export function keyboardScrollIntent(input: {
  key: string
  shiftKey: boolean
  editableTarget: boolean
}): UserScrollIntent {
  if (input.editableTarget) return 'none'
  if (input.key === 'ArrowUp' || input.key === 'PageUp' || input.key === 'Home') {
    return 'awayFromBottom'
  }
  if (input.key === 'ArrowDown' || input.key === 'PageDown' || input.key === 'End') {
    return 'towardBottom'
  }
  if (input.key === ' ') {
    return input.shiftKey ? 'awayFromBottom' : 'towardBottom'
  }
  return 'none'
}

/** 会话切换 / 首次绑定：重置为跟随（打开会话定位到最新消息）。 */
export function initialFollowing(): boolean {
  return true
}

/** 「回到底部」按钮可见性：仅在解除跟随且确实存在内容时展示。 */
export function shouldShowBackToBottom(following: boolean, rowCount: number): boolean {
  return !following && rowCount > 0
}

/** 顶部触发阈值：距顶小于该距离视为「到顶」，自动拉取更早一页。 */
export const LOAD_OLDER_TRIGGER_PX = 80

/** scroll 事件是否应触发 loadOlder（到顶 + 可拉 + 非在途）。 */
export function shouldTriggerLoadOlder(input: {
  scrollTop: number
  canLoadOlder: boolean
  loadingOlder: boolean
  triggerPx?: number
}): boolean {
  return (
    input.canLoadOlder &&
    !input.loadingOlder &&
    input.scrollTop <= (input.triggerPx ?? LOAD_OLDER_TRIGGER_PX)
  )
}

// ── DOM 接线区 ──

function isEditableScrollTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return (
    target.isContentEditable ||
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT'
  )
}

/**
 * 元素自身（而非其后代）是否是可滚动盒子。
 * 用于把嵌套滚动框（思考框 column-reverse、工具结果框、代码块）排除出容器级意图：
 * 在嵌套框里滚轮时，容器 scrollTop 不变，登记上滚会误解除聊天区的跟随。
 */
function isScrollableBox(element: Element): boolean {
  if (element.scrollHeight - element.clientHeight <= 1) return false
  const overflowY = getComputedStyle(element).overflowY
  return overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay'
}

/**
 * 单个嵌套滚动框是否会消费这次滚轮（纯函数，便于单测）。
 *
 * 该方向还能滚 → 消费；已到边界时，只有 overscroll-behavior-y 为 contain/none
 * 才会阻止链式传递（此时聊天区不会滚，也不应登记意图）；否则滚轮交给聊天区。
 */
export function nestedScrollerConsumesWheelInDirection(input: {
  deltaY: number
  scrollTop: number
  clientHeight: number
  scrollHeight: number
  overscrollBehaviorY?: string
}): boolean {
  const canScrollInDirection =
    input.deltaY < 0
      ? input.scrollTop > 0
      : input.scrollTop + input.clientHeight < input.scrollHeight - 1
  if (canScrollInDirection) return true
  return input.overscrollBehaviorY === 'contain' || input.overscrollBehaviorY === 'none'
}

/**
 * 滚轮是否会被嵌套滚动框消费。
 *
 * 只有「该方向还能继续滚」的嵌套框才算消费；已经到边界时浏览器的滚动链会交给聊天
 * 容器，必须让聊天区登记意图——否则聊天区实际上滚了却仍是 following=true，下一次
 * 流式 resize 会把视图拽回底部（上滚很吃力的根因之一）。
 */
export function nestedScrollerConsumesWheel(
  target: EventTarget | null,
  container: HTMLElement,
  deltaY: number,
): boolean {
  let node = target instanceof Element ? target : null
  while (node && node !== container) {
    if (isScrollableBox(node)) {
      if (
        nestedScrollerConsumesWheelInDirection({
          deltaY,
          scrollTop: node.scrollTop,
          clientHeight: node.clientHeight,
          scrollHeight: node.scrollHeight,
          overscrollBehaviorY: getComputedStyle(node).overscrollBehaviorY,
        })
      ) {
        return true
      }
    }
    node = node.parentElement
  }
  return false
}

export interface ScrollAnchorOptions {
  /** following 变化回调：父组件据此驱动「回到底部」按钮与自动贴底开关。 */
  onFollowingChange?: (following: boolean) => void
  /** 到顶回调：父组件据此拉取更早一页。 */
  onNearTop?: () => void
  /** 内容尺寸变化并完成对账后回调：父组件用于恢复会话滚动位置的重试。 */
  onContentResize?: (entry: ResizeObserverEntry) => void
  /** 真实用户滚动。复用本次读出的几何与方向，预取不再额外量布局。 */
  onUserScroll?: (metrics: ScrollMetrics, movingUp: boolean) => void
  /** 到顶阈值（px），默认 LOAD_OLDER_TRIGGER_PX。 */
  nearTopThreshold?: number
}

export function useScrollAnchor(options: ScrollAnchorOptions = {}) {
  const following = ref(initialFollowing())
  const scrollElementRef = ref<HTMLElement | null>(null)

  let userScrollIntent: { intent: UserScrollIntent; observedAt: number } = {
    intent: 'none',
    observedAt: 0,
  }
  let touchClientY: number | null = null
  let scrollbarPointerId: number | null = null
  let layoutScrollGuardUntil = 0
  let expectedLayoutTop: number | null = null

  /** 测高/前插时用户可能仍在滚动。只消费写入本身的回声，不屏蔽后续真实位移。 */
  function applyScrollTop(top: number): void {
    const element = scrollElementRef.value
    if (!element || !Number.isFinite(top)) return
    const before = element.scrollTop
    element.scrollTop = top
    lastObservedScrollTop = element.scrollTop
    if (before !== lastObservedScrollTop) {
      markLayoutScroll()
      expectedLayoutTop = lastObservedScrollTop
    }
  }
  /** 组件「已账目」的 scrollTop——scroll 事件读取值或本模块写入后的回读值。 */
  let lastObservedScrollTop = 0
  /** 上一次账目的视口高度：用于区分「容器变小 clamp」与「用户上滚」。 */
  let lastObservedViewportHeight = 0
  /** 上一次账目的内容宽度：仅用于判断本次高度变化是否由宽度重排引起。 */
  let lastContentWidth = 0
  /** 上一次账目的内容高度（scrollHeight）：识别收缩（折叠/删除 → 钳制贴底）。 */
  let lastContentHeight = 0

  function commitFollowing(next: boolean): void {
    if (following.value === next) return
    following.value = next
    options.onFollowingChange?.(next)
  }

  function markLayoutScroll(): void {
    expectedLayoutTop = null
    layoutScrollGuardUntil = Date.now() + LAYOUT_SCROLL_GUARD_MS
  }

  function getActiveUserScrollIntent(): UserScrollIntent {
    const interactionActive = touchClientY !== null || scrollbarPointerId !== null
    if (interactionActive) {
      return userScrollIntent.intent === 'none' ? 'unknown' : userScrollIntent.intent
    }
    return Date.now() - userScrollIntent.observedAt <= USER_SCROLL_INTENT_TTL_MS
      ? userScrollIntent.intent
      : 'none'
  }

  function clearUserScrollIntent(): void {
    userScrollIntent = { intent: 'none', observedAt: 0 }
    touchClientY = null
    scrollbarPointerId = null
  }

  function markUserScrollIntent(intent: UserScrollIntent): void {
    if (intent === 'none') return
    userScrollIntent = { intent, observedAt: Date.now() }
    const element = scrollElementRef.value
    // 明确上滚必须在 scroll 事件派发之前先拿走滚动权：否则同帧的内容增高 commit
    // 会拿着过期的 following=true 把人拽回底部，且回弹落点把随后的 scroll 事件
    // 判回「贴底」——用户的上滚被整体吞掉。
    if (intent === 'awayFromBottom' && element && element.scrollHeight > element.clientHeight) {
      commitFollowing(false)
    }
  }

  function getScrollMetrics(): ScrollMetrics | null {
    const element = scrollElementRef.value
    if (!element) return null
    return {
      scrollTop: element.scrollTop,
      viewportHeight: element.clientHeight,
      contentHeight: element.scrollHeight,
    }
  }
  /** 程序化写入 scrollTop 后回读入账（写入不经过 scroll 事件分类）。 */
  function recordScrollTop(top: number): void {
    lastObservedScrollTop = top
  }

  /** 立即贴底：写入后回读入账（浏览器会把赋值钳到最大可滚动距离）。 */
  function scrollToBottomImmediate(): void {
    const element = scrollElementRef.value
    if (!element) return
    const span = perfStart('scroll.bottom')
    try {
      markLayoutScroll()
      element.scrollTop = element.scrollHeight
      lastObservedScrollTop = element.scrollTop
    } finally {
      span?.end()
    }
  }

  /**
   * 平滑贴底。已贴底才跳过（幂等）——不能按「scrollHeight 是否变化」守卫：
   * 内容没增长时（用户向上滚一下再点回到底部）高度与上次相同，会让第二次点击空转。
   */
  function scrollToBottomSmooth(): void {
    const element = scrollElementRef.value
    if (!element) return
    if (isAtBottom({
      scrollTop: element.scrollTop,
      viewportHeight: element.clientHeight,
      contentHeight: element.scrollHeight,
    })) {
      return
    }
    // smooth 动画期间会持续派发 scroll 事件；用更长的保护窗，避免动画中途被当作
    // 用户滚动按落点把 following 判成 false（按钮闪烁 / 流式不再贴底）。
    layoutScrollGuardUntil = Date.now() + SMOOTH_SCROLL_GUARD_MS
    element.scrollTo({ top: element.scrollHeight, behavior: 'smooth' })
  }

  /**
   * 内容尺寸变化（ResizeObserver on 内容元素）。
   *
   * 跟随态在贴底前先对账当前意图（away 优先）；没有用户输入时一律贴底，宽度变化
   * 也不例外。拖拽分割条 / 缩放窗口会逐帧改宽度，
   * 文字重排使内容自然变高；贴底必须与这次变高同帧完成，否则用户会看到
   * 「滚动条脱离底部 → 停下 → 突然跳回」。
   *
   * 为什么每帧贴底是安全的：ResizeObserver 回调在布局之后、绘制之前投递，
   * 这里读 `scrollHeight` 不会插入强制布局（旧实现在此暂停贴底，是误以为会）；
   * 写 `scrollTop` 也不使布局失效。每帧成本只有一次 offset 读 + 一次写。
   *
   * 已解除跟随时宽度变化不参与收缩对账：宽度重排引起的高度变化不是「内容被折叠」，
   * 用户的阅读位置可能仍在原处，不能按钳制落点把 following 翻回 true。
   * 判定用条目自身的 contentRect，不在回调里读布局。
   */
  function handleContentResize(entry: ResizeObserverEntry): void {
    const width = entry.contentRect.width
    const reflowedByWidth = lastContentWidth > 0 && Math.abs(width - lastContentWidth) > 0.5
    lastContentWidth = width
    if (following.value) {
      // 贴底前先对账当前意图：明确的 awayFromBottom（含尚未派发 scroll 事件的同帧上滚）
      // 必须让位；没有用户输入时保持跟随并正常贴底。
      const metrics = getScrollMetrics()
      const next = metrics
        ? reconcileFollowingForContentAnchor({
            following: following.value,
            metrics,
            lastObservedScrollTop,
            userScrollIntent: getActiveUserScrollIntent(),
          })
        : following.value
      commitFollowing(next)
      if (next) scrollToBottomImmediate()
    } else if (!reflowedByWidth) {
      // 已解除跟随 + 内容收缩：折叠分组/删除消息使内容变短，浏览器把 scrollTop
      // 向底部钳制——几何上用户已被推到（或推近）底部，「离底阅读」的前提消失，
      // 按落点对账恢复跟随，「回到底部」按钮随之消失。增长不在此对账：
      // 用户上滚后流式增高落点仍离底，保持阅读位置（上面的贴底分支不适用）。
      const metrics = getScrollMetrics()
      if (metrics) {
        const heightDelta = metrics.contentHeight - lastContentHeight
        if (heightDelta < 0) {
          commitFollowing(resolveFollowingAfterContentShrink({ following: following.value, metrics, heightDelta }))
        }
      }
    }
    lastContentHeight = entry.target.scrollHeight
    options.onContentResize?.(entry)
  }

  /**
   * 布局替换后的显式补底（不依赖 ResizeObserver 的下一帧回调）。
   *
   * 为什么需要：贴底只在内容 ResizeObserver 回调里发生，而回调要在渲染帧里投递。
   * 帧被推迟/合并（长任务、窗口被遮挡、事件卡就地换状态后没有新内容再撑高一次）时，
   * 这次补底就不发生——用户停在离底几十像素处，而 following 仍是 true、
   * 「回到底部」胶囊不出现，等于没法点回去。宿主在压缩卡状态迁移后调本方法兜底。
   */
  function refreshBottomAnchor(): void {
    if (!following.value) return;
    scrollToBottomImmediate();
  }

  /**
   * 容器自身尺寸变化（视口变高/变矮）。
   *
   * 视口变矮：可滚动范围变大、scrollTop 不变 → 底部被推出视野，而内容高度没变、
   * 内容观察器不会回调；跟随态必须在这里补贴一次，否则表现为「聊天区被压小后掉贴底」。
   *
   * 视口变高：浏览器会把 scrollTop 钳回新的最大值（几何上仍在底部），但 following
   * 可能仍是 false → 「回到底部」按钮残留（docs §十一 的已知残留）。落点已在底部时
   * 恢复跟随：离底阅读的前提已经消失。
   */
  function handleViewportResize(): void {
    if (following.value) {
      scrollToBottomImmediate();
      return;
    }
    const metrics = getScrollMetrics();
    if (metrics && isAtBottom(metrics)) commitFollowing(true);
  }

  /** scroll 事件入口。分类规则见文件头注释：只有真实用户输入能改变 following。 */
  function handleScroll(): void {
    const element = scrollElementRef.value
    if (!element) return
    const metrics: ScrollMetrics = {
      scrollTop: element.scrollTop,
      viewportHeight: element.clientHeight,
      contentHeight: element.scrollHeight,
    }
    const intent = getActiveUserScrollIntent()
    // 无意图时：本模块/宿主的程序化写入有 250ms guard，归 layout；guard 外的滚动
    // （滚动条拖拽、文本选择自动滚动、嵌套框到边界后的链式滚动）没有输入事件可供
    // 登记，按 user 处理并按落点裁决——否则这类上滚永远无法解除 following。
    const inLayoutGuard = Date.now() <= layoutScrollGuardUntil
    const pendingLayoutWrite = inLayoutGuard && (expectedLayoutTop === null
      ? intent === 'none'
      : Math.abs(metrics.scrollTop - expectedLayoutTop) < 0.5)
    expectedLayoutTop = null
    const source: ScrollEventSource = pendingLayoutWrite ? 'layout' : 'user'
    // 容器变小会把 scrollTop 向下钳制：那不是用户上滚（旧实现的「容器变小导致的滚动
    // 不应该视为向上滚动」注释同意）。比较上一次账目的视口高度，事件到达时
    // clientHeight 已是缩小后的值。
    const viewportShrank = lastObservedViewportHeight > 0 && metrics.viewportHeight < lastObservedViewportHeight

    if (source === 'user') {
      commitFollowing(resolveFollowingAfterScroll({ following: following.value, metrics, source }))
      options.onUserScroll?.(metrics, metrics.scrollTop < lastObservedScrollTop)
    } else {
      // 本模块刚写入 scrollTop 后派发的那次事件：消费 guard，且账目基线置空
      layoutScrollGuardUntil = 0
      commitFollowing(
        reconcileFollowingForContentAnchor({
          following: following.value,
          metrics,
          lastObservedScrollTop: null,
          userScrollIntent: 'none',
          viewportShrank,
        }),
      )
    }
    lastObservedScrollTop = metrics.scrollTop
    lastObservedViewportHeight = metrics.viewportHeight

    // 到顶补页只在用户滚到位时触发：恢复位置、贴底 clamp、prepend 补偿这些
    // 程序化滚动不应冒充「用户拉取历史」。
    if (
      source === 'user' &&
      options.onNearTop &&
      shouldTriggerLoadOlder({
        scrollTop: metrics.scrollTop,
        canLoadOlder: true,
        loadingOlder: false,
        triggerPx: options.nearTopThreshold,
      })
    ) {
      // canLoadOlder / loadingOlder 由父组件在回调内判定（它持有分页游标与在途标记），
      // 这里的入口条件只负责「到顶」这一几何事实。
      options.onNearTop()
    }
  }

  function handleWheel(event: WheelEvent): void {
    const container = scrollElementRef.value
    if (!container || event.deltaY === 0) return
    if (nestedScrollerConsumesWheel(event.target, container, event.deltaY)) return
    markUserScrollIntent(wheelScrollIntent(event.deltaY))
  }

  function handleTouchStart(event: TouchEvent): void {
    touchClientY = event.touches[0]?.clientY ?? null
  }

  function handleTouchMove(event: TouchEvent): void {
    const nextClientY = event.touches[0]?.clientY
    const previousClientY = touchClientY
    if (nextClientY === undefined || previousClientY === null) return
    markUserScrollIntent(touchScrollIntent(previousClientY, nextClientY))
    touchClientY = nextClientY
  }

  function handleTouchEnd(): void {
    touchClientY = null
  }

  function handleKeyDown(event: KeyboardEvent): void {
    markUserScrollIntent(
      keyboardScrollIntent({
        key: event.key,
        shiftKey: event.shiftKey,
        editableTarget: isEditableScrollTarget(event.target),
      }),
    )
  }

  function handlePointerDown(event: PointerEvent): void {
    // 内容区点击（发送、展开卡片）不是滚动意图；只有命中滚动容器自身
    //（空白或滚动条）时才登记未知方向，随后由真实 scroll 落点裁决。
    if (event.target !== event.currentTarget) return
    scrollbarPointerId = event.pointerId
    markUserScrollIntent('unknown')
  }

  function handlePointerEnd(event: PointerEvent): void {
    if (scrollbarPointerId === event.pointerId) scrollbarPointerId = null
  }

  /** 挂载：capture 阶段监听，保证早于 scroll 事件拿到用户意图。 */
  function attach(element: HTMLElement): void {
    detach()
    scrollElementRef.value = element
    lastObservedScrollTop = element.scrollTop
    lastObservedViewportHeight = element.clientHeight
    lastContentWidth = 0
    lastContentHeight = 0
    const capture = { capture: true } as const
    // 这里只记录意图，不拦截原生滚动。即使虚拟行正在挂载，也无需让合成线程
    // 等待主线程完成嵌套滚动框检查，用户输入仍在捕获阶段记账。
    const passiveCapture = { capture: true, passive: true } as const
    element.addEventListener('wheel', handleWheel, passiveCapture)
    element.addEventListener('touchstart', handleTouchStart, passiveCapture)
    element.addEventListener('touchmove', handleTouchMove, passiveCapture)
    element.addEventListener('touchend', handleTouchEnd, capture)
    element.addEventListener('touchcancel', handleTouchEnd, capture)
    element.addEventListener('keydown', handleKeyDown, capture)
    element.addEventListener('pointerdown', handlePointerDown, capture)
    element.addEventListener('pointerup', handlePointerEnd, capture)
    element.addEventListener('pointercancel', handlePointerEnd, capture)
  }

  function detach(): void {
    const element = scrollElementRef.value
    if (element) {
      const capture = { capture: true } as const
      element.removeEventListener('wheel', handleWheel, capture)
      element.removeEventListener('touchstart', handleTouchStart, capture)
      element.removeEventListener('touchmove', handleTouchMove, capture)
      element.removeEventListener('touchend', handleTouchEnd, capture)
      element.removeEventListener('touchcancel', handleTouchEnd, capture)
      element.removeEventListener('keydown', handleKeyDown, capture)
      element.removeEventListener('pointerdown', handlePointerDown, capture)
      element.removeEventListener('pointerup', handlePointerEnd, capture)
      element.removeEventListener('pointercancel', handlePointerEnd, capture)
    }
    clearUserScrollIntent()
  }

  function setFollowing(next: boolean): void {
    commitFollowing(next)
  }

  /**
   * 登记用户滚动意图（组件级用户输入入口调用，如大纲跳转到历史消息）。
   * 这类入口由组件外部发起，没有 wheel/touch/key 事件经过滚动容器，
   * 必须显式表态，否则会被当成程序化滚动。
   */
  function markUserIntent(intent: UserScrollIntent): void {
    markUserScrollIntent(intent)
  }

  return {
    following: following as Ref<boolean>,
    attach,
    detach,
    handleScroll,
    handleContentResize,
    handleViewportResize,
    refreshBottomAnchor,
    markLayoutScroll,
    applyScrollTop,
    scrollToBottomImmediate,
    scrollToBottomSmooth,
    getScrollMetrics,
    recordScrollTop,
    setFollowing,
    clearUserScrollIntent,
    markUserIntent,
  }
}
