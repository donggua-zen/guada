<script setup lang="ts">
/**
 * 流式 Markdown 正文渲染器（mdast + Vue 组件）。
 *
 * 与旧实现（marked → HTML 字符串 → DiffDOM）的分工差异：
 * - 解析：`IncrementalMarkdownParser` 只重解析尾部块，冻结块不再碰
 * - 渲染：每个 mdast 节点是一个组件，由**稳定的源偏移 key** 标识身份
 * - 更新：Vue 按 key 复用组件实例；props 未变则完全不触碰 DOM
 *
 * 图片不闪烁正是这套机制的副产品：`MarkdownImageCard` 的 URL 是组件内部 ref，
 * 父级重渲染不会重建组件实例，因此 `<img src>` 从头到尾只被设置一次。
 */
import { computed, onBeforeUnmount, provide, ref, watch } from 'vue'
import type { RootContent } from 'mdast'
import { IncrementalMarkdownParser } from '@/utils/markdown/incremental'
import { markdownCodeScope } from '@/utils/markdownCodeDisclosure'
import { interactionVersion } from '@/utils/turnInteractionState'
import { parseGfm, parseGfmWithMath } from '@/utils/markdown/parse'
import MarkdownNode, { type MarkdownRenderContext } from './MarkdownNode'
import MarkdownImageCard from './MarkdownImageCard.vue'
import { vStreamInk } from './streamInk'

const props = defineProps<{
  /** 累积的 Markdown 源文本（流式时持续追加） */
  text: string
  /** 所属会话（图片字节按会话取） */
  sessionId: string
  /** 正文块身份，重挂同一流式块时不重新播放已有内容。 */
  streamInkSource?: object
  /** 仅聊天正文启用代码块的跨挂载记忆。 */
  codeStateKey?: string
  /** 是否仍在流式中：决定用哪套语法（结算后才启用数学） */
  streaming?: boolean
}>()

const emit = defineEmits<{
  /** 请求打开大图预览：同组图片地址 + 当前索引 */
  previewImage: [urls: string[], index: number]
}>()

/**
 * 流式用不含数学的语法（避免半截 `$$` 闪 KaTeX 报错），
 * 结算切到含数学的语法。切换语法必须换解析器实例。
 */
function createParser(streaming: boolean) {
  return new IncrementalMarkdownParser(streaming ? parseGfm : parseGfmWithMath)
}

let parser = createParser(props.streaming === true)
const generation = ref(0)

watch(
  () => props.streaming === true,
  (streaming) => {
    parser = createParser(streaming)
    generation.value += 1
  },
)

/** 冻结块 + 尾部块 */
const parsed = computed(() => {
  // 依赖 generation 让语法切换后重新计算
  void generation.value
  return parser.update(props.text)
})
const blocks = computed(() => [...parsed.value.frozen, ...parsed.value.tail])

if (props.codeStateKey) {
  const version = computed(() => interactionVersion(props.text))
  const revision = computed(() => parsed.value.generation)
  provide(markdownCodeScope, {
    get key() { return props.codeStateKey },
    get text() { return props.text },
    get streaming() { return props.streaming === true },
    get generation() { return revision.value },
    get version() { return version.value },
  })
}

const ctx = computed<MarkdownRenderContext>(() => ({
  sessionId: props.sessionId,
  streaming: props.streaming === true,
}))

/**
 * 画廊分组：连续的「只含图片的段落」合并成一个网格。
 *
 * mdast 里图片在 paragraph > image；这里把这种段落挑出来连续成组，
 * 与旧实现的 `.md-image-gallery` 行为一致。
 */
type DisplayBlock =
  | { kind: 'node'; key: number; node: RootContent }
  | { kind: 'gallery'; key: string; images: Array<{ key: number; node: RootContent }> }

const displayBlocks = computed<DisplayBlock[]>(() => {
  const out: DisplayBlock[] = []
  let run: Array<{ key: number; node: RootContent }> = []

  const flush = () => {
    if (run.length === 0) return
    if (run.length === 1) {
      out.push({ kind: 'node', key: run[0]!.key, node: run[0]!.node })
    } else {
      out.push({ kind: 'gallery', key: `g${run[0]!.key}`, images: run })
    }
    run = []
  }

  for (const block of blocks.value) {
    const image = onlyImageOf(block.node)
    if (image) {
      run.push({ key: block.key, node: image })
      continue
    }
    flush()
    out.push({ kind: 'node', key: block.key, node: block.node })
  }
  flush()
  return out
})

/** 段落只含一张图片时返回该 image 节点（用于画廊收集） */
function onlyImageOf(node: RootContent): RootContent | null {
  if (node.type !== 'paragraph') return null
  const children = node.children as RootContent[]
  if (children.length !== 1) return null
  const only = children[0]!
  return only.type === 'image' ? only : null
}

/**
 * 图片点击：只预览被点的那一张。
 *
 * 通过 provide 注入，而不是逐层透传 props——MarkdownNode 是递归组件，
 * 加一个 prop 会让它的签名和每层调用都变脏。
 *
 * TODO(多图切换)：目前不做左右切换。将来要做时，点击时从 DOM 里按
 * `.md-image-gallery` 容器反查同组所有 `img.src`，再交给查看器。
 * **不要**在组件间维护「路径 → 地址」的登记表——DOM 就是唯一真相，
 * 且 blob 生命周期绑会话、不随节点移除失效。
 */
provide('markdownPreviewImage', (displayUrl: string) => {
  emit('previewImage', [displayUrl], 0)
})

onBeforeUnmount(() => {
  // 解析器无副作用资源；图片 blob 归属会话，由会话切换统一回收
})
</script>

<template>
  <div class="markdown-content md-component-root"
    v-stream-ink="streaming && streamInkSource ? { source: streamInkSource, text, generation: parsed.generation } : null">
    <template v-for="block in displayBlocks" :key="block.key">
      <!-- 画廊：连续图片段落合并成网格 -->
      <!-- TODO(多图切换)：画廊内目前也只预览单张；左右切换见脚本里的 TODO 说明 -->
      <div v-if="block.kind === 'gallery'" class="md-image-gallery">
        <MarkdownImageCard
          v-for="item in block.images"
          :key="item.key"
          :url="(item.node as { url: string }).url"
          :alt="(item.node as { alt?: string }).alt ?? ''"
          :ctx="ctx"
        />
      </div>
      <!-- 普通块：递归渲染 -->
      <MarkdownNode v-else :node="block.node" :ctx="ctx"
        :source-base="codeStateKey ? block.key - (block.node.position?.start.offset ?? block.key) : 0" />
    </template>
  </div>
</template>

<style lang="scss">
/* CSS Custom Highlight 只改新增字的墨色。20 档从 8% 起，结束后移除高亮还原原色。 */
@use 'sass:math';
@for $step from 0 to 20 {
  ::highlight(gd-stream-ink-#{$step}) {
    color: color-mix(in srgb, currentColor #{math.round(8 + 4.6 * $step) * 1%}, transparent);
  }
}
</style>
