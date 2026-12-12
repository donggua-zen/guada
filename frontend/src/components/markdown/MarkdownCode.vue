<script setup lang="ts">
/**
 * 代码块渲染（mdast `code` 节点）。
 *
 * DOM 结构与旧 marked renderer 完全一致：
 *   .custom-code-block[.is-collapsible]
 *     .code-header > .code-language + .code-actions > button.code-wrap-button + button.copy-code-button
 *     .code-scroll > pre.hljs[.language-x] > code.hljs[.language-x]
 *     button.code-expand          （超过阈值行数时）
 *
 * 交互仍由 `MarkdownContent` 的事件委托处理（复制 / 折行 / 展开），
 * 这里只负责产出正确的结构，不绑定点击逻辑——避免两套事件路径。
 */
import { computed } from 'vue'
import type { Code } from 'mdast'
import hljs from 'highlight.js/lib/common'
import { CODE_COLLAPSE_MIN_LINES, IconChevronDown, IconWrap } from './markdownIcons'
import TurnActionIcon from '../icons/TurnActionIcon.vue'

const props = defineProps<{ node: Code }>()

/** fence 信息串来自模型输出：只允许类名字符集进入 class / 文案，避免属性逃逸 */
const lang = computed(() => {
  const raw = props.node.lang || 'text'
  return raw.replace(/[^a-zA-Z0-9_+-]/g, '').toLowerCase() || 'text'
})

const lineCount = computed(() => props.node.value.split('\n').length)
const collapsible = computed(() => lineCount.value > CODE_COLLAPSE_MIN_LINES)

const highlighted = computed(() => {
  const text = props.node.value
  if (!hljs.getLanguage(lang.value)) {
    return hljs.highlight(text, { language: 'plaintext' }).value
  }
  return hljs.highlight(text, { language: lang.value }).value
})
</script>

<template>
  <div class="custom-code-block" :class="{ 'is-collapsible': collapsible }">
    <div class="code-header">
      <span class="code-language">{{ lang }}</span>
      <span class="code-actions">
        <button class="code-wrap-button" aria-pressed="false" title="切换折行">
          <IconWrap />
        </button>
        <button class="copy-code-button" title="复制代码">
          <TurnActionIcon name="copy" />
        </button>
      </span>
    </div>
    <div class="code-scroll">
      <pre class="hljs" :class="`language-${lang}`"><code class="hljs" :class="`language-${lang}`" v-html="highlighted" /></pre>
    </div>
    <button v-if="collapsible" class="code-expand" aria-expanded="false" title="展开/收起代码块">
      <IconChevronDown />
    </button>
  </div>
</template>
