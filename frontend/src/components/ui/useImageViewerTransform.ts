import { computed, onBeforeUnmount, reactive, ref, type Ref } from 'vue'
import {
  clamp, constrainImageOffset, fitImageScale, zoomImageAt,
  type Point, type Size,
} from './imageViewerGeometry'

interface PanStart {
  clientX: number
  clientY: number
  offset: Point
  time: number
  background: boolean
  canPan: boolean
  pointerType: string
}

/** All positions are in stage CSS pixels; zoom anchors remain stable after rotation. */
export function useImageViewerTransform(options: {
  stage: Ref<HTMLElement | null>
  ready: Ref<boolean>
  onStep: (delta: number) => void
  onBackdrop: () => void
}) {
  const natural = reactive<Size>({ width: 0, height: 0 })
  const viewport = reactive<Size>({ width: 1, height: 1 })
  const view = reactive({ scale: 1, x: 0, y: 0, rotation: 0, fitted: true })
  const gesture = ref<'idle' | 'pending' | 'pan' | 'pinch'>('idle')
  const fitScale = computed(() => fitImageScale(natural, viewport, view.rotation))
  const minScale = computed(() => Math.min(.1, fitScale.value))
  const canPan = computed(() => {
    const swapped = view.rotation % 180 !== 0
    return (swapped ? natural.height : natural.width) * view.scale > viewport.width + 1
      || (swapped ? natural.width : natural.height) * view.scale > viewport.height + 1
  })
  const pointers = new Map<number, Point>()
  let pan: PanStart | null = null
  let pinch: { distance: number; center: Point; scale: number; offset: Point } | null = null
  let moved = false
  let hadPinch = false
  let lastTap: { time: number; x: number; y: number } | null = null
  let suppressDoubleClickUntil = 0
  let frame = 0
  let pendingMove: (() => void) | null = null

  function constrain() {
    const offset = constrainImageOffset({ x: view.x, y: view.y }, natural, viewport, view.scale, view.rotation)
    view.x = offset.x
    view.y = offset.y
  }
  function fit() {
    view.scale = fitScale.value
    view.x = 0
    view.y = 0
    view.fitted = true
  }
  function reset() {
    cancelGesture()
    lastTap = null
    suppressDoubleClickUntil = 0
    natural.width = natural.height = 0
    Object.assign(view, { scale: 1, x: 0, y: 0, rotation: 0, fitted: true })
  }
  function setNatural(width: number, height: number) {
    natural.width = width
    natural.height = height
    fit()
  }
  function measure() {
    const stage = options.stage.value
    if (!stage) return
    const width = stage.clientWidth
    const height = stage.clientHeight
    const oldWidth = viewport.width
    const oldHeight = viewport.height
    viewport.width = Math.max(1, width)
    viewport.height = Math.max(1, height)
    if (view.fitted) fit()
    else {
      view.x *= viewport.width / oldWidth
      view.y *= viewport.height / oldHeight
      constrain()
    }
  }
  function point(event: { clientX: number; clientY: number }): Point {
    const rect = options.stage.value!.getBoundingClientRect()
    return { x: event.clientX - rect.left - rect.width / 2, y: event.clientY - rect.top - rect.height / 2 }
  }
  function zoomTo(value: number, anchor: Point = { x: 0, y: 0 }) {
    if (!options.ready.value) return
    const scale = clamp(value, minScale.value, 8)
    const offset = zoomImageAt({ x: view.x, y: view.y }, anchor, view.scale, scale)
    view.x = offset.x
    view.y = offset.y
    view.scale = scale
    view.fitted = false
    constrain()
  }
  function zoomBy(factor: number) { zoomTo(view.scale * factor) }
  function rotate() {
    if (!options.ready.value) return
    view.rotation = (view.rotation + 90) % 360
    fit()
  }
  const doubleTarget = computed(() => fitScale.value < .99 ? 1 : 2)
  const doubleWillFit = computed(() => view.scale >= doubleTarget.value - .01)
  function doubleZoom(event: { clientX: number; clientY: number }) {
    if (!options.ready.value) return
    if (doubleWillFit.value) fit()
    else zoomTo(doubleTarget.value, point(event))
  }
  function onDoubleClick(event: MouseEvent) {
    if (Date.now() < suppressDoubleClickUntil || event.target === options.stage.value) return
    doubleZoom(event)
  }
  function onWheel(event: WheelEvent) {
    event.preventDefault()
    if (!options.ready.value) return
    const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.height : 1)
    zoomTo(view.scale * Math.exp(-clamp(delta, -240, 240) * .0025), point(event))
  }
  function flushMove() {
    if (frame) cancelAnimationFrame(frame)
    frame = 0
    const update = pendingMove
    pendingMove = null
    update?.()
  }
  function cancelGesture() {
    if (frame) cancelAnimationFrame(frame)
    frame = 0
    pendingMove = null
    const ids = [...pointers.keys()]
    pointers.clear()
    for (const id of ids) {
      if (options.stage.value?.hasPointerCapture(id)) options.stage.value.releasePointerCapture(id)
    }
    gesture.value = 'idle'
    pan = null
    pinch = null
    lastTap = null
  }
  function beginPan(event: { clientX: number; clientY: number; pointerType: string; target: EventTarget | null }) {
    pan = {
      clientX: event.clientX, clientY: event.clientY, offset: { x: view.x, y: view.y },
      time: Date.now(), background: event.target === options.stage.value,
      canPan: canPan.value, pointerType: event.pointerType,
    }
  }
  function onPointerDown(event: PointerEvent) {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    if ((event.target as HTMLElement).closest('button')) return
    // Background close remains available even if loading failed.
    if (!options.ready.value && event.target !== options.stage.value) return
    if (pointers.size >= 2) { hadPinch = true; return }
    pointers.set(event.pointerId, point(event))
    options.stage.value?.setPointerCapture(event.pointerId)
    if (pointers.size === 1) {
      moved = false
      hadPinch = false
      beginPan(event)
      gesture.value = canPan.value ? 'pan' : 'pending'
    } else {
      flushMove()
      const points = [...pointers.values()]
      const a = points[0]!, b = points[1]!
      pinch = { distance: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)), center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, scale: view.scale, offset: { x: view.x, y: view.y } }
      hadPinch = moved = true
      lastTap = null
      gesture.value = 'pinch'
    }
  }
  function onPointerMove(event: PointerEvent) {
    if (!pointers.has(event.pointerId)) return
    pointers.set(event.pointerId, point(event))
    const clientX = event.clientX, clientY = event.clientY
    pendingMove = () => {
      if (pointers.size === 2 && pinch && options.ready.value) {
        const points = [...pointers.values()]
        const a = points[0]!, b = points[1]!
        const center = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
        const scale = clamp(pinch.scale * Math.hypot(b.x - a.x, b.y - a.y) / pinch.distance, minScale.value, 8)
        const offset = zoomImageAt(pinch.offset, pinch.center, pinch.scale, scale)
        view.scale = scale
        view.x = offset.x + center.x - pinch.center.x
        view.y = offset.y + center.y - pinch.center.y
        view.fitted = false
        constrain()
      } else if (pan) {
        const dx = clientX - pan.clientX, dy = clientY - pan.clientY
        if (Math.hypot(dx, dy) > 6) moved = true
        if (pan.canPan && options.ready.value) {
          view.x = pan.offset.x + dx
          view.y = pan.offset.y + dy
          constrain()
        }
      }
    }
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; flushMove() })
  }
  function onPointerUp(event: PointerEvent) {
    if (!pointers.has(event.pointerId)) return
    flushMove()
    const start = pan
    const dx = start ? event.clientX - start.clientX : 0
    const dy = start ? event.clientY - start.clientY : 0
    if (Math.hypot(dx, dy) > 6) moved = true
    pointers.delete(event.pointerId)
    if (options.stage.value?.hasPointerCapture(event.pointerId)) options.stage.value.releasePointerCapture(event.pointerId)
    if (pointers.size === 1) {
      const pos = [...pointers.values()][0]!
      const rect = options.stage.value!.getBoundingClientRect()
      beginPan({ clientX: pos.x + rect.left + rect.width / 2, clientY: pos.y + rect.top + rect.height / 2, target: options.stage.value, pointerType: event.pointerType })
      pinch = null
      return
    }
    gesture.value = 'idle'
    pan = pinch = null
    if (!start || hadPinch) return
    const elapsed = Date.now() - start.time
    if (start.pointerType === 'touch' && !start.canPan && Math.abs(dx) > 65 && Math.abs(dx) > Math.abs(dy) * 1.5 && elapsed < 650) {
      options.onStep(dx < 0 ? 1 : -1)
    } else if (!moved && start.background && document.elementFromPoint(event.clientX, event.clientY) === options.stage.value && elapsed < 450) {
      options.onBackdrop()
    } else if (!moved && start.pointerType === 'touch' && !start.background) {
      const now = Date.now()
      if (lastTap && now - lastTap.time < 310 && Math.hypot(event.clientX - lastTap.x, event.clientY - lastTap.y) < 28) {
        doubleZoom(event)
        suppressDoubleClickUntil = now + 500
        lastTap = null
      } else lastTap = { time: now, x: event.clientX, y: event.clientY }
    }
  }
  function onPointerCancel(event: PointerEvent) {
    if (pointers.has(event.pointerId)) cancelGesture()
  }
  function panBy(x: number, y: number) {
    if (!options.ready.value) return
    view.x += x
    view.y += y
    constrain()
  }
  onBeforeUnmount(cancelGesture)
  return {
    natural, view, gesture, fitScale, minScale, canPan, doubleWillFit,
    reset, setNatural, measure, fit, zoomTo, zoomBy, rotate, panBy, cancelGesture,
    onDoubleClick, onWheel, onPointerDown, onPointerMove, onPointerUp, onPointerCancel,
  }
}
