// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiService } from '@/services/ApiService';
import { previewFile, previewUrl } from '@/utils/workspacePreview';
import { mount, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import { createI18n } from 'vue-i18n';
import zhCN from '@/locales/zh-CN';
import enUS from '@/locales/en-US';
import WorkspaceStartPage from './WorkspaceStartPage.vue';

vi.mock('@/services/ApiService', () => ({ apiService: { searchWorkspaceFiles: vi.fn() } }));
vi.mock('@/utils/workspacePreview', () => ({ previewFile: vi.fn(), previewUrl: vi.fn() }));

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
    props: { sessionId: 's1', ...handlers },
    global: { plugins: [i18n] },
  });
  wrappers.push(wrapper);
  return { wrapper, handlers, i18n };
}

describe('工作区起始页搜索', () => {
  const search = vi.mocked(apiService.searchWorkspaceFiles);
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    search.mockReset().mockResolvedValue({ paths: ['src/a/index.ts', 'src/b/index.ts'], truncated: false });
  });
  afterEach(() => { vi.useRealTimers(); });

  it('连续输入只查询最终词，用相对目录区分同名文件，可循环选择后打开', async () => {
    const { wrapper } = render();
    const input = wrapper.get('input');
    await input.setValue('ind');
    await input.setValue('  index.ts  ');
    expect(search).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledWith('s1', 'index.ts', expect.any(AbortSignal));
    const rows = wrapper.findAll('[role="option"]');
    expect(rows.map(row => row.attributes('title'))).toEqual(['src/a/index.ts', 'src/b/index.ts']);
    expect(rows[0].text()).toContain('src/a/');
    expect(rows[0].attributes('aria-selected')).toBe('true');
    await input.trigger('keydown', { key: 'ArrowUp' });
    expect(input.attributes('aria-activedescendant')).toBe(rows[1].attributes('id'));
    await input.trigger('keydown', { key: 'Enter' });
    expect(previewFile).toHaveBeenCalledWith('src/b/index.ts', 's1');
    expect(previewUrl).not.toHaveBeenCalled();
    expect(wrapper.find('[role="listbox"]').exists()).toBe(false);
  });

  it('点击结果直接打开；快速回车也能等到当前查询的首个结果', async () => {
    const { wrapper } = render();
    const input = wrapper.get('input');
    await input.setValue('index');
    await vi.advanceTimersByTimeAsync(200);
    await wrapper.findAll('[role="option"]')[1].trigger('click');
    expect(previewFile).toHaveBeenLastCalledWith('src/b/index.ts', 's1');
    await input.setValue('index.ts');
    await input.trigger('keydown', { key: 'Enter' });
    await vi.advanceTimersByTimeAsync(200);
    expect(previewFile).toHaveBeenLastCalledWith('src/a/index.ts', 's1');
    expect(previewFile).toHaveBeenCalledTimes(2);
  });

  it('网址只在确认时访问，不发起文件查询；危险协议不会交给浏览器', async () => {
    const { wrapper } = render();
    const input = wrapper.get('input');
    await input.setValue('localhost:5173/app');
    await vi.advanceTimersByTimeAsync(200);
    expect(wrapper.get('[role="option"]').text()).toContain('访问');
    expect(previewUrl).not.toHaveBeenCalled();
    await input.trigger('keydown', { key: 'Enter' });
    expect(previewUrl).toHaveBeenCalledWith('http://localhost:5173/app');
    await input.setValue('https://example.com/中文');
    await wrapper.get('[role="option"]').trigger('click');
    expect(previewUrl).toHaveBeenLastCalledWith(new URL('https://example.com/中文').href);
    await input.setValue('javascript://alert(1)');
    await input.trigger('keydown', { key: 'Enter' });
    await vi.advanceTimersByTimeAsync(200);
    expect(previewUrl).toHaveBeenCalledTimes(2);
    expect(search).not.toHaveBeenCalled();
  });

  it('切换查询、关闭下拉以及切换会话取消旧请求，迟到的响应无法覆盖或打开文件', async () => {
    let resolveOld!: (value: { paths: string[]; truncated: boolean }) => void;
    search.mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve; }));
    const { wrapper } = render();
    const input = wrapper.get('input');
    await input.setValue('old');
    await input.trigger('keydown', { key: 'Enter' });
    await vi.advanceTimersByTimeAsync(200);
    await input.setValue('index');
    expect(search.mock.calls[0][2]?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    resolveOld({ paths: ['old.txt'], truncated: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(wrapper.text()).not.toContain('old.txt');
    expect(previewFile).not.toHaveBeenCalled();
    await input.trigger('keydown', { key: 'Escape' });
    expect(wrapper.find('[role="listbox"]').exists()).toBe(false);
    await input.setValue('new');
    await vi.advanceTimersByTimeAsync(200);
    await wrapper.setProps({ sessionId: 's2' });
    expect(search.mock.calls[2][2]?.aborted).toBe(true);
    expect(wrapper.get('input').element.value).toBe('');
  });

  it('中文选词不触发打开，提示空结果、搜索异常和结果上限', async () => {
    const { wrapper } = render();
    const input = wrapper.get('input');
    await input.trigger('compositionstart');
    await input.setValue('wen');
    await input.trigger('keydown', { key: 'Enter' });
    await vi.advanceTimersByTimeAsync(200);
    expect(search).not.toHaveBeenCalled();
    search.mockResolvedValueOnce({ paths: [], truncated: false });
    await input.setValue('文档');
    await input.trigger('compositionend');
    await vi.advanceTimersByTimeAsync(200);
    expect(wrapper.text()).toContain(zhCN.chat.workspace.noMatchingFiles);
    search.mockRejectedValueOnce(new Error('offline'));
    await input.setValue('文档2');
    await vi.advanceTimersByTimeAsync(200);
    expect(wrapper.text()).toContain(zhCN.chat.workspace.fileSearchFailed);
    search.mockResolvedValueOnce({ paths: ['文档3.md'], truncated: true });
    await input.setValue('文档3');
    await vi.advanceTimersByTimeAsync(200);
    expect(wrapper.text()).toContain(zhCN.chat.workspace.fileSearchLimited);
    expect(wrapper.text()).toContain('文档3.md');
    expect(previewFile).not.toHaveBeenCalled();
  });
});

