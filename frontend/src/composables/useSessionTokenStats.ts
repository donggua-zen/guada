import { ref, computed, type Ref } from 'vue'
import type { ContextWindowBudget } from '@/types/session'
import type { RequestMetrics } from '@/types/stream/request-metrics.types'

export interface TokenBreakdown {
  systemPrompt: number
  history: number
  tools: number
}

export interface TokenStatsData {
  usedTokens: number
  totalTokens: number
  remainingTokens: number
  percentage: number
  modelName: string
  messageCount: number
  breakdown?: TokenBreakdown
  /** 输入 + 输出共享总窗口（旧数据缺省） */
  totalContextWindow?: number
  /** 压缩决策扣掉的输出预留（0..21K；旧数据缺省） */
  outputReserveTokens?: number
  /** 最近一次 LLM 请求携带的媒体负载（旧锚点缺省） */
  request?: RequestMetrics
}

/** 上下文统计事件负载（turn_end / compression_end / compaction_summary 与持久化锚点同构） */
export interface ContextStatsInput {
  usedTokens: number
  /** 压缩有效窗口（总窗口 − 封顶输出预留，最多 21K） */
  effectiveContextWindow: number
  totalContextWindow?: number
  outputReserveTokens?: number
  messageCount?: number
  breakdown?: TokenBreakdown
  /** 本次请求携带的媒体负载（压缩等事件不含此字段） */
  request?: RequestMetrics
}

/**
 * 每会话一份的 Token 统计（按 sessionId 键控）
 *
 * 事件流投影为所有会话（含后台子代理）喂入锚点：若用共享单例，后台会话的
 * turn_end 会覆盖前台会话的环形指示器（主会话与子代理同屏并存时必然互染），
 * 因此按会话隔离；读取方经 useSessionTokenStats(sessionId) 取本会话切片。
 */
const tokenStatsBySession = ref(new Map<string, TokenStatsData>())

/** 缓存上限：超限按插入序淘汰最旧（单条数据极小，上限仅防长期运行膨胀） */
const MAX_CACHED_SESSIONS = 32

/** breakdown 形状防御校验（旧锚点事件无此字段） */
function pickBreakdown(b: unknown): TokenBreakdown | undefined {
  const d = b as TokenBreakdown | undefined
  if (!d || typeof d !== 'object') return undefined
  if (
    typeof d.systemPrompt !== 'number' ||
    typeof d.history !== 'number' ||
    typeof d.tools !== 'number'
  ) {
    return undefined
  }
  return d
}

