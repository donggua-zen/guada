import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import type { ProjectGroup } from '@/types/session'
import { resolveProjectBucketId } from '@/utils/projectGroupBucket'

// 只桩掉后端调用：ApiService 真实模块加载期会读 localStorage，node 测试环境没有它。
vi.mock('@/services/ApiService', () => ({
  apiService: {
    fetchProjectGroups: vi.fn(async () => []),
    updateProjectGroup: vi.fn(),
    createProjectGroup: vi.fn(),
    reorderProjectGroups: vi.fn(),
    deleteProjectGroup: vi.fn(),
    archiveProjectGroup: vi.fn(),
    fetchSessionGroups: vi.fn(async () => []),
  },
}))

import { useSessionGroupStore, GENERAL_PROJECT_GROUP_ID } from './sessionGroup'
import { apiService } from '@/services/ApiService'

// 折叠态走 localStorage 持久化；node 测试环境没有可用的实现（Node 自带的
// localStorage 在无 --localstorage-file 时不可写），这里提供最小内存实现。
const storage = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, value),
  removeItem: (key: string) => void storage.delete(key),
  clear: () => storage.clear(),
})

/**
 * 目录分组增量写入（upsertProjectGroup）。
 *
 * 回归场景：新建会话时选了一个侧栏里还不存在的目录，后端在创建时写时注册了
 * project_groups 并把分组随响应回带；前端若不补进 projectGroups，
 * resolveProjectBucketId 匹配不到 pathKey，会话会先落进「通用」桶，
 * 直到刷新（整表 loadSessions）才归位。
 */
const makeGroup = (over: Partial<ProjectGroup> = {}): ProjectGroup => ({
  id: 'pg-alpha',
  name: 'alpha',
  path: 'D:\\AI\\alpha',
  pathKey: 'd:/ai/alpha',
  sortOrder: 0,
  isOverridden: false,
  icon: null,
  kind: 'workspace',
  ...over,
})

/** 模拟 loadSessions 写入的首屏分组（末尾已带虚拟「通用」桶） */
const seedGroups = () => {
  const store = useSessionGroupStore()
  store.setProjectGroups([
    {
      id: 'pg-beta',
      name: 'beta',
      path: 'D:\\AI\\beta',
      pathKey: 'd:/ai/beta',
      sortOrder: 0,
      isOverridden: false,
      icon: null,
    },
  ])
  return store
}

describe('sessionGroupStore.upsertProjectGroup', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('新分组插在「通用」之前，并让会话立即归入该桶（本次 bug 的回归断言）', () => {
    const store = seedGroups()

    store.upsertProjectGroup(makeGroup())

    const ids = store.projectGroups.map((g) => g.id)
    expect(ids).toEqual(['pg-beta', 'pg-alpha', GENERAL_PROJECT_GROUP_ID])
    // 关键：会话不再落「通用」
    expect(
      resolveProjectBucketId({ workspaceKey: 'd:/ai/alpha' }, store.projectGroups),
    ).toBe('pg-alpha')
  })

  it('同 id 重复写入不产生重复项，且保留本地顺序与折叠态', () => {
    const store = seedGroups()
    store.upsertProjectGroup(makeGroup({ sortOrder: 0 }))
    store.toggleExpand('pg-alpha')
    expect(store.isExpanded('pg-alpha')).toBe(false)

    // 后端再次回带（例如另一个窗口也用了同一目录），携带新的显示名/图标与不同 position
    store.upsertProjectGroup(
      makeGroup({
        name: '改过的名字',
        icon: 'rocket',
        isOverridden: true,
        sortOrder: 99,
      }),
    )

    expect(store.projectGroups.filter((g) => g.id === 'pg-alpha')).toHaveLength(1)
    const merged = store.projectGroups.find((g) => g.id === 'pg-alpha')!
    expect(merged.name).toBe('改过的名字')
    expect(merged.icon).toBe('rocket')
    // 顺序由本地维护，不被增量写入打乱
    expect(merged.sortOrder).toBe(0)
    expect(store.isExpanded('pg-alpha')).toBe(false)
  })

  it('虚拟「通用」桶被忽略', () => {
    const store = seedGroups()
    const before = store.projectGroups.map((g) => g.id)

    store.upsertProjectGroup(
      makeGroup({ id: GENERAL_PROJECT_GROUP_ID, kind: 'general', pathKey: null }),
    )

    expect(store.projectGroups.map((g) => g.id)).toEqual(before)
  })

  it('分组缓存尚未加载（无「通用」桶）时补写并合成通用桶', () => {
    const store = useSessionGroupStore()
    expect(store.projectGroups).toHaveLength(0)

    store.upsertProjectGroup(makeGroup())

    expect(store.projectGroups.map((g) => g.id)).toEqual([
      'pg-alpha',
      GENERAL_PROJECT_GROUP_ID,
    ])
  })

  it('新分组默认展开，且不覆盖已有折叠态', () => {
    const store = seedGroups()

    store.upsertProjectGroup(makeGroup())
    expect(store.isExpanded('pg-alpha')).toBe(true)
  })
})

