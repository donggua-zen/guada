import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

const { updateGroupSettingsMock } = vi.hoisted(() => ({
  updateGroupSettingsMock: vi.fn(),
}))

vi.mock('@/services/ApiService', () => ({
  apiService: {
    updateGroupSettings: updateGroupSettingsMock,
  },
}))

import { useSidebarNavStore } from './sidebarNav'

const storage = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, value),
  removeItem: (key: string) => void storage.delete(key),
  clear: () => storage.clear(),
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('useSidebarNavStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    storage.clear()
    updateGroupSettingsMock.mockReset()
  })

  it('应用服务端偏好时做清洗', () => {
    const store = useSidebarNavStore()

    expect(store.applyServerPrefs({ order: ['plugins', 'plugins', 3], hidden: ['agents'] })).toBe(true)
    expect(store.prefs).toEqual({ order: ['plugins'], hidden: ['agents'] })
  })

  it('过期的启动响应不覆盖用户刚保存的配置', async () => {
    const request = deferred<Record<string, unknown>>()
    updateGroupSettingsMock.mockReturnValueOnce(request.promise)
    const store = useSidebarNavStore()
    const bootRevision = store.revision

    const save = store.savePrefs({ order: ['plugins', 'agents'], hidden: ['agents'] })
    expect(store.applyServerPrefs({ order: ['agents', 'plugins'], hidden: [] }, bootRevision)).toBe(false)
    expect(store.prefs).toEqual({ order: ['plugins', 'agents'], hidden: ['agents'] })

    request.resolve({})
    await save
    expect(store.revision).toBeGreaterThan(bootRevision)
  })

  it('保存时乐观更新并写 appearance.sidebarNav', async () => {
    updateGroupSettingsMock.mockResolvedValue({})
    const store = useSidebarNavStore()
    const next = { order: ['scheduler', 'plugins'], hidden: ['scheduler'] }

    await store.savePrefs(next)

    expect(store.prefs).toEqual(next)
    expect(updateGroupSettingsMock).toHaveBeenCalledWith('appearance', { sidebarNav: next })
  })

  it('保存失败回滚到保存前的配置并抛出错误', async () => {
    updateGroupSettingsMock.mockRejectedValueOnce(new Error('network'))
    const store = useSidebarNavStore()
    store.applyServerPrefs({ order: ['agents', 'plugins'], hidden: [] })
    const before = store.prefs

    await expect(
      store.savePrefs({ order: ['plugins', 'agents'], hidden: ['agents'] }),
    ).rejects.toThrow('network')

    expect(store.prefs).toEqual(before)
  })
})
