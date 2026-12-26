import { runInNewContext } from 'node:vm';
import { injectHtmlPreviewStorage } from '../../src/modules/chat/html-preview-storage';

const script = injectHtmlPreviewStorage('');

/** 只执行内置脚本，不执行预览文件或依赖真实浏览器的存储。 */
function install(window = {}) {
  const source = /^<script data-gd-storage="memory">([\s\S]+)<\/script>$/.exec(script)![1];
  runInNewContext(source, { window });
  return window as Pick<Window, 'localStorage' | 'sessionStorage'>;
}

describe('HTML 预览临时 Storage', () => {
  it('跳过文档声明、注释、带引号的属性和样式文本，保留 base 与 CSP 顺序，不借用 nonce', () => {
    const prefix = '\uFEFF<!DOCTYPE html><!-- <script> </head> --><HTML><HEAD data-x=">">'
      + '<base href="../assets/"><title>示例 <script></title>'
      + '<style>p::before { content: "</head><script>" }</STYLE>\n'
      + '<meta http-equiv="Content-Security-Policy" content="script-src \'nonce-author\'">';
    const rest = '<script nonce="author">start()</script></head></HTML>';
    expect(injectHtmlPreviewStorage(prefix + rest)).toBe(prefix + script + rest);
    expect(script).not.toContain('nonce');
  });

  it.each([
    ['<!doctype html><head><meta charset="utf-8">', '</head><body>预览</body>'],
    ['<!doctype html>\n', '<body onload="init()">'],
    ['', '<script src="./main.js"></script>'],
  ])('在首个脚本或正文之前安装：%s', (prefix, rest) => {
    expect(injectHtmlPreviewStorage(prefix + rest)).toBe(prefix + script + rest);
  });

  it('接近预览上限的无引号属性仍能定位标签结尾', () => {
    const prefix = '<meta content=' + 'x'.repeat(10 * 1024 * 1024 - 64) + '>';
    expect(injectHtmlPreviewStorage(prefix + '<body>').indexOf(script)).toBe(prefix.length);
  });

  it.each(['<head><style>/* <script> */', '<head><meta content="foo>'])('不在未闭合内容中插入：%s', (incomplete) => {
    expect(injectHtmlPreviewStorage(incomplete)).toBe(incomplete);
  });

  it('捕获原生 getter 的 SecurityError，同一文档内稳定，API 和文档间不共享', () => {
    const get = jest.fn(() => { throw new DOMException('opaque origin', 'SecurityError'); });
    const denied = { configurable: true, get };
    const doc = install(Object.defineProperties({}, { localStorage: denied, sessionStorage: denied }));
    expect(get).toHaveBeenCalledTimes(2);
    const storage = doc.localStorage;
    storage.setItem('city', '城邦');
    expect(doc.localStorage).toBe(storage);
    expect(doc.localStorage.getItem('city')).toBe('城邦');
    expect(doc.sessionStorage.getItem('city')).toBeNull();
    expect(install().localStorage.getItem('city')).toBeNull();
  });

  it('支持字符串转换、方法、属性读写、枚举与删除', () => {
    const store = install().sessionStorage;
    store.setItem('empty', '');
    store.count = 42;
    expect(store.length).toBe(2);
    expect(store.getItem('empty')).toBe('');
    expect(store.getItem('count')).toBe('42');
    expect([store.key(0), store.key(1), store.key(2)]).toEqual(['empty', 'count', null]);
    expect(Object.keys(store)).toEqual(['empty', 'count']);
    store.setItem('count', '3');
    expect(store.count).toBe('3');
    delete store.count;
    expect('count' in store).toBe(false);
    store.removeItem('empty');
    expect(store.length).toBe(0);
    store.setItem('getItem', '不覆盖方法');
    expect(store.getItem('getItem')).toBe('不覆盖方法');
    store.clear();
    expect(store.getItem('getItem')).toBeNull();
  });

  it('保留原生存储、其他异常与不可配置的属性', () => {
    const native = {};
    const get = () => { throw new Error('unexpected'); };
    const doc = install(Object.defineProperty({ localStorage: native }, 'sessionStorage', { configurable: true, get }));
    expect(doc.localStorage).toBe(native);
    expect(() => doc.sessionStorage).toThrow('unexpected');
    const locked = install(Object.defineProperty({}, 'localStorage', { value: null }));
    expect(locked.localStorage).toBeNull();
    expect(locked.sessionStorage.length).toBe(0);
  });
});
