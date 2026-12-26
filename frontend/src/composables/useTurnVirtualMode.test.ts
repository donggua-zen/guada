import { afterEach, describe, expect, it, vi } from 'vitest'

const key = 'gd:turn-virtual'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe('聊天虚拟列表偏好', () => {
  it.each([null, '0', 'true'])('存储值为 %s 时默认关闭', async (value) => {
    vi.stubGlobal('localStorage', { getItem: () => value })
    const { turnVirtualEnabled } = await import('./useTurnVirtualMode')
    expect(turnVirtualEnabled.value).toBe(false)
  })

  it('各面板共享开关，切换立即写入 1/0，重新加载时恢复偏好', async () => {
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, value: string) => store.set(k, value),
    })
    const { toggleTurnVirtualMode } = await import('./useTurnVirtualMode')
    const { turnVirtualEnabled } = await import('./useTurnVirtualMode')
    toggleTurnVirtualMode()
    expect(turnVirtualEnabled.value).toBe(true)
    expect(store.get(key)).toBe('1')

    vi.resetModules()
    const reloaded = await import('./useTurnVirtualMode')
    expect(reloaded.turnVirtualEnabled.value).toBe(true)
    reloaded.toggleTurnVirtualMode()
    expect(reloaded.turnVirtualEnabled.value).toBe(false)
    expect(store.get(key)).toBe('0')
  })

  it('存储读写均被拒绝时仍能切换', async () => {
    const blocked = () => { throw new Error('blocked') }
    vi.stubGlobal('localStorage', { getItem: blocked, setItem: blocked })
    const { turnVirtualEnabled, toggleTurnVirtualMode } = await import('./useTurnVirtualMode')
    expect(turnVirtualEnabled.value).toBe(false)
    toggleTurnVirtualMode()
    expect(turnVirtualEnabled.value).toBe(true)
    toggleTurnVirtualMode()
    expect(turnVirtualEnabled.value).toBe(false)
  })
})
