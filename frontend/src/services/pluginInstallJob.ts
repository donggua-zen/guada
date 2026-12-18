/**
 * 安装任务日志轮询（LocalTools 手动安装 与 PluginMarket 市场安装 共用）。
 *
 * 为什么单独抽出来：后端是「后台任务 + 前端轮询」模型，**轮询会断而任务不会死**。
 * 之前轮询里一次网络抖动（后端 dev 模式自动 respawn、代理抽风）就会让前端直接
 * 报「❌ 请求失败」，而插件其实已经装好了——把成功报成失败最误导人。
 *
 * 这里的策略：
 *  - 正常：每 intervalMs 拉一次，`done` 即返回
 *  - 抖动：连续失败按指数退避重试（最多 maxErrors 次，合计 ~15s）
 *  - 彻底失联：返回 `lost`，由调用方去查本地插件列表确认真实结果，而不是断言失败
 */

import { getApiErrorStatus } from '@/utils/errorMessage'

export interface InstallJobState {
  log: string[]
  done: boolean
  result?: { success: boolean; id?: string; interrupted?: boolean }
}

export type PollOutcome =
  /** 后端报告任务结束（含失败，看 success；interrupted = 后端中途重启导致失联） */
  | { kind: 'done'; success: boolean; interrupted?: boolean }
  /** 调用方主动取消 */
  | { kind: 'cancelled' }
  /** 连接彻底断了，任务可能还在后台跑：结论未知，需外部核对 */
  | { kind: 'lost' }

export interface PollInstallJobOptions {
  /** 每秒多拉一次 */
  intervalMs?: number
  /** 连续失败多少次后判定失联 */
  maxErrors?: number
  /** 单步退避上限 */
  maxBackoffMs?: number
  /** 每次拿到新日志回调（供终端区渲染） */
  onLog?: (text: string) => void
  /** 调用方取消标志 */
  isCancelled?: () => boolean
  /** 注入点：默认走 ApiService，测试时替换 */
  fetchLog: (jobId: string) => Promise<InstallJobState>
  /** 注入点：测试时替换 */
  sleep?: (ms: number) => Promise<void>
}

const sleepDefault = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export async function pollInstallJob(
  jobId: string,
  options: PollInstallJobOptions,
): Promise<PollOutcome> {
  const {
    intervalMs = 500,
    maxErrors = 8,
    maxBackoffMs = 3000,
    onLog,
    isCancelled,
    fetchLog,
    sleep = sleepDefault,
  } = options;

  let consecutiveErrors = 0

  for (;;) {
    if (isCancelled?.()) return { kind: 'cancelled' }

    try {
      const state = await fetchLog(jobId)
      consecutiveErrors = 0
      onLog?.(state.log.join('\n'))
      if (state.done) {
        return {
          kind: 'done',
          success: state.result?.success === true,
          interrupted: state.result?.interrupted === true,
        }
      }
    } catch (error) {
      if (isCancelled?.()) return { kind: 'cancelled' }
      // 任务在后端已不存在（常见于后端重启）：再重试也回不来，直接交给调用方核对
      if (getApiErrorStatus(error) === 404) return { kind: 'lost' }
      consecutiveErrors += 1
      if (consecutiveErrors >= maxErrors) return { kind: 'lost' }
      // 指数退避：500 → 1000 → 2000 → 3000(max)，给后端重启留出恢复时间
      const backoff = Math.min(intervalMs * 2 ** (consecutiveErrors - 1), maxBackoffMs)
      await sleep(backoff)
      continue
    }

    await sleep(intervalMs)
  }
}
