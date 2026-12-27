// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { nextTick, ref } from 'vue'
import { createI18n } from 'vue-i18n'
import { SOUND_EVENTS, type SoundId } from '@/composables/useNotificationSound'
import zhSettings from '@/locales/zh-CN/settings'
import enSettings from '@/locales/en-US/settings'
import NotificationSoundSettings from './NotificationSoundSettings.vue'

const mocks = vi.hoisted(() => ({ useNotificationSound: vi.fn(), toastError: vi.fn() }))
vi.mock('@/composables/useNotificationSound', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/composables/useNotificationSound')>(),
  useNotificationSound: mocks.useNotificationSound,
}))
vi.mock('@/components/ui/toastService', () => ({ toast: { error: mocks.toastError } }))
vi.mock('@vicons/fluent', () => ({
  Play16Regular: () => null,
  Checkmark16Filled: () => null,
  ChevronDown12Regular: () => null,
}))

const zh = zhSettings.notificationSound
const en = enSettings.notificationSound

enableAutoUnmount(afterEach)
afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

function mountPanel(enabled = true) {
  const settings = ref({
    enabled, sound: 'drop', askSound: 'glass', volume: 50, mode: 'smart',
    events: { completed: true, ask: true, error: true, scheduler: false, assistant: false },
  })
  const preview = vi.fn<(id: SoundId) => Promise<boolean>>().mockResolvedValue(true)
  mocks.useNotificationSound.mockReturnValue({ settings, preview })
  const i18n = createI18n({
    legacy: false,
    locale: 'zh-CN',
    fallbackLocale: false,
    messages: {
      'zh-CN': { settings: { notificationSound: zh } },
      'en-US': { settings: { notificationSound: en } },
    },
  })
  // 使用真实 Gd 控件；把下拉面板留在组件内，补齐 jsdom 缺少的尺寸观察器。
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const wrapper = mount(NotificationSoundSettings, {
    global: { plugins: [i18n], stubs: { teleport: true } },
  })
  async function openOptions(label: string) {
    await wrapper.get(`[role="combobox"][aria-label="${label}"]`).trigger('click')
    return wrapper.findAll('[role="option"]')
  }
  return { wrapper, settings, preview, i18n, openOptions }
}

describe('NotificationSoundSettings', () => {
  it('关闭时只显示总开关和本机说明，重新展开保留原设置且不自动试听', async () => {
    const { wrapper, settings, preview } = mountPanel(false)
    const toggle = wrapper.get('[role="switch"]')
    expect(wrapper.text()).toContain(zh.enableDesc)
    expect(wrapper.findAll('button')).toHaveLength(1)
    expect(wrapper.find('[role="combobox"], input').exists()).toBe(false)

    await toggle.trigger('click')
    expect(settings.value.enabled).toBe(true)
    expect(wrapper.findAll('[role="combobox"]')).toHaveLength(3)
    await wrapper.get('input[type="range"]').setValue('37')
    await toggle.trigger('click')
    expect(settings.value.enabled).toBe(false)
    expect(wrapper.findAll('button')).toHaveLength(1)
    expect(wrapper.find('[role="combobox"], input').exists()).toBe(false)
    await toggle.trigger('click')
    expect(wrapper.text()).toContain('37%')
    expect(preview).not.toHaveBeenCalled()
  })

  it('两个下拉提供相同的六个有序音效，独立选择并按当前选项试听，不改写设置', async () => {
    const { wrapper, settings, preview, openOptions } = mountPanel()
    const sounds = ['轻柔水滴', '玻璃轻响', '木质敲击', '电子提示', '气泡', '柔和钟声']
    const general = await openOptions(zh.sound)
    expect(general.map(option => option.text())).toEqual(sounds)
    await general[2].trigger('click')
    expect(settings.value).toMatchObject({ sound: 'wood', askSound: 'glass' })
    const ask = await openOptions(zh.askSound)
    expect(ask.map(option => option.text())).toEqual(sounds)
    await ask[5].trigger('click')
    expect(settings.value).toMatchObject({ sound: 'wood', askSound: 'bell' })
    expect(preview).not.toHaveBeenCalled()

    const before = { ...settings.value, events: { ...settings.value.events } }
    await wrapper.get('[aria-label="试听通用通知音效"]').trigger('click')
    await wrapper.get('[aria-label="试听待确认音效"]').trigger('click')
    await flushPromises()
    expect(preview.mock.calls).toEqual([['wood'], ['bell']])
    expect(settings.value).toEqual(before)
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('音量范围为 0–100，静音禁用两处试听，播放失败或抛错均提示', async () => {
    const { wrapper, settings, preview } = mountPanel()
    const slider = wrapper.get('input[type="range"]')
    const buttons = wrapper.findAll('button.gd-button')
    expect(buttons).toHaveLength(2)
    expect(slider.attributes()).toMatchObject({ min: '0', max: '100' })
    await slider.setValue('0')
    expect(settings.value.volume).toBe(0)
    expect(wrapper.text()).toContain('0%')
    for (const button of buttons) {
      expect(button.attributes('disabled')).toBeDefined()
      await button.trigger('click')
    }
    expect(preview).not.toHaveBeenCalled()

    await slider.setValue('100')
    expect(wrapper.text()).toContain('100%')
    preview.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('Playback blocked'))
    for (const button of buttons) await button.trigger('click')
    await flushPromises()
    expect(mocks.toastError.mock.calls).toEqual([[zh.previewFailed], [zh.previewFailed]])
  })

  it('切换时机更新对应说明，切换语言更新当前选项和说明', async () => {
    const { wrapper, settings, i18n, openOptions } = mountPanel()
    expect(wrapper.text()).toContain(zh.modeDescriptions.smart)
    const modes = await openOptions(zh.mode)
    expect(modes.map(option => option.text())).toEqual(['智能提醒', '仅后台提醒', '始终提醒'])
    await modes[1].trigger('click')
    expect(settings.value.mode).toBe('background')
    expect(wrapper.text()).toContain(zh.modeDescriptions.background)
    expect(wrapper.text()).not.toContain(zh.modeDescriptions.smart)
    const options = await openOptions(zh.mode)
    await options[2].trigger('click')
    expect(settings.value.mode).toBe('always')
    expect(wrapper.text()).toContain(zh.modeDescriptions.always)

    i18n.global.locale.value = 'en-US'
    await nextTick()
    expect(wrapper.findAll('[role="combobox"]').map(item => item.text()))
      .toEqual([en.sounds.drop, en.sounds.glass, en.modes.always])
    expect(wrapper.text()).toContain(en.modeDescriptions.always)
  })

  it('五个事件开关只更新各自的配置', async () => {
    const { wrapper, settings, preview } = mountPanel()
    expect(wrapper.findAll('[role="switch"]')).toHaveLength(6)
    for (const event of SOUND_EVENTS) {
      const before = { ...settings.value.events }
      const toggle = wrapper.get(`[role="switch"][aria-label="${zh.events[event]}"]`)
      expect(toggle.attributes('aria-checked')).toBe(String(before[event]))
      await toggle.trigger('click')
      expect(settings.value.events).toEqual({ ...before, [event]: !before[event] })
    }
    expect(settings.value.enabled).toBe(true)
    expect(preview).not.toHaveBeenCalled()
  })
})
