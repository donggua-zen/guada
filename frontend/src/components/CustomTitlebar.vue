<template>
  <!-- 标题栏高度 36px（h-9）：与 electron/main.ts 的 TITLEBAR_HEIGHT 对应，两侧需同步修改 -->
  <div v-if="isElectron"
    class="custom-titlebar flex items-center justify-between h-9 sidebar-transparent-bg select-none drag-region"
    :class="{ 'mac-traffic-light-padding': isMac && !isFullscreen }">
    <!-- 左侧：应用标题 + 菜单按钮 -->
    <TitlebarLeftPanel />

    <!-- 右侧窗口按钮：Windows 由原生 titleBarOverlay 绘制（见 electron/main.ts），
         macOS 用系统红绿灯；此处不再自绘 -->
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, watch } from 'vue'
import TitlebarLeftPanel from './TitlebarLeftPanel.vue'
import { useFullscreen } from '@/composables/useFullscreen'

defineEmits(['openGuide'])

// 全屏（macOS 隐藏红绿灯）时取消为其预留的左侧留白
const { isFullscreen } = useFullscreen()

const isElectron = computed(() => {
  return typeof window !== 'undefined' && window.electronAPI !== undefined
})

const isMac = computed(() => {
  return isElectron.value && window.electronAPI?.platform === 'darwin'
})

// ============ Windows 原生窗口按钮（titleBarOverlay）配色同步 ============
// overlay 底色固定全透明（灰底不存在，符号直接画在主题标题栏上），
// 这里只需按标题栏背景亮度决定按钮符号的黑/白（Qoder 同款策略）

const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })

/** 任意 CSS 颜色 → {r,g,b,a}（canvas 解析，支持 color-mix 计算值） */
function parseColor(value: string): { r: number; g: number; b: number; a: number } {
  ctx!.clearRect(0, 0, 1, 1)
  ctx!.fillStyle = value || 'transparent'
  ctx!.fillRect(0, 0, 1, 1)
  const [r, g, b, a] = ctx!.getImageData(0, 0, 1, 1).data
  return { r, g, b, a: a / 255 }
}

const varOf = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim()

/** 与半透明标题栏常见的浅/深底做合成后取相对亮度，判断亮暗 */
function titlebarIsLight(): boolean {
  const bg = parseColor(varOf('--gd-color-sidebar-bg') || '#ffffff')
  const tb = parseColor(varOf('--gd-color-titlebar-bg') || varOf('--gd-color-sidebar-bg') || '#ffffff')
  const a = tb.a
  const r = tb.r * a + bg.r * (1 - a)
  const g = tb.g * a + bg.g * (1 - a)
  const b = tb.b * a + bg.b * (1 - a)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 140
}

function syncOverlayColors() {
  // Windows 与 Linux 都由原生 titleBarOverlay 绘制窗口按钮（Linux 的 titleBarStyle:
  // "hidden" 同样生效），符号色必须跟着主题走，否则浅色下白按钮几乎看不见。
  const platform = window.electronAPI?.platform
  if (platform !== 'win32' && platform !== 'linux') return
  window.electronAPI?.setWindowControlsColor?.({
    symbolColor: titlebarIsLight() ? '#000000' : '#ffffff',
  })
}

let observer: MutationObserver | null = null
let headObserver: MutationObserver | null = null
const loadBound = new WeakSet<HTMLLinkElement>()

/** 主题的 --gd-color-titlebar-bg 是异步 <link> 带进来的：data-theme 变了不等于样式已生效。
    只在 mount 时算一次的话，读到的是基础值（style.css:119 亮色是 #f6f6f6）→ 判定"浅"→
    给出黑符号；而深色顶栏主题（如柒的舱顶、红白机的红条）就此黑压黑，
    且原先只监听 html 属性变化，样式表 load 不算属性变化，永远不会重算。 */
function watchThemeStylesheets() {
  for (const link of Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'))) {
    if (link.sheet || loadBound.has(link)) continue
    loadBound.add(link)
    link.addEventListener('load', syncOverlayColors, { once: true })
  }
}

function resyncOverlayColors() {
  watchThemeStylesheets()
  syncOverlayColors()
}

onMounted(() => {
  resyncOverlayColors()
  // 主题以 html 上的 class/style 切换，变更即重同步
  observer = new MutationObserver(resyncOverlayColors)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] })
  // 主题 <link> 的注入与换 href 同样是一次变更（样式真正生效由上面的 load 监听补算）
  headObserver = new MutationObserver(resyncOverlayColors)
  headObserver.observe(document.head, { childList: true, subtree: true, attributes: true, attributeFilter: ['href'] })
})

onUnmounted(() => {
  observer?.disconnect()
  headObserver?.disconnect()
})

watch(isElectron, resyncOverlayColors)
</script>

<style scoped>
.drag-region {
  -webkit-app-region: drag;
}

/* macOS 红绿灯按钮占用左上角约 70px，左侧留白避免遮挡 */
.mac-traffic-light-padding {
  padding-left: 78px;
}
</style>
