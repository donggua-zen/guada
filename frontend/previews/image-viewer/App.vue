<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import Dismiss from '@vicons/fluent/es/Dismiss20Regular'
import ChevronLeft from '@vicons/fluent/es/ChevronLeft20Regular'
import ChevronRight from '@vicons/fluent/es/ChevronRight20Regular'
import ZoomIn from '@vicons/fluent/es/ZoomIn20Regular'
import ZoomOut from '@vicons/fluent/es/ZoomOut20Regular'
import Rotate from '@vicons/fluent/es/ArrowRotateClockwise20Regular'
import Fit from '@vicons/fluent/es/FullScreenMaximize20Regular'
import Keyboard from '@vicons/fluent/es/Keyboard20Regular'
import FolderOpen from '@vicons/fluent/es/FolderOpen20Regular'
import Grid from '@vicons/fluent/es/Grid20Regular'
import ImageIcon from '@vicons/fluent/es/Image20Regular'
import Retry from '@vicons/fluent/es/ArrowSync20Regular'
import { samples } from './samples'

const images = ref([...samples])
const index = ref(0)
const active = computed(() => images.value[index.value])
const visible = ref(true)
const showThumbnails = ref(false)
const showHelp = ref(false)
const light = ref(false)
const stage = ref(null)
const dialog = ref(null)
const image = ref(null)
const showLocalImagePicker = false
const picker = ref(null)
const status = ref('loading')
const natural = reactive({ width: 0, height: 0 })
const viewport = reactive({ width: 1, height: 1 })
const transform = reactive({ scale: 1, x: 0, y: 0, angle: 0, fit: true })
const gesture = ref('idle')
const toast = ref('')
const importedUrls = new Set()
const pointers = new Map()
let observer
let previousFocus
let toastTimer
let dragStart = null
let pinchStart = null
let moved = false
let hadPinch = false
let originalOverflow = ''
let locked = false
let lastTouchTap = null
let suppressDoubleClick = false
const rotated = computed(() => transform.angle % 180 !== 0)
const rotatedWidth = computed(() => rotated.value ? natural.height : natural.width)
const rotatedHeight = computed(() => rotated.value ? natural.width : natural.height)
const fitScale = computed(() => Math.min(1, Math.max(1, viewport.width - 40) / (rotatedWidth.value || 1), Math.max(1, viewport.height - 40) / (rotatedHeight.value || 1)))
const minScale = computed(() => Math.min(.1, fitScale.value))
const percent = computed(() => `${Math.round(transform.scale * 100)}%`)
const canPan = computed(() => rotatedWidth.value * transform.scale > viewport.width + 1 || rotatedHeight.value * transform.scale > viewport.height + 1)
const pictureStyle = computed(() => ({
  width: `${natural.width || 1}px`, height: `${natural.height || 1}px`,
  marginLeft: `${-(natural.width || 1) / 2}px`, marginTop: `${-(natural.height || 1) / 2}px`,
  transform: `translate3d(${transform.x}px, ${transform.y}px, 0) rotate(${transform.angle}deg) scale(${transform.scale})`,
  visibility: status.value === 'ready' ? 'visible' : 'hidden',
}))
const clamp = (value, min, max) => Math.min(max, Math.max(min, value))
function constrain() {
  const maxX = Math.max(0, (rotatedWidth.value * transform.scale - viewport.width) / 2)
  const maxY = Math.max(0, (rotatedHeight.value * transform.scale - viewport.height) / 2)
  transform.x = clamp(transform.x, -maxX, maxX)
  transform.y = clamp(transform.y, -maxY, maxY)
}
function fit() {
  transform.scale = fitScale.value
  transform.x = 0
  transform.y = 0
  transform.fit = true
}
function point(event) {
  const rect = stage.value.getBoundingClientRect()
  return { x: event.clientX - rect.left - rect.width / 2, y: event.clientY - rect.top - rect.height / 2 }
}
function zoomTo(value, anchor = { x: 0, y: 0 }) {
  if (status.value !== 'ready') return
  const next = clamp(value, minScale.value, 8)
  const ratio = next / transform.scale
  transform.x = anchor.x - (anchor.x - transform.x) * ratio
  transform.y = anchor.y - (anchor.y - transform.y) * ratio
  transform.scale = next
  transform.fit = false
  constrain()
}
function zoomBy(factor) { zoomTo(transform.scale * factor) }
function doubleZoom(event) {
  if (suppressDoubleClick) return
  const target = fitScale.value < .99 ? 1 : 2
  if (transform.scale >= target - .01) fit()
  else zoomTo(target, point(event))
}
function rotate() {
  if (status.value !== 'ready') return
  transform.angle = (transform.angle + 90) % 360
  fit()
}
function wheel(event) {
  if (status.value !== 'ready') return
  event.preventDefault()
  const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.height : 1)
  zoomTo(transform.scale * Math.exp(-clamp(delta, -240, 240) * .0025), point(event))
}
function notify(text) {
  toast.value = text
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { toast.value = '' }, 2100)
}
function clearGesture() {
  for (const id of pointers.keys()) {
    if (stage.value?.hasPointerCapture(id)) stage.value.releasePointerCapture(id)
  }
  pointers.clear()
  gesture.value = 'idle'
  dragStart = null
  pinchStart = null
}
function choose(next) {
  clearGesture()
  index.value = ((next % images.value.length) + images.value.length) % images.value.length
  showHelp.value = false
}
function step(delta) { if (images.value.length > 1) choose(index.value + delta) }
function close() {
  if (showHelp.value) { showHelp.value = false; return }
  visible.value = false
}
function open(next = 0) { choose(next); visible.value = true }
function measure() {
  if (!stage.value) return
  const width = stage.value.clientWidth
  const height = stage.value.clientHeight
  const ratioX = width / viewport.width
  const ratioY = height / viewport.height
  viewport.width = width
  viewport.height = height
  if (transform.fit) fit()
  else { transform.x *= ratioX; transform.y *= ratioY; constrain() }
}
function loaded(event) {
  const element = event?.currentTarget || image.value
  if (!element || element !== image.value || !element.naturalWidth) return
  natural.width = element.naturalWidth
  natural.height = element.naturalHeight
  status.value = 'ready'
  fit()
}
function failed(event) {
  if (event.currentTarget === image.value) status.value = 'error'
}
const retryVersion = ref(0)
function retry() { status.value = 'loading'; retryVersion.value += 1 }
function midpoint(points) { return { x: (points[0].x + points[1].x) / 2, y: (points[0].y + points[1].y) / 2 } }
function distance(points) { return Math.hypot(points[1].x - points[0].x, points[1].y - points[0].y) }
function beginPan(event) {
  dragStart = { clientX: event.clientX, clientY: event.clientY, x: transform.x, y: transform.y, time: Date.now(), target: event.target, canPan: canPan.value, type: event.pointerType }
}
function pointerDown(event) {
  if (event.button !== 0 && event.pointerType === 'mouse') return
  if (event.target.closest('button') || status.value !== 'ready') return
  const pos = point(event)
  pointers.set(event.pointerId, pos)
  stage.value.setPointerCapture(event.pointerId)
  if (pointers.size === 1) {
    moved = false
    hadPinch = false
    suppressDoubleClick = false
    beginPan(event)
    gesture.value = canPan.value ? 'pan' : 'pending'
  } else if (pointers.size === 2) {
    const points = [...pointers.values()]
    pinchStart = { distance: Math.max(1, distance(points)), center: midpoint(points), scale: transform.scale, x: transform.x, y: transform.y }
    hadPinch = true
    moved = true
    gesture.value = 'pinch'
  }
}
function pointerMove(event) {
  if (!pointers.has(event.pointerId)) return
  pointers.set(event.pointerId, point(event))
  if (pointers.size >= 2 && pinchStart) {
    const points = [...pointers.values()].slice(0, 2)
    const center = midpoint(points)
    const scale = clamp(pinchStart.scale * distance(points) / pinchStart.distance, minScale.value, 8)
    const ratio = scale / pinchStart.scale
    transform.scale = scale
    transform.x = center.x - (pinchStart.center.x - pinchStart.x) * ratio
    transform.y = center.y - (pinchStart.center.y - pinchStart.y) * ratio
    transform.fit = false
    constrain()
  } else if (dragStart) {
    const dx = event.clientX - dragStart.clientX
    const dy = event.clientY - dragStart.clientY
    if (Math.hypot(dx, dy) > 6) moved = true
    if (canPan.value) {
      transform.x = dragStart.x + dx
      transform.y = dragStart.y + dy
      constrain()
    }
  }
}
function pointerUp(event) {
  if (!pointers.has(event.pointerId)) return
  const start = dragStart
  const dx = start ? event.clientX - start.clientX : 0
  const dy = start ? event.clientY - start.clientY : 0
  pointers.delete(event.pointerId)
  if (stage.value.hasPointerCapture(event.pointerId)) stage.value.releasePointerCapture(event.pointerId)
  if (pointers.size === 1) {
    const pos = [...pointers.values()][0]
    const rect = stage.value.getBoundingClientRect()
    beginPan({ clientX: pos.x + rect.left + rect.width / 2, clientY: pos.y + rect.top + rect.height / 2, target: stage.value, pointerType: event.pointerType })
    pinchStart = null
    return
  }
  if (pointers.size) return
  gesture.value = 'idle'
  if (!hadPinch && start) {
    if (start.type === 'touch' && !start.canPan && Math.abs(dx) > 65 && Math.abs(dx) > Math.abs(dy) * 1.5 && Date.now() - start.time < 650) {
      step(dx < 0 ? 1 : -1)
    } else if (!moved && start.target === stage.value && event.target === stage.value && Date.now() - start.time < 450) {
      visible.value = false
    } else if (!moved && start.type === 'touch' && start.target === image.value) {
      const now = Date.now()
      if (lastTouchTap && now - lastTouchTap.time < 310 && Math.hypot(event.clientX - lastTouchTap.x, event.clientY - lastTouchTap.y) < 28) {
        doubleZoom(event)
        suppressDoubleClick = true
        lastTouchTap = null
      } else lastTouchTap = { time: now, x: event.clientX, y: event.clientY }
    }
  }
  dragStart = null
  pinchStart = null
}
function cancelPointer(event) {
  if (pointers.has(event.pointerId)) { hadPinch = true; moved = true; clearGesture() }
}
function keydown(event) {
  if (!visible.value || event.isComposing) return
  if (event.key === 'Tab') {
    const focusables = [...dialog.value.querySelectorAll('button:not(:disabled), [tabindex="0"]')].filter(el => el.getClientRects().length)
    const first = focusables[0]
    const last = focusables.at(-1)
    if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.value)) { event.preventDefault(); last?.focus() }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
    event.stopPropagation()
    return
  }
  if (event.ctrlKey || event.metaKey || event.altKey) return
  let handled = true
  if (event.key === 'Escape') close()
  else if (event.key === '?') showHelp.value = !showHelp.value
  else if (showHelp.value) return
  else if (event.shiftKey && event.key.startsWith('Arrow')) {
    const amount = 60
    if (event.key === 'ArrowLeft') transform.x += amount
    if (event.key === 'ArrowRight') transform.x -= amount
    if (event.key === 'ArrowUp') transform.y += amount
    if (event.key === 'ArrowDown') transform.y -= amount
    constrain()
  } else if (event.key === 'ArrowLeft') step(-1)
  else if (event.key === 'ArrowRight') step(1)
  else if (event.key === '+' || event.key === '=') zoomBy(1.25)
  else if (event.key === '-') zoomBy(.8)
  else if (event.key === '0') fit()
  else if (event.key === '1') zoomTo(1)
  else if (event.key.toLowerCase() === 'r') rotate()
  else handled = false
  if (handled) { event.preventDefault(); event.stopPropagation() }
}
function importFiles(event) {
  const files = [...(event.target.files || [])].filter(file => file.type.startsWith('image/'))
  if (!files.length) return
  const first = images.value.length
  const imported = files.map((file, i) => {
    const src = URL.createObjectURL(file)
    importedUrls.add(src)
    return { id: `local-${Date.now()}-${i}`, name: file.name, src, label: file.name, description: '本地图片 · 仅在浏览器内读取', kind: '本地图片' }
  })
  images.value = [...images.value, ...imported]
  open(first)
  notify(`已打开 ${files.length} 张本地图片`)
  event.target.value = ''
}
watch([visible, () => active.value?.id], async ([isVisible]) => {
  clearGesture()
  observer?.disconnect()
  if (!isVisible) {
    showHelp.value = false
    if (locked) { document.body.style.overflow = originalOverflow; locked = false }
    await nextTick()
    if (previousFocus?.isConnected) previousFocus.focus()
    else document.querySelector('#open-preview')?.focus()
    return
  }
  if (!locked) {
    previousFocus = document.activeElement
    originalOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    locked = true
  }
  status.value = 'loading'
  natural.width = 0
  natural.height = 0
  Object.assign(transform, { scale: 1, x: 0, y: 0, angle: 0, fit: true })
  lastTouchTap = null
  await nextTick()
  if (!stage.value) return
  measure()
  observer = new ResizeObserver(measure)
  observer.observe(stage.value)
  dialog.value.focus()
  if (image.value?.complete && image.value.naturalWidth) loaded()
}, { immediate: true, flush: 'post' })
onMounted(() => {
  document.addEventListener('keydown', keydown, true)
  window.addEventListener('blur', clearGesture)
})
onBeforeUnmount(() => {
  observer?.disconnect()
  clearGesture()
  clearTimeout(toastTimer)
  document.removeEventListener('keydown', keydown, true)
  window.removeEventListener('blur', clearGesture)
  if (locked) document.body.style.overflow = originalOverflow
  for (const url of importedUrls) URL.revokeObjectURL(url)
})
</script>

