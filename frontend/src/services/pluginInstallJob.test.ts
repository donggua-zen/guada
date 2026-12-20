import { describe, expect, it, vi } from 'vitest'
import { pollInstallJob, type InstallJobState } from './pluginInstallJob'

const doneState = (success: boolean): InstallJobState => ({
  log: ['[git] 克隆完成'],
  done: true,
  result: { success },
})
const runningState: InstallJobState = { log: ['Cloning into …'], done: false }

describe('pollInstallJob（安装日志轮询）', () => {
  it('任务结束即返回 done，并回调最后一份日志', async () => {
    const onLog = vi.fn()
    const outcome = await pollInstallJob('job-1', {
      fetchLog: async () => doneState(true),
      onLog,
    })
    expect(outcome).toEqual({ kind: 'done', success: true })
    expect(onLog).toHaveBeenCalledWith('[git] 克隆完成')
  })

  it('后端报失败 → done success=false（不误判为成功）', async () => {
    const outcome = await pollInstallJob('job-2', {
      fetchLog: async () => doneState(false),
    })
    expect(outcome).toEqual({ kind: 'done', success: false })
  })

  it('网络抖动：中断几次后恢复，仍能拿到结论', async () => {
    let calls = 0
    const outcome = await pollInstallJob('job-3', {
      fetchLog: async () => {
        calls += 1
        if (calls <= 2) throw new Error('请求失败')
        return doneState(true)
      },
      sleep: async () => undefined,
    })
    expect(outcome).toEqual({ kind: 'done', success: true })
    expect(calls).toBe(3)
  })

  it('持续失联：按上限判定 lost，交给调用方去核对真实结果', async () => {
    let calls = 0
    const outcome = await pollInstallJob('job-4', {
      fetchLog: async () => {
        calls += 1
        throw new Error('请求失败')
      },
      sleep: async () => undefined,
      maxErrors: 3,
    })
    expect(outcome).toEqual({ kind: 'lost' })
    expect(calls).toBe(3)
  })

  it('取消后立刻停止，不再拉日志', async () => {
    const fetchLog = vi.fn(async () => runningState)
    let cancelled = false
    const outcome = await pollInstallJob('job-5', {
      fetchLog,
      isCancelled: () => cancelled,
      sleep: async () => {
        cancelled = true // 第一轮 sleep 时用户点了取消
      },
    })
    expect(outcome).toEqual({ kind: 'cancelled' })
    expect(fetchLog).toHaveBeenCalledTimes(1)
  })

  it('轮询抖动/恢复通过 onStatus 通知 UI，并回调完整状态', async () => {
    const statuses: unknown[] = []
    const states: InstallJobState[] = []
    let calls = 0
    const outcome = await pollInstallJob('job-status', {
      fetchLog: async () => {
        calls += 1
        if (calls === 1) throw new Error('网络抖动')
        return {
          log: ['[git] 完成'],
          events: [{ level: 'success', text: '[git] 完成' }],
          progress: { stage: 'success', code: 'success' },
          done: true,
          result: { success: true },
        }
      },
      onStatus: (s) => statuses.push(s),
      onState: (state) => states.push(state),
      sleep: async () => undefined,
    })
    expect(outcome).toEqual({ kind: 'done', success: true })
    expect(statuses[0]).toMatchObject({ kind: 'retrying', attempt: 1, maxErrors: 8 })
    expect(statuses[1]).toEqual({ kind: 'polling' })
    expect(states[0].progress?.code).toBe('success')
  })

  it('运行中会持续刷新日志直到结束', async () => {
    const snapshots = [runningState, runningState, doneState(true)]
    let index = 0
    const onLog = vi.fn()
    await pollInstallJob('job-6', {
      fetchLog: async () => snapshots[index++] ?? doneState(true),
      onLog,
      sleep: async () => undefined,
    })
    expect(onLog).toHaveBeenCalledTimes(3)
  })
})

describe('pollInstallJob：后端重启导致的 404', () => {
  it('任务已不存在 → 立即判定 lost（不必反复重试）', async () => {
    const { ApiError } = await import('@/utils/errors')
    let calls = 0
    const outcome = await pollInstallJob('job-gone', {
      fetchLog: async () => {
        calls += 1
        throw new ApiError('安装任务不存在或已过期', 404)
      },
      sleep: async () => undefined,
      maxErrors: 8,
    })
    expect(outcome).toEqual({ kind: 'lost' })
    expect(calls).toBe(1)
  })
})
