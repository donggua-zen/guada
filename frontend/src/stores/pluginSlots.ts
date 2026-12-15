import { defineStore } from 'pinia'
import { markRaw, defineAsyncComponent, type Component } from 'vue'

import { apiService } from '@/services/ApiService'
import { useLayoutStore } from '@/stores/layout'
import { useTheme } from '@/composables/useTheme'
import type { GuaDaModuleLoader } from '@/types/plugin-runtime'
import type { PluginThemeManifest } from '@/services/modules/plugin.api'
import {
  replaceThemesByPlugin,
  removeThemesByPlugin,
  getThemePreset,
  isRichTheme,
  notifyThemeSetting,
} from '@/themes'
import { removeTheme, activeThemeId } from '@/services/theme-runtime'
import { toast } from '@/components/ui/toastService';

// 主应用内置组件 import map：'builtin:xxx' 从这里解析
import ConnectionSettings from '@/components/setting/ConnectionSettings.vue'
import ModelsProviderList from '@/components/setting/ModelsProviderList.vue'
import GeneralSettings from '@/components/setting/GeneralSettings.vue'

/** slot 条目（后端 /plugins/slots 下发，或 registerLocal 本地注册） */
export interface SlotItem {
  pluginId: string
  /** 组件标识：'builtin:<key>' 走内置 import map，其余按插件产物文件名解析 */
  component: string
  order: number
  /** 渲染模式（list 等，语义由 slot 消费方决定） */
  mode?: string
  /** 透传给 slot 组件的 props */
  props?: Record<string, unknown>
  /** slot 消费方读取的元数据（如设置页的 label） */
  meta?: Record<string, unknown>
  /** 加载策略：immediate 在清单下发后立即预载脚本，lazy 在首次渲染时加载 */
  loadMode?: 'immediate' | 'lazy'
  /** 插件资源版本号，拼静态资源 URL 用 */
  rev?: string
  /** 插件 manifest 图标的 mtime rev */
  iconRev?: string
  /**
   * 前端产物目录（相对插件根），由后端按 manifest.entries.frontend 下发。
   * 缺省（旧后端）时按 frontend/dist 处理。
   */
  assetDir?: string
}

/** resolve() 返回项：component 已解析为可渲染组件 */
export interface ResolvedSlotItem extends Omit<SlotItem, 'component'> {
  component: Component
  /** 原始组件标识（字符串），component 被解析后用于路由/页签匹配 */
  slotKey: string
}

interface PluginSlotsState {
  /** slot 名 → 条目列表 */
  slots: Record<string, SlotItem[]>
  initialized: boolean
  version: number
}

const BUILTIN: Record<string, Component> = {
  connection: ConnectionSettings,
  models: ModelsProviderList,
  general: GeneralSettings,
}

const LoadingPlaceholder = { template: '<div class="p-4 text-sm text-gray-400">Loading plugin…</div>' }
const PluginErrorBoundary = {
  props: ['error'],
  template: '<div class="p-4 text-sm text-red-400">Plugin failed to load: {{ error }}</div>',
}

function resolveBuiltin(key: string): Component {
  const c = BUILTIN[key]
  if (!c) throw new Error(`pluginSlots: unknown builtin component "${key}"`)
  return markRaw(c)
}

/** 外部插件模块加载器由 main.js 启动时挂载，缺失属初始化异常，快速失败而非静默降级 */
function moduleLoader(): GuaDaModuleLoader {
  const loader = window.__GuaDaModuleLoader__
  if (!loader) throw new Error('pluginSlots: __GuaDaModuleLoader__ 未初始化')
  return loader
}

/**
 * 外部插件异步组件包装缓存：id → { rev, component }。
 *
 * defineAsyncComponent 每次调用都会返回新的组件对象；resolve() 在每次 slots 刷新后
 * 重新求值，如果每次都新建包装，<component :is> 会认为组件类型变了而卸载重建，
 * 导致 overlay 里常驻插件（如音乐播放器的 <audio>、视频 webview）被中断。
 * 同一产物 rev 内复用同一个包装，只有产物真正更新（rev 变化/卸载）才重建。
 */
const asyncComponentCache = new Map<string, { rev: string; component: Component }>()

