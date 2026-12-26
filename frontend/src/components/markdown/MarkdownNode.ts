/**
 * 单一 mdast 节点的递归渲染器。
 *
 * 为什么是 `.ts` 里的 `defineComponent` + `h()` 而不是 `.vue` 模板：
 * 这里是一个「按节点类型分发」的 switch，用渲染函数比模板里的多层 v-if 更贴近
 * mdast 的树形结构，也避免为 20 多种节点各写一个模板片段。
 *
 * 与旧实现（marked → HTML 字符串 → innerHTML）的关系：
 * - DOM 结构、class、data-* 逐项对齐 `useMarkdown.ts` 的 renderer，CSS 契约不变
 * - 区别在于**每个节点是一个组件**，由 key 标识身份；父级重渲染不会重建子组件，
 *   这是图片不闪烁的根本原因
 */
import { defineComponent, h, type PropType, type VNode } from 'vue'
import type { RootContent } from 'mdast'
import MarkdownCode from './MarkdownCode.vue'
import MarkdownImageCard from './MarkdownImageCard.vue'
import MarkdownMath from './MarkdownMath.vue'

/** 渲染上下文：随树下沉，避免每个组件各自算一遍 */
export interface MarkdownRenderContext {
  /** 该 Markdown 所属会话（图片取字节要用） */
  sessionId: string
  /** 是否处于流式中（影响链接可点击性等细节） */
  streaming?: boolean
  /** 是否在链接内部（避免嵌套 a） */
  inLink?: boolean
  /** 是否在引用块内（紧凑排版的间距调整） */
  inBlockquote?: boolean
}

type Node = RootContent

/** 行内节点集合：它们不带块级包裹 */
const INLINE_TYPES = new Set([
  'text', 'strong', 'emphasis', 'delete', 'inlineCode',
  'break', 'link', 'linkReference', 'image', 'imageReference',
  'inlineMath', 'footnoteReference',
])

export function isInlineNode(node: Node): boolean {
  return INLINE_TYPES.has(node.type)
}

/** 取子节点（类型收窄用） */
function childrenOf(node: Node): Node[] {
  return 'children' in node ? (node.children as Node[]) : []
}

