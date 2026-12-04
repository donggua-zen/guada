/**
 * 代码块用的小图标（render 函数组件）。
 *
 * 为什么是组件而不是 `v-html` 字符串：
 * - `v-html` 每次渲染都要走一遍 HTML 解析，且绕过了 Vue 的 diff
 * - 组件化后图标是 VNode，与代码块其余部分一致；换成图标库时也只改一个文件
 *
 * 图形与旧 `useMarkdown.ts` 里的内联 SVG 完全一致（16×16 viewBox），
 * 保证迁移后视觉零差异。
 */
import { defineComponent, h } from 'vue'

/** 公共 svg 根属性：尺寸交给 CSS（`.code-actions svg`），这里只定坐标系 */
const svgRoot = (children: ReturnType<typeof h>[]) =>
  h('svg', { xmlns: 'http://www.w3.org/2000/svg', viewBox: '0 0 16 16', 'aria-hidden': 'true' }, children)

/** 复制（两个叠放的方框） */
export const IconCopy = defineComponent({
  name: 'IconCopy',
  setup: () => () =>
    svgRoot([
      h('g', { fill: 'none' }, [
        h('path', {
          fill: 'currentColor',
          d: 'M4 4.085V10.5a2.5 2.5 0 0 0 2.336 2.495L6.5 13h4.414A1.5 1.5 0 0 1 9.5 14H6a3 3 0 0 1-3-3V5.5a1.5 1.5 0 0 1 1-1.415zM11.5 2A1.5 1.5 0 0 1 13 3.5v7a1.5 1.5 0 0 1-1.5 1.5h-5A1.5 1.5 0 0 1 5 10.5v-7A1.5 1.5 0 0 1 6.5 2h5zm0 1h-5a.5.5 0 0 0-.5.5v7a.5.5 0 0 0 .5.5h5a.5.5 0 0 0 .5-.5v-7a.5.5 0 0 0-.5-.5z',
        }),
      ]),
    ]),
})

/** 折行（三行文字，中间一行带回折箭头） */
export const IconWrap = defineComponent({
  name: 'IconWrap',
  setup: () => () =>
    svgRoot([
      h('g', {
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '1.3',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      }, [
        h('path', { d: 'M2.5 4h11' }),
        h('path', { d: 'M2.5 8h7.5a2.4 2.4 0 0 1 0 4.8H7.2' }),
        h('path', { d: 'M2.5 12.8h3.6' }),
        h('path', { d: 'm10.6 10.4 2.2 2.4-2.2 2.4' }),
      ]),
    ]),
})

/** 展开/收起（向下的 chevron） */
export const IconChevronDown = defineComponent({
  name: 'IconChevronDown',
  setup: () => () =>
    svgRoot([
      h('path', {
        fill: 'currentColor',
        d: 'M8 10.9 3.6 6.5l1-1L8 8.9l3.4-3.4 1 1z',
      }),
    ]),
})

/** 超过该行数才可折叠（对齐旧的 `CODE_COLLAPSE_MIN_LINES`） */
export const CODE_COLLAPSE_MIN_LINES = 12
