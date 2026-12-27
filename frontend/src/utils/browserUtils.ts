/**
 * 浏览器工具
 */

import { localPathFromHref } from '@/utils/localPath'

export type ExternalBrowserTarget =
    | { kind: 'url'; value: string }
    | { kind: 'file'; value: string }

export interface ExternalOpenResult {
    success: boolean
    error?: string
}

function toErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

/**
 * 把地址栏内容解析成可在外部打开的目标。
 *
 * - http(s) → 交给系统默认浏览器
 * - file:// / 本地绝对路径（Windows 盘符、UNC、POSIX）→ 交给系统默认程序
 * - 空值、about:* 与其他协议 → null（无可用目标）
 */
export function resolveExternalBrowserTarget(raw: string): ExternalBrowserTarget | null {
    const value = typeof raw === 'string' ? raw.trim() : ''
    if (!value || /^about:/i.test(value)) return null
    if (/^https?:\/\//i.test(value)) return { kind: 'url', value }
    const localPath = localPathFromHref(value)
    if (localPath) return { kind: 'file', value: localPath }
    return null
}

/**
 * 起始页同时接受文件名和网址。只给明确的主机补协议，避免把 README.md、
 * app.vue、package.json 等当成网址。其他域名可显式输入 http(s)://。
 */
export function resolveWorkspaceAddress(raw: string): ExternalBrowserTarget | null {
    const value = raw.trim()
    if (/^file:\/\//i.test(value)) return resolveExternalBrowserTarget(value)

    let target = value
    if (!/^https?:\/\//i.test(value)) {
        if (/[\s\\]/.test(value)) return null
        const host = value.split(/[/?#]/, 1)[0].replace(/:\d+$/, '')
        const local = /^(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|\[[\da-f:]+\])$/i.test(host)
        const domain = /^www\..+\.[a-z]{2,}$/i.test(host)
            || /\.(?:com|org|net|cn|io|dev|app|ai|co|edu|gov|me|info|xyz|cloud|site|uk|jp|de|fr|tv)$/i.test(host)
        if (!local && !domain) return null
        target = `${local ? 'http' : 'https'}://${value}`
    }
    try {
        const url = new URL(target)
        if (url.username || url.password || url.hostname.startsWith('.') || url.hostname.includes('..')) return null
        return { kind: 'url', value: url.href }
    } catch {
        return null
    }
}

async function openUrlExternally(url: string): Promise<ExternalOpenResult> {
    const shell = typeof window !== 'undefined' ? window.electronAPI ?? window.guadaMobile : undefined
    if (shell) {
        try {
            const result = await shell.openExternal(url)
            if (result?.success === false) {
                console.warn('[browserUtils] openExternal rejected:', url, result.error)
                return { success: false, error: result.error }
            }
            return { success: true }
        } catch (error) {
            console.warn('[browserUtils] openExternal failed:', url, error)
            return { success: false, error: toErrorMessage(error) }
        }
    }

    window.open(url, '_blank', 'noopener,noreferrer')
    return { success: true }
}

/**
 * 在外部浏览器中打开 URL（公共方法，无业务依赖）。
 *
 * 宿主壳（桌面 Electron / 移动 App）经壳的 openExternal 打开：
 * 主进程对 open-external 有 http(s) 白名单，非白名单协议会返回
 * `{ success: false }` 而不是抛错——过去这里丢弃返回值，用户看到的是
 * "点了完全没反应"。现在至少把失败打到控制台，便于定位。
 * 纯浏览器里没有壳，退回 window.open。
 */
export function openInExternalBrowser(url: string): void {
    void openUrlExternally(url)
}

/**
 * 打开解析后的地址栏目标，返回结果供调用方展示失败原因。
 *
 * URL 走 openExternal；本地文件走 openPath（由系统默认程序打开，
 * HTML 文件即进入系统默认浏览器），不放宽 open-external 的协议白名单。
 */
export async function openExternalBrowserTarget(
    target: ExternalBrowserTarget,
): Promise<ExternalOpenResult> {
    if (target.kind === 'url') {
        return openUrlExternally(target.value)
    }

    if (typeof window === 'undefined' || !window.electronAPI?.openPath) {
        return { success: false }
    }

    try {
        const result = await window.electronAPI.openPath(target.value)
        if (result?.success === false) {
            console.warn('[browserUtils] openPath rejected:', target.value, result.error)
            return { success: false, error: result.error }
        }
        return { success: true }
    } catch (error) {
        console.warn('[browserUtils] openPath failed:', target.value, error)
        return { success: false, error: toErrorMessage(error) }
    }
}
