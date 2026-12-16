/**
 * 插件标题栏图标动作注册表。
 *
 * 插件 overlay 挂载时通过 `host.registerTitlebarAction` 注册打开函数；
 * 标题栏图标点击时由宿主调用 `triggerPluginTitlebarAction`。
 * 启动初期用户可能先点到图标、overlay 尚未挂载：这里先记为 pending，
 * 等插件注册动作后立即补发一次，避免点击无响应。
 */

export type TitlebarActionHandler = () => void

const actions = new Map<string, Set<TitlebarActionHandler>>()
const pending = new Set<string>()

function normalizeId(pluginId: string): string {
  return String(pluginId || '').trim()
}

function runHandler(pluginId: string, handler: TitlebarActionHandler): void {
  try {
    handler()
  } catch (error) {
    console.warn(`[plugin-titlebar] action failed: ${pluginId}`, error)
  }
}

/** 注册插件标题栏动作，返回注销函数（overlay 卸载时必须调用） */
export function registerPluginTitlebarAction(
  pluginId: string,
  handler: TitlebarActionHandler,
): () => void {
  const id = normalizeId(pluginId)
  if (!id || typeof handler !== 'function') return () => {}

  let handlers = actions.get(id)
  if (!handlers) {
    handlers = new Set()
    actions.set(id, handlers)
  }
  handlers.add(handler)

  // 点击发生在注册之前：注册完成后补发一次
  if (pending.delete(id)) runHandler(id, handler)

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    handlers!.delete(handler)
    if (handlers!.size === 0) actions.delete(id)
  }
}

/**
 * 触发插件标题栏动作。
 *
 * 返回是否已交给处理器；未注册时返回 false 并记 pending，
 * 由之后的 registerPluginTitlebarAction 补发。
 */
export function triggerPluginTitlebarAction(pluginId: string): boolean {
  const id = normalizeId(pluginId)
  if (!id) return false

  const handlers = actions.get(id)
  if (!handlers || handlers.size === 0) {
    pending.add(id)
    return false
  }
  for (const handler of [...handlers]) runHandler(id, handler)
  return true
}

export function hasPluginTitlebarAction(pluginId: string): boolean {
  const id = normalizeId(pluginId)
  return !!id && (actions.get(id)?.size ?? 0) > 0
}
