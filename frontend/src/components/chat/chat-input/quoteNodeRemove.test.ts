// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { defineComponent, h, nextTick, ref, watch } from 'vue';
import { mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { Editor } from '@tiptap/core';
import { EditorContent, useEditor } from '@tiptap/vue-3';
import StarterKit from '@tiptap/starter-kit';
import { QuoteNode } from './quoteNode';
import { projectQuoteSpans, restoreComposerHtml, sameQuoteSpans, validateQuoteSpans } from '@/utils/composerQuote';
import type { ComposerQuoteSpan } from '@/types/session';

let editorInstance: Editor | null = null;

const i18n = createI18n({
  legacy: false,
  locale: 'zh-CN',
  messages: { 'zh-CN': { chat: { input: { quoteRemove: '移除引用' } } } },
});

const tooltipStub = {
  mounted: () => undefined,
  updated: () => undefined,
  unmounted: () => undefined,
};

const Wrapper = defineComponent({
  setup() {
    const editor = useEditor({
      extensions: [StarterKit, QuoteNode],
      content: '<p></p>',
    });
    watch(editor, (value) => { editorInstance = value ?? null; }, { immediate: true });
    return () => h(EditorContent, { editor: editor.value });
  },
});

function quoteTexts(editor: Editor): string[] {
  const texts: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.name === 'quote') texts.push(String(node.attrs.text));
    return true;
  });
  return texts;
}

/** 模拟 ChatInput 的 value/quotes 双向同步：复现删除时的恢复链路 */
const ChatInputLike = defineComponent({
  setup() {
    const value = ref('');
    const quotes = ref<ComposerQuoteSpan[]>([]);
    const renderPlainText = (text: string): string => text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/\n/g, '<br>');

    const editor = useEditor({
      extensions: [StarterKit, QuoteNode],
      content: '',
      onUpdate: ({ editor: ed }) => {
        const content = ed.getText();
        value.value = content;
        const spans = projectQuoteSpans(ed.state.doc, content);
        if (!sameQuoteSpans(spans, quotes.value)) quotes.value = spans;
      },
    });
    watch(editor, (instance) => { editorInstance = instance ?? null; }, { immediate: true });

    watch(value, (val) => {
      const ed = editor.value;
      if (!ed || ed.getText() === val) return;
      const spans = validateQuoteSpans(val, quotes.value);
      ed.commands.setContent(restoreComposerHtml(val, spans, renderPlainText), { emitUpdate: false });
      const normalized = ed.getText();
      if (normalized !== val) {
        value.value = normalized;
        const next = projectQuoteSpans(ed.state.doc, normalized);
        if (!sameQuoteSpans(next, quotes.value)) quotes.value = next;
      }
    });

    return () => h(EditorContent, { editor: editor.value });
  },
});

describe('QuoteNode 删除按钮', () => {
  it('删除第一个 chip 只删除它自己', async () => {
    const wrapper = mount(Wrapper, {
      attachTo: document.body,
      global: { plugins: [i18n], directives: { tooltip: tooltipStub } },
    });
    await nextTick();
    const editor = editorInstance;
    expect(editor).not.toBeNull();
    if (!editor) return;

    editor.commands.setContent('<p>before </p>');
    editor.commands.insertContent({ type: 'quote', attrs: { text: 'one' } });
    editor.commands.insertContent(' middle ');
    editor.commands.insertContent({ type: 'quote', attrs: { text: 'two' } });
    await nextTick();

    const buttons = wrapper.findAll('.quote-chip__remove');
    expect(buttons).toHaveLength(2);

    await buttons[0].trigger('click');
    await nextTick();

    expect(quoteTexts(editor)).toEqual(['two']);
    wrapper.unmount();
  });

  it('带 value/quotes 同步时删除第一个 chip 仍只删自己', async () => {
    const wrapper = mount(ChatInputLike, {
      attachTo: document.body,
      global: { plugins: [i18n], directives: { tooltip: tooltipStub } },
    });
    await nextTick();
    const editor = editorInstance;
    expect(editor).not.toBeNull();
    if (!editor) return;

    editor.commands.setContent('<p>before </p>');
    editor.commands.insertContent({ type: 'quote', attrs: { text: 'one' } });
    editor.commands.insertContent(' middle ');
    editor.commands.insertContent({ type: 'quote', attrs: { text: 'two' } });
    await nextTick();
    await nextTick();

    const buttons = wrapper.findAll('.quote-chip__remove');
    expect(buttons).toHaveLength(2);

    await buttons[0].trigger('click');
    await nextTick();
    await nextTick();

    expect(quoteTexts(editor)).toEqual(['two']);
    wrapper.unmount();
  });

  it('相邻/多个 chip 时删除任意一个都只删自己', async () => {
    const wrapper = mount(Wrapper, {
      attachTo: document.body,
      global: { plugins: [i18n], directives: { tooltip: tooltipStub } },
    });
    await nextTick();
    const editor = editorInstance;
    expect(editor).not.toBeNull();
    if (!editor) return;

    editor.commands.setContent('<p></p>');
    editor.commands.insertContent({ type: 'quote', attrs: { text: 'one' } });
    editor.commands.insertContent({ type: 'quote', attrs: { text: 'two' } });
    editor.commands.insertContent(' tail ');
    editor.commands.insertContent({ type: 'quote', attrs: { text: 'three' } });
    await nextTick();

    const buttons = wrapper.findAll('.quote-chip__remove');
    expect(buttons).toHaveLength(3);

    await buttons[1].trigger('click');
    await nextTick();

    expect(quoteTexts(editor)).toEqual(['one', 'three']);
    wrapper.unmount();
  });
});
