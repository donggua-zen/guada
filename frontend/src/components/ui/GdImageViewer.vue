<script lang="ts">
let viewerOrder = 0
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch, type CSSProperties } from 'vue'
import {
  Dismiss20Regular, ChevronLeft20Regular, ChevronRight20Regular,
  ZoomIn20Regular, ZoomOut20Regular, ArrowRotateClockwise20Regular,
  FullScreenMaximize20Regular, Keyboard20Regular, Grid20Regular,
  Image20Regular, ArrowSync20Regular,
} from '@vicons/fluent'
import { t } from '@/locales'
import { useFullscreen } from '@/composables/useFullscreen'
import { isTouchDevice } from '@/composables/useDevice'
import { acquireOverlayZIndex, lockBodyScroll, unlockBodyScroll } from './gdOverlayState'
import { imageDisplayName, normalizeImageIndex } from './imageViewerGeometry'
import { useImageViewerTransform } from './useImageViewerTransform'

// Existing urls / v-model:visible callers share the same interactive viewer.
defineOptions({ inheritAttrs: false })
const props = withDefaults(defineProps<{
  urls: string[]
  visible: boolean
  initialIndex?: number
  closeOnClickModal?: boolean
  closeOnPressEscape?: boolean
}>(), { initialIndex: 0, closeOnClickModal: true, closeOnPressEscape: true })
const emit = defineEmits<{
  'update:visible': [value: boolean]
  close: []
}>()

const root = ref<HTMLElement | null>(null)
const stage = ref<HTMLElement | null>(null)
const image = ref<HTMLImageElement | null>(null)
const thumbnailStrip = ref<HTMLElement | null>(null)
const currentIndex = ref(normalizeImageIndex(props.initialIndex, props.urls.length))
const currentUrl = computed(() => props.urls[currentIndex.value] || '')
const status = ref<'loading' | 'ready' | 'error'>('loading')
const ready = computed(() => status.value === 'ready')
const retryVersion = ref(0)
const light = ref(false)
const showThumbnails = ref(false)
const showHelp = ref(false)
const zIndex = ref(3000)
const closing = ref(false)
let activated = false
let previousFocus: HTMLElement | null = null
let resizeObserver: ResizeObserver | null = null
let preloads: HTMLImageElement[] = []
let lifecycle = 0
let loadVersion = 0

const controls = useImageViewerTransform({
  stage, ready,
  onStep: step,
  onBackdrop: () => { if (props.closeOnClickModal) close() },
})
const { natural, view, gesture, canPan, minScale, doubleWillFit } = controls
const displayName = computed(() => imageDisplayName(currentUrl.value) || t('common.viewer.imageLabel', { index: currentIndex.value + 1 }))
const percent = computed(() => `${Math.round(view.scale * 100)}%`)
const pictureStyle = computed<CSSProperties>(() => ({
  width: `${natural.width || 1}px`, height: `${natural.height || 1}px`,
  marginLeft: `${-(natural.width || 1) / 2}px`, marginTop: `${-(natural.height || 1) / 2}px`,
  transform: `translate3d(${view.x}px, ${view.y}px, 0) rotate(${view.rotation}deg) scale(${view.scale})`,
  visibility: ready.value ? 'visible' : 'hidden',
}))
const { isFullscreen } = useFullscreen()
const platform = typeof window !== 'undefined' ? window.electronAPI?.platform : undefined
const rootStyle = computed(() => ({
  zIndex: zIndex.value,
  '--viewer-title-inset': platform === 'win32' && !isFullscreen.value ? '36px' : '0px',
  '--viewer-mac-inset': platform === 'darwin' && !isFullscreen.value ? '78px' : '0px',
}))