function asyncPluginComponent(item: SlotItem): Component {
  const id = slotModuleId(item)
  const rev = String(item.rev || '')
  const cached = asyncComponentCache.get(id)
  if (cached && cached.rev === rev) return cached.component
  const component = markRaw(
    defineAsyncComponent({
      loader: () =>
        moduleLoader().import(`${item.pluginId}:${item.component}`).then((mod) => mod.default),
      loadingComponent: LoadingPlaceholder,
      errorComponent: PluginErrorBoundary,
      delay: 0,
      timeout: 15000,
    }),
  )
  asyncComponentCache.set(id, { rev, component })
  return component
}

// 已注册主题的插件集合：模块级而非 pinia state（Set 不适合进响应式 state）
let registeredThemePlugins: Set<string> | null = null

// plugins_changed 监听只装一次；init(true) 可以重复拉清单，但不能再注册监听
let refreshWatching = false

// 已 prepare 的插件前端模块 rev：产物更新（rev 变化）时先卸载旧模块，
// 否则 plugin-loader 的 registry/loadCache 会继续返回旧代码，界面不会变。
const preparedModuleRevs = new Map<string, string>()

function slotModuleId(item: SlotItem): string {
  return `${item.pluginId}:${item.component}`
}

function unloadModule(id: string): void {
  asyncComponentCache.delete(id)
  try {
    moduleLoader().unload(id)
  } catch {
    /* loader 未初始化时忽略 */
  }
}

/**
 * 插件 Slot 注册表（Pinia store）
 *
 * - init()：从后端拉取 slot 清单，外部插件 prepare 进加载器
 * - resolve(name)：返回某 slot 的已排序组件列表（内置组件 + 外部插件）
 * - watchRefresh()：SSE 监听插件启停，增量增删 slot 条目并卸载失效模块
 */
