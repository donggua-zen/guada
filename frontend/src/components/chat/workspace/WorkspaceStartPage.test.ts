// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import { createI18n } from 'vue-i18n';
import zhCN from '@/locales/zh-CN';
import enUS from '@/locales/en-US';
import WorkspaceStartPage from './WorkspaceStartPage.vue';

const actions = [
  { id: 'file', handler: 'onOpenFile' },
  { id: 'terminal', handler: 'onOpenTerminal' },
  { id: 'browser', handler: 'onOpenBrowser' },
  { id: 'git', handler: 'onOpenGit' },
  { id: 'subagents', handler: 'onOpenSubagents' },
  { id: 'side-chat', handler: 'onOpenSideChat' },
  { id: 'workflow', handler: 'onOpenWorkflow' },
  { id: 'plan', handler: 'onOpenPlan' },
  { id: 'trajectory', handler: 'onOpenTrajectory' },
] as const;

const titles = {
  'zh-CN': ['文件', '终端', '新建浏览器', 'Git 审阅', '子代理', '辅助对话', '工作流', '计划', '调用轨迹'],
  'en-US': ['File', 'Terminal', 'New Browser', 'Git Review', 'Subagents', 'Side conversation', 'Workflows', 'Plans', 'Trajectory'],
};

const wrappers: VueWrapper[] = [];
afterEach(() => {
  wrappers.splice(0).forEach(wrapper => wrapper.unmount());
});

function render(locale: 'zh-CN' | 'en-US' = 'zh-CN') {
  const handlers: Record<string, ReturnType<typeof vi.fn>> = Object.fromEntries(
    actions.map(({ handler }) => [handler, vi.fn()]),
  );
  const i18n = createI18n({
    legacy: false,
    locale,
    fallbackLocale: 'zh-CN',
    messages: { 'zh-CN': zhCN, 'en-US': enUS },
  });
  const wrapper = mount(WorkspaceStartPage, {
    props: handlers,
    global: { plugins: [i18n] },
  });
  wrappers.push(wrapper);
  return { wrapper, handlers, i18n };
}

describe('WorkspaceStartPage', () => {
  it.each(['zh-CN', 'en-US'] as const)('以 %s 展示全部九个入口和打开按钮，不增加搜索或最近打开', locale => {
    const { wrapper } = render(locale);
    const openLabel = locale === 'zh-CN' ? '打开' : 'Open';
    expect(wrapper.get('h2').text()).toBe(openLabel);
    expect(wrapper.findAll('.start-item-title').map(item => item.text())).toEqual(titles[locale]);
    expect(wrapper.findAll('.start-item').map(item => item.attributes('data-action'))).toEqual(actions.map(item => item.id));
    expect(wrapper.findAll('.start-item-desc')).toHaveLength(9);
    expect(wrapper.findAll('button').map(button => button.text())).toEqual(Array(9).fill(openLabel));
    expect(wrapper.find('input, textarea, [role="search"], [role="searchbox"]').exists()).toBe(false);
    expect(wrapper.text()).not.toMatch(/最近打开|Recently opened/i);
  });

  it.each(actions)('$id 的整行和打开按钮分别只触发一次对应事件', async ({ id, handler }) => {
    const { wrapper, handlers } = render();
    const row = wrapper.get(`[data-action="${id}"]`);
    await row.trigger('click');
    expect(handlers[handler]).toHaveBeenCalledTimes(1);
    expect(Object.values(handlers).reduce((total, fn) => total + fn.mock.calls.length, 0)).toBe(1);

    Object.values(handlers).forEach(fn => fn.mockClear());
    await row.get('button').trigger('click');
    expect(handlers[handler]).toHaveBeenCalledTimes(1);
    expect(Object.values(handlers).reduce((total, fn) => total + fn.mock.calls.length, 0)).toBe(1);
  });

  it('每项仅使用一个原生按钮，提供可区分的名称和完整说明', () => {
    const { wrapper } = render();
    expect(wrapper.find('button button').exists()).toBe(false);
    wrapper.findAll('.start-item').forEach((row, index) => {
      const button = row.get('button');
      const description = row.get('.start-item-desc');
      expect(row.element.tagName).toBe('LI');
      expect(row.findAll('button')).toHaveLength(1);
      expect(row.attributes('tabindex')).toBeUndefined();
      expect(button.attributes('type')).toBe('button');
      expect(button.attributes('disabled')).toBeUndefined();
      expect(button.attributes('aria-label')).toBe(`打开 ${titles['zh-CN'][index]}`);
      expect(button.attributes('aria-describedby')).toBe(description.attributes('id'));
      expect(description.attributes('title')).toBe(description.text());
      expect(row.get('.start-item-icon').attributes('aria-hidden')).toBe('true');
    });
  });

  it('语言切换后同步更新标题、说明和按钮名称', async () => {
    const { wrapper, i18n } = render();
    i18n.global.locale.value = 'en-US';
    await nextTick();
    expect(wrapper.get('h2').text()).toBe('Open');
    expect(wrapper.findAll('.start-item-title').map(item => item.text())).toEqual(titles['en-US']);
    expect(wrapper.get('[data-action="file"] button').attributes('aria-label')).toBe('Open File');
    expect(wrapper.get('[data-action="file"] .start-item-desc').text()).toBe(enUS.chat.workspace.startPageFileDesc);
  });

  it('同一页面内多个实例的标题和说明标识不冲突', () => {
    const i18n = createI18n({ legacy: false, locale: 'zh-CN', messages: { 'zh-CN': zhCN } });
    const wrapper = mount({
      components: { WorkspaceStartPage },
      template: '<div><WorkspaceStartPage /><WorkspaceStartPage /></div>',
    }, { global: { plugins: [i18n] } });
    wrappers.push(wrapper);
    const [first, second] = wrapper.findAllComponents(WorkspaceStartPage);
    const firstIds = first.findAll('[id]').map(node => node.attributes('id'));
    const secondIds = second.findAll('[id]').map(node => node.attributes('id'));
    expect(first.get('section').attributes('aria-labelledby')).toBe(first.get('h2').attributes('id'));
    expect(secondIds.some(id => firstIds.includes(id))).toBe(false);
  });
});
