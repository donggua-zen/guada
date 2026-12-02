import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { useStorage } from '@vueuse/core'
import { apiService } from '@/services/ApiService'
import { mergeProjectGroupOrder } from '@/utils/projectGroupOrder'
import type { ProjectGroup, SessionGroup } from '@/types/session'

/**
 * 未分组的默认分组 ID（虚拟 ID，不对应后端实体）
 */
export const UNGROUPED_ID = '__ungrouped__'

/** 目录模式「通用」虚拟桶 ID（与后端 GENERAL_PROJECT_GROUP_ID 协议一致） */
export const GENERAL_PROJECT_GROUP_ID = '__general__'

/** 侧栏分组模式：手工分组（默认）/ 按工作目录 */
export type SidebarGroupingMode = 'group' | 'workspace'

/** localStorage 中分组折叠状态的 key */
const STORAGE_KEY = 'sessionGroupExpanded'

function saveExpandedState(map: Map<string, boolean>) {
  const obj: Record<string, boolean> = {}
  map.forEach((v, k) => { obj[k] = v })
  localStorage.setItem(STORAGE_KEY, JSON.stringify(obj))
}

function loadExpandedState(): Record<string, boolean> {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}')
  } catch {
    return {}
  }
}

/**
 * 会话分组 Store
 * 仅管理分组元数据（列表、展开状态），会话数据由 sessionStore 统一管理
 */
