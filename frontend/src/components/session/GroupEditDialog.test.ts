// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DOMWrapper, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { i18n, setLocale } from '@/locales'
import { recentGroupEmojis, rememberGroupEmoji, GROUP_EMOJI_SECTIONS } from '@/utils/groupEmoji'
import GroupEditDialog from './GroupEditDialog.vue'

const store = vi.hoisted(() => ({ updateProjectGroup: vi.fn(), createGroup: vi.fn() }))
vi.mock('@/stores/sessionGroup', () => ({ useSessionGroupStore: () => store }))
vi.mock('@/components/ui/toastService', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

let wrapper: VueWrapper | undefined
const visibility = vi.fn()
const element = (selector: string) => new DOMWrapper(document.querySelector<HTMLElement>(selector)!)
const trigger = () => element('.icon-trigger')
const search = () => element('.icon-picker input')
const save = () => element('.l-dialog__footer button[data-variant="primary"]')

function openEditor(icon: string | null, create = false) {
  wrapper = mount(GroupEditDialog, {
    attachTo: document.body,
    global: { plugins: [i18n] },
    props: {
      modelValue: true,
      kind: create ? 'group' : 'project',
      group: create ? null : {
        id: 'pg', name: 'test', path: 'D:/test', pathKey: 'd:/test', kind: 'workspace',
        isOverridden: false, sortOrder: 0, icon,
      },
      'onUpdate:modelValue': visibility,
    },
  })
}

beforeEach(() => {
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  })
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  store.updateProjectGroup.mockResolvedValue(true)
  setLocale('zh-CN')
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  document.body.replaceChildren()
  setLocale('zh-CN')
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('项目图标编辑', () => {
  it('首格默认跟随主题，选择图形时不固化颜色', async () => {
    openEditor(null)
    await trigger().trigger('click')
    expect(document.querySelectorAll('.swatch')).toHaveLength(8)
    expect(element('.swatch').attributes('title')).toBe('主题色')
    expect(element('.swatch').attributes('aria-pressed')).toBe('true')
    expect(element('.picker-grid').attributes('style')).toContain('var(--gd-color-primary)')
    await element('[title="发布"]').trigger('click')
    expect(trigger().get('svg').attributes('style')).toContain('var(--gd-color-primary)')
    await save().trigger('click')
    expect(store.updateProjectGroup).toHaveBeenCalledWith('pg', { icon: 'rocket' })
  })

  it('第二格可选中性色，旧粉色保留显示但不再出现在色板', async () => {
    openEditor('rocket-pink')
    await trigger().trigger('click')
    expect(trigger().get('svg').attributes('style')).toContain('--gd-group-icon-pink')
    expect(document.querySelector('.swatch[title="粉色"]')).toBeNull()
    const neutral = element('.swatch:nth-child(2)')
    expect(neutral.attributes('title')).toBe('中性色')
    await neutral.trigger('click')
    expect(trigger().get('svg').attributes('style')).toContain('--gd-group-icon-neutral')
    await save().trigger('click')
    expect(store.updateProjectGroup).toHaveBeenCalledWith('pg', { icon: 'rocket-neutral' })
  })

  it('从指定颜色切回主题色时保留图形', async () => {
    openEditor('code-blue')
    await trigger().trigger('click')
    await element('[title="主题色"]').trigger('click')
    expect(trigger().get('svg').attributes('style')).toContain('var(--gd-color-primary)')
    await save().trigger('click')
    expect(store.updateProjectGroup).toHaveBeenCalledWith('pg', { icon: 'code' })
  })

  it('旧图标可单独换色；中英文搜索后切换图形只提交 icon', async () => {
    openEditor('code')
    await trigger().trigger('click')
    expect(document.activeElement).toBe(search().element)
    await element('[title="蓝色"]').trigger('click')
    expect(trigger().get('svg').attributes('style')).toContain('--gd-group-icon-blue')
    await search().setValue('火箭')
    expect(element('.picker-choice').attributes('title')).toBe('发布')
    await search().setValue(' ROCKET ')
    await search().trigger('keydown', { key: 'Enter' })
    expect(document.activeElement).toBe(trigger().element)
    expect(store.updateProjectGroup).not.toHaveBeenCalled()
    await save().trigger('click')
    expect(store.updateProjectGroup).toHaveBeenCalledWith('pg', { icon: 'rocket-blue' })
  })

  it('搜索表情、预览、保存失败重试，成功后才记入最近使用', async () => {
    openEditor(null)
    await trigger().trigger('click')
    await search().setValue('no-such-icon')
    expect(element('.picker-empty').text()).toBe('无搜索结果')
    await element('[role="tab"]').trigger('click')
    expect(search().attributes('placeholder')).toBe('搜索表情符号')
    expect(document.querySelectorAll('.category')).toHaveLength(9)
    await search().setValue('🚀')
    expect(element('.picker-choice').text()).toBe('🚀')
    await search().setValue('Pumpkin')
    await element('[title="南瓜灯"]').trigger('click')
    expect(trigger().text()).toBe('🎃')
    expect(recentGroupEmojis()).toEqual([])
    store.updateProjectGroup.mockResolvedValueOnce(false)
    await save().trigger('click')
    await flushPromises()
    expect(visibility).not.toHaveBeenCalled()
    expect(recentGroupEmojis()).toEqual([])
    await save().trigger('click')
    await flushPromises()
    expect(store.updateProjectGroup).toHaveBeenCalledWith('pg', { icon: 'e-1f383' })
    expect(recentGroupEmojis()[0].glyph).toBe('🎃')
    expect(visibility).toHaveBeenCalledWith(false)
  })

  it('按 Esc 只收起图标面板，清除后保存显式提交 null', async () => {
    setLocale('en-US')
    openEditor('e-1f383')
    await trigger().trigger('click')
    expect(search().attributes('placeholder')).toBe('Search emoji')
    await search().trigger('keydown', { key: 'Escape' })
    expect(trigger().attributes('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(trigger().element)
    expect(visibility).not.toHaveBeenCalled()
    await trigger().trigger('click')
    await element('.icon-picker .gd-button').trigger('click')
    expect(trigger().find('svg').exists()).toBe(true)
    await save().trigger('click')
    expect(store.updateProjectGroup).toHaveBeenCalledWith('pg', { icon: null })
  })

  it('取消编辑不落库，重开恢复原图标', async () => {
    openEditor('rocket-blue')
    await trigger().trigger('click')
    await element('[title="爱心"]').trigger('click')
    await element('.l-dialog__footer button').trigger('click')
    expect(visibility).toHaveBeenCalledWith(false)
    expect(store.updateProjectGroup).not.toHaveBeenCalled()
    await wrapper!.setProps({ modelValue: false })
    await wrapper!.setProps({ modelValue: true })
    expect(save().attributes('disabled')).toBeDefined()
    await trigger().trigger('click')
    expect(element('.picker-choice[aria-pressed="true"]').attributes('title')).toBe('发布')
    expect(element('.swatch[aria-pressed="true"]').attributes('title')).toBe('蓝色')
  })

  it('新建手工分组可选最近项；列表去重限长，点击外部只关闭面板', async () => {
    const items = GROUP_EMOJI_SECTIONS[0].items.slice(0, 10)
    for (const item of items) rememberGroupEmoji(item.key)
    rememberGroupEmoji(items[8].key)
    expect(recentGroupEmojis()).toHaveLength(8)
    openEditor(null, true)
    await element('.gd-input input').setValue('new')
    await trigger().trigger('click')
    await nextTick()
    await element('.l-dialog__title').trigger('click')
    expect(trigger().attributes('aria-expanded')).toBe('false')
    await trigger().trigger('click')
    await element('[role="tab"]').trigger('click')
    await element('[data-category="recent"] button').trigger('click')
    store.createGroup.mockResolvedValue({ id: 'g' })
    await save().trigger('click')
    expect(store.createGroup).toHaveBeenCalledWith('new', items[8].key)
  })
})
