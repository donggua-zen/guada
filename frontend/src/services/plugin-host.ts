import { useRouter } from 'vue-router'

import { apiService } from '@/services/ApiService'
import { registerPluginTitlebarAction } from '@/services/plugin-titlebar-actions'
import { usePluginPanels } from '@/stores/pluginPanels'
import { usePluginSlots } from '@/stores/pluginSlots'

/**
 * 插件宿主桥（v3）
 *
 * 统一注入给 `main` / `conversation.side.panel` 等容器型 slot 组件，
 * 避免每个插件各自实现一遍"调后端 / 开面板 / 拼 URL / 读数据"。
 */
export interface PluginHost {
  /** 调用插件 RPC（= POST /plugins/:id/rpc/:method） */
  call: <T = unknown>(pluginId: string, method: string, args?: unknown) => Promise<T>
  /** 读写插件数据（plugin:<id>） */
  getData: (pluginId: string) => Promise<Record<string, unknown>>
  setValue: (pluginId: string, key: string, value: unknown) => Promise<void>
  /** 插件自定义 HTTP 路由的完整 URL */
  url: (pluginId: string, path: string) => string
  /** 打开对话右侧面板（按 slotKey 选择组件） */
  openPanel: (pluginId: string, slotKey: string) => void
  closePanel: () => void
  /** 跳到插件全页工作台 */
  openPage: (pluginId: string, slotKey?: string) => void
  /**
   * 跳到设置页里该插件的设置 tab（插件注册的 `settings` slot）。
   *
   * tab 路径格式 `plugin:<pluginId>:<component>` 由设置页内部维护，插件不要自己拼：
   * 这里按清单查到该插件的 settings 条目再导航；没有注册 settings slot 时只打开设置页首页。
   */
  openSettings: (pluginId: string) => void
  /**
   * 注册标题栏图标点击动作（插件 overlay 挂载时调用）。
   *
   * 插件注册 `shell.titlebar` slot 后，宿主在标题栏渲染图标；点击时调用这里
   * 注册的 handler。返回注销函数，overlay 卸载时必须调用。
   */
  registerTitlebarAction: (pluginId: string, handler: () => void) => () => void
}

/** 拼插件 HTTP 路由 URL（与后端 `/plugins/:id/http/*` 对齐） */
export function pluginHttpUrl(pluginId: string, path: string): string {
  const base = String(apiService.baseURL || '/api/v1').replace(/\/$/, '')
  const rel = String(path || '').replace(/^\/+/, '')
  return `${base}/plugins/${pluginId}/http/${rel}`
}

export function usePluginHost(): PluginHost {
  const router = useRouter()
  const panels = usePluginPanels()
  const pluginSlots = usePluginSlots()

  return {
    call: <T = unknown>(pluginId: string, method: string, args?: unknown) =>
      apiService.call(pluginId, method, args) as Promise<T>,
    getData: (pluginId) => apiService.getPluginData(pluginId),
    setValue: (pluginId, key, value) =>
      apiService.setPluginData(pluginId, key, value).then(() => undefined),
    url: pluginHttpUrl,
    openPanel: (pluginId, slotKey) => panels.open(pluginId, slotKey),
    closePanel: () => panels.close(),
    openPage: (pluginId, slotKey) => {
      void router.push({
        name: 'PluginPage',
        params: { pluginId, slotKey: slotKey || '' },
      })
    },
    openSettings: (pluginId) => {
      // rawOf 返回的 component 仍是字符串标识；与 SystemSettings 的 `plugin:<id>:<slotKey>` 路径一致
      const entry = pluginSlots.rawOf('settings').find((item) => item.pluginId === pluginId)
      const tab = entry ? `plugin:${pluginId}:${entry.component}` : undefined
      void router.push(tab ? { name: 'SystemSettings', params: { tab } } : { name: 'SystemSettings' })
    },
    registerTitlebarAction: (pluginId, handler) =>
      registerPluginTitlebarAction(pluginId, handler),
  }
}
