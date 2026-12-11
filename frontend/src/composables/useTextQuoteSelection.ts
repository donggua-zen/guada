/**
 * 助手正文划词 → 浮出「引用」按钮的选区跟踪。
 *
 * 只监听 pointerup/keyup 做求值（selectionchange 仅用于折叠时收起），
 * 滚动/尺寸变化/Esc/点外部都会收起，避免浮层停在过期位置。
 */
import { onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue';
import {
  computeQuoteButtonPosition,
  isQuotableSelection,
  projectRangeText,
  type QuoteButtonPosition,
} from '@/utils/selectionQuote';

interface UseTextQuoteSelectionOptions {
  /** 会话根容器（只接受其中 assistant-body 正文里的选区） */
  containerRef: Ref<HTMLElement | null>;
  /** 只读/待答/无会话时禁用 */
  enabled: Ref<boolean>;
}

const TOOLBAR_SELECTOR = '[data-quote-selection-toolbar]';

export function useTextQuoteSelection({
  containerRef,
  enabled,
}: UseTextQuoteSelectionOptions) {
  const visible = ref(false);
  const position = ref<QuoteButtonPosition | null>(null);
  const text = ref('');

  const dismiss = (): void => {
    visible.value = false;
    position.value = null;
    text.value = '';
  };

  /** 重新读取当前选区并刷新浮层；无效则收起。 */
  const evaluate = (): void => {
    if (!enabled.value) {
      dismiss();
      return;
    }
    const container = containerRef.value;
    const selection = window.getSelection();
    if (!container || !isQuotableSelection(selection, container)) {
      dismiss();
      return;
    }

    const range = selection!.getRangeAt(0);
    const value = projectRangeText(range);
    if (!value) {
      dismiss();
      return;
    }
    const next = computeQuoteButtonPosition(range.getBoundingClientRect(), container.getBoundingClientRect());
    if (!next) {
      dismiss();
      return;
    }

    text.value = value;
    position.value = next;
    visible.value = true;
  };

  const onPointerUp = (event: PointerEvent): void => {
    if (event.button !== 0) return;
    evaluate();
  };

  const onKeyUp = (event: KeyboardEvent): void => {
    if (!enabled.value) return;
    const selectionKey = event.key === 'Shift'
      || event.key.startsWith('Arrow')
      || event.key === 'Home'
      || event.key === 'End'
      || event.key === 'PageUp'
      || event.key === 'PageDown';
    if (!selectionKey && !event.shiftKey) return;
    evaluate();
  };

  const onPointerDown = (event: PointerEvent): void => {
    const target = event.target;
    if (target instanceof Element && target.closest(TOOLBAR_SELECTOR)) return;
    dismiss();
  };

  const onScroll = (): void => dismiss();
  const onResize = (): void => dismiss();
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') dismiss();
  };
  const onSelectionChange = (): void => {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed) dismiss();
  };

  watch(enabled, (value) => {
    if (!value) dismiss();
  });

  onMounted(() => {
    document.addEventListener('pointerup', onPointerUp, true);
    document.addEventListener('keyup', onKeyUp, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('selectionchange', onSelectionChange);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
  });

  onBeforeUnmount(() => {
    document.removeEventListener('pointerup', onPointerUp, true);
    document.removeEventListener('keyup', onKeyUp, true);
    document.removeEventListener('pointerdown', onPointerDown, true);
    document.removeEventListener('keydown', onKeyDown, true);
    document.removeEventListener('selectionchange', onSelectionChange);
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', onResize);
  });

  return { visible, position, text, dismiss, evaluate };
}
