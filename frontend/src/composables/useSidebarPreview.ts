import { computed, onBeforeUnmount, onMounted, provide, ref, watch, type InjectionKey, type Ref } from 'vue'
import { isBodyScrollLocked } from '@/components/ui/gdOverlayState'

/** 只有 PageHeader 里的侧栏开关是入口；同一个布局可能存在多份标题栏。 */
export const sidebarPreviewTriggerKey: InjectionKey<{
  enter: (event: PointerEvent) => void
  leave: (event: PointerEvent) => void
}> = Symbol('sidebarPreviewTrigger')

const OPEN_DELAY = 400
const CLOSE_DELAY = 180

/** 只管理临时显示。固定开关、宽度和小窗自动折叠仍由 layout store 管理。 */
export function useSidebarPreview(panel: Ref<HTMLElement | null>, enabled: Ref<boolean>, isHeld: () => boolean) {
  const previewing = ref(false)
  const held = computed(() => isHeld() || isBodyScrollLocked.value)
  let inside = false
  let timer: ReturnType<typeof setTimeout> | undefined

  function cancelTimer() {
    if (timer === undefined) return
    clearTimeout(timer)
    timer = undefined
  }

  function dismiss() {
    cancelTimer()
    inside = false
    previewing.value = false
  }

  function enterPanel() {
    if (!previewing.value) return
    inside = true
    cancelTimer()
  }

  function leavePanel() {
    inside = false
    cancelTimer()
    if (!previewing.value || held.value) return
    timer = setTimeout(dismiss, CLOSE_DELAY)
  }

  function inPanel(target: EventTarget | null) {
    return target instanceof Node && panel.value?.contains(target)
  }

  provide(sidebarPreviewTriggerKey, {
    enter(event) {
      if (!enabled.value || previewing.value || held.value) return
      // Esc 收回后，原开关重新露在鼠标下方，不算一次新的主动悬停。
      if (event.pointerType !== 'mouse' || event.buttons || inPanel(event.relatedTarget)) return
      const trigger = event.currentTarget as HTMLElement
      cancelTimer()
      timer = setTimeout(() => {
        timer = undefined
        if (!trigger.isConnected || !enabled.value || held.value) return
        inside = true
        previewing.value = true
      }, OPEN_DELAY)
    },
    leave(event) {
      // 浮层覆盖按钮时浏览器也会派发 pointerleave，交给面板接管。
      if (!previewing.value) cancelTimer()
      else if (!inPanel(event.relatedTarget)) leavePanel()
    },
  })

  function onPointerDown(event: PointerEvent) {
    if (!previewing.value) cancelTimer()
    else if (!held.value && !inPanel(event.target)) dismiss()
  }

  function onKeydown(event: KeyboardEvent) {
    if (event.key !== 'Escape' || event.isComposing || held.value) return
    if (previewing.value) {
      event.preventDefault()
      event.stopPropagation()
    }
    dismiss()
  }

  // 菜单 Teleport 到 body、模态框打开、拖动分组时会离开面板；结束后重新判断。
  watch(held, (busy) => {
    if (busy) cancelTimer()
    else if (previewing.value && !inside) leavePanel()
  })

  onMounted(() => {
    window.addEventListener('blur', leavePanel)
    window.addEventListener('keydown', onKeydown, true)
  })
  onBeforeUnmount(() => {
    cancelTimer()
    window.removeEventListener('blur', leavePanel)
    window.removeEventListener('keydown', onKeydown, true)
  })

  return { previewing, dismiss, enterPanel, leavePanel, onPointerDown }
}
