import { ref, type Ref } from 'vue'

const STORAGE_KEY = 'gd:turn-virtual'

function readTurnVirtualMode(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

// 标题栏和所有 ChatPanel 共享同一份偏好。
export const turnVirtualEnabled: Ref<boolean> = ref(readTurnVirtualMode())

export function toggleTurnVirtualMode(): void {
  turnVirtualEnabled.value = !turnVirtualEnabled.value
  try {
    localStorage.setItem(STORAGE_KEY, turnVirtualEnabled.value ? '1' : '0')
  } catch {
    // 存储不可用时，本次切换仍在内存中生效。
  }
}
