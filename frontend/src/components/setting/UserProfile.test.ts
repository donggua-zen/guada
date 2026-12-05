// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent, h, nextTick } from 'vue'
import UserProfile from './UserProfile.vue'

/**
 * 资料页的保存流程。
 *
 * 回归：改用户名时曾调用 GET /user/check-username 做重名校验，而该接口在单账户模型
 * 移除用户表时一并删掉了（单账户没有重名可言）。请求 404 → 异步校验规则抛错 →
 * 被表单校验当作「用户名不合法」→ 保存被拦下，用户名永远改不了。
 */

const api = vi.hoisted(() => ({
  checkUsername: vi.fn(),
  updateProfile: vi.fn(async () => ({ username: 'newname' })),
  uploadUserAvatar: vi.fn(),
}))

vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
vi.mock('vue-router', () => ({ useRouter: () => ({ replace: vi.fn() }) }))
vi.mock('../ui', () => ({
  AvatarPreview: defineComponent({ setup: () => () => h('div', { class: 'avatar-preview' }) }),
}))
vi.mock('@/components/ui/toastService', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}))
vi.mock('../../services/ApiService', () => ({ apiService: api }))
vi.mock('../../stores/auth', () => ({
  // 本地账户：资料可改
  useAuthStore: () => ({
    user: { username: 'guada', nickname: '管理员', avatarUrl: '' },
    editableProfile: true,
    checkAuth: vi.fn(async () => true),
  }),
}))

/**
 * 只保留 v-model / click 契约的最小桩：本测试关心的是保存流程，不是控件外观。
 * 用渲染函数而不是字符串模板——测试环境里的 Vue 不带运行时模板编译器。
 */
const stubs = {
  GdFormField: defineComponent({
    props: ['label', 'labelWidth', 'error'],
    setup(props, { slots }) {
      // 与真实控件一致：有错误文案才渲染错误行
      return () =>
        h('div', { class: 'field' }, [
          slots.default?.(),
          props.error ? h('span', { class: 'field-error' }, props.error) : null,
        ])
    },
  }),
  GdInput: defineComponent({
    props: ['modelValue'],
    emits: ['update:modelValue', 'blur'],
    setup(props, { emit }) {
      return () =>
        h('input', {
          value: props.modelValue,
          onInput: (event: Event) =>
            emit('update:modelValue', (event.target as HTMLInputElement).value),
          onBlur: () => emit('blur'),
        })
    },
  }),
  GdButton: defineComponent({
    props: ['type', 'disabled'],
    emits: ['click'],
    setup(props, { emit, slots }) {
      return () =>
        h(
          'button',
          { class: 'gd-button', disabled: props.disabled, onClick: () => emit('click') },
          slots.default?.(),
        )
    },
  }),
}

function mountPage() {
  return mount(UserProfile, { global: { stubs }, attachTo: document.body })
}

/** 模板里依次是 昵称、用户名 两个输入框 */
const inputsOf = (wrapper: ReturnType<typeof mountPage>) => wrapper.findAll('input')

describe('UserProfile 改用户名', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    vi.clearAllMocks()
    api.updateProfile.mockImplementation(async () => ({ username: 'newname' }))
  })

  it('改成合法的新用户名后点保存 → 调用保存接口，不再做重名校验', async () => {
    // 旧实现会打这个不存在的接口；保持 404 语义，确保「不再调用」是被真正验证的
    api.checkUsername.mockRejectedValue(
      Object.assign(new Error('Cannot GET /api/v1/user/check-username'), { statusCode: 404 }),
    )
    const wrapper = mountPage()
    await nextTick()

    await inputsOf(wrapper)[1].setValue('newname')
    await nextTick()
    await wrapper.find('button.gd-button').trigger('click')
    await nextTick()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(api.updateProfile).toHaveBeenCalledTimes(1)
    expect(api.updateProfile).toHaveBeenCalledWith({ username: 'newname' })
    expect(wrapper.find('.field-error').exists()).toBe(false)
    wrapper.unmount()
  })

  it('用户名格式不合法时仍然拦截，不发保存请求', async () => {
    const wrapper = mountPage()
    await nextTick()

    await inputsOf(wrapper)[1].setValue('a')
    await nextTick()
    await wrapper.find('button.gd-button').trigger('click')
    await nextTick()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(api.updateProfile).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('settings.userProfile.usernameFormat')
    wrapper.unmount()
  })

  it('用户名为空时仍然拦截', async () => {
    const wrapper = mountPage()
    await nextTick()

    await inputsOf(wrapper)[1].setValue('')
    await nextTick()
    await wrapper.find('button.gd-button').trigger('click')
    await nextTick()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(api.updateProfile).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('settings.userProfile.usernameRequired')
    wrapper.unmount()
  })
})
