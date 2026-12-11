<template>
  <NodeViewWrapper as="span" class="quote-chip" data-type="quote" contenteditable="false">
    <TextQuote16Regular class="quote-chip__icon w-3.5 h-3.5" />
    <span class="quote-chip__text" v-tooltip="fullText">{{ preview }}</span>
    <button type="button" class="quote-chip__remove" :aria-label="t('chat.input.quoteRemove')"
      v-tooltip="t('chat.input.quoteRemove')" @pointerdown.prevent @click.stop="remove" @keydown="stopKeydown">
      <Dismiss12Regular class="w-3 h-3" />
    </button>
  </NodeViewWrapper>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { NodeViewWrapper, nodeViewProps } from '@tiptap/vue-3';
import { Dismiss12Regular, TextQuote16Regular } from '@vicons/fluent';

const props = defineProps(nodeViewProps);
const { t } = useI18n();

const fullText = computed(() => {
  const value = props.node.attrs.text;
  return typeof value === 'string' ? value : '';
});

/** 单行预览：折叠空白、截断到 120 字符（完整文本走悬浮提示）。 */
const preview = computed(() => {
  const collapsed = fullText.value.replace(/\s+/g, ' ').trim();
  return collapsed.length > 120 ? `${collapsed.slice(0, 120)}…` : collapsed;
});

/**
 * 整体删除引用节点，光标回到原位置。
 *
 * 注意：`props.node` 被 Vue 的 reactive 深度代理，ProseMirror 的
 * `NodeType.isLeaf` 依赖 `contentMatch == ContentMatch.empty` 的引用比较，
 * 经过代理后恒为 false，`nodeSize` 会被算成 2。必须从文档里取原始节点。
 */
const remove = (): void => {
  const pos = props.getPos();
  if (typeof pos !== 'number') return;
  const node = props.editor.state.doc.nodeAt(pos);
  const size = node?.type.name === 'quote' ? node.nodeSize : 1;
  props.editor.chain().focus().deleteRange({ from: pos, to: pos + size }).run();
};

/** 删除按钮的键盘事件不冒泡到编辑器：否则 Enter 会被当成"发送消息"。 */
const stopKeydown = (event: KeyboardEvent): void => {
  event.stopPropagation();
};
</script>

<style scoped>
.quote-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  height: 24px;
  padding: 0 2px 0 6px;
  margin: 0 2px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--gd-color-primary) 12%, transparent);
  color: var(--gd-color-text);
  font-size: 0.92em;
  line-height: 1;
  vertical-align: middle;
  user-select: none;
  white-space: nowrap;
}

.quote-chip__icon {
  flex: none;
  color: var(--gd-color-primary);
}

.quote-chip__text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  word-break: normal;
}

.quote-chip__remove {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 16px;
  height: 16px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: var(--gd-color-text-subtle);
  cursor: pointer;
}

.quote-chip__remove:hover {
  background: rgba(0, 0, 0, 0.06);
  color: var(--gd-color-text);
}
</style>
