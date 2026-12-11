/**
 * 聊天划词引用的纯文本工具。
 *
 * 引用以普通 Markdown 引用块（每行 `> ` 前缀）进入消息正文：
 * - 模型看到的就是普通引用文本，后端零改动；
 * - 输入框用 Tiptap atom 节点显示 chip，序列化仍走 `> ` 文本；
 * - 发送后的用户气泡按连续 `> ` 行把引用折叠回 chip。
 */

/** 每行加 `> ` 前缀（空行也加，保持 Markdown 引用块连续）。 */
export function formatQuoteText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

/** 去掉每行一个 `> ` 前缀，得到引用原文。 */
export function quoteTextOf(block: string): string {
  return block
    .replace(/\r\n?/g, '\n')
    .replace(/^ {0,3}>[ \t]?/gm, '');
}

export interface MessageQuoteRange {
  readonly start: number;
  readonly end: number;
}

/**
 * 识别消息正文里连续的 Markdown 引用行（最多 3 个前导空格）。
 * 行内 `>`（如 `a > b`）不算；去掉前缀后全空白的引用不算。
 */
export function messageQuoteRanges(text: string): MessageQuoteRange[] {
  const ranges: MessageQuoteRange[] = [];
  const pattern = /^ {0,3}>[^\r\n]*(?:\r?\n {0,3}>[^\r\n]*)*/gm;
  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (quoteTextOf(match[0]).trim() !== '') {
      ranges.push({ start, end: start + match[0].length });
    }
  }
  return ranges;
}

const COMMAND_TAG_SOURCE =
  String.raw`\[([\/@])([a-zA-Z][\w\-\/]*):([\w-]+)((?:\s+\w+="[^"]*")*)\s*\]`;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 普通正文段的 command 徽标渲染。
 * 先匹配原始文本再转义，避免先把属性引号转成 `&quot;` 导致标签匹配不到。
 */
function renderCommandBadges(raw: string): string {
  const pattern = new RegExp(COMMAND_TAG_SOURCE, 'g');
  let html = '';
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(raw)) !== null) {
    html += escapeHtml(raw.slice(cursor, match.index));
    const [, prefix, provider, name, attrsStr] = match;
    const attrs: Record<string, string> = { label: '' };
    if (attrsStr) {
      const attrPattern = /(\w+)="([^"]*)"/g;
      let attrMatch: RegExpExecArray | null;
      while ((attrMatch = attrPattern.exec(attrsStr)) !== null) {
        attrs[attrMatch[1]] = attrMatch[2];
      }
    }
    const displayText = attrs.label || `${prefix}${name}`;
    const dataAttrs = Object.entries(attrs)
      .filter(([key]) => key !== 'label')
      .map(([key, value]) => ` data-${key}="${escapeHtml(value)}"`)
      .join('');
    html += `<span data-type="command" data-provider-id="${escapeHtml(provider)}" data-name="${escapeHtml(name)}" data-label="${escapeHtml(attrs.label || '')}" data-trigger="${escapeHtml(prefix)}"${dataAttrs} class="command-badge" style="color: var(--gd-color-primary);">${escapeHtml(displayText)}</span>`;
    cursor = match.index + match[0].length;
  }
  html += escapeHtml(raw.slice(cursor));
  return html;
}

const QUOTE_ICON_SVG =
  '<svg class="user-quote__icon" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
  + '<path d="M11 4a1 1 0 1 1 0 2a1 1 0 0 1 0-2zm.885 2.794c-.23 1.592-.852 2.966-2.239 4.352a.5.5 0 0 0 .708.708C12.473 9.734 13 7.592 13 5a2 2 0 1 0-1.115 1.794zM5 4a1 1 0 1 1 0 2a1 1 0 0 1 0-2zm.885 2.794c-.23 1.592-.852 2.966-2.239 4.352a.5.5 0 0 0 .708.708C6.473 9.734 7 7.592 7 5a2 2 0 1 0-1.115 1.794z" fill="currentColor"/>'
  + '</svg>';

const QUOTE_PREVIEW_LIMIT = 300;

function renderQuoteChip(quoted: string): string {
  const collapsed = quoted.replace(/\s+/g, ' ').trim();
  const visible = collapsed.length > QUOTE_PREVIEW_LIMIT
    ? `${collapsed.slice(0, QUOTE_PREVIEW_LIMIT)}…`
    : collapsed;
  return `<span class="user-quote" data-quote-preview data-quote-text="${escapeHtml(quoted)}">${QUOTE_ICON_SVG}<span class="user-quote__text">${escapeHtml(visible)}</span></span>`;
}

/**
 * 用户正文 → 气泡 HTML。
 * 引用段只渲染 chip，不再解析其中的 command 标签（引用内容是字面文本）。
 */
export function renderUserTextHtml(text: string): string {
  if (!text) return text;
  const source = text.replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '');
  if (!source) return '';
  const ranges = messageQuoteRanges(source);
  if (ranges.length === 0) return renderCommandBadges(source);

  let html = '';
  let cursor = 0;
  for (const range of ranges) {
    html += renderCommandBadges(source.slice(cursor, range.start));
    html += renderQuoteChip(quoteTextOf(source.slice(range.start, range.end)));
    cursor = range.end;
  }
  html += renderCommandBadges(source.slice(cursor));
  return html;
}
