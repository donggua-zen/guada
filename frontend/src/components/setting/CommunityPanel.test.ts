// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { nextTick } from 'vue'
import { i18n } from '@/locales'
import { useImageViewerStore } from '@/stores/imageViewer'
import CommunityPanel from './CommunityPanel.vue'

const mock = vi.hoisted(() => ({
    open: vi.fn(async () => ({ success: true })),
    copy: vi.fn(async () => true),
    toast: { success: vi.fn(), error: vi.fn() },
}))
vi.mock('@/utils/browserUtils', () => ({ openExternalBrowserTarget: mock.open }))
vi.mock('@/utils/clipboard', () => ({ writeTextToClipboard: mock.copy }))
vi.mock('@/components/ui/toastService', () => ({ toast: mock.toast }))

const sponsor = 'https://afdian.com/a/guada'
const group = 'https://wxhm.dingd.cn/q/ifa4qwg7df'
const originalLocale = i18n.global.locale.value
let wrapper: VueWrapper

beforeEach(() => {
    vi.clearAllMocks()
    i18n.global.locale.value = 'zh-CN'
    wrapper = mount(CommunityPanel, { global: { plugins: [createPinia(), i18n] } })
})

afterEach(() => {
    wrapper.unmount()
    i18n.global.locale.value = originalLocale
})

describe('反馈与社区', () => {
    it('赞助卡与其他三张卡并列，点击图片和下方按钮都打开爱发电', async () => {
        expect(mock.open).not.toHaveBeenCalled()
        const cards = wrapper.findAll('.channel')
        expect(cards).toHaveLength(4)
        const link = cards[3].get('a')
        expect(link.attributes('href')).toBe(sponsor)
        expect(link.get('img').attributes('src')).toContain('/images/community/afdian.png')
        await link.get('img').trigger('click')
        await cards[3].get('.gd-button').trigger('click')
        expect(mock.open.mock.calls).toEqual([[{ kind: 'url', value: sponsor }], [{ kind: 'url', value: sponsor }]])
        expect(useImageViewerStore().visible).toBe(false)
    })

    it('按 QQ、微信群、公众号顺序预览原图，群活码与公众号入口不混用', async () => {
        const cards = wrapper.findAll('button.channel-image')
        const urls = cards.map(card => card.get('img').attributes('src'))
        expect(urls).toEqual(['qq', 'wechat-group', 'wechat-official'].map(name =>
            expect.stringContaining(`/images/community/${name}.png`)))
        const viewer = useImageViewerStore()
        for (const [index, card] of cards.entries()) {
            await card.trigger('click')
            expect(viewer.visible).toBe(true)
            expect(viewer.urls).toEqual(urls)
            expect(viewer.index).toBe(index)
            viewer.close()
        }
        expect(mock.open).not.toHaveBeenCalled()
        const buttons = wrapper.findAll('.channel .gd-button')
        for (const button of buttons.slice(0, 3)) await button.trigger('click')
        expect(mock.copy.mock.calls).toEqual([['1047993501'], ['冬瓜编程实验室']])
        expect(mock.open).toHaveBeenCalledExactlyOnceWith({ kind: 'url', value: group })
    })

    it('切换语言后保留赞助入口，外部浏览器打开失败时提示地址', async () => {
        i18n.global.locale.value = 'en-US'
        await nextTick()
        const link = wrapper.get('a.channel-image')
        expect(link.get('img').attributes('alt')).toContain('Afdian')
        mock.open.mockResolvedValueOnce({ success: false })
        await link.trigger('click')
        await flushPromises()
        expect(mock.open).toHaveBeenCalledExactlyOnceWith({ kind: 'url', value: sponsor })
        expect(mock.toast.error).toHaveBeenCalledWith(expect.stringContaining(sponsor))
    })
})
