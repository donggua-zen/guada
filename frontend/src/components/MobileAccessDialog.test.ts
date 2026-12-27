// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DOMWrapper, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { i18n } from '@/locales'
import type { MobileAccessStatusView } from '@/services/modules/mobile-access.api'
import MobileAccessDialog from './MobileAccessDialog.vue'

const mock = vi.hoisted(() => ({
  status: vi.fn<() => Promise<MobileAccessStatusView>>(),
  update: vi.fn(),
  qr: vi.fn(async (url: string) => `data:qr,${url}`),
  copy: vi.fn(async () => true),
  open: vi.fn(async () => ({ success: true })),
  push: vi.fn(),
}))
vi.mock('@/services/ApiService', () => ({
  apiService: { getMobileAccessStatus: mock.status, updateMobileAccessConfig: mock.update },
}))
vi.mock('qrcode', () => ({ default: { toDataURL: mock.qr } }))
vi.mock('@/utils/clipboard', () => ({ writeTextToClipboard: mock.copy }))
vi.mock('@/utils/browserUtils', () => ({ openExternalBrowserTarget: mock.open }))
vi.mock('@/components/ui/toastService', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('vue-router', () => ({ useRouter: () => ({ push: mock.push }) }))
vi.mock('@vicons/fluent', () => Object.fromEntries([
  'ArrowDownload20Regular', 'ArrowLeft20Regular', 'ArrowUpRight16Regular', 'Copy20Regular',
  'Globe20Regular', 'Link20Regular', 'Phone24Regular', 'QrCode24Regular', 'Settings20Regular',
].map(name => [name, { render: () => null }])))

const lanUrl = 'http://192.168.1.23:8787/'
const relayUrl = 'https://relay.example.org/?__relay_client=test-client'
const downloadUrl = 'https://ai.dingd.cn/download-mobile'
const both: MobileAccessStatusView = {
  authRequired: true, passwordSet: true, port: 8787,
  lan: { enabled: true, active: true, urls: [lanUrl] },
  public: { enabled: true, mode: 'relay', status: 'connected', url: relayUrl, lastError: null },
}

// GdDialog 通过 Teleport 把内容挂到 body，组件根节点只保留锚点。
const wrapper = new DOMWrapper(document.body)
let component: VueWrapper
async function render(status = both) {
  mock.status.mockResolvedValue(status)
  component = mount(MobileAccessDialog, {
    props: { modelValue: true },
    global: { plugins: [i18n] },
  })
  await flushPromises()
}

function expectCode(url: string) {
  expect(wrapper.findAll('figure img')).toHaveLength(1)
  expect(wrapper.get('figure img').attributes('src')).toBe(`data:qr,${url}`)
  expect(wrapper.get('code').text()).toBe(url)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
})
afterEach(() => {
  component?.unmount()
  vi.useRealTimers()
})

describe('MobileAccessDialog', () => {
  it('keeps the download code separate from the selected relay and only opens the official URL on request', async () => {
    await render()
    expectCode(lanUrl)
    await wrapper.findAll('[role="radio"]')[1].trigger('click')
    await flushPromises()
    expectCode(relayUrl)
    await wrapper.get('.link-row button').trigger('click')
    expect(mock.copy).toHaveBeenCalledWith(relayUrl)

    await wrapper.get('.app-banner').trigger('click')
    await flushPromises()
    expectCode(downloadUrl)
    expect(mock.open).not.toHaveBeenCalled()
    await wrapper.get('.link-row button').trigger('click')
    expect(mock.copy).toHaveBeenLastCalledWith(downloadUrl)
    await wrapper.findAll('button').find(button => button.text() === '打开下载页')!.trigger('click')
    expect(mock.open).toHaveBeenCalledWith({ kind: 'url', value: downloadUrl })

    const nextUrl = `${relayUrl}-new`
    mock.status.mockResolvedValue({ ...both, public: { ...both.public, url: nextUrl } })
    await vi.advanceTimersByTimeAsync(4000)
    expectCode(downloadUrl)
    await wrapper.get('.app-banner').trigger('click')
    await flushPromises()
    expectCode(nextUrl)
    expect(mock.update).not.toHaveBeenCalled()
  })

  it('ignores a late connection QR and reopens on the connection view', async () => {
    let finish!: (data: string) => void
    mock.qr.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    await render()
    await wrapper.get('.app-banner').trigger('click')
    finish('data:qr,old')
    await flushPromises()
    expectCode(downloadUrl)
    await component.setProps({ modelValue: false })
    await vi.advanceTimersByTimeAsync(8000)
    expect(mock.status).toHaveBeenCalledTimes(1)
    await component.setProps({ modelValue: true })
    await flushPromises()
    expectCode(lanUrl)
  })

  it('keeps LAN usable during a tunnel failure and restores the public QR on reconnect', async () => {
    await render({ ...both, public: { ...both.public, status: 'error' } })
    expectCode(lanUrl)
    expect(wrapper.text()).not.toContain('公网隧道连接失败')
    await wrapper.findAll('[role="radio"]')[1].trigger('click')
    expect(wrapper.text()).toContain('公网隧道连接失败')
    expect(wrapper.find('figure img').exists()).toBe(false)
    expect(wrapper.get('code').text()).toBe(relayUrl)
    mock.status.mockResolvedValue(both)
    await vi.advanceTimersByTimeAsync(4000)
    expectCode(relayUrl)
  })

  it('allows downloading the app before enabling access without changing the configuration', async () => {
    await render({ ...both, lan: { ...both.lan, enabled: false }, public: { ...both.public, enabled: false } })
    expect(wrapper.find('code').exists()).toBe(false)
    await wrapper.get('.app-banner').trigger('click')
    await flushPromises()
    expectCode(downloadUrl)
    await wrapper.get('.app-banner').trigger('click')
    await wrapper.get('.placeholder button').trigger('click')
    expect(mock.push).toHaveBeenCalledWith({ name: 'SystemSettings', params: { tab: 'mobile-access' } })
    expect(mock.update).not.toHaveBeenCalled()
  })
})