function close() {
  if (!props.visible || closing.value) return
  closing.value = true
  controls.cancelGesture()
  emit('update:visible', false)
  emit('close')
}
function step(delta: number) {
  if (props.urls.length < 2 || closing.value) return
  controls.cancelGesture()
  currentIndex.value = normalizeImageIndex(currentIndex.value + delta, props.urls.length)
  showHelp.value = false
}
function choose(index: number) {
  controls.cancelGesture()
  currentIndex.value = normalizeImageIndex(index, props.urls.length)
  showHelp.value = false
}
function retry() { retryVersion.value += 1 }
function clearPreloads() {
  for (const preload of preloads) preload.removeAttribute('src')
  preloads = []
}
function preloadNeighbours() {
  clearPreloads()
  if (!ready.value || props.urls.length < 2) return
  const urls = new Set([-1, 1].map(delta => props.urls[normalizeImageIndex(currentIndex.value + delta, props.urls.length)]))
  for (const url of urls) {
    if (!url || url === currentUrl.value) continue
    const preload = new Image()
    preload.src = url
    preloads.push(preload)
  }
}
function loaded(event?: Event) {
  const target = event?.currentTarget as HTMLImageElement | null || image.value
  if (!props.visible || target !== image.value || !target?.naturalWidth) return
  controls.setNatural(target.naturalWidth, target.naturalHeight)
  status.value = 'ready'
  preloadNeighbours()
}
function failed(event: Event) {
  if (event.currentTarget === image.value && props.visible) status.value = 'error'
}