/** request 形状防御校验（旧锚点事件无此字段；只接受有限非负数） */
function pickRequest(value: unknown): RequestMetrics | undefined {
  if (!value || typeof value !== 'object') return undefined
  const d = value as Record<string, unknown>
  const out: RequestMetrics = {}
  if (
    typeof d.mediaBytes === 'number' &&
    Number.isFinite(d.mediaBytes) &&
    d.mediaBytes >= 0
  ) {
    out.mediaBytes = d.mediaBytes
  }
  if (
    typeof d.mediaBudgetBytes === 'number' &&
    Number.isFinite(d.mediaBudgetBytes) &&
    d.mediaBudgetBytes > 0
  ) {
    out.mediaBudgetBytes = d.mediaBudgetBytes
  }
  if (
    typeof d.omittedImages === 'number' &&
    Number.isFinite(d.omittedImages) &&
    d.omittedImages >= 0
  ) {
    out.omittedImages = d.omittedImages
  }
  if (
    typeof d.retainedImages === 'number' &&
    Number.isFinite(d.retainedImages) &&
    d.retainedImages >= 0
  ) {
    out.retainedImages = d.retainedImages
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** 占用百分比：约束两位小数（浮点直除会产生 0.24789999999999998 之类的脏值）并封顶 100 */
function usedPercentage(usedTokens: number, effectiveContextWindow: number): number {
  return parseFloat(
    Math.min((usedTokens / effectiveContextWindow) * 100, 100).toFixed(2),
  )
}

/** 会话内共享合并：填充环形指示器字段；messageCount/breakdown 事件携带时才覆盖（旧锚点缺省保留旧值） */
function applyContextStats(sessionId: string, stats: ContextStatsInput) {
  const prev = tokenStatsBySession.value.get(sessionId)
  tokenStatsBySession.value.set(sessionId, {
    usedTokens: stats.usedTokens,
    totalTokens: stats.effectiveContextWindow,
    remainingTokens: Math.max(0, stats.effectiveContextWindow - stats.usedTokens),
    percentage: usedPercentage(stats.usedTokens, stats.effectiveContextWindow),
    modelName: prev?.modelName || '',
    messageCount: stats.messageCount ?? prev?.messageCount ?? 0,
    breakdown: stats.breakdown ?? prev?.breakdown,
    totalContextWindow:
      stats.totalContextWindow ?? prev?.totalContextWindow,
    outputReserveTokens:
      stats.outputReserveTokens ?? prev?.outputReserveTokens,
    request: stats.request ?? prev?.request,
  })
  if (tokenStatsBySession.value.size > MAX_CACHED_SESSIONS) {
    const oldest = tokenStatsBySession.value.keys().next().value
    if (oldest !== undefined && oldest !== sessionId) {
      tokenStatsBySession.value.delete(oldest)
    }
  }
}

/**
 * 从 SSE 流事件注入上下文统计（turn_end / compression_end / compaction_summary 携带）
 *
 * 后端在事件中携带上下文统计（usedTokens / effectiveContextWindow / messageCount /
 * breakdown），前端按事件所属会话写入切片，不发 REST。
 */
export function updateTokenStatsFromSSE(sessionId: string, stats: ContextStatsInput) {
  applyContextStats(sessionId, stats)
}

/**
 * 按新的窗口预算重算分母（占用不变）：调整 Token 上限 / 切换模型后即时反映到环形指示器，
 * 不等后端下一次统计事件。预算由后端按会话当前模型与上限结算，与下一回合实际窗口同口径。
 *
 * 没有切片时什么都不做：分子（当前占用）只有后端统计能给，单靠窗口建不出切片。
 */
export function rebaseTokenStatsWindow(sessionId: string, budget: ContextWindowBudget): void {
  const prev = tokenStatsBySession.value.get(sessionId)
  if (!prev) return
  const effective = budget.effectiveContextWindow
  // 非法/零窗口不算：极小窗口会被输出预留扣成 0（后端确实会给 0），除出来是 NaN
  if (!Number.isFinite(effective) || effective <= 0) return
  tokenStatsBySession.value.set(sessionId, {
    ...prev,
    totalTokens: effective,
    remainingTokens: Math.max(0, effective - prev.usedTokens),
    percentage: usedPercentage(prev.usedTokens, effective),
    totalContextWindow: budget.totalContextWindow,
    outputReserveTokens: budget.outputReserveTokens,
  })
}

/** 从扁平对象读取「占用 × 窗口」（窗口变化提示的 live 帧与持久化事件同形）；缺字段返回 null */
function readWindowNoticeStats(
  source: Record<string, unknown> | undefined,
): ContextStatsInput | null {
  if (
    !source ||
    typeof source.usedTokens !== 'number' ||
    typeof source.effectiveContextWindow !== 'number' ||
    source.effectiveContextWindow <= 0
  ) {
    return null
  }
  return {
    usedTokens: source.usedTokens,
    effectiveContextWindow: source.effectiveContextWindow,
    totalContextWindow:
      typeof source.totalContextWindow === 'number'
        ? source.totalContextWindow
        : undefined,
    outputReserveTokens:
      typeof source.outputReserveTokens === 'number'
        ? source.outputReserveTokens
        : undefined,
  }
}

/** 归一后的上下文锚点（live chunk 与领域事件两种载体） */
interface ContextStatsAnchor {
  turnId?: string
  stats: ContextStatsInput
}

/** 从一个事件读取上下文锚点；非法/缺字段返回 null（不做删除回合过滤） */
function readContextStatsAnchor(event: unknown): ContextStatsAnchor | null {
  const e = event as
    | {
        type?: unknown
        turnId?: unknown
        contextStats?: Record<string, unknown>
        data?: Record<string, unknown>
      }
    | null
    | undefined
  if (!e) return null

  const live = e.contextStats
  if (
    live &&
    typeof live.usedTokens === 'number' &&
    typeof live.effectiveContextWindow === 'number' &&
    live.effectiveContextWindow > 0
  ) {
    // live chunk 的回合归属在顶层
    return {
      turnId: typeof e.turnId === 'string' ? e.turnId : undefined,
      stats: {
        usedTokens: live.usedTokens,
        effectiveContextWindow: live.effectiveContextWindow,
        totalContextWindow:
          typeof live.totalContextWindow === 'number'
            ? live.totalContextWindow
            : undefined,
        outputReserveTokens:
          typeof live.outputReserveTokens === 'number'
            ? live.outputReserveTokens
            : undefined,
        messageCount:
          typeof live.messageCount === 'number' ? live.messageCount : undefined,
        breakdown: pickBreakdown(live.breakdown),
        request: pickRequest(live.request),
      },
    }
  }

  // 上下文窗口变化提示（live 帧 context_window_changed / 持久化 context/window_changed）：
  // 自带「当前占用 × 新窗口」，展示口径与统计事件等价——调小上限后若不认它，
  // 重开记忆弹窗重扫会把圆环盖回旧窗口的锚点
  if (e.type === 'context_window_changed') {
    const stats = readWindowNoticeStats(e as unknown as Record<string, unknown>)
    return stats ? { stats } : null
  }

  const domain = e.data
  if (e.type === 'context/window_changed') {
    const stats = readWindowNoticeStats(domain)
    return stats ? { stats } : null
  }

  if (
    domain &&
    // Token 收敛：占用快照锚点源收敛为 context/stats（主）+ compaction/end（压缩后）。
    // turn/finish 不再携带 token 字段（旧日志带也刻意不读——避免为废弃字段保留双读路径）。
    (e.type === 'context/stats' || e.type === 'compaction/end') &&
    typeof domain.usedTokens === 'number' &&
    typeof domain.effectiveContextWindow === 'number' &&
    domain.effectiveContextWindow > 0
  ) {
    // 领域事件的回合归属在 data.turnId
    return {
      turnId: typeof domain.turnId === 'string' ? domain.turnId : undefined,
      stats: {
        usedTokens: domain.usedTokens,
        effectiveContextWindow: domain.effectiveContextWindow,
        totalContextWindow:
          typeof domain.totalContextWindow === 'number'
            ? domain.totalContextWindow
            : undefined,
        outputReserveTokens:
          typeof domain.outputReserveTokens === 'number'
            ? domain.outputReserveTokens
            : undefined,
        messageCount:
          typeof domain.messageCount === 'number' ? domain.messageCount : undefined,
        breakdown: pickBreakdown(domain.breakdown),
        request: pickRequest(domain.request),
      },
    }
  }

  return null
}

/**
 * 从会话事件日志逆向扫描最后一个「上下文占用锚点」并填充该会话的环形指示器切片。
 *
 * 兼容两种形状（eventLog 是领域事件与 live chunk 的混合数组）：
 * - live chunk（turn_end / context_stats / compaction_summary / compression_end）：`e.contextStats`
 * - 领域事件（**仅 context/stats / compaction/end**）：`e.data.usedTokens + e.data.effectiveContextWindow`
 *   （Token 收敛：turn/finish 不再携带 token 字段，也不再作为锚点源）
 * - 上下文窗口变化提示（live `context_window_changed` / 领域 `context/window_changed`）：
 *   占用与窗口在顶层 / `e.data`，是「当前占用 × 新窗口」的最新快照，同样参与逆扫
 *
 * 后端在「占用稳定点」（每次小轮次请求、每次压缩后）把权威 usedTokens/
 * effectiveContextWindow（含 messageCount/breakdown）落进 context/stats →
 * 打开/切换会话时直接取最后一个锚点；导入路径由 importTurns 末尾统一补一条。
 *
 * request（最近一次请求的媒体负载）只有 context/stats / turn_end 才有；若最新锚点是
 * compaction/end，继续向前找最近一条带 request 的锚点，避免刷新后丢失。
 *
 * 被 turn/delete 删除的回合（重答/删除）不参与恢复：否则会显示旧回合的占用。
 * @returns 是否找到锚点（false → 显示空状态）
 */
export function applyContextStatsFromEvents(
  sessionId: string | null | undefined,
  events: unknown[],
): boolean {
  if (!sessionId || !Array.isArray(events)) return false

  // 先收集被删除的回合（事件页/内存事件数组里都有 turn/delete）
  const deletedTurnIds = new Set<string>()
  for (const event of events) {
    const e = event as
      | { type?: unknown; data?: { turnId?: unknown } }
      | null
      | undefined
    if (e?.type === 'turn/delete' && typeof e.data?.turnId === 'string') {
      deletedTurnIds.add(e.data.turnId)
    }
  }

  // 个人助理「新对话」边界：占用统计只看最后一个边界之后的事件。
  // 边界前的 context/stats 属于上一段上下文，模型已经看不到，不能继续展示。
  let scanStart = 0
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as { type?: unknown } | null | undefined
    if (e?.type === 'assistant/segment') {
      scanStart = i + 1
      break
    }
  }

  let anchorIndex = -1
  let anchor: ContextStatsAnchor | null = null
  for (let i = events.length - 1; i >= scanStart; i--) {
    const candidate = readContextStatsAnchor(events[i])
    if (!candidate) continue
    if (candidate.turnId && deletedTurnIds.has(candidate.turnId)) continue
    anchorIndex = i
    anchor = candidate
    break
  }
  if (!anchor) {
    // 新段还没有产生上下文统计：清掉上一段的显示（不是保留旧值）
    if (scanStart > 0) clearTokenStats(sessionId)
    return false
  }

  let request = anchor.stats.request
  for (let i = anchorIndex; !request && i >= scanStart; i--) {
    const candidate = readContextStatsAnchor(events[i])
    if (!candidate) continue
    if (candidate.turnId && deletedTurnIds.has(candidate.turnId)) continue
    request = candidate.stats.request
  }

  applyContextStats(sessionId, { ...anchor.stats, request })
  return true
}

/** 清空统计切片（测试/会话数据清理用；不传则清全部） */
export function clearTokenStats(sessionId?: string) {
  if (sessionId) tokenStatsBySession.value.delete(sessionId)
  else tokenStatsBySession.value.clear()
}

/**
 * 会话级 Token 统计切片（环形指示器与记忆弹窗同源）
 *
 * 数据完全来自事件流投影：实时由 streamProjector 按会话喂入，打开/切换会话由
 * 调用方逆向扫描事件日志锚点填充（见 applyContextStatsFromEvents）。
 */
export function useSessionTokenStats(sessionId: Ref<string | null | undefined>) {
  const tokenStats = computed<TokenStatsData | null>(() => {
    const id = sessionId.value
    return id ? tokenStatsBySession.value.get(id) ?? null : null
  })

  return {
    tokenStats,
  }
}
