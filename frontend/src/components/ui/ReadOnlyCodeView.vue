<!-- 只读代码视图：逐行高亮 + 超长截断。
     用作 Markdown「源码」态、以及任何"看一眼源码"的场景——**不带任何编辑能力**
     （不引 CodeMirror：它的 readOnly 未接线、12 个语言包静态入包、还带保存键位）。 -->
<template>
  <div class="ro-code-view">
    <pre class="ro-code"><code><span v-for="(line, index) in visibleLines" :key="index" class="ro-code-line" v-html="line || '&nbsp;'"></span></code></pre>
    <div v-if="truncated" class="ro-code-truncated">
      {{ t('knowledge.preview.sourceTruncated', { n: MAX_LINES }) }}
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useHighlight } from '@/composables/useHighlight'
import { takeTextPreview } from '@/utils/textPreview'

/**
 * 只读代码视图
 *
 * 三个阈值与工具卡片（`ToolContentView.vue`）保持一致，它们是针对真实大文件调过的：
 * 先按行/字符切片，再决定是否高亮，首屏不会因为 MB 级文件卡住主线程。
 */
const props = withDefaults(
  defineProps<{
    content: string
    /** 文件扩展名（不带点，也接受带点） */
    extension?: string
  }>(),
  { extension: '' },
)

const { t } = useI18n()
const { highlightCodeLines, getLanguageFromExtension, escapeHtml } = useHighlight()

/** 渲染行数上限：防止超大文件撑爆 DOM */
const MAX_LINES = 400
/** 预览文本硬上限：先截断再高亮，tokenize 成本不再随原文件大小增长 */
const MAX_PREVIEW_CHARS = 120_000
/** 同步高亮预算：超过则降级为转义后的纯文本（首屏仍立即出现） */
const MAX_HIGHLIGHT_CHARS = 60_000

const preview = computed(() =>
  takeTextPreview(props.content ?? '', MAX_LINES, MAX_PREVIEW_CHARS),
)

const truncated = computed(() => preview.value.truncated)

const language = computed(() => {
  const ext = (props.extension || '').trim().toLowerCase()
  if (!ext) return 'plaintext'
  // getLanguageFromExtension 的入参是**带点**后缀（与工作区同一套约定）
  return getLanguageFromExtension(ext.startsWith('.') ? ext : `.${ext}`) || 'plaintext'
})

const lines = computed(() => {
  const text = preview.value.text
  if (!text) return []
  return text.length <= MAX_HIGHLIGHT_CHARS
    ? highlightCodeLines(text, language.value)
    : text.split('\n').map(escapeHtml)
})

const visibleLines = computed(() => lines.value.slice(0, MAX_LINES))
</script>

<style scoped>
.ro-code-view {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
}

.ro-code {
  flex: 1;
  min-height: 0;
  margin: 0;
  overflow: auto;
  font-family: 'Monaco', 'Consolas', 'Courier New', monospace;
  font-size: 12px;
  line-height: 1.6;
  white-space: pre;
  tab-size: 2;
}

.ro-code-line {
  display: block;
}

.ro-code-truncated {
  flex-shrink: 0;
  padding-top: 6px;
  font-size: 11px;
  color: var(--gd-color-text-disabled);
}
</style>