/** Compare actual visible modal layers, including dialogs opened above this viewer. */
function layerOf(element: HTMLElement): number {
  let layer = 0
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    const value = Number.parseInt(getComputedStyle(node).zIndex, 10)
    if (Number.isFinite(value)) layer = Math.max(layer, value)
  }
  return layer
}
function isTopViewer(): boolean {
  if (!root.value || !activated) return false
  const ownLayer = layerOf(root.value)
  for (const modal of document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]')) {
    if (modal === root.value || root.value.contains(modal) || !modal.getClientRects().length) continue
    const style = getComputedStyle(modal)
    if (style.visibility === 'hidden' || style.display === 'none') continue
    const layer = layerOf(modal)
    if (layer > ownLayer || (layer === ownLayer && !!(root.value.compareDocumentPosition(modal) & Node.DOCUMENT_POSITION_FOLLOWING))) return false
  }
  return true
}
function focusRoot(event?: FocusEvent) {
  if (closing.value || !isTopViewer() || root.value?.contains(event?.target as Node)) return
  root.value?.focus({ preventScroll: true })
}
function handleKeydown(event: KeyboardEvent) {
  if (!isTopViewer()) return
  // Capture before lower dialogs and app shortcuts; only the visually top modal responds.
  event.stopImmediatePropagation()
  if (closing.value || !props.visible) { event.preventDefault(); return }
  if (event.key === 'Tab') {
    const buttons = [...root.value!.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')].filter(button => button.getClientRects().length)
    // 用下标取末项而不是 `at(-1)`：tsconfig 的 lib 是 ES2020，`Array.prototype.at`
    // 属 ES2022，类型检查会报 TS2550（运行时虽可用，但会让 vue-tsc 整体失败）。
    const first = buttons[0], last = buttons[buttons.length - 1]
    const focused = document.activeElement
    if (event.shiftKey && (focused === first || focused === root.value || !root.value!.contains(focused))) {
      event.preventDefault(); last?.focus()
    } else if (!event.shiftKey && (focused === last || focused === root.value || !root.value!.contains(focused))) {
      event.preventDefault(); first?.focus()
    }
    return
  }
  if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return
  if (event.key === 'Escape') {
    event.preventDefault()
    if (event.repeat) return
    if (showHelp.value) showHelp.value = false
    else if (props.closeOnPressEscape) close()
    return
  }
  if (event.key === '?') { event.preventDefault(); showHelp.value = !showHelp.value; return }
  if (showHelp.value) return
  let handled = true
  if (event.shiftKey && event.key.startsWith('Arrow')) {
    if (event.key === 'ArrowLeft') controls.panBy(60, 0)
    if (event.key === 'ArrowRight') controls.panBy(-60, 0)
    if (event.key === 'ArrowUp') controls.panBy(0, 60)
    if (event.key === 'ArrowDown') controls.panBy(0, -60)
  } else if (event.key === 'ArrowLeft') step(-1)
  else if (event.key === 'ArrowRight') step(1)
  else if (event.key === '+' || event.key === '=') controls.zoomBy(1.25)
  else if (event.key === '-') controls.zoomBy(.8)
  else if (event.key === '0') { if (ready.value) controls.fit() }
  else if (event.key === '1') controls.zoomTo(1)
  else if (event.key.toLowerCase() === 'r') controls.rotate()
  else handled = false
  if (handled) event.preventDefault()
}

async function activate() {
  const version = ++lifecycle
  closing.value = false
  if (!activated) {
    activated = true
    previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const customLayer = Number.parseInt(getComputedStyle(document.documentElement).getPropertyValue('--gd-z-viewer'), 10) || 3000
    zIndex.value = Math.max(customLayer + ++viewerOrder, acquireOverlayZIndex())
    lockBodyScroll()
    document.addEventListener('keydown', handleKeydown, true)
    document.addEventListener('focusin', focusRoot, true)
    window.addEventListener('blur', controls.cancelGesture)
  }
  await nextTick()
  if (version !== lifecycle || !props.visible || !stage.value) return
  controls.measure()
  resizeObserver?.disconnect()
  resizeObserver = new ResizeObserver(controls.measure)
  resizeObserver.observe(stage.value)
  focusRoot()
}
function release() {
  if (!activated) return
  activated = false
  ++lifecycle
  resizeObserver?.disconnect()
  resizeObserver = null
  controls.cancelGesture()
  clearPreloads()
  document.removeEventListener('keydown', handleKeydown, true)
  document.removeEventListener('focusin', focusRoot, true)
  window.removeEventListener('blur', controls.cancelGesture)
  unlockBodyScroll()
  const previous = previousFocus
  previousFocus = null
  const active = document.activeElement
  if (previous?.isConnected && (active === document.body || active === root.value || root.value?.contains(active))) {
    const otherModal = [...document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]')]
      .filter(modal => modal !== root.value && modal.getClientRects().length)
      .sort((a, b) => layerOf(b) - layerOf(a))[0]
    if (!otherModal || otherModal.contains(previous)) previous.focus({ preventScroll: true })
    else otherModal.focus({ preventScroll: true })
  }
}
function afterLeave() { if (!props.visible) release() }

watch(() => props.visible, value => {
  if (value) {
    currentIndex.value = normalizeImageIndex(props.initialIndex, props.urls.length)
    showHelp.value = false
    if (!props.urls.length) { close(); return }
    void activate()
  } else {
    closing.value = true
    controls.cancelGesture()
    clearPreloads()
  }
}, { immediate: true, flush: 'post' })
watch(() => [props.urls.slice(), props.initialIndex] as const, ([urls, initial], previous) => {
  if (!props.visible) return
  if (!urls.length) { close(); return }
  const [oldUrls, oldInitial] = previous
  const oldUrl = oldUrls[currentIndex.value]
  const retained = oldUrl ? urls.indexOf(oldUrl) : -1
  currentIndex.value = initial !== oldInitial
    ? normalizeImageIndex(initial, urls.length)
    : retained >= 0 ? retained : Math.min(currentIndex.value, urls.length - 1)
})
watch([() => props.visible, currentUrl, currentIndex, retryVersion], async ([visible]) => {
  const version = ++loadVersion
  clearPreloads()
  if (!visible) return
  status.value = 'loading'
  controls.reset()
  await nextTick()
  if (version !== loadVersion || !props.visible) return
  if (image.value?.complete) {
    if (image.value.naturalWidth) loaded()
    else status.value = 'error'
  }
}, { immediate: true, flush: 'post' })
watch([currentIndex, showThumbnails], async () => {
  await nextTick()
  thumbnailStrip.value?.querySelector<HTMLElement>('[aria-current="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
})
onBeforeUnmount(release)
</script>

<template>
  <Teleport to="body">
    <Transition name="l-viewer-fade" @after-leave="afterLeave">
      <div v-if="visible && urls.length" ref="root" class="l-viewer gd-image-viewer"
        :class="{ 'l-viewer--light': light, 'l-viewer--thumbs': showThumbnails }" :style="rootStyle"
        role="dialog" aria-modal="true" :aria-label="t('common.imagePreview')" tabindex="-1"
        :data-status="status" :data-rotation="view.rotation" :data-offset-x="Math.round(view.x)" :data-offset-y="Math.round(view.y)">
        <header class="l-viewer__bar">
          <div class="l-viewer__file"><span class="l-viewer__file-icon"><Image20Regular /></span><div class="l-viewer__file-details">
            <div class="l-viewer__name">{{ displayName }}</div>
            <div class="l-viewer__meta"><span class="l-viewer__counter">{{ currentIndex + 1 }} / {{ urls.length }}</span><span v-if="natural.width">· {{ natural.width }} × {{ natural.height }}</span><span v-if="view.rotation">· {{ view.rotation }}°</span></div>
          </div></div>
          <div class="l-viewer__header-actions">
            <button type="button" class="l-viewer__btn" :aria-label="t(light ? 'common.viewer.darkBackground' : 'common.viewer.lightBackground')" :title="t(light ? 'common.viewer.darkBackground' : 'common.viewer.lightBackground')" @click="light = !light"><span class="l-viewer__theme-disc" /></button>
            <span class="l-viewer__divider" />
            <button type="button" class="l-viewer__btn l-viewer__close" :aria-label="t('common.close')" :title="`${t('common.close')} (Esc)`" @click="close"><Dismiss20Regular /></button>
          </div>
        </header>
        <div ref="stage" class="l-viewer__stage" :class="{ 'can-pan': canPan, 'is-grabbing': gesture === 'pan' || gesture === 'pinch' }"
          @wheel="controls.onWheel" @pointerdown="controls.onPointerDown" @pointermove="controls.onPointerMove"
          @pointerup="controls.onPointerUp" @pointercancel="controls.onPointerCancel" @lostpointercapture="controls.onPointerCancel"
          @dblclick="controls.onDoubleClick" @dragstart.prevent>
          <img ref="image" :key="`${currentUrl}-${currentIndex}-${retryVersion}`" :src="currentUrl" class="l-viewer__img" :alt="displayName" :style="pictureStyle" draggable="false" @load="loaded" @error="failed">
          <div v-if="status === 'loading'" class="l-viewer__state" role="status"><span class="l-viewer__spinner" aria-hidden="true" /><span>{{ t('common.viewer.loading') }}</span></div>
          <div v-else-if="status === 'error'" class="l-viewer__state" role="alert"><Image20Regular /><strong>{{ t('common.imageLoadFailed') }}</strong><span>{{ t('common.viewer.errorHint') }}</span><button type="button" class="l-viewer__retry" @click.stop="retry"><ArrowSync20Regular />{{ t('common.viewer.retry') }}</button></div>
        </div>
        <button v-if="urls.length > 1" type="button" class="l-viewer__nav l-viewer__nav--prev" :aria-label="t('common.prevImage')" :title="`${t('common.prevImage')} (←)`" @click="step(-1)"><ChevronLeft20Regular /></button>
        <button v-if="urls.length > 1" type="button" class="l-viewer__nav l-viewer__nav--next" :aria-label="t('common.nextImage')" :title="`${t('common.nextImage')} (→)`" @click="step(1)"><ChevronRight20Regular /></button>
        <footer class="l-viewer__bottom">
          <div class="l-viewer__hint" aria-hidden="true"><span class="l-viewer__hint-dot" />{{ t(isTouchDevice ? 'common.viewer.pinchHint' : canPan ? 'common.viewer.panHint' : 'common.viewer.wheelHint') }}<span>·</span>{{ t(isTouchDevice ? (doubleWillFit ? 'common.viewer.doubleTapFitHint' : 'common.viewer.doubleTapZoomHint') : (doubleWillFit ? 'common.viewer.doubleFitHint' : 'common.viewer.doubleZoomHint')) }}<template v-if="urls.length > 1"><span>·</span>{{ t(isTouchDevice ? 'common.viewer.swipeHint' : 'common.viewer.keyHint') }}</template></div>
          <div class="l-viewer__toolbar-row"><div class="l-viewer__toolbar">
            <button type="button" class="l-viewer__btn" :aria-label="t('common.viewer.zoomOut')" :title="`${t('common.viewer.zoomOut')} (-)`" :disabled="!ready || view.scale <= minScale + .0001" @click="controls.zoomBy(.8)"><ZoomOut20Regular /></button>
            <button type="button" class="l-viewer__zoom" :aria-label="t('common.viewer.originalSize')" :title="`${t('common.viewer.originalSize')} (1)`" :disabled="!ready" @click="controls.zoomTo(1)"><output>{{ percent }}</output></button>
            <button type="button" class="l-viewer__btn" :aria-label="t('common.viewer.zoomIn')" :title="`${t('common.viewer.zoomIn')} (+)`" :disabled="!ready || view.scale >= 8" @click="controls.zoomBy(1.25)"><ZoomIn20Regular /></button>
            <span class="l-viewer__divider" />
            <button type="button" class="l-viewer__tool" :class="{ active: view.fitted }" :aria-label="t('common.viewer.fitWindow')" :title="`${t('common.viewer.fitWindow')} (0)`" :disabled="!ready" @click="controls.fit"><FullScreenMaximize20Regular /><span>{{ t('common.viewer.fit') }}</span></button>
            <button type="button" class="l-viewer__tool" :class="{ active: !view.fitted && Math.abs(view.scale - 1) < .001 }" :aria-label="t('common.viewer.originalSize')" :title="`${t('common.viewer.originalSize')} (1)`" :disabled="!ready" @click="controls.zoomTo(1)"><span class="l-viewer__one-to-one">1:1</span><span>{{ t('common.viewer.original') }}</span></button>
            <span class="l-viewer__divider" />
            <button type="button" class="l-viewer__btn" :aria-label="t('common.viewer.rotate')" :title="`${t('common.viewer.rotate')} (R)`" :disabled="!ready" @click="controls.rotate"><ArrowRotateClockwise20Regular /></button>
          </div><div class="l-viewer__secondary-tools">
            <button v-if="urls.length > 1" type="button" class="l-viewer__btn" :class="{ active: showThumbnails }" :aria-label="t('common.viewer.thumbnails')" :title="t('common.viewer.thumbnails')" :aria-pressed="showThumbnails" @click="showThumbnails = !showThumbnails"><Grid20Regular /></button>
            <button type="button" class="l-viewer__btn" :class="{ active: showHelp }" :aria-label="t('common.viewer.help')" :title="`${t('common.viewer.help')} (?)`" :aria-expanded="showHelp" @click="showHelp = !showHelp"><Keyboard20Regular /></button>
          </div></div>
          <div v-if="showThumbnails && urls.length > 1" ref="thumbnailStrip" class="l-viewer__thumbnails" :aria-label="t('common.viewer.thumbnails')"><button v-for="(url, index) in urls" :key="`${index}-${url}`" type="button" class="l-viewer__thumbnail" :class="{ selected: index === currentIndex }" :aria-label="t('common.viewer.thumbnailLabel', { index: index + 1 })" :aria-current="index === currentIndex ? 'true' : undefined" @click="choose(index)"><Image20Regular class="l-viewer__thumbnail-fallback" /><img :src="url" alt="" loading="lazy" draggable="false" @error="($event.target as HTMLImageElement).style.visibility = 'hidden'"><span>{{ index + 1 }}</span></button></div>
        </footer>
        <div v-if="showHelp" class="l-viewer__help" role="region" :aria-label="t('common.viewer.help')"><div class="l-viewer__help-heading"><strong>{{ t('common.viewer.helpTitle') }}</strong><button type="button" class="l-viewer__btn" :aria-label="t('common.viewer.closeHelp')" @click="showHelp = false"><Dismiss20Regular /></button></div>
          <div class="l-viewer__shortcut"><span>{{ t('common.viewer.zoomShortcut') }}</span><span><kbd>+</kbd><kbd>−</kbd></span></div>
          <div class="l-viewer__shortcut"><span>{{ t('common.viewer.fitShortcut') }}</span><span><kbd>0</kbd><kbd>1</kbd></span></div>
          <div v-if="urls.length > 1" class="l-viewer__shortcut"><span>{{ t('common.viewer.navigateShortcut') }}</span><span><kbd>←</kbd><kbd>→</kbd></span></div>
          <div class="l-viewer__shortcut"><span>{{ t('common.viewer.rotateShortcut') }}</span><span><kbd>R</kbd><kbd>Esc</kbd></span></div>
          <div class="l-viewer__shortcut"><span>{{ t('common.viewer.panShortcut') }}</span><span><kbd>Shift</kbd> + {{ t('common.viewer.arrowKeys') }}</span></div>
          <p>{{ t('common.viewer.helpHint') }}</p>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped src="./imageViewer.css"></style>
