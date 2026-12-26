/** 在不透明源中运行的独立脚本。每份文档、每种 Storage 各用一个 Map，不与宿主通信。 */
const MEMORY_STORAGE_SCRIPT = `<script data-gd-storage="memory">
(() => {
  'use strict';
  function makeStorage() {
    const data = new Map();
    class MemoryStorage {
      get length() { return data.size; }
      key(index) { return Array.from(data.keys())[index >>> 0] ?? null; }
      getItem(key) { return data.get(String(key)) ?? null; }
      setItem(key, value) { data.set(String(key), String(value)); }
      removeItem(key) { data.delete(String(key)); }
      clear() { data.clear(); }
    }

    return new Proxy(new MemoryStorage(), {
      get(target, key, receiver) {
        return key in target ? Reflect.get(target, key, receiver) : data.get(key);
      },
      set(target, key, value) {
        if (typeof key !== 'string') return Reflect.set(target, key, value);
        target.setItem(key, value);
        return true;
      },
      has(target, key) { return key in target || data.has(key); },
      deleteProperty(target, key) {
        if (typeof key !== 'string') return Reflect.deleteProperty(target, key);
        data.delete(key);
        return true;
      },
      ownKeys(target) { return [...new Set([...Reflect.ownKeys(target), ...data.keys()])]; },
      getOwnPropertyDescriptor(target, key) {
        const own = Reflect.getOwnPropertyDescriptor(target, key);
        if (own || !data.has(key) || key in target) return own;
        return { value: data.get(key), enumerable: true, configurable: true, writable: true };
      },
    });
  }

  for (const name of ['localStorage', 'sessionStorage']) {
    try {
      if (window[name] != null) continue;
    } catch (error) {
      if (error?.name !== 'SecurityError') continue;
    }
    if (Object.getOwnPropertyDescriptor(window, name)?.configurable === false) continue;
    const store = makeStorage();
    Object.defineProperty(window, name, {
      configurable: true, enumerable: true, get: () => store,
    });
  }
})();
</script>`;

/**
 * 只从文档开头连续跳过声明、注释和 head 元数据，遇到脚本、</head> 或正文即停。
 * 这样保留 doctype、base 和先行 meta CSP 的生效顺序；不复制 nonce，作者仍可禁止内联脚本。
 */
export function injectHtmlPreviewStorage(html: string): string {
  const prefix = /\s+|<!--.*?--!?>|<(!doctype|html|head|meta|base|link|(title|style|noscript))(?=[\s/>])/isy;
  const attribute = /[^"'>]+|"[^"]*"|'[^']*'/y;
  let offset = 0;
  while (true) {
    prefix.lastIndex = offset;
    const part = prefix.exec(html);
    if (!part) break;
    offset = prefix.lastIndex;
    const [, tag, rawText] = part;
    if (!tag) continue;
    // 分段跳过属性，忽略引号内的 >，避免超长标签耗尽正则回溯栈。
    attribute.lastIndex = offset;
    while (attribute.test(html)) offset = attribute.lastIndex;
    if (html[offset] !== '>') return html;
    offset++;
    // 这些元素的内容可能包含看似标签的文本，不能在中间插入脚本。
    if (rawText) {
      const close = new RegExp('</' + rawText + '\\s*>', 'ig');
      close.lastIndex = offset;
      if (!close.test(html)) return html;
      offset = close.lastIndex;
    }
  }
  return html.slice(0, offset) + MEMORY_STORAGE_SCRIPT + html.slice(offset);
}