<template>
  <main class="preview-page" :inert="visible">
    <nav class="page-nav"><span class="brand"><span class="brand-mark">G</span> GuaDa <span class="nav-divider"></span><span>交互实验室</span></span><span class="prototype-label">临时预览 · 图片查看器</span></nav>
    <section class="intro">
      <span class="eyebrow">IMAGE VIEWER / INTERACTIVE PREVIEW</span>
      <h1>每一处细节，<br>都值得看清。</h1>
      <p>从对话中的一张图片开始，自然地缩放、移动、探索。</p>
      <div class="intro-actions"><button id="open-preview" class="primary-button" @click="open(0)"><ImageIcon />打开图片预览<ChevronRight /></button><button v-if="showLocalImagePicker" class="secondary-button" @click="picker.click()"><FolderOpen />选择本地图片</button></div>
      <div class="feature-notes"><span>鼠标定点缩放</span><span>抓取拖动</span><span>双指捏合</span><span>键盘操作</span></div>
    </section>
    <section class="sample-section">
      <div class="section-heading"><div><span class="eyebrow">TRY DIFFERENT IMAGES</span><h2>选一张，试试看</h2></div><span v-if="showLocalImagePicker">也可以打开自己的图片 · 文件不会上传</span></div>
      <div class="sample-grid"><button v-for="(item, i) in images" :key="item.id" class="sample-card" @click="open(i)"><div class="sample-visual" :class="{ checkered: item.id === 'transparent' }"><img :src="item.src" :alt="item.label" draggable="false"><span class="sample-open"><ImageIcon />预览</span></div><div class="sample-caption"><strong>{{ item.label }}</strong><span>{{ item.kind }}</span><p>{{ item.description }}</p></div></button></div>
    </section>
    <footer class="page-footer"><span>GuaDa · 图片交互方案预览</span><span>示例为内置原创 SVG</span></footer>
    <input v-if="showLocalImagePicker" ref="picker" type="file" accept="image/*" multiple hidden @change="importFiles">
  </main>

  <Teleport to="body">
    <div v-if="visible" ref="dialog" class="viewer" :class="{ 'viewer--light': light, 'viewer--thumbs': showThumbnails }" role="dialog" aria-modal="true" aria-label="图片查看器交互预览" tabindex="-1" :data-rotation="transform.angle" :data-offset-x="Math.round(transform.x)" :data-offset-y="Math.round(transform.y)" :data-status="status">
      <header class="viewer-header">
        <div class="viewer-file"><span class="file-symbol"><ImageIcon /></span><div class="file-details"><div class="file-name">{{ active.name }}<span class="demo-tag">预览</span></div><div class="file-meta"><span>{{ index + 1 }} <span class="subtle">/ {{ images.length }}</span></span><span class="meta-dot">·</span><span v-if="natural.width">{{ natural.width }} × {{ natural.height }}</span><span v-else>正在读取图片</span><span v-if="transform.angle" class="rotation-meta">· {{ transform.angle }}°</span></div></div></div>
        <div class="header-actions"><button class="icon-button theme-button" :aria-label="light ? '切换深色背景' : '切换浅色背景'" :title="light ? '切换深色背景' : '切换浅色背景'" @click="light = !light"><span class="theme-disc"></span></button><button v-if="showLocalImagePicker" class="icon-button" aria-label="选择本地图片" title="选择本地图片" @click="picker.click()"><FolderOpen /></button><span class="control-divider"></span><button class="icon-button close-button" aria-label="关闭预览" title="关闭预览 (Esc)" @click="visible = false"><Dismiss /></button></div>
      </header>

      <div ref="stage" class="image-stage" :class="{ 'can-pan': canPan, 'is-grabbing': gesture === 'pan' || gesture === 'pinch', 'is-transparent': active.id === 'transparent' }" data-testid="image-stage" @wheel="wheel" @pointerdown="pointerDown" @pointermove="pointerMove" @pointerup="pointerUp" @pointercancel="cancelPointer" @lostpointercapture="cancelPointer" @dblclick="doubleZoom" @contextmenu.prevent>
        <img ref="image" :key="`${active.id}-${retryVersion}`" class="main-image" :src="active.src" :alt="active.label" :style="pictureStyle" draggable="false" @load="loaded" @error="failed">
        <div v-if="status === 'loading'" class="image-state" role="status"><span class="spinner"></span><span>正在展开图片…</span></div>
        <div v-else-if="status === 'error'" class="image-state" role="alert"><ImageIcon /><strong>这张图片暂时无法显示</strong><span>可以重新加载，或切换到其他图片</span><button class="secondary-button" @click.stop="retry"><Retry />重新加载</button></div>
      </div>

      <button v-if="images.length > 1" class="nav-arrow nav-prev" aria-label="上一张图片" title="上一张 (←)" @click="step(-1)"><ChevronLeft /></button>
      <button v-if="images.length > 1" class="nav-arrow nav-next" aria-label="下一张图片" title="下一张 (→)" @click="step(1)"><ChevronRight /></button>

      <footer class="viewer-bottom">
        <div class="interaction-hint" aria-hidden="true"><span class="hint-dot"></span><span class="desktop-hint">{{ canPan ? '拖动查看细节' : '滚轮缩放' }}</span><span class="touch-hint">双指缩放</span><span class="hint-separator">·</span>双击{{ transform.scale >= (fitScale < .99 ? 1 : 2) - .01 ? '还原' : '放大' }}<span class="hint-separator">·</span><span class="desktop-hint">← → 切换</span><span class="touch-hint">滑动切换</span></div>
        <div class="toolbar-row">
          <div class="toolbar">
            <button class="icon-button" aria-label="缩小" title="缩小 (-)" :disabled="status !== 'ready' || transform.scale <= minScale + .0001" @click="zoomBy(.8)"><ZoomOut /></button>
            <button class="zoom-value" aria-label="切换原始尺寸" title="原始尺寸 (1)" :disabled="status !== 'ready'" @click="zoomTo(1)"><output aria-live="polite">{{ percent }}</output></button>
            <button class="icon-button" aria-label="放大" title="放大 (+)" :disabled="status !== 'ready' || transform.scale >= 8" @click="zoomBy(1.25)"><ZoomIn /></button>
            <span class="control-divider"></span>
            <button class="tool-button" :class="{ active: transform.fit }" aria-label="适应窗口" title="适应窗口 (0)" :disabled="status !== 'ready'" @click="fit"><Fit /><span>适应</span></button>
            <button class="tool-button original-button" :class="{ active: !transform.fit && Math.abs(transform.scale - 1) < .001 }" aria-label="原始尺寸" title="原始尺寸 (1)" :disabled="status !== 'ready'" @click="zoomTo(1)"><span class="one-to-one">1:1</span><span>原图</span></button>
            <span class="control-divider"></span>
            <button class="icon-button" aria-label="顺时针旋转" title="顺时针旋转 (R)" :disabled="status !== 'ready'" @click="rotate"><Rotate /></button>
          </div>
          <div class="secondary-tools"><button class="icon-button" :class="{ active: showThumbnails }" aria-label="显示缩略图" :aria-pressed="showThumbnails" title="缩略图导航" @click="showThumbnails = !showThumbnails"><Grid /></button><button class="icon-button help-button" :class="{ active: showHelp }" aria-label="操作帮助" :aria-expanded="showHelp" title="操作帮助 (?)" @click="showHelp = !showHelp"><Keyboard /></button></div>
        </div>
        <div v-if="showThumbnails" class="thumbnail-strip" aria-label="图片缩略图导航"><button v-for="(item, i) in images" :key="item.id" class="thumbnail" :class="{ selected: i === index }" :aria-label="`查看第 ${i + 1} 张：${item.label}`" :aria-current="i === index ? 'true' : undefined" @click="choose(i)"><img :src="item.src" alt="" draggable="false"><span>{{ i + 1 }}</span></button></div>
      </footer>

      <div v-if="showHelp" class="help-panel" role="region" aria-label="图片操作帮助"><div class="help-heading"><strong>随手操作，自在查看</strong><button class="icon-button" aria-label="关闭帮助" @click="showHelp = false"><Dismiss /></button></div><div class="shortcut"><span>放大 / 缩小</span><span><kbd>+</kbd><kbd>−</kbd></span></div><div class="shortcut"><span>适应窗口 / 原始尺寸</span><span><kbd>0</kbd><kbd>1</kbd></span></div><div class="shortcut"><span>切换图片</span><span><kbd>←</kbd><kbd>→</kbd></span></div><div class="shortcut"><span>旋转 / 关闭</span><span><kbd>R</kbd><kbd>Esc</kbd></span></div><div class="shortcut"><span>平移图片</span><span><kbd>Shift</kbd> + 方向键</span></div><p>滚轮围绕指针缩放，放大后拖动图片。<br>触屏支持双指捏合，适应状态下左右滑动切图。</p></div>
      <div class="viewer-signature" aria-hidden="true">GUADA <span>/</span> IMAGE VIEWER</div>
    </div>
    <Transition name="toast"><div v-if="toast" class="toast-message" role="status">{{ toast }}</div></Transition>
  </Teleport>
</template>
