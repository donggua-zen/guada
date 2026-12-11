import { Node, mergeAttributes } from '@tiptap/core';
import { VueNodeViewRenderer } from '@tiptap/vue-3';
import QuoteNodeView from './QuoteNodeView.vue';
import { formatQuoteText } from '@/utils/chatQuote';

/**
 * 输入框引用 chip 的 Tiptap 原子节点。
 *
 * 节点本身只保存引用原文；渲染成 chip 由 QuoteNodeView 承担，
 * 序列化（editor.getText / 剪贴板纯文本）统一走 `renderText`：
 *   \n> line1\n> line2\n
 * 因此模型看到的就是普通 Markdown 引用块，后端零改动。
 */
const decodeText = (value: string | null): string => {
  if (!value) return '';
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

export const QuoteNode = Node.create({
  name: 'quote',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: false,
  draggable: false,

  addAttributes() {
    return {
      text: {
        default: '',
        parseHTML: (element) => decodeText(element.getAttribute('data-text')),
        renderHTML: (attributes) => ({
          'data-text': encodeURIComponent(typeof attributes.text === 'string' ? attributes.text : ''),
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'span[data-type="quote"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      'span',
      mergeAttributes(HTMLAttributes, {
        'data-type': 'quote',
        class: 'quote-chip',
        contenteditable: 'false',
      }),
    ];
  },

  addNodeView() {
    return VueNodeViewRenderer(QuoteNodeView);
  },

  renderText({ node }) {
    const text = typeof node.attrs.text === 'string' ? node.attrs.text : '';
    if (!text.trim()) return '';
    return `\n${formatQuoteText(text)}\n`;
  },
});
