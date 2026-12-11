/**
 * 划词引用的 DOM 选区纯逻辑：选区校验、可见文本投影、浮层定位。
 * 与组件解耦，便于在 jsdom 下单测。
 */

export const QUOTE_SOURCE_ATTR = 'data-quote-source';
export const QUOTE_SOURCE_VALUE = 'assistant-body';

const QUOTE_SOURCE_SELECTOR = `[${QUOTE_SOURCE_ATTR}="${QUOTE_SOURCE_VALUE}"]`;
const EXCLUDED_SELECTOR = 'button, .code-header, .code-actions, .code-expand, [data-quote-exclude]';

const BLOCK_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DIV', 'DL', 'DT', 'FIGCAPTION',
  'FIGURE', 'FOOTER', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'LI', 'MAIN',
  'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TBODY', 'TFOOT', 'THEAD', 'TR', 'UL',
]);
const CELL_TAGS = new Set(['TD', 'TH']);

const REMOVED_SELECTOR = [
  'button',
  '.code-header',
  '.code-actions',
  '.code-expand',
  '.katex-mathml',
  '[data-quote-exclude]',
  '[hidden]',
  '.sr-only',
].join(', ');

function elementOf(node: Node): Element | null {
  return node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
}

/** 选区必须完整落在同一个助手正文容器内，且不包含按钮/代码头等 UI 装饰。 */
export function isQuotableSelection(
  selection: Selection | null,
  container: HTMLElement,
): boolean {
  if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return false;
  const range = selection.getRangeAt(0);

  const startElement = elementOf(range.startContainer);
  const endElement = elementOf(range.endContainer);
  const startSource = startElement?.closest(QUOTE_SOURCE_SELECTOR) ?? null;
  const endSource = endElement?.closest(QUOTE_SOURCE_SELECTOR) ?? null;
  if (!startSource || startSource !== endSource || !container.contains(startSource)) return false;
  if (startElement?.closest(EXCLUDED_SELECTOR) || endElement?.closest(EXCLUDED_SELECTOR)) return false;
  return true;
}

/**
 * 把选区投影成可见文本：
 * - 剔除按钮、代码头、KaTeX MathML 等渲染装饰；
 * - 块级元素补换行、表格单元格补制表符；
 * - 压缩多余空行并 trim。
 */
export function projectRangeText(range: Range): string {
  const root = document.createElement('div');
  root.appendChild(range.cloneContents());
  root.querySelectorAll(REMOVED_SELECTOR).forEach((element) => element.remove());
  root.querySelectorAll('[aria-hidden="true"]').forEach((element) => {
    if (!element.classList.contains('katex-html')) element.remove();
  });

  let output = '';
  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const value = node.textContent ?? '';
      // 块级容器之间的排版空白不算选区内容（否则会多出空行）
      const parent = node.parentElement;
      if (value.trim() === '' && (parent === null || BLOCK_TAGS.has(parent.tagName))) return;
      output += value;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const element = node as Element;
    if (element.tagName === 'BR') {
      output += '\n';
      return;
    }
    const block = BLOCK_TAGS.has(element.tagName);
    const cell = CELL_TAGS.has(element.tagName);
    if (block && output && !output.endsWith('\n')) output += '\n';
    if (cell && output && !output.endsWith('\t') && !output.endsWith('\n')) output += '\t';
    for (const child of Array.from(element.childNodes)) walk(child);
    if (block && !output.endsWith('\n')) output += '\n';
  };
  for (const child of Array.from(root.childNodes)) walk(child);

  return output
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export interface QuoteButtonPosition {
  left: number;
  top: number;
}

const BUTTON_WIDTH = 84;
const BUTTON_HEIGHT = 32;
const GAP = 8;
const PAD = 8;

/**
 * 浮层定位：选区上方居中；上方放不下时放到下方；最终 clamp 在容器可视区内。
 * 选区完全滚出可视区时返回 null（不展示）。
 */
export function computeQuoteButtonPosition(
  rect: DOMRect,
  containerRect: DOMRect,
): QuoteButtonPosition | null {
  if (rect.width <= 0 && rect.height <= 0) return null;

  const leftEdge = Math.max(PAD, containerRect.left + PAD);
  const rightEdge = Math.min(window.innerWidth - PAD, containerRect.right - PAD);
  const topEdge = Math.max(PAD, containerRect.top + PAD);
  const bottomEdge = Math.min(window.innerHeight - PAD, containerRect.bottom - PAD);
  if (rightEdge <= leftEdge || bottomEdge <= topEdge) return null;
  if (rect.bottom < topEdge || rect.top > bottomEdge) return null;

  const centered = rect.left + rect.width / 2 - BUTTON_WIDTH / 2;
  const left = Math.min(
    Math.max(centered, leftEdge),
    Math.max(leftEdge, rightEdge - BUTTON_WIDTH),
  );

  let top = rect.top - BUTTON_HEIGHT - GAP;
  if (top < topEdge) top = rect.bottom + GAP;
  top = Math.min(Math.max(top, topEdge), Math.max(topEdge, bottomEdge - BUTTON_HEIGHT));

  return { left, top };
}
