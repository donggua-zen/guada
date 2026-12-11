import { describe, expect, it } from 'vitest';
import { formatQuoteText, messageQuoteRanges, quoteTextOf, renderUserTextHtml } from './chatQuote';

describe('formatQuoteText', () => {
  it('归一化换行并给每行加引用前缀', () => {
    expect(formatQuoteText('a\r\nb\n\nc')).toBe('> a\n> b\n> \n> c');
    expect(formatQuoteText('hello')).toBe('> hello');
  });
});

describe('quoteTextOf', () => {
  it('每行去掉一个引用标记', () => {
    expect(quoteTextOf('> a\n> b')).toBe('a\nb');
    expect(quoteTextOf('  > a\n> b')).toBe('a\nb');
  });
});

describe('messageQuoteRanges', () => {
  it('只识别行首引用，行内 > 不算', () => {
    const text = 'before\na > b\n> quoted\n> lines\n\nafter';
    const ranges = messageQuoteRanges(text);
    expect(ranges).toHaveLength(1);
    expect(text.slice(ranges[0].start, ranges[0].end)).toBe('> quoted\n> lines');
  });

  it('全空白引用不算', () => {
    expect(messageQuoteRanges('> \n> ')).toEqual([]);
    expect(messageQuoteRanges('plain')).toEqual([]);
  });

  it('最多支持 3 个前导空格', () => {
    expect(messageQuoteRanges('   > quoted')).toHaveLength(1);
    expect(messageQuoteRanges('    > quoted')).toHaveLength(0);
  });
});

describe('renderUserTextHtml', () => {
  it('引用段渲染为 chip，后续追问保留', () => {
    const html = renderUserTextHtml('> quoted\n> lines\nquestion');
    expect(html).toContain('class="user-quote"');
    expect(html).toContain('data-quote-text="quoted\nlines"');
    expect(html).toContain('question');
    expect(html).not.toContain('&gt; quoted');
  });

  it('引用内的 command 标签不解析为徽标', () => {
    const html = renderUserTextHtml('> [/skill:coder]');
    expect(html).toContain('class="user-quote"');
    expect(html).not.toContain('class="command-badge"');
  });

  it('引用外的 command 标签仍渲染徽标', () => {
    const html = renderUserTextHtml('[/skill:coder label="coder"]');
    expect(html).toContain('class="command-badge"');
    expect(html).toContain('data-label="coder"');
  });

  it('普通文本做 HTML 转义', () => {
    const html = renderUserTextHtml('<img src=x onerror=alert(1)>');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
  });

  it('支持多个引用段', () => {
    const html = renderUserTextHtml('> one\n\nmid\n\n> two');
    expect(html.match(/class="user-quote"/g)).toHaveLength(2);
    expect(html).toContain('mid');
  });

  it('去掉首尾空行', () => {
    expect(renderUserTextHtml('\n\n> quoted\n\n')).toContain('class="user-quote"');
    expect(renderUserTextHtml('\n\n')).toBe('');
  });
});