/**
 * 目录分组拖拽排序。
 *
 * 侧栏只渲染有可见会话的目录分组，而 `POST /project-groups/reorder` 要求完整
 * id 集合；回归点是「存在隐藏分组时仍能排序成功」，而不是后端 400。
 */
describe('sessionGroupStore.reorderProjectGroups', () => {
  const api = vi.mocked(apiService)

  const visibleGroups = () => [
    {
      id: 'pg-a',
      name: 'a',
      path: 'D:\\AI\\a',
      pathKey: 'd:/ai/a',
      sortOrder: 1,
      isOverridden: false,
      icon: null,
    },
    {
      id: 'pg-b',
      name: 'b',
      path: 'D:\\AI\\b',
      pathKey: 'd:/ai/b',
      sortOrder: 2,
      isOverridden: false,
      icon: null,
    },
  ]

  const seed = () => {
    const store = useSessionGroupStore()
    store.setProjectGroups(visibleGroups())
    return store
  }

  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    // 失败用例会走 store 的 console.error 兜底，这里静音
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('隐藏分组保留槽位，提交完整 id 集合，本地按合并位置更新', async () => {
    const store = seed()
    api.fetchProjectGroups.mockResolvedValueOnce([
      makeGroup({ id: 'pg-hidden', name: 'hidden', pathKey: 'd:/ai/hidden', sortOrder: 0 }),
      makeGroup({ id: 'pg-a', sortOrder: 1 }),
      makeGroup({ id: 'pg-b', sortOrder: 2 }),
    ])

    const ok = await store.reorderProjectGroups(['pg-b', 'pg-a'])

    expect(ok).toBe(true)
    expect(api.reorderProjectGroups).toHaveBeenCalledWith([
      'pg-hidden',
      'pg-b',
      'pg-a',
    ])
    expect(store.projectGroups.map((g) => g.id)).toEqual([
      'pg-b',
      'pg-a',
      GENERAL_PROJECT_GROUP_ID,
    ])
    const byId = new Map(store.projectGroups.map((g) => [g.id, g]))
    // sortOrder 与合并后的完整位置一致（隐藏分组占 0）
    expect(byId.get('pg-b')!.sortOrder).toBe(1)
    expect(byId.get('pg-a')!.sortOrder).toBe(2)
    expect(byId.get(GENERAL_PROJECT_GROUP_ID)!.sortOrder).toBe(
      Number.MAX_SAFE_INTEGER,
    )
  })

  it('接口失败时返回 false 且本地顺序不变', async () => {
    const store = seed()
    const before = store.projectGroups.map((g) => g.id)
    api.fetchProjectGroups.mockResolvedValueOnce([
      makeGroup({ id: 'pg-a' }),
      makeGroup({ id: 'pg-b' }),
    ])
    api.reorderProjectGroups.mockRejectedValueOnce(new Error('400'))

    const ok = await store.reorderProjectGroups(['pg-b', 'pg-a'])

    expect(ok).toBe(false)
    expect(store.projectGroups.map((g) => g.id)).toEqual(before)
  })

  it('本地 id 不在后端全量列表中时放弃排序，不发写请求', async () => {
    const store = seed()
    api.fetchProjectGroups.mockResolvedValueOnce([makeGroup({ id: 'pg-a' })])

    const ok = await store.reorderProjectGroups(['pg-b', 'pg-a'])

    expect(ok).toBe(false)
    expect(api.reorderProjectGroups).not.toHaveBeenCalled()
  })
})