describe('WorkspaceStartPage', () => {
  it.each(['zh-CN', 'en-US'] as const)('以 %s 展示搜索框并保留全部九个入口和打开按钮', locale => {
    const { wrapper } = render(locale);
    const openLabel = locale === 'zh-CN' ? '打开' : 'Open';
    expect(wrapper.get('h2').text()).toBe(openLabel);
    expect(wrapper.findAll('.start-item-title').map(item => item.text())).toEqual(titles[locale]);
    expect(wrapper.findAll('.start-item').map(item => item.attributes('data-action'))).toEqual(actions.map(item => item.id));
    expect(wrapper.findAll('.start-item-desc')).toHaveLength(9);
    expect(wrapper.findAll('.start-item button').map(button => button.text())).toEqual(Array(9).fill(openLabel));
    const search = wrapper.get('input[role="combobox"]');
    expect(search.attributes('placeholder')).toBe((locale === 'zh-CN' ? zhCN : enUS).chat.workspace.searchFileOrUrl);
    expect(search.attributes('aria-expanded')).toBe('false');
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
      template: '<div><WorkspaceStartPage session-id="s1" /><WorkspaceStartPage session-id="s2" /></div>',
    }, { global: { plugins: [i18n] } });
    wrappers.push(wrapper);
    const [first, second] = wrapper.findAllComponents(WorkspaceStartPage);
    const firstIds = first.findAll('[id]').map(node => node.attributes('id'));
    const secondIds = second.findAll('[id]').map(node => node.attributes('id'));
    expect(first.get('section').attributes('aria-labelledby')).toBe(first.get('h2').attributes('id'));
    expect(secondIds.some(id => firstIds.includes(id))).toBe(false);
  });
});
