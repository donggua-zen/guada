// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { h, nextTick } from 'vue'
import { tooltipDirective } from '@/directives/tooltip'
import { showTooltip } from '@/components/ui/tooltip'
import WindowControls from './WindowControls.vue'

// Mock the import-time platform gate instead of resetting modules: the component
// and test-utils must keep using the same Vue runtime instance.
const titlebar = vi.hoisted(() => ({ isWindowsTitlebar: true }))
vi.mock('@/composables/useWindowsTitlebar', () => ({
  get isWindowsTitlebar() { return titlebar.isWindowsTitlebar },
}))
vi.mock('@/components/ui/tooltip', () => ({
  showTooltip: vi.fn(), hideTooltip: vi.fn(), refreshTooltip: vi.fn(),
}))
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
vi.mock('@/assets/icons/misc/window-maximize.svg?component', () => ({
  default: { render: () => h('svg', { 'data-testid': 'maximize-icon' }) },
}))
vi.mock('@/assets/icons/misc/window-restore.svg?component', () => ({
  default: { render: () => h('svg', { 'data-testid': 'restore-icon' }) },
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

let wrapper: VueWrapper | undefined
let query: ReturnType<typeof deferred<boolean>>
let maximizedListener: ((value: boolean) => void) | undefined
let api: ReturnType<typeof createApi>
const unsubscribe = vi.fn()

function createApi() {
  return {
    platform: 'win32',
    minimizeWindow: vi.fn(),
    maximizeWindow: vi.fn(),
    closeWindow: vi.fn(),
    isMaximized: vi.fn(() => query.promise),
    onMaximizedChange: vi.fn((listener: (value: boolean) => void) => {
      maximizedListener = listener
      return unsubscribe
    }),
  }
}

function mountControls() {
  wrapper = mount(WindowControls, { global: { directives: { tooltip: tooltipDirective } } })
  return wrapper
}

function expectMaximized(value: boolean) {
  const button = wrapper!.findAll('button')[1]
  const label = value ? 'ui.titlebar.restoreWindow' : 'ui.titlebar.maximize'
  expect(button.attributes('aria-label')).toBe(label)
  expect(button.attributes('title')).toBeUndefined()
  button.element.dispatchEvent(new MouseEvent('mouseenter'))
  expect(showTooltip).toHaveBeenLastCalledWith(button.element, label, 'bottom', 'dark')
  expect(button.find('[data-testid="restore-icon"]').exists()).toBe(value)
  expect(button.find('[data-testid="maximize-icon"]').exists()).toBe(!value)
}

beforeEach(() => {
  titlebar.isWindowsTitlebar = true
  query = deferred<boolean>()
  maximizedListener = undefined
  unsubscribe.mockClear()
  vi.mocked(showTooltip).mockClear()
  api = createApi()
  vi.stubGlobal('electronAPI', api)
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  vi.unstubAllGlobals()
})

describe('WindowControls', () => {
  it('renders three Windows DOM buttons and dispatches their native window actions', async () => {
    const controls = mountControls()
    const buttons = controls.findAll('button')
    expect(buttons).toHaveLength(3)
    expect(buttons.map(button => button.attributes('type'))).toEqual(['button', 'button', 'button'])
    expect(buttons.map(button => button.attributes('aria-label'))).toEqual([
      'ui.titlebar.minimize', 'ui.titlebar.maximize', 'ui.titlebar.closeWindow',
    ])
    expect(buttons.map(button => button.attributes('title'))).toEqual([undefined, undefined, undefined])
    for (const button of buttons) {
      await button.trigger('mouseenter')
      expect(showTooltip).toHaveBeenLastCalledWith(button.element, button.attributes('aria-label'), 'bottom', 'dark')
    }
    expect(api.onMaximizedChange).toHaveBeenCalledExactlyOnceWith(expect.any(Function))
    expect(api.isMaximized).toHaveBeenCalledOnce()
    expectMaximized(false)

    for (const [index, action] of [api.minimizeWindow, api.maximizeWindow, api.closeWindow].entries()) {
      await buttons[index].trigger('click')
      expect(action).toHaveBeenCalledExactlyOnceWith()
    }
  })

  it('applies the initial maximized query when no newer event has arrived', async () => {
    mountControls()
    query.resolve(true)
    await flushPromises()
    expectMaximized(true)
  })

  it('updates the accessible label and swaps the maximize/restore icon on native events', async () => {
    mountControls()
    query.resolve(false)
    await flushPromises()

    maximizedListener!(true)
    await nextTick()
    expectMaximized(true)

    maximizedListener!(false)
    await nextTick()
    expectMaximized(false)
  })

  it.each([true, false])('does not let a stale initial query overwrite a newer %s event', async (value) => {
    mountControls()
    maximizedListener!(value)
    await nextTick()
    expectMaximized(value)

    query.resolve(!value)
    await flushPromises()
    expectMaximized(value)
  })

  it('keeps listening for native events if the initial query rejects', async () => {
    mountControls()
    query.reject(new Error('Window state unavailable'))
    await flushPromises()
    expectMaximized(false)

    maximizedListener!(true)
    await nextTick()
    expectMaximized(true)
  })

  it('unsubscribes once on unmount and safely settles an outstanding query afterwards', async () => {
    const controls = mountControls()
    expect(unsubscribe).not.toHaveBeenCalled()
    controls.unmount()
    wrapper = undefined
    expect(unsubscribe).toHaveBeenCalledExactlyOnceWith()

    query.resolve(true)
    await flushPromises()
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it.each(['darwin', 'linux'])('does not render or subscribe/query on %s', (platform) => {
    titlebar.isWindowsTitlebar = false
    api.platform = platform
    const controls = mountControls()

    expect(controls.find('.window-controls').exists()).toBe(false)
    expect(controls.findAll('button')).toHaveLength(0)
    expect(api.onMaximizedChange).not.toHaveBeenCalled()
    expect(api.isMaximized).not.toHaveBeenCalled()
    controls.unmount()
    wrapper = undefined
    expect(unsubscribe).not.toHaveBeenCalled()
  })
})
