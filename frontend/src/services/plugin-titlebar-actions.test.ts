import { describe, expect, it, vi } from 'vitest'

async function loadModule() {
  vi.resetModules()
  return await import('./plugin-titlebar-actions')
}

describe('plugin-titlebar-actions', () => {
  it('注册后可触发，注销后不再触发', async () => {
    const { registerPluginTitlebarAction, triggerPluginTitlebarAction, hasPluginTitlebarAction } =
      await loadModule()
    const handler = vi.fn()
    const dispose = registerPluginTitlebarAction('bilibili', handler)

    expect(hasPluginTitlebarAction('bilibili')).toBe(true)
    expect(triggerPluginTitlebarAction('bilibili')).toBe(true)
    expect(handler).toHaveBeenCalledTimes(1)

    dispose()
    expect(hasPluginTitlebarAction('bilibili')).toBe(false)
    expect(triggerPluginTitlebarAction('bilibili')).toBe(false)
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('注册前点击会暂存，注册后补发一次', async () => {
    const { registerPluginTitlebarAction, triggerPluginTitlebarAction } = await loadModule()

    expect(triggerPluginTitlebarAction('netease-music')).toBe(false)
    const handler = vi.fn()
    registerPluginTitlebarAction('netease-music', handler)

    expect(handler).toHaveBeenCalledTimes(1)
    expect(triggerPluginTitlebarAction('netease-music')).toBe(true)
    expect(handler).toHaveBeenCalledTimes(2)
  })

  it('同一插件支持多个处理器，单个注销不影响其他处理器', async () => {
    const { registerPluginTitlebarAction, triggerPluginTitlebarAction } = await loadModule()
    const first = vi.fn()
    const second = vi.fn()
    const disposeFirst = registerPluginTitlebarAction('plugin-a', first)
    registerPluginTitlebarAction('plugin-a', second)

    triggerPluginTitlebarAction('plugin-a')
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledTimes(1)

    disposeFirst()
    triggerPluginTitlebarAction('plugin-a')
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledTimes(2)
  })

  it('空 pluginId 不注册也不触发', async () => {
    const { registerPluginTitlebarAction, triggerPluginTitlebarAction, hasPluginTitlebarAction } =
      await loadModule()
    const handler = vi.fn()
    const dispose = registerPluginTitlebarAction('  ', handler)

    expect(hasPluginTitlebarAction('  ')).toBe(false)
    expect(triggerPluginTitlebarAction('  ')).toBe(false)
    expect(handler).not.toHaveBeenCalled()

    dispose()
    expect(triggerPluginTitlebarAction('  ')).toBe(false)
  })
})
