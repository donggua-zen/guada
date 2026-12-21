// stores/sidebarNav.ts
import { defineStore } from 'pinia'
import { ref } from 'vue'
import { useStorage } from '@vueuse/core'
import { apiService } from '@/services/ApiService'
import {
  createDefaultSidebarNavPreference,
  normalizeSidebarNavPreference,
  type SidebarNavPreference,
} from '@/utils/sidebarNav'

/**
 * 主侧边栏导航偏好。
 *
 * 后端 `appearance.sidebarNav` 为跨设备同步的单一真相；localStorage 只做首帧缓存
 * 与读取失败时的回退。保存时一次性提交完整偏好，失败回滚到保存前的值。
 */
export const useSidebarNavStore = defineStore('sidebarNav', () => {
  const prefs = useStorage<SidebarNavPreference>(
    'sidebarNavPrefs',
    createDefaultSidebarNavPreference(),
  )

  /** 每次本地保存（含回滚）递增；启动批用它判断响应到达前配置是否已被用户改过 */
  const revision = ref(0)
  let saveSeq = 0

  /**
   * 应用服务端偏好。传入 expectedRevision 时，只有本地保存计数未变化才覆盖，
   * 避免较慢的启动响应把用户刚提交的配置冲掉。
   */
  const applyServerPrefs = (raw: unknown, expectedRevision?: number): boolean => {
    if (expectedRevision !== undefined && expectedRevision !== revision.value) {
      return false
    }
    prefs.value = normalizeSidebarNavPreference(raw)
    return true
  }

  const savePrefs = async (next: SidebarNavPreference): Promise<void> => {
    const previous = normalizeSidebarNavPreference(prefs.value)
    const normalized = normalizeSidebarNavPreference(next)
    const seq = ++saveSeq
    revision.value += 1
    prefs.value = normalized
    try {
      await apiService.updateGroupSettings('appearance', { sidebarNav: normalized })
    } catch (error) {
      // 只有最新一次保存失败时才回滚；旧请求的失败不应覆盖更新的本地值
      if (seq === saveSeq) {
        revision.value += 1
        prefs.value = previous
      }
      throw error
    }
  }

  return {
    prefs,
    revision,
    applyServerPrefs,
    savePrefs,
  }
})