export const usePluginSlots = defineStore('pluginSlots', {
  state: (): PluginSlotsState => ({
    slots: {},          // slot 名 → SlotItem[]（含 pluginId/component/order/props/meta/loadMode/rev）
    initialized: false,
    version: 0,
  }),

  getters: {
    resolve: (state) => (name: string): ResolvedSlotItem[] => {
      const items = (state.slots[name] || []).slice().sort((a, b) => a.order - b.order)
      return items.map((item) => ({
        ...item,
        // 保留原始组件标识（component 会被替换成已解析组件，路由/页签仍需字符串 key）
        slotKey: item.component,
        component: item.component.startsWith('builtin:')
          ? resolveBuiltin(item.component.slice(8))
          : asyncPluginComponent(item),
      }))
    },

    /** 原始 slot 条目（component 仍是字符串），供路由/导航等需要稳定 key 的场景 */
    rawOf: (state) => (name: string): SlotItem[] =>
      (state.slots[name] || []).slice().sort((a, b) => a.order - b.order),

    metaOf: (state) => (name: string): NonNullable<SlotItem['meta']>[] =>
      (state.slots[name] || []).map((i) => i.meta).filter((m): m is NonNullable<SlotItem['meta']> => Boolean(m)),

    hasSlot: (state) => (name: string): boolean => (state.slots[name] || []).length > 0,
  },

  actions: {
    /**
     * 初始化 slot 清单。
     *
     * force=true 时即使已初始化也重新拉取（设置页每次打开都调一次）——
     * 插件在后端启动/重扫后加载时，首屏 fetch 可能早于插件注册完成，
     * 只靠 plugins_changed 事件会漏掉；每次进入设置页补一次最稳。
     */
    async init(force = false) {
      if (this.initialized && !force) return
      // 先订阅再拉取：避免 fetch 期间插件加载发出的 plugins_changed 被丢掉
      this.watchRefresh()
      await this.refresh()
      this.initialized = true
    },

    /** 强制从后端重拉 slot / theme 清单（不依赖缓存） */
    async refresh() {
      const data = await apiService.getPluginSlots()
      this.slots = {}
      this.applySlots(data.slots || {}, data.themes || [], data.skins || [])
    },

    applySlots(
      slots: Record<string, SlotItem[]>,
      themes: PluginThemeManifest[] = [],
      skins: unknown[] = [],
    ) {
      // 先清掉本轮清单里已不存在的模块（插件禁用/卸载/换了组件名）
      const nextIds = new Set<string>()
      for (const items of Object.values(slots)) {
        for (const item of items) {
          if (item.component && !item.component.startsWith('builtin:')) {
            nextIds.add(slotModuleId(item))
          }
        }
      }
      for (const id of [...preparedModuleRevs.keys()]) {
        if (!nextIds.has(id)) {
          unloadModule(id)
          preparedModuleRevs.delete(id)
        }
      }

      const allItems: SlotItem[] = []
      for (const [slot, items] of Object.entries(slots)) {
        for (const item of items) {
          this.prepareExternal(item)
          allItems.push(item)
        }
        this.slots[slot] = items.map(markRaw)
      }
      // loadMode=immediate：清单下发即预载，不等首次渲染（overlay 等常驻 UI 依赖此语义）
      this.preloadImmediate(allItems)
      this.syncThemes(themes)
      void this.syncSkins(skins)
      this.version++
    },

    /**
     * 同步富主题（v3：原「皮肤」已并入主题）
     *
     * 富主题由主题选择（`gd:theme-preset-light/dark`）驱动，不走独立的皮肤开关；
     * 这里只处理「当前生效的富主题被移除」的回退。
     */
    async syncSkins(skins: unknown[]) {
      const rich = (skins || []) as Array<Record<string, unknown>>
      if (rich.length === 0 && activeThemeId() && isRichTheme(getThemePreset(activeThemeId()!))) {
        // 插件被禁用/卸载：富主题清单清空，但主题 id 还指向它
        removeTheme()
        toast.warning('当前主题已被移除，已还原默认外观')
      }
    },

    /** 皮肤设置变更后通知运行时（v3 起统一走主题运行时） */
    notifySkinSetting(key: string, value: unknown) {
      notifyThemeSetting(key, value)
    },

    /**
     * 同步插件主题注册表（后端清单为准，全量 diff）
     * - 清单内插件：replaceThemesByPlugin 全量替换（rev 变化自然更新 URL）
     * - 清单外插件（禁用/卸载）：removeThemesByPlugin，若当前生效主题被移除则回退 default
     */
    syncThemes(themes: PluginThemeManifest[]) {
      if (!registeredThemePlugins) registeredThemePlugins = new Set()
      const next = new Set(themes.map((t) => t.pluginId).filter(Boolean))

      for (const pluginId of next) {
        const list = themes
          .filter((t) => t.pluginId === pluginId)
          .map((t) => ({
            info: {
              id: t.id,
              name: t.name,
              primaryColor: t.primaryColor,
              secondaryColor: t.secondaryColor,
              mode: t.mode,
              pluginId: t.pluginId,
              cssFile: t.cssFile,
              // v3：富主题字段（原「皮肤」）
              cssFiles: t.cssFiles,
              runtimeScript: t.runtimeScript,
              assetBase: t.assetBase,
              bodyAttribute: t.bodyAttribute,
              settings: t.settings,
              preview: t.preview,
              ownsBackground: t.ownsBackground,
              recommendedThemes: t.recommendedThemes,
              rev: t.rev,
            },
            cssUrl: this.themeCssUrl(t),
          }))
        replaceThemesByPlugin(pluginId, list)
      }

      const removed = [...registeredThemePlugins].filter((p) => !next.has(p))
      for (const pluginId of removed) {
        const removedIds = removeThemesByPlugin(pluginId)
        if (removedIds.length) this.fallbackIfActiveThemeRemoved(removedIds)
      }
      registeredThemePlugins = next
    },

    /** 拼插件主题 CSS 完整 URL（与 prepareExternal 同一 base 规则） */
    themeCssUrl(theme: PluginThemeManifest): string {
      const base = String(apiService.baseURL || '/api/v1').replace(/\/$/, '')
      return `${base}/plugins/${theme.pluginId}/assets/${theme.cssFile}?rev=${theme.rev || ''}`
    },

    /** 当前生效主题被插件移除时回退 default */
    fallbackIfActiveThemeRemoved(removedIds: string[]) {
      const { activeThemePreset, lightThemePreset, darkThemePreset, setActiveThemePreset } = useTheme()
      if (removedIds.includes(activeThemePreset.value)) {
        setActiveThemePreset('default')
        toast.warning('当前主题已被插件移除，已回退到默认主题')
        // 同步回退结果到后端与缓存，否则启动期“后端优先”恢复会把已移除的主题 id 再次拉起
        apiService
          .updateGroupSettings('appearance', {
            lightThemePreset: lightThemePreset.value,
            darkThemePreset: darkThemePreset.value,
          })
          .then((saved) =>
            useLayoutStore().updateAppearanceSettingsCache(saved as Record<string, unknown>),
          )
          .catch(() => {})
      }
    },

    prepareExternal(item: SlotItem) {
      if (!item.component || item.component.startsWith('builtin:')) return
      // apiService.baseURL：web dev = "/api/v1"，Electron = "http://localhost:PORT/api/v1"
      const base = String(apiService.baseURL || '/api/v1').replace(/\/$/, '')
      // 产物目录由后端按 manifest.entries.frontend 下发（缺省 frontend/dist）；
      // 旧后端不返回该字段，这里兜底，保证前后端版本不必严格同步
      const dir = (item.assetDir || 'frontend/dist').replace(/^\/+|\/+$/g, '')
      const id = slotModuleId(item)
      const rev = String(item.rev || '')
      const prevRev = preparedModuleRevs.get(id)
      if (prevRev !== undefined && prevRev !== rev) {
        // 前端产物已更新：先卸载旧模块，下一次 import 才会重新拉新 URL
        unloadModule(id)
      }
      preparedModuleRevs.set(id, rev)
      moduleLoader().prepare({
        id,
        url: `${base}/plugins/${item.pluginId}/assets/${dir}/${item.component}.js?rev=${rev}`,
        cssUrl: `${base}/plugins/${item.pluginId}/assets/${dir}/${item.component}.css?rev=${rev}`,
      })
    },

    /**
     * 预载声明为 immediate 的插件产物。
     *
     * 必须在 prepareExternal 之后调用；失败只告警，不影响其余 slot：
     * 真正需要该组件的渲染点仍有 defineAsyncComponent 的加载/错误边界兜底。
     */
    preloadImmediate(items: SlotItem[]) {
      for (const item of items) {
        if (item.loadMode !== 'immediate') continue
        if (!item.component || item.component.startsWith('builtin:')) continue
        const id = slotModuleId(item)
        try {
          void moduleLoader()
            .import(id)
            .catch((e) => console.warn(`[pluginSlots] immediate preload failed: ${id}`, e))
        } catch (e) {
          console.warn(`[pluginSlots] immediate preload unavailable: ${id}`, e)
        }
      }
    },

    // 从所有 slot 移除某插件的条目（插件禁用时）
    removePlugin(pluginId: string) {
      for (const name of Object.keys(this.slots)) {
        for (const item of this.slots[name]) {
          if (item.pluginId === pluginId) {
            const id = slotModuleId(item)
            unloadModule(id)
            preparedModuleRevs.delete(id)
          }
        }
        const before = this.slots[name].length
        this.slots[name] = this.slots[name].filter((x) => x.pluginId !== pluginId)
        if (this.slots[name].length !== before) {
          for (const item of this.slots[name]) this.prepareExternal(item)
        }
      }
      // 同步移除该插件的主题注册；当前生效主题被移除时回退 default
      const removedIds = removeThemesByPlugin(pluginId)
      if (removedIds.length) this.fallbackIfActiveThemeRemoved(removedIds)
      if (registeredThemePlugins) registeredThemePlugins.delete(pluginId)
      this.version++
    },

    // 复用全局 Session SSE（MainLayout 里 apiService.connectSessionEvents() 建立），
    // 插件注册/卸载/启停时后端广播 plugins_changed，这里全量刷新（简单可靠）
    watchRefresh() {
      if (refreshWatching) return
      try {
        apiService.onSessionEvent('plugins_changed', async () => {
          try {
            await this.refresh()
          } catch (e) {
            console.error('[pluginSlots] refresh failed', e)
          }
        })
        refreshWatching = true
      } catch (e) {
        console.warn('[pluginSlots] SSE 订阅不可用（无全局连接时降级为仅首屏加载）', e)
      }
    },

    registerLocal(name: string, item: Partial<SlotItem> & { component: string }) {
      const entry = { pluginId: '__local__', order: 100, mode: 'list', ...item }
      if (!this.slots[name]) this.slots[name] = []
      this.slots[name].push(markRaw(entry))
      this.version++
    },

    invalidate(name: string) {
      delete this.slots[name]
    },
  },
})
