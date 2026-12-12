import { onMounted, onUnmounted, watch } from 'vue'
import { useFullscreen } from '@/composables/useFullscreen'

type Color = { r: number; g: number; b: number; a: number }

/**
 * 仅同步 Linux 原生 titleBarOverlay 的符号色，不改变其透明底色。
 * 在组件 setup 中调用；主题观察器、stylesheet load 和待执行帧随组件卸载清理。
 */
export function useWindowControlsTheme(): void {
  const { isFullscreen } = useFullscreen()
  let active = false
  let frame: number | null = null
  let ctx: CanvasRenderingContext2D | null = null
  let htmlObserver: MutationObserver | null = null
  let headObserver: MutationObserver | null = null
  let lastSymbolColor = ''
  const stylesheetListeners = new Map<HTMLLinkElement, EventListener>()

  const varOf = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim()

  /** Canvas 解析主题 CSS 颜色（包括 color-mix/oklch），不取样正文背景。 */
  function parseColor(value: string): Color {
    if (!ctx) {
      const channel = document.documentElement.classList.contains('dark') ? 0 : 255
      return { r: channel, g: channel, b: channel, a: 1 }
    }
    ctx.clearRect(0, 0, 1, 1)
    // 非法值不会覆盖 fillStyle，先复位以免沿用上一次颜色。
    ctx.fillStyle = 'transparent'
    ctx.fillStyle = value || 'transparent'
    ctx.fillRect(0, 0, 1, 1)
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data
    return { r, g, b, a: a / 255 }
  }

  function over(front: Color, back: Color): Color {
    const a = front.a + back.a * (1 - front.a)
    if (!a) return { r: 0, g: 0, b: 0, a: 0 }
    return {
      r: (front.r * front.a + back.r * back.a * (1 - front.a)) / a,
      g: (front.g * front.a + back.g * back.a * (1 - front.a)) / a,
      b: (front.b * front.a + back.b * back.a * (1 - front.a)) / a,
      a,
    }
  }

  function syncOverlayColors() {
    if (!active) return
    const sidebar = parseColor(varOf('--gd-color-sidebar-bg') || '#ffffff')
    const color = over(parseColor(varOf('--gd-color-titlebar-bg') || varOf('--gd-color-sidebar-bg') || '#ffffff'), { ...sidebar, a: 1 })
    const symbolColor = 0.2126 * color.r + 0.7152 * color.g + 0.0722 * color.b > 140 ? '#000000' : '#ffffff'
    if (symbolColor === lastSymbolColor) return
    window.electronAPI?.setWindowControlsColor?.({ symbolColor })
    lastSymbolColor = symbolColor
  }

  function scheduleSync() {
    if (!active || frame !== null) return
    frame = requestAnimationFrame(() => {
      frame = null
      syncOverlayColors()
    })
  }

  function watchThemeStylesheets() {
    // 删除 link 时立即解绑；已加载 link 也保留 load 监听，以覆盖同节点换 href 的情况。
    for (const [link, listener] of stylesheetListeners) {
      if (link.isConnected) continue
      link.removeEventListener('load', listener)
      link.removeEventListener('error', listener)
      stylesheetListeners.delete(link)
    }
    for (const link of document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')) {
      if (stylesheetListeners.has(link)) continue
      const listener: EventListener = scheduleSync
      stylesheetListeners.set(link, listener)
      link.addEventListener('load', listener)
      link.addEventListener('error', listener)
    }
  }

  onMounted(() => {
    if (window.electronAPI?.platform !== 'linux') return
    active = true
    ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
    htmlObserver = new MutationObserver(scheduleSync)
    htmlObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] })
    headObserver = new MutationObserver(() => {
      watchThemeStylesheets()
      scheduleSync()
    })
    headObserver.observe(document.head, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['href', 'rel', 'media', 'disabled'] })
    watchThemeStylesheets()
    syncOverlayColors()
  })

  watch(isFullscreen, () => {
    // 原生全屏退出可能重建 overlay，即使颜色没变也重新发送一次。
    lastSymbolColor = ''
    scheduleSync()
  }, { flush: 'post' })

  onUnmounted(() => {
    active = false
    if (frame !== null) cancelAnimationFrame(frame)
    htmlObserver?.disconnect()
    headObserver?.disconnect()
    for (const [link, listener] of stylesheetListeners) {
      link.removeEventListener('load', listener)
      link.removeEventListener('error', listener)
    }
    stylesheetListeners.clear()
    ctx = null
  })
}