const MarkdownNode = defineComponent({
  name: 'MarkdownNode',
  props: {
    node: { type: Object as PropType<Node>, required: true },
    ctx: { type: Object as PropType<MarkdownRenderContext>, required: true },
    // 增量解析输出的 position 相对切片；嵌套围栏也要用正文绝对偏移标识。
    sourceBase: { type: Number, default: 0 },
  },
  setup(props) {
    // 自引用经模块底部的 MarkdownNodeSelf 后绑定（说明见该处）
    const Self = () => MarkdownNodeSelf as never

    const renderChildren = (nodes: Node[], ctx = props.ctx): VNode[] =>
      nodes.map((child, index) =>
        h(Self(), { node: child, ctx, sourceBase: props.sourceBase, key: nodeKey(child, index) }),
      )

    /**
     * 子节点 key：优先用源偏移（跨渲染稳定），退化到序号。
     * 稳定 key 是「组件实例不被重建」的前提，也决定了图片是否闪烁。
     */
    const nodeKey = (node: Node, index: number): string | number => {
      const offset = node.position?.start.offset
      return offset === undefined ? `i${index}` : props.sourceBase + offset
    }

    return (): VNode | VNode[] | null => {
      const node = props.node
      const ctx = props.ctx

      switch (node.type) {
        case 'text': {
          // 段落内的单个换行必须渲染成 <br>。
          //
          // 旧实现是 marked 的 `breaks: true`：`文字\n![图]` 会产出
          // `<p>文字<br><span class="markdown-image-card">`，图片因此换行左对齐。
          // mdast/micromark 默认把软换行当普通空白，不显式处理就会让图片
          // 跟在文字右边（同一行），表现为"图片没有换行"。
          const value = node.value
          if (!value.includes('\n')) return value as unknown as VNode
          const parts = value.split('\n')
          return parts.flatMap((part, index) =>
            index === 0 ? [part] : [h('br'), part],
          ) as unknown as VNode
        }

        case 'paragraph':
          return h('p', renderChildren(childrenOf(node)))

        case 'heading':
          return h(`h${node.depth}`, renderChildren(childrenOf(node)))

        case 'blockquote':
          return h('blockquote', renderChildren(childrenOf(node), { ...ctx, inBlockquote: true }))

        case 'thematicBreak':
          return h('hr')

        case 'break':
          // 与旧管线一致：br 后面补一个换行文本节点
          return h('span', [h('br'), '\n'])

        case 'strong':
          return h('strong', renderChildren(childrenOf(node)))

        case 'emphasis':
          return h('em', renderChildren(childrenOf(node)))

        case 'delete':
          return h('del', renderChildren(childrenOf(node)))

        case 'inlineCode': {
          // 与 mdast-util-to-hast 对齐：行内代码里的换行渲染成空格
          const value = node.value.replace(/\r?\n|\r/g, ' ')
          return h('code', value)
        }

        case 'html':
          // 不透传原始 HTML：与旧实现保持一致（escapeHtml 后当文本）
          return h('span', node.value)

        case 'code': {
          // ```math 围栏：结算后按块级公式渲染。流式中保持代码块，
          // 避免半截 TeX 每来一个 chunk 就重排一次。
          const lang = (node.lang ?? '').trim().toLowerCase()
          if (lang === 'math' && !ctx.streaming) {
            // 围栏内容补一个换行，保持块级 TeX 源文本的行尾语义。
            return h(MarkdownMath, { value: `${node.value}\n`, displayMode: true })
          }
          const offset = node.position?.start.offset
          return h(MarkdownCode, { node, sourceOffset: offset === undefined ? undefined : props.sourceBase + offset })
        }

        case 'list':
          // start=1 是浏览器默认，显式输出会让 DOM 与旧 marked 产出不一致
          return h(
            node.ordered ? 'ol' : 'ul',
            node.ordered && typeof node.start === 'number' && node.start !== 1
              ? { start: node.start }
              : {},
            renderChildren(childrenOf(node)),
          )

        case 'listItem': {
          // tight 列表不包 <p>（CommonMark 语义，也影响行距）
          const children = childrenOf(node)
          const isTight = children.every(
            (c) => c.type !== 'paragraph' || !(c as { spread?: boolean }).spread,
          )
          const rendered = isTight
            ? children.flatMap((child) =>
                child.type === 'paragraph'
                  ? renderChildren(childrenOf(child), ctx)
                  : [h(Self(), { node: child, ctx, sourceBase: props.sourceBase, key: nodeKey(child, 0) })],
              )
            : renderChildren(children)
          return h('li', rendered)
        }

        case 'table':
          return h('div', { class: 'custom-table-block' }, [
            h('table', [
              h('thead', [
                h('tr', node.children.length
                  ? (node.children[0] as { children: Node[] }).children.map((cell) =>
                      h('th', { _align: alignOf(cell) }, renderChildren(childrenOf(cell), ctx)),
                    )
                  : []),
              ]),
              h('tbody', node.children.slice(1).map((row, ri) =>
                h('tr', { key: ri }, (row as { children: Node[] }).children.map((cell) =>
                  h('td', { _align: alignOf(cell) }, renderChildren(childrenOf(cell), ctx)),
                )),
              )),
            ]),
          ])

        case 'link':
          return renderAnchor(node.url, node.title, renderChildren(childrenOf(node)))

        case 'image':
          return h(MarkdownImageCard, {
            url: node.url,
            alt: node.alt ?? '',
            title: node.title ?? undefined,
            ctx,
          })

        case 'math':
          return h(MarkdownMath, { value: node.value, displayMode: true })

        case 'inlineMath':
          return h(MarkdownMath, { value: node.value, displayMode: false })

        case 'definition':
        case 'footnoteDefinition':
          // 定义节点本身不渲染（引用处就地解析）
          return null

        default:
          // 未映射的类型（tableRow/tableCell 在 table 内、frontmatter 等）渲染为空
          return null
      }
    }

    function alignOf(cell: Node): string {
      const align = (cell as { align?: string | null }).align
      return align ?? 'left'
    }

    function renderAnchor(
      href: string,
      title: string | null | undefined,
      children: VNode[],
    ): VNode {
      const isElectron = typeof window !== 'undefined' && Boolean(window.electronAPI)
      const titleAttr = title ? { title } : {}
      if (isElectron) {
        // Electron：走事件委托（data-url），不用内联跳转
        return h('a', { href: '#', 'data-url': href, ...titleAttr }, children)
      }
      return h(
        'a',
        { href, target: '_blank', rel: 'noopener noreferrer', ...titleAttr },
        children,
      )
    }
  },
})

/**
 * 递归自引用：渲染函数经由这里拿到自身组件定义。
 * defineComponent 的 setup 要等组件实例化时才执行，届时本行早已求值，不会触发 TDZ。
 */
const MarkdownNodeSelf: unknown = MarkdownNode

export default MarkdownNode
