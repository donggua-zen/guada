<script setup lang="ts">
/**
 * 数学公式渲染（mdast `math` / `inlineMath` 节点）。
 *
 * 三级回退：
 * 1. 严格渲染（throwOnError: true）
 * 2. 解析失败 → strict: 'ignore' + throwOnError: false，由 KaTeX 自己产出错误标记
 * 3. KaTeX 内部异常 → 纯文本兜底，绝不让单条公式炸掉整条消息
 *
 * 流式期间不会走到这里：MarkdownText 在流式中使用不含数学的语法，
 * 结算后才切到 parseGfmWithMath（见 MarkdownText.vue 的 createParser）。
 */
import { computed } from 'vue'
import katex from 'katex'

const props = defineProps<{
  /** TeX 源（`math` 节点或 ```math 围栏内容） */
  value: string
  /** 块级公式为 true，行内公式为 false */
  displayMode?: boolean
}>()

interface RenderResult {
  html: string
  error: string | null
}

const result = computed<RenderResult>(() => {
  const base = {
    displayMode: props.displayMode === true,
    // 不信任 \href / \html 等可注入命令；这是模型输出，不是可信文档。
    trust: false,
  }
  try {
    return {
      html: katex.renderToString(props.value, { ...base, throwOnError: true }),
      error: null,
    }
  } catch {
    try {
      return {
        html: katex.renderToString(props.value, {
          ...base,
          strict: 'ignore',
          throwOnError: false,
        }),
        error: null,
      }
    } catch (fatal) {
      // 只有 KaTeX 内部异常才会到这里；ParseError 在上一步已由 KaTeX 自己渲染。
      return { html: '', error: String(fatal) }
    }
  }
})
</script>

<template>
  <!-- 保留旧占位节点的 class 契约：CSS 与 SSR 测试都依赖这两个选择器 -->
  <div v-if="displayMode" class="markdown-math-block" :data-math="value">
    <span v-if="result.error" class="katex-error" :title="result.error">{{ value }}</span>
    <span v-else v-html="result.html" />
  </div>
  <span v-else class="markdown-math-inline" :data-math="value">
    <span v-if="result.error" class="katex-error" :title="result.error">{{ value }}</span>
    <span v-else v-html="result.html" />
  </span>
</template>
