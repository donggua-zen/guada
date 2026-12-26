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
 * 复制和普通 Markdown 的按钮仍走 MarkdownContent 事件委托。仅聊天正文有
 * 展开/折行记忆时这两个按钮受 Vue 控制，以便重挂首帧即渲染正确高度和 ARIA。
 */
import { computed } from 'vue'
import { useCodeDisclosure } from '@/utils/markdownCodeDisclosure'
import type { Code } from 'mdast'
import hljs from 'highlight.js/lib/common'
import { CODE_COLLAPSE_MIN_LINES, IconChevronDown, IconWrap } from './markdownIcons'
import TurnActionIcon from '../icons/TurnActionIcon.vue'

const props = defineProps<{ node: Code; sourceOffset?: number }>()

/** fence 信息串来自模型输出：只允许类名字符集进入 class / 文案，避免属性逃逸 */
const lang = computed(() => {
  const raw = props.node.lang || 'text'
  return raw.replace(/[^a-zA-Z0-9_+-]/g, '').toLowerCase() || 'text'
})

const lineCount = computed(() => props.node.value.split('\n').length)
const collapsible = computed(() => lineCount.value > CODE_COLLAPSE_MIN_LINES)
const disclosure = useCodeDisclosure(() => props.sourceOffset)
const wrapped = computed(() => disclosure?.read('wrap') ?? false)
const expanded = computed(() => collapsible.value && (disclosure?.read('expand') ?? false))

const highlighted = computed(() => {
  const text = props.node.value
  if (!hljs.getLanguage(lang.value)) {
    return hljs.highlight(text, { language: 'plaintext' }).value
  }
  return hljs.highlight(text, { language: lang.value }).value
})
</script>

<template>
  <div class="custom-code-block" :class="{ 'is-collapsible': collapsible, 'is-expanded': expanded, 'is-wrap': wrapped }">
    <div class="code-header">
      <span class="code-language">{{ lang }}</span>
      <span class="code-actions">
        <button class="code-wrap-button" :aria-pressed="wrapped" title="切换折行"
          @click="disclosure?.toggle($event, 'wrap')">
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
    <button v-if="collapsible" class="code-expand" :aria-expanded="expanded" title="展开/收起代码块"
      @click="disclosure?.toggle($event, 'expand')">
      <IconChevronDown />
    </button>
  </div>
</template>
