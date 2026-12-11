// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  computeQuoteButtonPosition,
  isQuotableSelection,
  projectRangeText,
} from './selectionQuote';

function selectRange(start: Node, startOffset: number, end: Node, endOffset: number): Selection {
  const range = document.createRange();
  range.setStart(start, startOffset);
  range.setEnd(end, endOffset);
  const selection = window.getSelection();
  if (!selection) throw new Error('jsdom 没有 Selection');
  selection.removeAllRanges();
  selection.addRange(range);
  return selection;
}

describe('isQuotableSelection', () => {
  it('接受同一个助手正文容器内的选区', () => {
    document.body.innerHTML = '<div id="root"><div data-quote-source="assistant-body"><p id="p">hello</p></div></div>';
    const root = document.getElementById('root') as HTMLElement;
    const text = document.getElementById('p')!.firstChild as Text;
    expect(isQuotableSelection(selectRange(text, 0, text, 5), root)).toBe(true);
  });

  it('拒绝跨正文容器的选区', () => {
    document.body.innerHTML = `
      <div id="root">
        <div data-quote-source="assistant-body"><p id="a">one</p></div>
        <div data-quote-source="assistant-body"><p id="b">two</p></div>
      </div>`;
    const root = document.getElementById('root') as HTMLElement;
    const a = document.getElementById('a')!.firstChild as Text;
    const b = document.getElementById('b')!.firstChild as Text;
    expect(isQuotableSelection(selectRange(a, 0, b, 3), root)).toBe(false);
  });

  it('拒绝容器外的选区', () => {
    document.body.innerHTML = '<div id="root"></div><div data-quote-source="assistant-body"><p id="p">hello</p></div>';
    const root = document.getElementById('root') as HTMLElement;
    const text = document.getElementById('p')!.firstChild as Text;
    expect(isQuotableSelection(selectRange(text, 0, text, 5), root)).toBe(false);
  });

  it('拒绝按钮内的选区', () => {
    document.body.innerHTML = '<div id="root"><div data-quote-source="assistant-body"><p><button id="b">复制</button></p></div></div>';
    const root = document.getElementById('root') as HTMLElement;
    const text = document.getElementById('b')!.firstChild as Text;
    expect(isQuotableSelection(selectRange(text, 0, text, 2), root)).toBe(false);
  });
});

describe('projectRangeText', () => {
  it('剔除代码头按钮，保留代码文本', () => {
    document.body.innerHTML = `
      <div id="root"><div data-quote-source="assistant-body">
        <p id="p">Hello <strong>world</strong></p>
        <pre><div class="code-header"><span class="code-language">ts</span><button>复制</button></div><code id="code">const a = 1</code></pre>
      </div></div>`;
    const start = document.getElementById('p')!.firstChild as Text;
    const end = document.getElementById('code')!.firstChild as Text;
    const range = document.createRange();
    range.setStart(start, 0);
    range.setEnd(end, end.textContent!.length);

    const text = projectRangeText(range);
    expect(text).toBe('Hello world\nconst a = 1');
    expect(text).not.toContain('复制');
  });

  it('KaTeX 只保留可见 HTML，不重复 MathML', () => {
    document.body.innerHTML = `
      <div id="root"><p id="p"><span class="katex"><span class="katex-mathml">E=mc2</span><span class="katex-html" aria-hidden="true">E=mc2</span></span></p></div>`;
    const range = document.createRange();
    range.selectNodeContents(document.getElementById('p') as HTMLElement);
    expect(projectRangeText(range)).toBe('E=mc2');
  });

  it('表格单元格用制表符分隔', () => {
    document.body.innerHTML = '<div id="root"><table id="t"><tbody><tr><td>A</td><td>B</td></tr></tbody></table></div>';
    const range = document.createRange();
    range.selectNodeContents(document.getElementById('t') as HTMLElement);
    expect(projectRangeText(range)).toBe('A\tB');
  });
});

describe('computeQuoteButtonPosition', () => {
  it('上方空间足够时放在选区上方居中', () => {
    const position = computeQuoteButtonPosition(
      new DOMRect(100, 200, 80, 20),
      new DOMRect(0, 0, 800, 600),
    );
    expect(position).not.toBeNull();
    expect(position!.left).toBe(98);
    expect(position!.top).toBe(160);
  });

  it('上方空间不足时放到下方', () => {
    const position = computeQuoteButtonPosition(
      new DOMRect(100, 4, 80, 20),
      new DOMRect(0, 0, 800, 600),
    );
    expect(position).not.toBeNull();
    expect(position!.top).toBe(32);
  });

  it('选区滚出可视区时返回 null', () => {
    const position = computeQuoteButtonPosition(
      new DOMRect(100, -200, 80, 20),
      new DOMRect(0, 0, 800, 600),
    );
    expect(position).toBeNull();
  });
});
