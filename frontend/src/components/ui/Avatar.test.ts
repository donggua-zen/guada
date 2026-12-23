// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import Avatar from './Avatar.vue';

let wrapper: VueWrapper | undefined;
afterEach(() => { wrapper?.unmount(); wrapper = undefined; });

function render(src?: string | null) {
  wrapper = mount(Avatar, { props: { src, name: ' 智能助手 ', type: 'assistant', round: true } });
  return wrapper;
}

describe('Avatar', () => {
  it.each([undefined, null, ''])('没有地址时保留现有首字头像：%s', src => {
    const view = render(src);
    expect(view.find('img').exists()).toBe(false);
    expect(view.get('.avatar-text').text()).toBe('智');
    expect(view.get('.avatar-placeholder').classes()).toContain('rounded-full');
  });

  it('正常地址直接使用，不追加时间戳，不因无关 prop 更新重建图片', async () => {
    const src = '/api/v1/plugins/default-assistant/assets/avatar.jpg';
    const view = render(src);
    const image = view.get('img').element;
    expect(view.get('img').attributes('src')).toBe(src);
    await view.setProps({ name: '改名后的助手', round: false });
    expect(view.get('img').element).toBe(image);
    expect(view.get('img').classes()).toContain('rounded-lg');
  });

  it('非空地址加载失败后显示首字，不保留裂图或立即循环重试', async () => {
    const view = render('/agents/missing/avatar.png');
    await view.get('img').trigger('error');
    expect(view.find('img').exists()).toBe(false);
    expect(view.get('.avatar-text').text()).toBe('智');
    await view.setProps({ name: '新名字' });
    expect(view.find('img').exists()).toBe(false);
    expect(view.get('.avatar-text').text()).toBe('新');
  });

  it('加载失败后换新地址能恢复，之后返回旧地址也允许重新尝试', async () => {
    const view = render('/agents/a/avatar.png');
    await view.get('img').trigger('error');
    await view.setProps({ src: '/agents/b/avatar.png' });
    expect(view.find('.avatar-placeholder').exists()).toBe(false);
    expect(view.get('img').attributes('src')).toBe('/agents/b/avatar.png');
    await view.setProps({ src: '/agents/a/avatar.png' });
    expect(view.get('img').attributes('src')).toBe('/agents/a/avatar.png');
  });

  it('地址切换会隔离图片节点，旧请求迟到的 error 不会隐藏新头像', async () => {
    const view = render('/agents/old/avatar.png');
    const oldImage = view.get('img').element;
    await view.setProps({ src: '/agents/new/avatar.png' });
    expect(view.get('img').element).not.toBe(oldImage);
    oldImage.dispatchEvent(new Event('error'));
    await nextTick();
    expect(view.get('img').attributes('src')).toBe('/agents/new/avatar.png');
    expect(view.find('.avatar-placeholder').exists()).toBe(false);
  });

  it.each(['data:image/png;base64,QUJD', 'blob:http://localhost/id'])('保留浏览器内资源地址：%s', src => {
    expect(render(src).get('img').attributes('src')).toBe(src);
  });

  it('用户头像失败仍使用原有用户图标兜底', async () => {
    wrapper = mount(Avatar, { props: { src: '/missing.png', type: 'user' } });
    await wrapper.get('img').trigger('error');
    expect(wrapper.get('.avatar-placeholder').classes()).toContain('avatar-user');
    expect(wrapper.find('.avatar-placeholder svg').exists()).toBe(true);
  });
});
