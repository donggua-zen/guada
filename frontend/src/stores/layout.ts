// stores/layout.ts
import { defineStore } from 'pinia'
import { useStorage, useWindowSize } from '@vueuse/core'
import { watch, ref, computed } from 'vue'
import { apiService } from '@/services/ApiService'
import { NEW_SESSION_ID, SIDEBAR_AUTO_COLLAPSE_WIDTH } from '@/constants'
import { isWindowsTitlebar } from '@/composables/useWindowsTitlebar'
import { useTheme } from '@/composables/useTheme'
import { applyLanguageFromAppearance } from '@/composables/useLanguage'
import {
  FLOATING_CHAT_DEFAULT_H,
  FLOATING_CHAT_DEFAULT_W,
  panelFits,
  resolveTopReserve,
} from '@/composables/useFloatingChatPanel'
import type { AppearanceGroupSettings, BootSettingsGroups } from '@/types/service'
import { useSessionStore } from '@/stores/session'
import { useSidebarNavStore } from '@/stores/sidebarNav'
import { themeOwnsBackground } from '@/services/theme-runtime'
import {
  clearWallpaperTintCss,
  computeWallpaperTint,
  resolveCssColor,
  sampleImageAverage,
  setWallpaperTintCss,
  type Rgb,
} from '@/utils/wallpaperTint'

/** 启动期同批读取的设置分组（GET /settings?groups=...），见 useLayoutStore 的 loadBootSettings */
const BOOT_SETTINGS_GROUPS = ['browser', 'appearance', 'pet', 'lab']

/**
 * 全局布局状态 Store
 * 管理侧边栏、工作目录等跨页面共享的布局状态
 */

/**
 * 工作区显示完全由激活标签驱动（tabStore.activeTabKey），不再有独立的面板模式。
 */
