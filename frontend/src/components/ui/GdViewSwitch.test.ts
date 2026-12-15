// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import GdViewSwitch from './GdViewSwitch.vue'
import PluginViewSwitch from '../plugins/PluginViewSwitch.vue'

// 通过公开的 v-model 监听器断言事件：宿主可能设置 NODE_ENV=production，
// 此时 Vue 不提供 VTU emitted() 依赖的 devtools 上报，但真实事件仍然正常派发。
const items = [{ value: 'group', label: '分组' }, { value: 'workspace', label: '目录' }]
let wrapper: VueWrapper | undefined
afterEach(() => { wrapper?.unmount(); wrapper = undefined; vi.restoreAllMocks() })

describe('GdViewSwitch', () => {
    it('保留侧栏的小尺寸、选中语义与点击事件', async () => {
        const update = vi.fn()
        wrapper = mount(GdViewSwitch, { props: { modelValue: 'group', items, size: 'small', 'onUpdate:modelValue': update } })
        expect(wrapper.attributes('data-size')).toBe('small')
        expect(wrapper.find('[role="tablist"]').exists()).toBe(true)
        expect(wrapper.findAll('[role="tab"]').map(b => b.attributes('aria-selected'))).toEqual(['true', 'false'])
        await wrapper.findAll('button')[1].trigger('click')
        expect(update.mock.calls).toEqual([['workspace']])
    })
    it('左右键循环切换并移动焦点，不挂全局键盘监听', async () => {
        const update = vi.fn((value: string) => wrapper?.setProps({ modelValue: value }))
        wrapper = mount(GdViewSwitch, {
            attachTo: document.body,
            props: { modelValue: 'group', items, 'onUpdate:modelValue': update },
        })
        await wrapper.findAll('button')[0].trigger('keydown', { key: 'ArrowLeft' })
        expect(update.mock.calls).toEqual([['workspace']])
        expect(document.activeElement).toBe(wrapper.findAll('button')[1].element)
        await wrapper.findAll('button')[1].trigger('keydown', { key: 'ArrowRight' })
        expect(update.mock.calls).toEqual([['workspace'], ['group']])
        expect(document.activeElement).toBe(wrapper.findAll('button')[0].element)
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }))
        expect(update.mock.calls).toEqual([['workspace'], ['group']])
    })
    it('空列表或无有效选中项时隐藏指示器，不错误切换', async () => {
        const update = vi.fn()
        wrapper = mount(GdViewSwitch, { props: { modelValue: 'missing', items, 'onUpdate:modelValue': update } })
        await nextTick()
        expect(wrapper.get('.gd-view-switch__indicator').attributes('style')).toContain('opacity: 0')
        await wrapper.trigger('keydown', { key: 'ArrowRight' })
        expect(update).not.toHaveBeenCalled()
        await wrapper.setProps({ items: [] })
        expect(wrapper.findAll('button')).toHaveLength(0)
    })
    it('按按钮几何更新指示器，卸载时清理 resize 监听', async () => {
        const width = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(40)
        const left = vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockReturnValue(44)
        const add = vi.spyOn(window, 'addEventListener')
        const remove = vi.spyOn(window, 'removeEventListener')
        wrapper = mount(GdViewSwitch, { props: { modelValue: 'workspace', items } })
        await nextTick(); await nextTick()
        expect(wrapper.get('.gd-view-switch__indicator').attributes('style')).toContain('translateX(44px)')
        expect(wrapper.get('.gd-view-switch__indicator').attributes('style')).toContain('width: 40px')
        const resize = add.mock.calls.find(([event]) => event === 'resize')?.[1]
        expect(resize).toEqual(expect.any(Function))
        width.mockReturnValue(52)
        left.mockReturnValue(2)
        await wrapper.setProps({ modelValue: 'group' })
        expect(wrapper.get('.gd-view-switch__indicator').attributes('style')).toContain('translateX(2px)')
        expect(wrapper.get('.gd-view-switch__indicator').attributes('style')).toContain('width: 52px')
        width.mockReturnValue(56)
        await wrapper.setProps({ size: 'small' })
        expect(wrapper.get('.gd-view-switch__indicator').attributes('style')).toContain('width: 56px')
        width.mockReturnValue(60)
        window.dispatchEvent(new Event('resize'))
        await nextTick()
        expect(wrapper.get('.gd-view-switch__indicator').attributes('style')).toContain('width: 60px')
        await wrapper.setProps({ items: [] })
        await nextTick()
        expect(wrapper.findAll('button')).toHaveLength(0)
        expect(wrapper.get('.gd-view-switch__indicator').attributes('style')).toContain('opacity: 0')
        wrapper.unmount(); wrapper = undefined
        expect(remove).toHaveBeenCalledWith('resize', resize)
    })
    it('旧插件入口仍转发属性、尺寸及事件，不再维护第二套实现', async () => {
        const update = vi.fn()
        wrapper = mount(PluginViewSwitch, { props: { modelValue: 'group', items, size: 'small', 'onUpdate:modelValue': update }, attrs: { class: 'legacy-layout', 'aria-label': '分组方式' } })
        expect(wrapper.findComponent(GdViewSwitch).exists()).toBe(true)
        expect(wrapper.classes()).toContain('legacy-layout')
        expect(wrapper.attributes('aria-label')).toBe('分组方式')
        await wrapper.findAll('button')[1].trigger('click')
        expect(update.mock.calls).toEqual([['workspace']])
    })
    it('可选图标不改变原文本标签接口', () => {
        const Icon = { template: '<svg viewBox="0 0 16 16" />' }
        wrapper = mount(GdViewSwitch, { props: { modelValue: 'text', items: [{ value: 'text', label: '文生图', icon: Icon }] } })
        expect(wrapper.get('.gd-view-switch__icon').element.tagName.toLowerCase()).toBe('svg')
        expect(wrapper.get('.gd-view-switch__label').text()).toBe('文生图')
    })
})
