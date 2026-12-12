/** 代码块折行与展开控件。复制复用回合操作栏的 TurnActionIcon。 */
import { defineComponent, h } from 'vue'
import { codeActionSvgAttrs, wrapIconPath } from '../icons/codeActionIcons'

/** 底部展开箭头仍按原尺寸与字形显示。 */
const svgRoot = (children: ReturnType<typeof h>[]) =>
  h('svg', { xmlns: 'http://www.w3.org/2000/svg', viewBox: '0 0 16 16', 'aria-hidden': 'true' }, children)

/** 文本横线 + 向左回折箭头，原生 16px、1.25px 圆角描边。 */
export const IconWrap = defineComponent({
  name: 'IconWrap',
  setup: () => () => h('svg', codeActionSvgAttrs, [h('path', { d: wrapIconPath })]),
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