export const useSessionGroupStore = defineStore('sessionGroup', () => {
  // ========== 状态 ==========

  /** 分组列表 */
  const groups = ref<SessionGroup[]>([])

  /** 是否已加载过分组列表 */
  const hasLoaded = ref(false)

  /** 分组展开状态 Map<groupId, boolean> */
  const expandedState = ref<Map<string, boolean>>(new Map())

  /** 分组加载状态 */
  const isLoadingGroups = ref(false)

  /** 当前正在加载更多的分组 ID */
  const loadingMoreGroupId = ref<string | null>(null)

  /**
   * 侧栏分组模式（localStorage 持久化，默认保持现有「普通分组」）。
   * 目录模式的实体由后端物化，前端只持有渲染用的投影。
   */
  const groupingMode = useStorage<SidebarGroupingMode>('sidebarGroupingMode', 'group')

  /** 目录分组列表（含末尾虚拟「通用」桶） */
  const projectGroups = ref<ProjectGroup[]>([])

  /** 目录分组是否已加载 */
  const projectGroupsLoaded = ref(false)

  /**
   * 本地侧栏写操作代际：用于丢弃“请求期间发生了本地变更”的旧对账结果。
   * 每次分组/项目分组写操作在服务端确认后递增。
   */
  const mutationEpoch = ref(0)
  const bumpMutation = (): void => {
    mutationEpoch.value += 1
  }

  /**
   * 「上次选择」的手工分组（localStorage 持久化，与 `workspaceStore.lastChoice` 同构）。
   *
   * 侧栏分组的「新建会话」不再经 URL query 传意图（相同 URL 的 replace 是 no-op，
   * 重复点同一分组不会重新套用），改为写这里，由新建页 watch 后套用。
   * 存字符串而非 null：`''` = 任务列表（未分组），避免 useStorage 默认序列化对 null 的歧义。
   */
  const lastGroupChoiceId = useStorage<string>('lastSessionGroupChoice', '')

  /** 上次选择的分组 id；null = 任务列表（未分组） */
  const lastGroupChoice = computed((): string | null => lastGroupChoiceId.value || null)

  /** 记录「上次选择」的分组；null = 任务列表（未分组） */
  function setLastGroupChoice(groupId: string | null): void {
    lastGroupChoiceId.value = groupId ?? ''
  }

  // ========== 计算属性 ==========

  /** 排序后的目录分组（「通用」桶 sortOrder 为最大值，天然在最后） */
  const sortedProjectGroups = computed((): ProjectGroup[] => {
    return [...projectGroups.value].sort((a, b) => a.sortOrder - b.sortOrder)
  })

  /** 排序后的分组列表 */
  const sortedGroups = computed((): SessionGroup[] => {
    return [...groups.value].sort((a, b) => a.sortOrder - b.sortOrder)
  })

  /** 获取分组的展开状态 */
  const isExpanded = (groupId: string): boolean => {
    return expandedState.value.get(groupId) ?? true
  }

  // ========== Actions ==========

  /**
   * 加载分组列表（已加载过则不再重复请求）
   */
  const loadGroups = async (): Promise<void> => {
    // 如果已经加载过且已有数据，直接复用
    if (hasLoaded.value && groups.value.length > 0) {
      return
    }
    isLoadingGroups.value = true
    try {
      const data = await apiService.fetchSessionGroups()
      groups.value = data || []
      hasLoaded.value = true

      // 从 localStorage 恢复折叠状态，不存在的分组默认展开
      const saved = loadExpandedState()
      for (const group of data || []) {
        expandedState.value.set(group.id, saved[group.id] ?? true)
      }
      // 未分组也恢复折叠状态
      expandedState.value.set(UNGROUPED_ID, saved[UNGROUPED_ID] ?? true)
    } catch (error) {
      console.error('加载会话分组失败:', error)
    } finally {
      isLoadingGroups.value = false
    }
  }

  /** 分组行仅这些字段参与侧栏渲染；相同则无需替换数组触发重渲染 */
  const sameGroupRows = (
    left: ReadonlyArray<Pick<SessionGroup, 'id' | 'name' | 'sortOrder' | 'icon'>>,
    right: ReadonlyArray<Pick<SessionGroup, 'id' | 'name' | 'sortOrder' | 'icon'>>,
  ): boolean => {
    if (left.length !== right.length) return false
    for (let i = 0; i < left.length; i += 1) {
      const a = left[i]
      const b = right[i]
      if (
        a.id !== b.id ||
        a.name !== b.name ||
        a.sortOrder !== b.sortOrder ||
        (a.icon ?? null) !== (b.icon ?? null)
      ) {
        return false
      }
    }
    return true
  }

  /**
   * 直接设置分组列表（从侧边栏批量接口获取，无需额外请求）
   *
   * 对账会周期性调用：内容不变时直接返回，避免替换数组触发整段侧栏重渲染。
   */
  const setGroups = (data: SessionGroup[]): void => {
    if (sameGroupRows(groups.value, data || [])) {
      hasLoaded.value = true
      return
    }
    groups.value = data || []
    hasLoaded.value = true

    const saved = loadExpandedState()
    for (const group of data || []) {
      expandedState.value.set(group.id, saved[group.id] ?? true)
    }
    expandedState.value.set(UNGROUPED_ID, saved[UNGROUPED_ID] ?? true)
  }

  /**
   * 切换分组展开/折叠状态
   */
  const toggleExpand = (groupId: string): void => {
    const current = expandedState.value.get(groupId) ?? true
    expandedState.value.set(groupId, !current)
    saveExpandedState(expandedState.value)
  }

  /**
   * 设置分组展开状态
   */
  const setExpand = (groupId: string, expanded: boolean): void => {
    expandedState.value.set(groupId, expanded)
    saveExpandedState(expandedState.value)
  }

  /**
   * 创建分组
   */
  const createGroup = async (
    name: string,
    icon?: string | null,
  ): Promise<SessionGroup | null> => {
    try {
      const group = await apiService.createSessionGroup({ name, icon })
      bumpMutation()
      groups.value.push(group)
      // 新分组默认展开
      expandedState.value.set(group.id, true)
      saveExpandedState(expandedState.value)
      return group
    } catch (error) {
      console.error('创建分组失败:', error)
      return null
    }
  }

  /**
   * 更新分组名称和/或图标
   */
  const updateGroup = async (
    groupId: string,
    updates: { name?: string; icon?: string | null },
  ): Promise<boolean> => {
    try {
      const updated = await apiService.updateSessionGroup(groupId, updates)
      bumpMutation()
      const index = groups.value.findIndex(g => g.id === groupId)
      if (index !== -1) {
        groups.value[index] = updated
      }
      return true
    } catch (error) {
      console.error('更新分组失败:', error)
      return false
    }
  }

  /**
   * 删除分组
   */
  const deleteGroup = async (groupId: string): Promise<boolean> => {
    try {
      await apiService.deleteSessionGroup(groupId)
      bumpMutation()
      groups.value = groups.value.filter(g => g.id !== groupId)
      expandedState.value.delete(groupId)
      saveExpandedState(expandedState.value)
      // 被删的正是「上次选择」的分组 → 清空，避免新建页套用一个已不存在的分组
      if (lastGroupChoiceId.value === groupId) setLastGroupChoice(null)
      return true
    } catch (error) {
      console.error('删除分组失败:', error)
      return false
    }
  }

  /**
   * 调整分组顺序
   */
  const reorderGroups = async (orderedIds: string[]): Promise<boolean> => {
    try {
      await apiService.reorderSessionGroups(orderedIds)
      bumpMutation()
      // 更新本地排序
      const newGroups: SessionGroup[] = []
      for (const id of orderedIds) {
        const group = groups.value.find(g => g.id === id)
        if (group) {
          newGroups.push({ ...group, sortOrder: newGroups.length })
        }
      }
      groups.value = newGroups
      return true
    } catch (error) {
      console.error('调整分组顺序失败:', error)
      return false
    }
  }

  /**
   * 归档本分组：归档组内全部对话（流式输出中的跳过），分组行保留。
   * 返回成功归档的 id，供调用方清理本地会话缓存。
   */
  const archiveGroup = async (groupId: string): Promise<{
    success: boolean
    archived: number
    skipped: number
    sessionIds: string[]
    error?: unknown
  }> => {
    try {
      const result = await apiService.archiveSessionGroup(groupId)
      bumpMutation()
      return {
        success: true,
        archived: result.archived,
        skipped: result.skipped,
        sessionIds: result.sessionIds || [],
      }
    } catch (error) {
      console.error('归档分组失败:', error)
      return { success: false, archived: 0, skipped: 0, sessionIds: [], error }
    }
  }

  /**
   * 设置加载更多状态
   */
  const setLoadingMore = (groupId: string | null): void => {
    loadingMoreGroupId.value = groupId
  }

  // ========== 目录分组（按工作目录） ==========

  const sameProjectGroupRows = (
    left: ReadonlyArray<ProjectGroup>,
    right: ReadonlyArray<ProjectGroup>,
  ): boolean => {
    if (left.length !== right.length) return false
    for (let i = 0; i < left.length; i += 1) {
      const a = left[i]
      const b = right[i]
      if (
        a.id !== b.id ||
        a.name !== b.name ||
        a.path !== b.path ||
        a.pathKey !== b.pathKey ||
        a.sortOrder !== b.sortOrder ||
        a.isOverridden !== b.isOverridden ||
        (a.icon ?? null) !== (b.icon ?? null) ||
        a.kind !== b.kind
      ) {
        return false
      }
    }
    return true
  }

  /**
   * 设置目录分组投影（来自侧栏目录模式接口）。
   * 末尾追加虚拟「通用」桶；它的名称留空，由组件按 i18n 渲染。
   *
   * 对账会周期性调用：内容不变时直接返回，避免替换数组触发整段侧栏重渲染。
   */
  const setProjectGroups = (
    data: Array<Omit<ProjectGroup, 'kind'>>,
  ): void => {
    const next: ProjectGroup[] = (data || []).map((g) => ({
      ...g,
      kind: 'workspace' as const,
    }))
    next.push({
      id: GENERAL_PROJECT_GROUP_ID,
      name: '',
      path: null,
      pathKey: null,
      sortOrder: Number.MAX_SAFE_INTEGER,
      isOverridden: false,
      icon: null,
      kind: 'general',
    })
    if (sameProjectGroupRows(projectGroups.value, next)) {
      projectGroupsLoaded.value = true
      return
    }
    projectGroups.value = next
    projectGroupsLoaded.value = true
    const saved = loadExpandedState()
    for (const group of next) {
      expandedState.value.set(group.id, saved[group.id] ?? true)
    }
  }

  /**
   * 增量写入一个目录分组（创建会话时后端回带的 projectGroup）。
   *
   * 侧栏目录模式的桶归属只看本地 `projectGroups`（见 resolveProjectBucketId），
   * 新目录若不在这里出现，首个使用它的会话会先落进「通用」桶，直到下次整表刷新。
   * 这里只做增量补写，不重拉侧栏（重拉会重置各分组的「加载更多」分页窗口）。
   *
   * - 虚拟「通用」桶（kind !== 'workspace'）忽略：它由 setProjectGroups 合成。
   * - 已存在同 id：只合并元信息，保留本地已有顺序与折叠态，不重复插入。
   * - 不存在：插到「通用」桶之前；尚无「通用」桶时一并补上（侧栏未加载就先建会话）。
   */
  const upsertProjectGroup = (group: ProjectGroup): void => {
    if (!group || group.kind !== 'workspace') return
    const index = projectGroups.value.findIndex((g) => g.id === group.id)
    if (index !== -1) {
      projectGroups.value[index] = {
        ...projectGroups.value[index],
        ...group,
        // 顺序由本地维护（拖拽排序 / 首屏拉取），不让增量写入打乱
        sortOrder: projectGroups.value[index].sortOrder,
        kind: 'workspace',
      }
      return
    }

    const next = [...projectGroups.value]
    const generalIndex = next.findIndex((g) => g.kind === 'general')
    if (generalIndex === -1) {
      next.push(group)
      next.push({
        id: GENERAL_PROJECT_GROUP_ID,
        name: '',
        path: null,
        pathKey: null,
        sortOrder: Number.MAX_SAFE_INTEGER,
        isOverridden: false,
        icon: null,
        kind: 'general',
      })
    } else {
      next.splice(generalIndex, 0, group)
    }
    projectGroups.value = next
    if (!expandedState.value.has(group.id)) {
      expandedState.value.set(group.id, true)
    }
  }

  /** 更新目录分组显示名和/或图标（只改显示名，不改磁盘目录） */
  const updateProjectGroup = async (
    groupId: string,
    updates: { name?: string; icon?: string | null },
  ): Promise<boolean> => {
    try {
      const updated = await apiService.updateProjectGroup(groupId, updates)
      bumpMutation()
      const index = projectGroups.value.findIndex((g) => g.id === groupId)
      if (index !== -1) {
        projectGroups.value[index] = {
          ...projectGroups.value[index],
          ...updated,
          kind: 'workspace',
        }
      }
      return true
    } catch (error) {
      console.error('更新目录分组失败:', error)
      return false
    }
  }

  /**
   * 调整目录分组顺序（「通用」桶固定末尾，不参与排序）。
   *
   * 侧栏只渲染有可见会话的目录分组（空项目 / 会话全归档 / 全置顶的分组会被
   * 后端快照过滤，但 DB 行保留），而排序接口要求**完整 id 集合**。因此先拉全量
   * 列表，把可见分组的新顺序合并回完整排列（隐藏分组保留原槽位），再提交。
   */
  const reorderProjectGroups = async (orderedIds: string[]): Promise<boolean> => {
    try {
      const all = await apiService.fetchProjectGroups()
      const mergedIds = mergeProjectGroupOrder(
        all.map((g) => g.id),
        orderedIds,
      )
      if (!mergedIds) {
        // 本地投影里有后端已不存在的分组：以服务端为准，放弃本次排序
        console.error('调整目录分组顺序失败: 本地分组与后端不一致')
        return false
      }

      await apiService.reorderProjectGroups(mergedIds)
      bumpMutation()

      // 本地只重排可见分组；sortOrder 用合并后的位置，与后端 position 对齐，
      // 避免下次对账因排序号不一致而整段替换。
      const positionOf = new Map(mergedIds.map((id, index) => [id, index]))
      const general = projectGroups.value.find((g) => g.kind === 'general')
      const reordered: ProjectGroup[] = projectGroups.value
        .filter((g) => g.kind === 'workspace' && positionOf.has(g.id))
        .sort((a, b) => (positionOf.get(a.id) ?? 0) - (positionOf.get(b.id) ?? 0))
        .map((g) => ({ ...g, sortOrder: positionOf.get(g.id) ?? 0 }))
      if (general) {
        reordered.push({ ...general, sortOrder: Number.MAX_SAFE_INTEGER })
      }
      projectGroups.value = reordered
      return true
    } catch (error) {
      console.error('调整目录分组顺序失败:', error)
      return false
    }
  }

  /**
   * 删除项目：删除其下全部对话并移除分组行（工作目录与文件保留）。
   * 返回 sessionIds 供调用方精确清理会话缓存；失败时回传原始错误，
   * 调用方可用 `getApiErrorStatus(error) === 409` 区分「流式输出中」。
   */
  const deleteProjectGroup = async (
    groupId: string,
  ): Promise<{
    success: boolean
    deleted: number
    sessionIds: string[]
    error?: unknown
  }> => {
    try {
      const result = await apiService.deleteProjectGroup(groupId)
      bumpMutation()
      projectGroups.value = projectGroups.value.filter((g) => g.id !== groupId)
      expandedState.value.delete(groupId)
      saveExpandedState(expandedState.value)
      return {
        success: true,
        deleted: result.deleted,
        sessionIds: result.sessionIds || [],
      }
    } catch (error) {
      console.error('删除项目失败:', error)
      return { success: false, deleted: 0, sessionIds: [], error }
    }
  }

  /**
   * 手动注册项目目录（侧栏快捷入口）。
   * 同路径已注册时为幂等成功，调用方随后重拉侧栏即可。
   */
  const createProjectGroup = async (
    projectPath: string,
  ): Promise<{ success: boolean; group?: ProjectGroup; error?: unknown }> => {
    try {
      const group = await apiService.createProjectGroup(projectPath)
      bumpMutation()
      return { success: true, group }
    } catch (error) {
      console.error('创建项目失败:', error)
      return { success: false, error }
    }
  }

  /** 归档项目：归档其下全部对话（流式输出中的跳过） */  const archiveProjectGroup = async (
    groupId: string,
  ): Promise<{
    success: boolean
    archived: number
    skipped: number
    sessionIds: string[]
    error?: unknown
  }> => {
    try {
      const result = await apiService.archiveProjectGroup(groupId)
      bumpMutation()
      return {
        success: true,
        archived: result.archived,
        skipped: result.skipped,
        sessionIds: result.sessionIds || [],
      }
    } catch (error) {
      console.error('归档项目失败:', error)
      return { success: false, archived: 0, skipped: 0, sessionIds: [], error }
    }
  }

  return {
    // 状态
    groups,
    hasLoaded,
    expandedState,
    isLoadingGroups,
    loadingMoreGroupId,
    groupingMode,
    projectGroups,
    projectGroupsLoaded,
    lastGroupChoice,
    mutationEpoch,

    // 计算属性
    sortedGroups,
    sortedProjectGroups,
    isExpanded,

    // Actions
    bumpMutation,
    loadGroups,
    setGroups,
    toggleExpand,
    setExpand,
    setLastGroupChoice,
    createGroup,
    updateGroup,
    deleteGroup,
    reorderGroups,
    archiveGroup,
    setLoadingMore,
    setProjectGroups,
    upsertProjectGroup,
    updateProjectGroup,
    reorderProjectGroups,
    deleteProjectGroup,
    createProjectGroup,
    archiveProjectGroup,
  }
})
