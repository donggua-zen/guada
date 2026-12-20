import { describe, expect, it } from 'vitest'
import {
  deriveInstallFailureMessage,
  normalizeInstallEvents,
} from './usePluginInstallJob'
import type { InstallJobState } from '@/services/pluginInstallJob'

describe('usePluginInstallJob 纯函数', () => {
  it('优先使用后端结构化 events；旧后端回退到 log 并按前缀分级', () => {
    const state: InstallJobState = {
      log: ['[git] 克隆', '[warn] 切换下载源', '❌ 安装失败: 无法连接'],
      done: true,
    }
    expect(normalizeInstallEvents(state)).toEqual([
      { level: 'info', text: '[git] 克隆', detail: undefined },
      { level: 'warn', text: '[warn] 切换下载源', detail: undefined },
      { level: 'error', text: '❌ 安装失败: 无法连接', detail: undefined },
    ])

    const structured: InstallJobState = {
      log: ['ignored'],
      events: [{ level: 'warn', text: '[warn] 某个源失败', detail: 'fatal: ...' }],
      done: false,
    }
    expect(normalizeInstallEvents(structured)).toEqual([
      { level: 'warn', text: '[warn] 某个源失败', detail: 'fatal: ...' },
    ])
  })

  it('失败原因优先取 result.error，其次取最后一条 error 事件并去掉前缀', () => {
    expect(
      deriveInstallFailureMessage(
        { log: [], done: true, result: { success: false, error: '网络不可用' } },
        [{ level: 'error', text: '❌ 安装失败: 旧文案' }],
      ),
    ).toBe('网络不可用')

    expect(
      deriveInstallFailureMessage(
        { log: [], done: true, result: { success: false } },
        [
          { level: 'info', text: '[git] 准备' },
          { level: 'error', text: '❌ 安装失败: 所有下载源均失败' },
        ],
      ),
    ).toBe('所有下载源均失败')
  })
})
