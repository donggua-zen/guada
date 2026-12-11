// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { QuoteNode } from '@/components/chat/chat-input/quoteNode';
import { formatQuoteText } from './chatQuote';
import {
  deriveQuoteSpans,
  projectQuoteSpans,
  restoreComposerHtml,
  sameQuoteSpans,
  validateQuoteSpans,
} from './composerQuote';

/** 测试用普通正文渲染：只做转义 + 换行（command 徽标不影响 span 逻辑） */
const renderPlainText = (text: string): string => text
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/\n/g, '<br>');

let editor: Editor | null = null;

function createEditor(content: string): Editor {
  editor = new Editor({
    element: document.createElement('div'),
    extensions: [StarterKit, QuoteNode],
    content,
  });
  return editor;
}

afterEach(() => {
  editor?.destroy();
  editor = null;
});

describe('projectQuoteSpans', () => {
  it('引用 span 与 editor.getText 的偏移一致', () => {
    const instance = createEditor('<p>before </p>');
    instance.commands.insertContent({ type: 'quote', attrs: { text: 'quoted\nlines' } });
    instance.commands.insertContent(' after');

    const text = instance.getText();
    const spans = projectQuoteSpans(instance.state.doc, text);
    expect(spans).toHaveLength(1);
    expect(text.slice(spans[0].offset, spans[0].offset + spans[0].length))
      .toBe(formatQuoteText('quoted\nlines'));
    expect(spans[0].text).toBe('quoted\nlines');
  });

  it('多个引用按文档顺序匹配', () => {
    const instance = createEditor('<p></p>');
    instance.commands.insertContent({ type: 'quote', attrs: { text: 'one' } });
    instance.commands.insertContent(' middle ');
    instance.commands.insertContent({ type: 'quote', attrs: { text: 'two' } });

    const text = instance.getText();
    const spans = projectQuoteSpans(instance.state.doc, text);
    expect(spans.map((span) => span.text)).toEqual(['one', 'two']);
  });
});

describe('validateQuoteSpans', () => {
  it('拒绝与正文不一致的 span', () => {
    const text = 'x\n> a\n';
    expect(validateQuoteSpans(text, [{ offset: 0, length: 3, text: 'a' }])).toEqual([]);
  });

  it('过滤重叠项并排序', () => {
    const text = '> a\n> b';
    const spans = validateQuoteSpans(text, [
      { offset: 0, length: 3, text: 'a' },
      { offset: 2, length: 4, text: 'a\n> ' },
    ]);
    expect(spans).toHaveLength(1);
    expect(spans[0].offset).toBe(0);
  });
});

describe('restoreComposerHtml', () => {
  it('恢复后再序列化文本稳定', () => {
    const source = createEditor('<p>before </p>');
    source.commands.insertContent({ type: 'quote', attrs: { text: 'quoted\nlines' } });
    source.commands.insertContent(' after');
    const text = source.getText();
    const spans = projectQuoteSpans(source.state.doc, text);

    const restored = createEditor(restoreComposerHtml(text, spans, renderPlainText));
    expect(restored.getText()).toBe(text);
    expect(projectQuoteSpans(restored.state.doc, restored.getText()).map((span) => span.text))
      .toEqual(['quoted\nlines']);
  });

  it('无有效 span 时退回纯文本渲染', () => {
    const html = restoreComposerHtml('hello\nworld', [], renderPlainText);
    expect(html).toBe('hello<br>world');
  });
});

describe('deriveQuoteSpans', () => {
  it('从 `> ` 行派生 span（队列/编辑回填）', () => {
    const text = '> a\n> b\n\nquestion';
    expect(deriveQuoteSpans(text)).toEqual([
      { offset: 0, length: 7, text: 'a\nb' },
    ]);
  });

  it('没有引用时返回空数组', () => {
    expect(deriveQuoteSpans('plain text')).toEqual([]);
  });
});

describe('sameQuoteSpans', () => {
  it('按 offset/length/text 比较', () => {
    expect(sameQuoteSpans([], undefined)).toBe(true);
    expect(sameQuoteSpans(
      [{ offset: 0, length: 3, text: 'a' }],
      [{ offset: 0, length: 3, text: 'a' }],
    )).toBe(true);
    expect(sameQuoteSpans(
      [{ offset: 0, length: 3, text: 'a' }],
      [{ offset: 1, length: 3, text: 'a' }],
    )).toBe(false);
  });
});
