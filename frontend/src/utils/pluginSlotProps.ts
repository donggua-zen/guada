/**
 * 插件 slot props 合并。
 *
 * 契约（v4 起统一）：
 * - `registerSlot({ props })` 声明的是**静态、可 JSON 序列化**的默认值；
 * - 宿主渲染时注入的 `pluginId` / `sessionId` / `host` 等是**运行时上下文**；
 * - 同名键由注入项覆盖，避免插件用静态 props 伪造宿主上下文。
 *
 * 抽成纯函数，便于单测；slot 消费方（overlay / main / side panel / settings）
 * 统一从这里取合并结果，避免各写一份。
 */
export interface SlotPropsSource {
  props?: Record<string, unknown> | null;
}

export function buildSlotProps(
  item: SlotPropsSource | null | undefined,
  inject: Record<string, unknown> = {},
): Record<string, unknown> {
  return { ...(item?.props || {}), ...(inject || {}) };
}
