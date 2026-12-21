import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

const {
  fetchMock,
  fetchGroupMock,
  trackMock,
  lightMock,
  darkMock,
  applyLanguageMock,
  petPushMock,
} = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  fetchGroupMock: vi.fn(),
  trackMock: vi.fn(),
  lightMock: vi.fn(),
  darkMock: vi.fn(),
  applyLanguageMock: vi.fn(),
  petPushMock: vi.fn(),
}))

// 只桩掉后端调用：ApiService 真实模块加载期会读 localStorage，node 测试环境没有它。
vi.mock('@/services/ApiService', () => ({
  apiService: {
    fetchSettingsGroups: fetchMock,
    fetchGroupSettings: fetchGroupMock,
  },
}))

// useTheme 顶层有浏览器侧副作用；这里只需要它暴露的两个 setter
vi.mock('@/composables/useTheme', () => ({
  useTheme: () => ({ setLightThemePreset: lightMock, setDarkThemePreset: darkMock }),
}))

// useLanguage 会拖进 locales（i18n + localStorage），只保留启动批要调的入口
vi.mock('@/composables/useLanguage', () => ({
  applyLanguageFromAppearance: applyLanguageMock,
}))

// browserViewport 会拖进 browserWebview store 与 workspacePreview 的浏览器侧依赖
vi.mock('@/utils/browserViewport', () => ({
  trackBrowserSettingsLoad: trackMock,
}))

// session store 依赖面很大，layout 只读 activeSessionId
vi.mock('@/stores/session', () => ({
  useSessionStore: () => ({ activeSessionId: null }),
}))

import { useLayoutStore } from './layout'
import { useSidebarNavStore } from './sidebarNav'

// 持久化走 localStorage；node 测试环境没有可用的实现，这里提供最小内存实现。
const storage = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, value),
  removeItem: (key: string) => void storage.delete(key),
  clear: () => storage.clear(),
})

// store 初始化即写 documentElement（对话列宽 CSS 变量），并把桌宠设置推给 Electron
vi.stubGlobal('document', {
  documentElement: {
    classList: { add: vi.fn(), remove: vi.fn() },
    style: { setProperty: vi.fn(), removeProperty: vi.fn() },
  },
})
vi.stubGlobal('window', { electronAPI: { updatePetSettings: petPushMock } })

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

/**
 * 启动设置读取（loadBootSettings）
 *
 * browser / appearance / pet / lab 四个分组以前各发一次请求，现在同批下发：
 * 请求次数、各分组是否各自应用、失败后能否重试，任何一条退化都会让启动期
 * 多出请求或让壁纸/桌宠/语言读到旧值，所以逐条钉住。
 */
describe('useLayoutStore.loadBootSettings', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    storage.clear()
    fetchMock.mockReset()
    fetchGroupMock.mockReset()
    trackMock.mockReset()
    lightMock.mockReset()
    darkMock.mockReset()
    applyLanguageMock.mockReset()
    petPushMock.mockReset()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('四个分组同批读取：只请求一次，各分组各自应用', async () => {
    fetchMock.mockResolvedValue({
      browser: { viewportWidth: 1600, viewportHeight: 900 },
      appearance: { sidebarOpacity: 60, language: 'en-US', lightThemePreset: 'ocean' },
      pet: { enabled: true, opacity: 80 },
      lab: { assistantEnabled: true },
    })
    const store = useLayoutStore()

    const [first, second] = await Promise.all([store.loadBootSettings(), store.loadBootSettings()])

    expect(first).toBe(true)
    expect(second).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toEqual(['browser', 'appearance', 'pet', 'lab'])

    // browser 分组挂到同一次请求上，不再单发
    expect(trackMock).toHaveBeenCalledTimes(1)
    await expect(trackMock.mock.calls[0][0]).resolves.toEqual({
      viewportWidth: 1600,
      viewportHeight: 900,
    })

    // appearance
    expect(store.appearanceSettings).toEqual({
      sidebarOpacity: 60,
      language: 'en-US',
      lightThemePreset: 'ocean',
    })
    expect(store.sidebarOpacity).toBe(60)
    expect(applyLanguageMock).toHaveBeenCalledWith('en-US')
    expect(lightMock).toHaveBeenCalledWith('ocean')

    // pet
    expect(store.petEnabled).toBe(true)
    expect(store.petOpacity).toBe(80)
    expect(petPushMock).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: true, opacity: 80 }),
    )

    // lab
    expect(store.labAssistantEnabled).toBe(true)
  })

  it('lab 分组没写过时开关保持关闭', async () => {
    fetchMock.mockResolvedValue({ appearance: {}, pet: {} })
    const store = useLayoutStore()

    await store.loadBootSettings()

    expect(store.labAssistantEnabled).toBe(false)
  })

  it('启动批里的 appearance.sidebarNav 应用到侧边栏偏好 store', async () => {
    fetchMock.mockResolvedValue({
      appearance: {
        sidebarNav: { order: ['plugins', 'agents'], hidden: ['agents'] },
      },
      pet: {},
      lab: {},
    })
    const store = useLayoutStore()

    await store.loadBootSettings()

    expect(useSidebarNavStore().prefs).toEqual({
      order: ['plugins', 'agents'],
      hidden: ['agents'],
    })
  })

  it('启动批之后加载外观配置不再单发请求', async () => {
    fetchMock.mockResolvedValue({ appearance: { contentOpacity: 50 }, pet: {}, lab: {} })
    const store = useLayoutStore()
    await store.loadBootSettings()

    await store.loadAppearanceSettings()

    expect(fetchGroupMock).not.toHaveBeenCalled()
    expect(store.contentOpacity).toBe(50)
  })

  it('启动批失败：外观回退到单组读取，下次调用重试启动批', async () => {
    fetchMock.mockRejectedValueOnce(new Error('backend down'))
    fetchGroupMock.mockResolvedValueOnce({ sidebarOpacity: 70 })
    const store = useLayoutStore()

    expect(await store.loadBootSettings()).toBe(false)
    await store.loadAppearanceSettings()
    expect(fetchGroupMock).toHaveBeenCalledWith('appearance')
    expect(store.sidebarOpacity).toBe(70)

    fetchMock.mockResolvedValueOnce({ pet: { enabled: true }, lab: { assistantEnabled: true } })
    expect(await store.loadBootSettings()).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(store.labAssistantEnabled).toBe(true)

    // 读取失败时桌宠设置仍推给主进程（用的是本地缓存）
    expect(petPushMock).toHaveBeenCalled()
  })

  it('pet 组还没写过时，从同一批的 appearance 取旧键迁移', async () => {
    fetchMock.mockResolvedValue({
      appearance: { floatWidgetEnabled: true, floatWidgetOpacity: 70 },
      pet: {},
    })
    const store = useLayoutStore()

    await store.loadBootSettings()

    expect(store.petEnabled).toBe(true)
    expect(store.petOpacity).toBe(70)
    expect(fetchGroupMock).not.toHaveBeenCalled()
  })

  it('启动批晚于本地保存到达：不拿旧值覆盖开关', async () => {
    const batch = deferred<Record<string, unknown>>()
    fetchMock.mockReturnValueOnce(batch.promise)
    const store = useLayoutStore()
    const pending = store.loadBootSettings()

    store.setLabAssistantEnabled(true)
    batch.resolve({ appearance: {}, pet: {}, lab: { assistantEnabled: false } })
    await pending

    expect(store.labAssistantEnabled).toBe(true)
  })
})
