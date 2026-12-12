// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import MarkdownCode from './MarkdownCode.vue';
import TurnActionIcon from '../icons/TurnActionIcon.vue';
import { createMarkedInstance, delegateMarkdownCodeClick } from '@/composables/useMarkdown';

const source = 'const text = "一行很长的测试代码";\nconsole.log(text);';
function shape(root: Element): unknown[] {
  return Array.from(root.children).map(el => ({
    tag: el.tagName,
    attrs: Array.from(el.attributes).map(attr => [attr.name, attr.value]).sort(([a], [b]) => a.localeCompare(b)),
    children: shape(el),
  }));
}
function renderCode(mode: 'component' | 'html', onCopyResult?: (ok: boolean) => void) {
  const host = document.createElement('div');
  document.body.append(host);
  const wrapper = mode === 'component' ? mount(MarkdownCode, {
    props: { node: { type: 'code', lang: 'js', value: source } }, attachTo: host,
  }) : undefined;
  if (mode === 'html') host.innerHTML = createMarkedInstance().parse(`\`\`\`js\n${source}\n\`\`\``) as string;
  host.addEventListener('click', event => delegateMarkdownCodeClick(event, onCopyResult));
  return { host, destroy: () => { wrapper?.unmount(); host.remove(); } };
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('Markdown code action icons', () => {
  it('matches both rendering paths and reuses the approved copy geometry', () => {
    const component = renderCode('component');
    const html = renderCode('html');
    const copy = mount(TurnActionIcon, { props: { name: 'copy' } });
    for (const selector of ['.copy-code-button svg', '.code-wrap-button svg']) {
      const a = component.host.querySelector(selector)!;
      const b = html.host.querySelector(selector)!;
      expect(shape(a)).toEqual(shape(b));
      for (const svg of [a, b]) {
        expect(svg.getAttribute('width')).toBe('16');
        expect(svg.getAttribute('viewBox')).toBe('0 0 16 16');
        expect(svg.getAttribute('stroke-width')).toBe('1.25');
        expect(svg.getAttribute('stroke-linecap')).toBe('round');
        expect(svg.getAttribute('stroke-linejoin')).toBe('round');
        expect(svg.getAttribute('aria-hidden')).toBe('true');
      }
    }
    expect(shape(component.host.querySelector('.copy-code-button svg')!)).toEqual(shape(copy.get('svg').element));
    // 回折箭头指向左侧，避免旧版箭头挤到 16px 画布外缘。
    expect(component.host.querySelector('.code-wrap-button path')?.getAttribute('d')).toContain('m2-2-2 2 2 2');
    copy.unmount(); component.destroy(); html.destroy();
  });

  it.each(['component', 'html'] as const)('%s uses desktop IPC even when Web Clipboard rejects permission', async mode => {
    vi.useFakeTimers();
    const webWrite = vi.fn().mockRejectedValue(new DOMException('Write permission denied.', 'NotAllowedError'));
    const ipcWrite = vi.fn().mockResolvedValue({ success: true });
    vi.stubGlobal('navigator', { clipboard: { writeText: webWrite } });
    vi.stubGlobal('electronAPI', { clipboardIPC: { writeText: ipcWrite } });
    const result = vi.fn();
    const { host, destroy } = renderCode(mode, result);
    host.querySelector('.copy-code-button rect')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await flushPromises();
    expect(ipcWrite).toHaveBeenCalledExactlyOnceWith(source);
    expect(webWrite).not.toHaveBeenCalled();
    expect(result).toHaveBeenCalledExactlyOnceWith(true);
    expect(host.querySelector('.is-copied')).not.toBeNull();
    destroy();
  });

  it.each(['component', 'html'] as const)('%s falls back when Web Clipboard is denied or unavailable and reports total failure', async mode => {
    vi.useFakeTimers();
    vi.stubGlobal('electronAPI', undefined);
    const webWrite = vi.fn().mockRejectedValue(new DOMException('Write permission denied.', 'NotAllowedError'));
    vi.stubGlobal('navigator', { clipboard: { writeText: webWrite } });
    const execCommand = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, 'execCommand', { configurable: true, value: execCommand });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = vi.fn();
    const { host, destroy } = renderCode(mode, result);
    const clickCopy = () => host.querySelector('.copy-code-button rect')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    try {
      clickCopy();
      await flushPromises();
      expect(webWrite).toHaveBeenCalledWith(source);
      expect(execCommand).toHaveBeenCalledWith('copy');
      expect(result).toHaveBeenLastCalledWith(true);
      await vi.advanceTimersByTimeAsync(1200);
      vi.stubGlobal('navigator', {});
      clickCopy();
      await flushPromises();
      expect(result).toHaveBeenLastCalledWith(true);
      await vi.advanceTimersByTimeAsync(1200);
      execCommand.mockReturnValue(false);
      clickCopy();
      await flushPromises();
      expect(result).toHaveBeenLastCalledWith(false);
      expect(result).toHaveBeenCalledTimes(3);
      expect(host.querySelector('.is-copied')).toBeNull();
    } finally {
      destroy();
      Reflect.deleteProperty(document, 'execCommand');
    }
  });

  it.each(['component', 'html'] as const)('%s preserves copying from nested SVG elements and wrap toggling', async mode => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const { host, destroy } = renderCode(mode);
    const block = host.querySelector('.custom-code-block')!;
    const wrap = host.querySelector('.code-wrap-button')!;
    const click = (selector: string) => host.querySelector(selector)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    click('.code-wrap-button path');
    expect(block.classList.contains('is-wrap')).toBe(true);
    expect(wrap.getAttribute('aria-pressed')).toBe('true');
    click('.code-wrap-button path');
    expect(block.classList.contains('is-wrap')).toBe(false);
    expect(wrap.getAttribute('aria-pressed')).toBe('false');
    click('.copy-code-button rect');
    await flushPromises();
    expect(writeText).toHaveBeenCalledWith(source);
    expect(host.querySelector('.copy-code-button')!.classList.contains('is-copied')).toBe(true);
    await vi.advanceTimersByTimeAsync(1200);
    expect(host.querySelector('.copy-code-button')!.classList.contains('is-copied')).toBe(false);
    destroy();
  });
});
