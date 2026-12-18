import { beforeEach, describe, expect, it, vi } from 'vitest'

// 组件测试环境是 node：给 composable 一个最小 localStorage 替身
const store = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
  setItem: (key: string, value: string) => {
    store.set(key, value)
  },
  removeItem: (key: string) => {
    store.delete(key)
  },
})

/** 每次重新求值模块：composable 在模块加载时读一次偏好 */
async function loadModule() {
  vi.resetModules()
  return await import('./usePluginMirrorPref')
}

describe('usePluginMirrorPref（安装镜像偏好，全局记忆）', () => {
  beforeEach(() => store.clear())

  it('没存过 → 缺省开启', async () => {
    const m = await loadModule()
    expect(m.readPluginMirrorPref()).toBe(true)
    expect(m.usePluginMirrorPref().useMirror.value).toBe(true)
  })

  it('关闭后落盘为 0，重新加载仍是关闭（全局记住）', async () => {
    const first = await loadModule()
    first.usePluginMirrorPref().setUseMirror(false)
    expect(store.get(first.PLUGIN_MIRROR_STORAGE_KEY)).toBe('0')

    const second = await loadModule()
    expect(second.readPluginMirrorPref()).toBe(false)
    expect(second.usePluginMirrorPref().useMirror.value).toBe(false)
  })

  it('重新打开后落盘为 1', async () => {
    const m = await loadModule()
    m.usePluginMirrorPref().setUseMirror(false)
    m.usePluginMirrorPref().setUseMirror(true)
    expect(store.get(m.PLUGIN_MIRROR_STORAGE_KEY)).toBe('1')
    expect((await loadModule()).readPluginMirrorPref()).toBe(true)
  })

  it('localStorage 抛错时不影响使用（隐私模式兜底）', async () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('blocked')
      },
    })
    const m = await loadModule()
    expect(m.readPluginMirrorPref()).toBe(true)
    expect(() => m.writePluginMirrorPref(false)).not.toThrow()
    // 恢复替身，避免影响后续用例
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
      setItem: (key: string, value: string) => {
        store.set(key, value)
      },
      removeItem: (key: string) => {
        store.delete(key)
      },
    })
  })
})
