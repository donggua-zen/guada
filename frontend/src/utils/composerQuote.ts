/**
 * 输入框引用 chip 的草稿 span 工具。
 *
 * 引用 chip 在序列化正文中的位置以 `{ offset, length, text }` 保存，
 * 切会话/编辑回填时按 span 精确重建 Tiptap quote 节点。
 */
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { ComposerQuoteSpan } from '@/types/session';
import { formatQuoteText, messageQuoteRanges, quoteTextOf } from './chatQuote';

/**
 * 从编辑器文档反推引用 chip 在 `editor.getText()` 文本中的 span。
 * 按文档顺序、从游标向后查找 `formatQuoteText(text)`；找不到就跳过，
 * 该引用在草稿恢复时退化为纯文本。
 */
export function projectQuoteSpans(
  doc: ProseMirrorNode,
  text: string,
): ComposerQuoteSpan[] {
  const quoteTexts: string[] = [];
  doc.descendants((node) => {
    if (node.type.name === 'quote') {
      const raw = typeof node.attrs.text === 'string' ? node.attrs.text : '';
      if (raw.trim()) quoteTexts.push(raw);
      return false;
    }
    return true;
  });

  const spans: ComposerQuoteSpan[] = [];
  let cursor = 0;
  for (const raw of quoteTexts) {
    const serialized = formatQuoteText(raw);
    const offset = text.indexOf(serialized, cursor);
    if (offset < 0) continue;
    spans.push({ offset, length: serialized.length, text: raw });
    cursor = offset + serialized.length;
  }
  return spans;
}

/**
 * 校验 span 与正文一致：`text.slice(offset, offset + length) === formatQuoteText(text)`。
 * 过滤空文本、越界、错位与重叠项；返回按 offset 排序的新数组。
 */
export function validateQuoteSpans(
  text: string,
  spans: readonly ComposerQuoteSpan[] | undefined,
): ComposerQuoteSpan[] {
  if (!spans?.length) return [];
  const accepted = [...spans]
    .filter((span) => span && Number.isInteger(span.offset) && Number.isInteger(span.length))
    .filter((span) => span.offset >= 0 && span.length > 0 && span.offset + span.length <= text.length)
    .filter((span) => span.text.trim() !== '')
    .filter((span) => text.slice(span.offset, span.offset + span.length) === formatQuoteText(span.text))
    .sort((a, b) => a.offset - b.offset);

  const result: ComposerQuoteSpan[] = [];
  let end = -1;
  for (const span of accepted) {
    if (span.offset < end) continue;
    result.push({ offset: span.offset, length: span.length, text: span.text });
    end = span.offset + span.length;
  }
  return result;
}

/**
 * 从纯文本派生引用 span。
 * 队列回填、编辑已发送消息时只有文本（后端不存 span），`> ` 标记本身足以重建。
 */
export function deriveQuoteSpans(text: string): ComposerQuoteSpan[] {
  if (!text) return [];
  return messageQuoteRanges(text)
    .map((range) => ({
      offset: range.start,
      length: range.end - range.start,
      text: quoteTextOf(text.slice(range.start, range.end)),
    }))
    .filter((span) => span.text.trim() !== '');
}

/**
 * 按 span 把纯文本恢复成 Tiptap 可解析的 HTML。
 *
 * 引用节点 `renderText` 会在两侧各补一个换行；恢复时先去掉紧邻的一个，
 * 保证「序列化 → 恢复 → 再序列化」文本稳定。
 *
 * @param text 序列化正文
 * @param spans 引用 span（先校验）
 * @param renderPlainText 普通正文段的渲染（command 徽标 + 换行）
 */
export function restoreComposerHtml(
  text: string,
  spans: readonly ComposerQuoteSpan[] | undefined,
  renderPlainText: (value: string) => string,
): string {
  const valid = validateQuoteSpans(text, spans);
  if (valid.length === 0) return renderPlainText(text);

  let html = '';
  let cursor = 0;
  let trimLeadingNewline = false;
  const emitText = (segment: string): void => {
    if (!segment) return;
    let next = segment;
    if (trimLeadingNewline && next.startsWith('\n')) next = next.slice(1);
    trimLeadingNewline = false;
    if (next) html += renderPlainText(next);
  };

  for (const span of valid) {
    let before = text.slice(cursor, span.offset);
    if (before.endsWith('\n')) before = before.slice(0, -1);
    emitText(before);
    html += `<span data-type="quote" data-text="${encodeURIComponent(span.text)}"></span>`;
    trimLeadingNewline = true;
    cursor = span.offset + span.length;
  }
  emitText(text.slice(cursor));
  return html;
}

/** span 列表深比较（offset/length/text），用于避免重复 emit。 */
export function sameQuoteSpans(
  a: readonly ComposerQuoteSpan[] | undefined,
  b: readonly ComposerQuoteSpan[] | undefined,
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  return left.every((span, index) => {
    const other = right[index];
    return other !== undefined
      && span.offset === other.offset
      && span.length === other.length
      && span.text === other.text;
  });
}