export const useLayoutStore = defineStore('layout', () => {
  // 侧边栏可见性（持久化到 localStorage）：存的是**用户偏好**。
  // 小窗自动收起绝不改写它——否则在小窗里收起一次，之后在大窗启动也会跟着少一次展开。
  const sidebarVisible = useStorage('sidebarVisible', true)

  // 小窗自动收起（运行时状态，不持久化）：窗口过窄时临时收起侧栏
  const sidebarAutoCollapsed = ref(false)

  /** 侧栏最终是否显示 = 用户偏好 && 未被小窗自动收起。渲染方一律读这个，不要读 sidebarVisible */
  const sidebarEffectiveVisible = computed(() => sidebarVisible.value && !sidebarAutoCollapsed.value)

  // 窗口宽度跨过阈值时切换；immediate 保证在小窗里启动也直接是收起态
  const { width: windowWidth, height: windowHeight } = useWindowSize()
  const isNarrowWindow = computed(() => windowWidth.value > 0 && windowWidth.value < SIDEBAR_AUTO_COLLAPSE_WIDTH)
  watch(isNarrowWindow, (narrow) => {
    sidebarAutoCollapsed.value = narrow
  }, { immediate: true })

  // 侧边栏宽度（持久化；SidebarLayout 拖拽把手调整，emit 前已按其钳制范围取整）
  const sidebarWidth = useStorage('sidebarWidth', 285)

  // 工作目录可见性（会话级，内存态，按 sessionId 记录各会话自己的开关）
  //
  // 刻意不持久化：工作区标签快照本身是内存态（usePreviewTabCache，刷新即失），
  // 只记住「打开」会得到一个开着却没有任何标签的空面板（落在起始页）。
  // 两者共用同一生命周期——同一页面生命周期内切走再切回仍记得，刷新后一律回到关闭。
  const workspaceVisibleBySession = ref<Record<string, boolean>>({})

  // 当前归属会话（运行时，跟随 sessionStore.activeSessionId，不持久化）
  const workspaceVisibleSessionId = ref<string | null>(null)

  // 清理旧版开关键：
  // - workspaceVisible：全局单键（已改为会话级存储）
  // - workspaceVisibleBySession：会话级持久化键（已改为内存态，见上）。useStorage 初始化时
  //   写过默认值，老用户键里可能还留着 {sid:true}，不清掉就是永久脏数据
  try {
    localStorage.removeItem('workspaceVisible')
    localStorage.removeItem('workspaceVisibleBySession')
  } catch {
    /* localStorage 不可用时忽略 */
  }

  // 对外统一访问器：读写「当前会话」的可见性；无会话或未记录时默认关闭。
  // 既有调用方（ChatPage / 快捷键 / 预览入口等）经此读写即自动获得会话级行为
  const workspaceVisible = computed<boolean>({
    get: () => {
      const sid = workspaceVisibleSessionId.value
      if (!sid) return false
      return workspaceVisibleBySession.value[sid] ?? false
    },
    set: (visible) => {
      const sid = workspaceVisibleSessionId.value
      if (sid) workspaceVisibleBySession.value[sid] = visible
    },
  })

  // 会话切换时自动绑定归属会话（NEW_SESSION_ID / null → 无会话，面板关闭）
  const sessionStore = useSessionStore()
  watch(
    () => sessionStore.activeSessionId,
    (id) => {
      workspaceVisibleSessionId.value = id && id !== NEW_SESSION_ID ? id : null
    },
    { immediate: true },
  )

  // 工作目录分割比例（持久化，默认 pane1=75%, pane2=25%）
  // 目录树 / 预览 / Git 三种模式统一使用该宽度
  const workspaceSplitSize = useStorage('workspaceSplitSize', 75)

  // 目录树显隐已改为「每个文件标签独立记忆」（tab.treeVisible，随标签缓存持久化），
  // 清理早期全局开关的遗留存储键
  try {
    localStorage.removeItem('workspaceTreeVisible')
  } catch {
    /* localStorage 不可用时忽略 */
  }

  // 工作目录全屏模式（非持久化，会话级运行时状态）：全屏 = pane1 收起（对话搬入悬浮面板）、
  // 工作目录占满窗口
  const workspaceFullscreen = ref(false)

  // ── 全屏时的悬浮对话面板 ──
  // 用户隐藏（运行时）：入口有两个且等价——工作区工具栏的悬浮对话图标、面板头部的 ✕。
  // 与「视口太小自动隐藏」严格分离：旧实现共用一个标志，窗口缩小触发自动隐藏会把用户的
  // 隐藏意图一起抹掉，放大后又自作主张弹回来
  const floatingChatUserHidden = ref(false)
  // 右下角相对坐标 (0~1)：面板**右下角**在视口中的比例位置，窗口缩放按比例跟随
  const floatingChatPosition = useStorage('floatingChatPosition', { rx: 1, ry: 1 })
  // 面板尺寸（持久化；四边/四角把手调整，头部双击复位）
  const floatingChatSize = useStorage('floatingChatSize', {
    w: FLOATING_CHAT_DEFAULT_W,
    h: FLOATING_CHAT_DEFAULT_H,
  })

  const isElectronEnv = typeof window !== 'undefined' && !!window.electronAPI
  const isMacEnv = isElectronEnv && window.electronAPI?.platform === 'darwin'

  /**
   * 视口是否放得下面板下限——放不下就整块自动隐藏，避免浮窗占满屏幕。
   *
   * 放在 store 而不是面板里：工作区工具栏的开关图标要读它来判断自己该显示"开"还是"关"，
   * 两处必须是同一份真相，否则会出现「图标显示已开、面板其实没渲染」的死状态。
   */
  const floatingChatAutoHidden = computed(() => {
    const w = windowWidth.value
    const h = windowHeight.value
    // 尺寸未知（非浏览器环境）时不判定为放不下，别把开关钉死在"关"
    if (w <= 0 || h <= 0) return false
    return !panelFits({ w, h }, resolveTopReserve({ isElectron: isElectronEnv, isMac: isMacEnv, isWindows: isWindowsTitlebar }))
  })

  /** 悬浮面板此刻是否应当可见（页面级条件——是否在会话页、会话是否有效——由面板自己再收敛） */
  const floatingChatVisible = computed(
    () => workspaceFullscreen.value && !floatingChatUserHidden.value && !floatingChatAutoHidden.value,
  )

  /** 切换悬浮面板显示/隐藏（工具栏图标与面板 ✕ 共用） */
  const toggleFloatingChat = (): void => {
    floatingChatUserHidden.value = !floatingChatUserHidden.value
  }

  // 壁纸与透明度设置（持久化到 localStorage）
  const wallpaperUrl = useStorage<string | null>('wallpaperUrl', null)
  const sidebarOpacity = useStorage<number>('sidebarOpacity', 100)
  const contentOpacity = useStorage<number>('contentOpacity', 100)

  // 壁纸平均色缓存（用于侧栏自动配色）；加载新壁纸或失败时重置
  let wallpaperAverage: Rgb | null = null
  let loadedWallpaperUrl: string | null = null
  let wallpaperLoadSeq = 0

  const hasRootClass = (root: HTMLElement, name: string): boolean => {
    const classList = root?.classList as unknown as
      | { contains?: (token: string) => boolean }
      | undefined
    return typeof classList?.contains === 'function'
      ? classList.contains(name)
      : false
  }

  /**
   * 根据壁纸平均色 + 主题遮罩 + 侧栏透明度，自动调整侧栏文字/底色。
   * 无壁纸、壁纸加载失败或富主题接管背景时自动退回主题默认值。
   */
  const applyWallpaperTint = (): void => {
    const root = document.documentElement
    const visible =
      !!wallpaperUrl.value &&
      hasRootClass(root, 'wallpaper-loaded') &&
      !themeOwnsBackground.value
    if (!wallpaperAverage || !visible) {
      clearWallpaperTintCss(root)
      return
    }
    const isDark = hasRootClass(root, 'dark')
    const fallback: Rgb = isDark
      ? { r: 43, g: 43, b: 43 }
      : { r: 246, g: 246, b: 246 }
    const sidebarSurface = resolveCssColor('--gd-color-sidebar-bg', fallback)
    const result = computeWallpaperTint({
      average: wallpaperAverage,
      sidebarSurface,
      sidebarOpacity: (sidebarOpacity.value ?? 100) / 100,
      isDarkTheme: isDark,
    })
    setWallpaperTintCss(root, result)
  }

  const refreshWallpaperTint = (): void => {
    applyWallpaperTint()
  }

  // 桌面宠物设置（独立设置项，后端 `pet` 分组为单一真相；这里做启动期缓存）
  const petEnabled = useStorage<boolean>('petEnabled', false)
  const petOpacity = useStorage<number>('petOpacity', 95)
  const petAvatarId = useStorage<string>('petAvatarId', 'silver-haired')
  /**
   * 每个形象的显示比例（0.6–2）。
   * 按形象记而不是全局：不同素材的「视觉大小」天然差很多
   * （柒只占画布中间一条，Codex 图集里的宠物常常撑满格子），
   * 调一次就一直记得，切回来还是那个大小。
   */
  const petScales = useStorage<Record<string, number>>('petScales', {})
  /**
   * 播放倍速（0.25–4，1 = Codex 官方节奏）。
   * 全局而不是按形象：这是「看着累不累」的个人偏好，不随素材变。
   */
  const petAnimationSpeed = useStorage<number>('petAnimationSpeed', 1)

  // 实验室开关（后端 `lab` 分组为单一真相；这里是启动期缓存，首帧不闪）。
  // 个人助理是实验功能：关闭时侧边栏入口、/assistant 路由与能力包插件行都不显示
  const labAssistantEnabled = useStorage<boolean>('labAssistantEnabled', false)

  /** 当前形象的显示比例（缺省 1） */
  const petScale = computed<number>(() => {
    const value = petScales.value[petAvatarId.value]
    return typeof value === 'number' && Number.isFinite(value) ? value : 1
  })

  // 对话列宽模式（全局用户偏好）：narrow=744px / wide=1138px。
  // 仅抬高 max-width 上限，窗口不够宽时列自然收缩（ChatPanel/.chat-column、
  // PlanPanel/.plan-detail-doc、markdown 预览 iframe 的 .markdown-text 均走同一 var()）。
  // 窄模式写空字符串清除内联值，回落 :root 定义（style.css --gd-chat-column-width），
  // 与未启用本功能时零差异。
  const chatColumnMode = useStorage<'narrow' | 'wide'>('gd-chat-column-mode', 'narrow')
  watch(chatColumnMode, (mode) => {
    document.documentElement.style.setProperty(
      '--gd-chat-column-width',
      mode === 'wide' ? '1138px' : '',
    )
  }, { immediate: true })

  // 防止重复加载壁纸的标志
  let isLoadingWallpaper = false

  /**
   * 切换侧边栏显示/隐藏
   *
   * 以「实际是否显示」为准：小窗自动收起时按一次应当展开——若翻的是用户偏好，
   * 第一下只会把偏好改成 false，界面上看起来毫无反应，得点两次才展开。
   */
  const toggleSidebar = (): void => {
    const next = !sidebarEffectiveVisible.value
    sidebarAutoCollapsed.value = false
    sidebarVisible.value = next
  }

  /**
   * 设置侧边栏显隐状态
   * （用户显式操作：折叠按钮 / 小窗遮罩 / Ctrl+B，优先于「小窗自动收起」）
   */
  const setSidebarVisible = (visible: boolean): void => {
    sidebarAutoCollapsed.value = false
    sidebarVisible.value = visible
  }

  /**
   * 设置侧边栏宽度（像素；由 SidebarLayout 拖拽把手调用，值已钳制取整）
   */
  const setSidebarWidth = (width: number): void => {
    sidebarWidth.value = width
  }

  /**
   * 切换工作目录显示/隐藏
   */
  const toggleWorkspace = (): void => {
    workspaceVisible.value = !workspaceVisible.value
  }

  const setWorkspaceVisible = (visible: boolean): void => {
    workspaceVisible.value = visible
  }

  /**
   * 设置工作目录分割比例
   */
  const setWorkspaceSplitSize = (size: number): void => {
    workspaceSplitSize.value = size
  }

  /**
   * 切换工作目录全屏模式
   *
   * 进入全屏时清掉「主动隐藏」（否则进去就是空的，用户会以为按钮坏了）；
   * 收起态/位置/尺寸沿用上次，退出再进即恢复原样。
   */
  const toggleWorkspaceFullscreen = (): void => {
    workspaceFullscreen.value = !workspaceFullscreen.value
    if (workspaceFullscreen.value) {
      floatingChatUserHidden.value = false
    }
  }

  /** 设置悬浮面板位置（相对坐标；拖拽松手时写入，非逐帧） */
  const setFloatingChatPosition = (position: { rx: number; ry: number }): void => {
    floatingChatPosition.value = position
  }

  /** 设置悬浮面板尺寸（像素；缩放松手时写入） */
  const setFloatingChatSize = (size: { w: number; h: number }): void => {
    floatingChatSize.value = size
  }

  /** 复位悬浮面板布局（位置回右下角、尺寸回默认；头部双击入口） */
  const resetFloatingChatLayout = (): void => {
    floatingChatPosition.value = { rx: 1, ry: 1 }
    floatingChatSize.value = { w: FLOATING_CHAT_DEFAULT_W, h: FLOATING_CHAT_DEFAULT_H }
  }

  /**
   * 设置壁纸 URL
   */
  const setWallpaperUrl = (url: string | null): void => {
    wallpaperUrl.value = url
  }

  /**
   * 设置侧边栏透明度
   */
  const setSidebarOpacity = (opacity: number): void => {
    sidebarOpacity.value = opacity
  }

  /**
   * 设置内容区透明度
   */
  const setContentOpacity = (opacity: number): void => {
    contentOpacity.value = opacity
  }

  /**
   * 设置桌宠显隐
   */
  const setPetEnabled = (enabled: boolean): void => {
    petEnabled.value = enabled
  }

  /**
   * 设置桌宠透明度
   */
  const setPetOpacity = (opacity: number): void => {
    petOpacity.value = opacity
  }

  /**
   * 设置桌宠形象
   */
  const setPetAvatarId = (avatarId: string): void => {
    petAvatarId.value = avatarId
  }

  /** 设置当前形象的显示比例（0.6–2），按形象记忆 */
  const setPetScale = (scale: number): void => {
    const safe = Math.min(2, Math.max(0.6, Number.isFinite(scale) ? scale : 1))
    petScales.value = { ...petScales.value, [petAvatarId.value]: safe }
  }

  /** 取某个形象记忆的比例（设置页切形象时回显用） */
  const getPetScaleOf = (avatarId: string): number => {
    const value = petScales.value[avatarId]
    return typeof value === 'number' && Number.isFinite(value) ? value : 1
  }

  /** 把当前桌宠设置推给 Electron 主进程（浏览器环境下空转） */
  const applyPetSettings = (): void => {
    window.electronAPI?.updatePetSettings?.({
      enabled: petEnabled.value,
      opacity: petOpacity.value,
      avatarId: petAvatarId.value,
      scale: petScale.value,
      animationSpeed: petAnimationSpeed.value,
    })
  }

  /** 设置播放倍速（0.25–4），立刻生效 */
  const setPetAnimationSpeed = (speed: number): void => {
    const safe = Math.min(4, Math.max(0.25, Number.isFinite(speed) ? speed : 1))
    petAnimationSpeed.value = safe
  }

  /**
   * 应用一次 pet 分组响应（独立分组 `pet`）
   *
   * 兼容迁移：老版本把开关/透明度存在 appearance 组（floatWidget*），
   * 新分组为空时从同一批的 appearance 里取（legacyAppearance），避免升级后桌宠莫名消失。
   * 旧键不在 AppearanceGroupSettings 类型里，所以按 Record 透传。
   */
  const applyPetGroup = (
    saved: Record<string, unknown> | null | undefined,
    legacyAppearance?: Readonly<Record<string, unknown>> | null,
  ): void => {
    if (typeof saved?.enabled === 'boolean') petEnabled.value = saved.enabled
    if (typeof saved?.opacity === 'number') petOpacity.value = saved.opacity
    if (typeof saved?.animationSpeed === 'number' && Number.isFinite(saved.animationSpeed)) {
      petAnimationSpeed.value = Math.min(4, Math.max(0.25, saved.animationSpeed))
    }
    if (typeof saved?.avatarId === 'string' && saved.avatarId) {
      petAvatarId.value = saved.avatarId
    }
    // 每形象的大小记忆：只接受合法数字，坏值忽略（保持本地的）
    if (saved?.scales && typeof saved.scales === 'object') {
      const clean: Record<string, number> = {}
      for (const [id, value] of Object.entries(saved.scales as Record<string, unknown>)) {
        if (typeof value === 'number' && Number.isFinite(value)) {
          clean[id] = Math.min(2, Math.max(0.6, value))
        }
      }
      petScales.value = clean
    }

    // 迁移：新分组还没写过任何值 → 读老键
    if (saved?.enabled === undefined && saved?.opacity === undefined) {
      if (typeof legacyAppearance?.floatWidgetEnabled === 'boolean') {
        petEnabled.value = legacyAppearance.floatWidgetEnabled
      }
      if (typeof legacyAppearance?.floatWidgetOpacity === 'number') {
        petOpacity.value = legacyAppearance.floatWidgetOpacity
      }
    }
  }

  /**
   * 将存储的壁纸路径解析为完整 URL
   * 根据当前 apiService.baseURL 动态拼接，适配 Electron 随机端口
   */
  const resolveWallpaperUrl = (storedUrl: string | null): string | null => {
    if (!storedUrl) return null
    if (storedUrl.startsWith('http://') || storedUrl.startsWith('https://')) {
      return storedUrl
    }
    const baseUrl = apiService.baseURL.replace(/\/api\/v1$/, '')
    return `${baseUrl}${storedUrl.startsWith('/') ? '' : '/'}${storedUrl}`
  }

  /**
   * 应用壁纸设置到 CSS 变量
   * 无壁纸时不应用透明度
   */
  const applyWallpaperSettings = (): void => {
    const root = document.documentElement

    // 设置壁纸
    if (wallpaperUrl.value) {
      // 解析为完整 URL 用于加载（适配动态端口）
      const fullUrl = resolveWallpaperUrl(wallpaperUrl.value)
      // 透明度可能只是数值变化：先同步变量；URL 未变且已加载时无需重新预加载/取色
      root.style.setProperty('--sidebar-opacity', String(sidebarOpacity.value / 100))
      root.style.setProperty('--content-opacity', String(contentOpacity.value / 100))
      if (
        loadedWallpaperUrl === fullUrl &&
        hasRootClass(root, 'wallpaper-loaded')
      ) {
        applyWallpaperTint()
        return
      }

      // 如果正在加载中，避免重复触发
      if (isLoadingWallpaper) {
        return
      }

      // 先移除 loaded 类，隐藏壁纸
      root.classList.remove('wallpaper-loaded')
      isLoadingWallpaper = true
      const loadSeq = ++wallpaperLoadSeq

      // 预加载壁纸图片
      const img = new Image()
      img.onload = () => {
        if (loadSeq !== wallpaperLoadSeq) return
        // 图片加载完成后，添加 loaded 类显示壁纸
        console.log('[壁纸加载] 完成，添加 wallpaper-loaded 类')
        root.classList.add('wallpaper-loaded')
        isLoadingWallpaper = false
        loadedWallpaperUrl = fullUrl
        wallpaperAverage = sampleImageAverage(img)
        applyWallpaperTint()
      }
      img.onerror = () => {
        if (loadSeq !== wallpaperLoadSeq) return
        // 加载失败也显示，避免一直隐藏
        console.log('[壁纸加载] 失败，添加 wallpaper-loaded 类')
        root.classList.add('wallpaper-loaded')
        isLoadingWallpaper = false
        loadedWallpaperUrl = null
        wallpaperAverage = null
        clearWallpaperTintCss(root)
      }
      img.src = fullUrl || ''
      console.log('[壁纸加载] 开始加载:', fullUrl)

      root.style.setProperty('--wallpaper-image', `url(${fullUrl})`)
      // 若平均色已缓存（仅透明度变化时），立即刷新侧栏配色
      applyWallpaperTint()
    } else {
      // 无壁纸时清除所有效果
      wallpaperLoadSeq += 1
      wallpaperAverage = null
      loadedWallpaperUrl = null
      isLoadingWallpaper = false
      root.classList.remove('wallpaper-loaded')
      root.style.removeProperty('--wallpaper-image')
      root.style.removeProperty('--sidebar-opacity')
      root.style.removeProperty('--content-opacity')
      clearWallpaperTintCss(root)
    }
  }

  /**
   * 最近一次成功拉取的 appearance 分组。
   * 设置页表单直接复用这份 payload，不再自己发第二次请求（同一启动内只有一次读取）。
   */
  const appearanceSettings = ref<AppearanceGroupSettings | null>(null)

  /** 在途请求：启动批失败后的单组重试，并发调用复用同一个 Promise */
  let appearancePending: Promise<void> | null = null

  /** 应用一次 appearance 分组响应（启动批与单组读取共用） */
  const applyAppearanceSettings = (
    response: AppearanceGroupSettings,
    sidebarNavRevision?: number,
  ): void => {
    appearanceSettings.value = response

    useSidebarNavStore().applyServerPrefs(response.sidebarNav, sidebarNavRevision)

    if (response.wallpaperUrl !== undefined) {
      wallpaperUrl.value = response.wallpaperUrl || null
    }
    if (response.sidebarOpacity !== undefined) {
      sidebarOpacity.value = response.sidebarOpacity
    }
    if (response.contentOpacity !== undefined) {
      contentOpacity.value = response.contentOpacity
    }

    // 语言与外观同组下发：只在这里消费（App.vue 不再单独拉一次 appearance）
    applyLanguageFromAppearance(response.language)

    // 同步主题预设（后端优先，覆盖本地 localStorage）
    const { setLightThemePreset, setDarkThemePreset } = useTheme()
    if (response.lightThemePreset) {
      setLightThemePreset(response.lightThemePreset)
    }
    if (response.darkThemePreset) {
      setDarkThemePreset(response.darkThemePreset)
    }

    applyWallpaperSettings()
  }

  // ── 启动设置：四个分组同批下发，只请求一次 ──
  // browser（默认渲染视口/链接打开方式）、appearance、pet、lab 启动时都要读，
  // 逐组请求是 3~4 次；GET /settings?groups=... 一次带回，各分组的应用逻辑不变。

  /** 在途请求：启动加载与设置页兜底重试复用同一个 Promise */
  let bootPending: Promise<boolean> | null = null

  /** 本地保存计数：启动批响应早于用户保存到达时，不拿旧值覆盖开关 */
  let labSaveSeq = 0

  /**
   * 启动期一次读取 browser / appearance / pet / lab（幂等：同一启动内只真正请求一次）。
   * 失败不留缓存：下次调用（如打开实验室设置页）重新尝试。
   */
  const loadBootSettings = (): Promise<boolean> => {
    if (!bootPending) {
      bootPending = fetchBootSettings().then((ok) => {
        if (!ok) bootPending = null
        return ok
      })
    }
    return bootPending
  }

  const fetchBootSettings = async (): Promise<boolean> => {
    const labSeq = labSaveSeq
    const sidebarNavRevision = useSidebarNavStore().revision
    try {
      const response = apiService.fetchSettingsGroups<BootSettingsGroups>(BOOT_SETTINGS_GROUPS)
      // browser 分组的缓存与单飞状态在 utils/browserViewport：把这次请求挂上去，
      // 设置页随后的 loadBrowserSettings() 复用同一份结果。动态导入避免循环依赖
      // （browserViewport → workspacePreview → 本 store）
      const { trackBrowserSettingsLoad } = await import('@/utils/browserViewport')
      trackBrowserSettingsLoad(
        response.then((groups) => groups?.browser ?? null, () => null),
      )
      const groups = await response
      if (groups.lab && labSeq === labSaveSeq) {
        labAssistantEnabled.value = groups.lab.assistantEnabled === true
      }
      if (groups.appearance) applyAppearanceSettings(groups.appearance, sidebarNavRevision)
      applyPetGroup(groups.pet, groups.appearance)
      return true
    } catch (error) {
      console.error('读取启动设置失败:', error)
      // 各分组退回本地存储的值
      applyWallpaperSettings()
      return false
    } finally {
      // 把桌宠设置推给主进程（读取失败时用的是本地缓存）
      applyPetSettings()
    }
  }

  /** 实验室开关保存后更新本地缓存（后端 `lab` 分组为单一真相） */
  const setLabAssistantEnabled = (enabled: boolean): void => {
    labSaveSeq += 1
    labAssistantEnabled.value = enabled
  }

  /**
   * 加载外观配置并应用。
   * 启动批成功（或在途）时 appearance 已随批到位，不再单发请求；
   * 启动批失败则回退到单组读取（失败不留缓存，下次调用重新尝试）。
   */
  const loadAppearanceSettings = async (): Promise<void> => {
    if (bootPending && (await bootPending)) return
    if (!appearancePending) {
      appearancePending = fetchAndApplyAppearance().then((ok) => {
        // 失败不留缓存：下次调用（如稍后打开设置页）重新尝试
        if (!ok) appearancePending = null
      })
    }
    await appearancePending
  }

  /**
   * 保存成功后用后端返回的整组数据刷新缓存。
   * 不刷新的话，设置页重挂载时会复用启动期的旧快照，把已保存的值回滚。
   */
  const updateAppearanceSettingsCache = (payload: Partial<AppearanceGroupSettings>) => {
    appearanceSettings.value = { ...(appearanceSettings.value ?? {}), ...payload }
  }

  const fetchAndApplyAppearance = async (): Promise<boolean> => {
    const sidebarNavRevision = useSidebarNavStore().revision
    try {
      const response = await apiService.fetchGroupSettings<AppearanceGroupSettings>('appearance')
      applyAppearanceSettings(response, sidebarNavRevision)
      return true
    } catch (error) {
      console.error('加载外观设置失败:', error)
      // 使用本地存储的值作为回退
      applyWallpaperSettings()
      return false
    }
  }

  // 监听壁纸/透明度变化，自动同步到 CSS 变量
  watch(
    [wallpaperUrl, sidebarOpacity, contentOpacity],
    () => {
      applyWallpaperSettings()
    },
  )

  // 富主题接管背景时立即退回主题默认配色，卸载后自动恢复壁纸 tint
  watch(themeOwnsBackground, () => {
    applyWallpaperTint()
  })

  return {
    sidebarVisible,
    sidebarEffectiveVisible,
    sidebarWidth,
    workspaceVisible,
    workspaceSplitSize,
    workspaceFullscreen,
    floatingChatUserHidden,
    floatingChatPosition,
    floatingChatSize,
    floatingChatAutoHidden,
    floatingChatVisible,
    wallpaperUrl,
    sidebarOpacity,
    contentOpacity,
    chatColumnMode,
    petEnabled,
    petOpacity,
    petAvatarId,
    petScales,
    petScale,
    petAnimationSpeed,
    loadBootSettings,
    labAssistantEnabled,
    setLabAssistantEnabled,
    applyPetSettings,
    setPetEnabled,
    setPetOpacity,
    setPetAvatarId,
    setPetScale,
    setPetAnimationSpeed,
    getPetScaleOf,
    toggleSidebar,
    setSidebarVisible,
    setSidebarWidth,
    toggleWorkspace,
    setWorkspaceVisible,
    setWorkspaceSplitSize,
    toggleWorkspaceFullscreen,
    toggleFloatingChat,
    setFloatingChatPosition,
    setFloatingChatSize,
    resetFloatingChatLayout,
    setWallpaperUrl,
    setSidebarOpacity,
    setContentOpacity,
    applyWallpaperSettings,
    refreshWallpaperTint,
    appearanceSettings,
    loadAppearanceSettings,
    updateAppearanceSettingsCache,
  }
})
