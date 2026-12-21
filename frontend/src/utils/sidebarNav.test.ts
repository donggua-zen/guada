import { describe, expect, it } from 'vitest'
import {
  DEFAULT_HIDDEN_SIDEBAR_NAV_KEYS,
  createDefaultSidebarNavPreference,
  mergeSidebarNavPreference,
  normalizeSidebarNavPreference,
  resolveSidebarNav,
} from './sidebarNav'

const items = (...keys: string[]) => keys.map((key) => ({ key }))

describe('normalizeSidebarNavPreference', () => {
  it('非法输入退回默认值', () => {
    expect(normalizeSidebarNavPreference(null)).toEqual(createDefaultSidebarNavPreference())
    expect(normalizeSidebarNavPreference('bad')).toEqual(createDefaultSidebarNavPreference())
    expect(normalizeSidebarNavPreference([])).toEqual(createDefaultSidebarNavPreference())
  })

  it('过滤非字符串、空 key 与重复项', () => {
    expect(
      normalizeSidebarNavPreference({
        order: ['agents', ' ', 12, null, 'agents', 'plugins'],
        hidden: ['scheduler', 'scheduler', ''],
      }),
    ).toEqual({
      order: ['agents', 'plugins'],
      hidden: ['scheduler'],
    })
  })

  it('缺省 hidden 时采用默认收起项，显式空数组则保持全部显示', () => {
    expect(normalizeSidebarNavPreference({ order: ['plugins'] }).hidden).toEqual([
      ...DEFAULT_HIDDEN_SIDEBAR_NAV_KEYS,
    ])
    expect(normalizeSidebarNavPreference({ order: ['plugins'], hidden: [] }).hidden).toEqual([])
  })
})

describe('resolveSidebarNav', () => {
  it('未配置时保持原顺序，机器人/定时任务默认收进更多', () => {
    const result = resolveSidebarNav(
      items('assistant', 'agents', 'bots', 'knowledge-base', 'plugins', 'scheduler'),
      undefined,
    )

    expect(result.ordered.map((item) => item.key)).toEqual([
      'assistant',
      'agents',
      'bots',
      'knowledge-base',
      'plugins',
      'scheduler',
    ])
    expect(result.visible.map((item) => item.key)).toEqual([
      'assistant',
      'agents',
      'knowledge-base',
      'plugins',
    ])
    expect(result.more.map((item) => item.key)).toEqual(['bots', 'scheduler'])
  })

  it('显式空隐藏列表时全部直接显示（用户主动全部展开）', () => {
    const result = resolveSidebarNav(
      items('assistant', 'agents', 'bots', 'plugins', 'scheduler'),
      { order: [], hidden: [] },
    )

    expect(result.visible).toEqual(result.ordered)
    expect(result.more).toEqual([])
  })

  it('按保存顺序排列，被隐藏的入口进入 more 且不改变相对顺序', () => {
    const result = resolveSidebarNav(items('assistant', 'agents', 'knowledge-base', 'plugins', 'scheduler'), {
      order: ['scheduler', 'plugins', 'assistant', 'knowledge-base', 'agents'],
      hidden: ['scheduler', 'assistant'],
    })

    expect(result.ordered.map((item) => item.key)).toEqual([
      'scheduler',
      'plugins',
      'assistant',
      'knowledge-base',
      'agents',
    ])
    expect(result.visible.map((item) => item.key)).toEqual(['plugins', 'knowledge-base', 'agents'])
    expect(result.more.map((item) => item.key)).toEqual(['scheduler', 'assistant'])
  })

  it('新入口追加到末尾并默认直接显示', () => {
    const result = resolveSidebarNav(items('assistant', 'agents', 'plugins', 'new-plugin'), {
      order: ['plugins', 'agents'],
      hidden: ['agents'],
    })

    expect(result.ordered.map((item) => item.key)).toEqual([
      'plugins',
      'agents',
      'assistant',
      'new-plugin',
    ])
    expect(result.visible.map((item) => item.key)).toEqual(['plugins', 'assistant', 'new-plugin'])
    expect(result.more.map((item) => item.key)).toEqual(['agents'])
  })

  it('暂时不存在的旧 key 不出现在结果里', () => {
    const result = resolveSidebarNav(items('agents', 'plugins'), {
      order: ['disabled-plugin', 'plugins', 'agents'],
      hidden: ['disabled-plugin'],
    })

    expect(result.ordered.map((item) => item.key)).toEqual(['plugins', 'agents'])
    expect(result.more).toEqual([])
  })
})

describe('mergeSidebarNavPreference', () => {
  it('只保留当前入口的草稿顺序与隐藏状态', () => {
    const currentKeys = ['assistant', 'agents', 'bots', 'knowledge-base', 'plugins', 'scheduler']
    const merged = mergeSidebarNavPreference(
      currentKeys,
      {
        order: ['scheduler', 'plugins', 'assistant', 'agents', 'bots', 'knowledge-base'],
        hidden: ['assistant', 'scheduler'],
      },
      createDefaultSidebarNavPreference(),
    )

    expect(merged).toEqual({
      order: ['scheduler', 'plugins', 'assistant', 'agents', 'bots', 'knowledge-base'],
      hidden: ['assistant', 'scheduler'],
    })
  })

  it('保存插件偏好后禁用插件，重新启用时顺序与隐藏状态仍在', () => {
    const firstSave = mergeSidebarNavPreference(
      ['agents', 'bots', 'plugins', 'plugin:image:Workbench', 'scheduler'],
      {
        order: ['plugin:image:Workbench', 'scheduler', 'plugins', 'bots', 'agents'],
        hidden: ['plugin:image:Workbench'],
      },
      createDefaultSidebarNavPreference(),
    )

    // 插件被禁用：当前入口里没有它，但保存时应继续保留
    const whileDisabled = mergeSidebarNavPreference(
      ['agents', 'bots', 'plugins', 'scheduler'],
      {
        order: ['scheduler', 'plugins', 'bots', 'agents'],
        hidden: [],
      },
      firstSave,
    )

    expect(whileDisabled.order).toEqual([
      'scheduler',
      'plugins',
      'bots',
      'agents',
      'plugin:image:Workbench',
    ])
    expect(whileDisabled.hidden).toEqual(['plugin:image:Workbench'])

    const resolved = resolveSidebarNav(
      items('agents', 'bots', 'plugins', 'plugin:image:Workbench', 'scheduler'),
      whileDisabled,
    )
    expect(resolved.ordered.map((item) => item.key)).toEqual([
      'scheduler',
      'plugins',
      'bots',
      'agents',
      'plugin:image:Workbench',
    ])
    expect(resolved.more.map((item) => item.key)).toEqual(['plugin:image:Workbench'])
  })

  it('草稿遗漏的新入口补到末尾并直接显示', () => {
    const merged = mergeSidebarNavPreference(
      ['agents', 'plugins', 'plugin:new:Page'],
      {
        order: ['plugins', 'agents'],
        hidden: ['agents'],
      },
      { order: [], hidden: [] },
    )

    expect(merged.order).toEqual(['plugins', 'agents', 'plugin:new:Page'])
    expect(merged.hidden).toEqual(['agents'])
  })
})
