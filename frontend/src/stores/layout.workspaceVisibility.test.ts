import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { nextTick, reactive } from 'vue'

/**
 * 工作区（右侧面板）开合的生命周期契约：**会话级 + 内存态，刷新即失**。
 *
 * 动机：工作区标签快照本身是内存态（usePreviewTabCache，刷新即失），只记住「打开」
 * 会得到一个开着却没有任何标签的空面板。两者共用同一生命周期——同一页面生命周期内
 * 按会话记得住，刷新后一律回到关闭。
 *
 * 判定方式：`useStorage` 包一层记录被持久化的键名。这比「操作完去查 localStorage」
 * 更贴近契约，也不受 node 环境下 useStorage 静默退化成纯内存 ref 的影响——
 * 一旦有人把可见性重新接回 useStorage，键名就会出现在记录里。
 */
const persistedKeys = vi.hoisted(() => [] as string[])

vi.mock('@vueuse/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@vueuse/core')>()
  return {
    ...actual,
    useStorage: ((key: unknown, defaults: unknown, storage?: unknown, options?: unknown) => {
      persistedKeys.push(String(key))
      return actual.useStorage(
        key as string,
        defaults as never,
        storage as never,
        options as never,
      )
    }) as typeof actual.useStorage,
  }
})

// 只桩掉后端调用：ApiService 真实模块加载期会读 localStorage，且本用例不碰网络
vi.mock('@/services/ApiService', () => ({
  apiService: {
    fetchSettingsGroups: vi.fn(),
    fetchGroupSettings: vi.fn(),
    updateGroupSettings: vi.fn(),
  },
}))

// useTheme 顶层有浏览器侧副作用；这里只需要它暴露的两个 setter
vi.mock('@/composables/useTheme', () => ({
  useTheme: () => ({ setLightThemePreset: vi.fn(), setDarkThemePreset: vi.fn() }),
}))

// useLanguage 会拖进 locales（i18n + localStorage），只保留启动批要调的入口
vi.mock('@/composables/useLanguage', () => ({
  applyLanguageFromAppearance: vi.fn(),
}))

// browserViewport 会拖进 browserWebview store 与 workspacePreview 的浏览器侧依赖
vi.mock('@/utils/browserViewport', () => ({
  trackBrowserSettingsLoad: vi.fn(),
}))

// 会话 store 依赖面很大；layout 只读 activeSessionId，且必须可写才能驱动会话 watch
const sessionHolder = vi.hoisted(() => ({ store: null as unknown }))
vi.mock('@/stores/session', () => ({
  useSessionStore: () => sessionHolder.store,
}))

import { useLayoutStore } from './layout'

/** node 测试环境没有 localStorage：提供最小内存实现（与 layout.test.ts 同款） */
const storage = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, value),
  removeItem: (key: string) => void storage.delete(key),
  clear: () => storage.clear(),
})

// store 求值即写 documentElement（对话列宽 CSS 变量）
vi.stubGlobal('document', {
  documentElement: {
    classList: { add: vi.fn(), remove: vi.fn(), contains: () => false },
    style: { setProperty: vi.fn(), removeProperty: vi.fn() },
  },
})
vi.stubGlobal('window', { electronAPI: { updatePetSettings: vi.fn() } })

const session = () => sessionHolder.store as { activeSessionId: string | null }

describe('工作区侧栏可见性：会话级内存态（刷新即失）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    storage.clear()
    persistedKeys.length = 0
    sessionHolder.store = reactive({ activeSessionId: null as string | null })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('有活动会话但从未打开过：默认关闭', () => {
    session().activeSessionId = 's1'
    const store = useLayoutStore()

    expect(store.workspaceVisible).toBe(false)
  })

  it('可见性不建立持久化绑定（对照组：同批布局键仍走 useStorage）', () => {
    session().activeSessionId = 's1'
    const store = useLayoutStore()

    store.setWorkspaceVisible(true)

    expect(store.workspaceVisible).toBe(true)
    // 对照组：同一次 store 求值里这些键确实是 useStorage 绑定的，
    // 说明断言不是「包装压根没生效」的假通过
    expect(persistedKeys).toContain('sidebarWidth')
    expect(persistedKeys).toContain('workspaceSplitSize')
    expect(persistedKeys).not.toContain('workspaceVisibleBySession')
  })

  it('同一页面生命周期内按会话记忆：s1 打开 → s2 关闭 → 回 s1 仍打开', async () => {
    session().activeSessionId = 's1'
    const store = useLayoutStore()
    store.setWorkspaceVisible(true)
    expect(store.workspaceVisible).toBe(true)

    session().activeSessionId = 's2'
    await nextTick()
    expect(store.workspaceVisible).toBe(false)

    session().activeSessionId = 's1'
    await nextTick()
    expect(store.workspaceVisible).toBe(true)
  })

  it('模拟刷新（新建 store 实例）：同一会话回到关闭', () => {
    session().activeSessionId = 's1'
    const before = useLayoutStore()
    before.setWorkspaceVisible(true)
    expect(before.workspaceVisible).toBe(true)

    // 刷新 = 全新的 pinia + 全新的 store 实例，localStorage 保持原样
    setActivePinia(createPinia())
    const after = useLayoutStore()

    expect(after.workspaceVisible).toBe(false)
  })

  it('旧版遗留键在 store 初始化时被清理，且不会把旧值复活成「打开」', () => {
    storage.set('workspaceVisibleBySession', JSON.stringify({ s1: true }))
    session().activeSessionId = 's1'

    const store = useLayoutStore()

    expect(storage.has('workspaceVisibleBySession')).toBe(false)
    expect(store.workspaceVisible).toBe(false)
  })
})
