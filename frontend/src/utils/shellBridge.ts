import type { GuadaMobileBridge } from '@/types/guadaMobile'

/**
 * 宿主壳桥接的统一取值点。
 *
 * 桌面 Electron：preload 注入 `window.electronAPI`（types/electron.d.ts）
 * 移动 App：原生壳注入 `window.guadaMobile`（types/guadaMobile.d.ts）
 *
 * 两者提供同形的子集（通知、外链）。调用点只问「有没有壳」，不各自判断环境；
 * 纯浏览器里两者都不存在，返回 undefined，调用点走浏览器分支。
 */
export type ShellBridge = NonNullable<Window['electronAPI']> | GuadaMobileBridge

export function getShell(): ShellBridge | undefined {
  if (typeof window === 'undefined') return undefined
  return window.electronAPI ?? window.guadaMobile
}
