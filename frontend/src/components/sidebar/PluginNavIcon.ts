import { defineComponent, h, ref } from 'vue'
import { PuzzlePiece20Regular } from '@vicons/fluent'
import { resolvePluginIconUrl } from '@/utils/pluginIcon'

/**
 * 插件侧栏图标：
 * - 优先使用 slot.meta.iconSvg 内联 SVG，颜色跟随导航项 currentColor；
 * - 没有 inline SVG 时回退 manifest.icon（/plugins/:id/icon），再失败回退拼图。
 */
export default defineComponent({
  name: 'PluginNavIcon',
  props: {
    pluginId: { type: String, required: true },
    rev: { type: String, default: '' },
    svg: { type: String, default: '' },
  },
  setup(props) {
    const failed = ref(false)
    return () => {
      if (props.svg.trim().startsWith('<svg')) {
        return h('span', {
          class: 'flex shrink-0 items-center justify-center',
          style: { width: '16px', height: '16px' },
          'aria-hidden': 'true',
          innerHTML: props.svg,
        })
      }
      const url = resolvePluginIconUrl(props.pluginId, props.rev)
      if (!url || failed.value) return h(PuzzlePiece20Regular, { class: 'w-4 h-4 shrink-0' })
      return h('img', {
        src: url,
        alt: '',
        'aria-hidden': 'true',
        draggable: false,
        class: 'w-4 h-4 shrink-0 object-contain',
        onError: () => { failed.value = true },
      })
    }
  },
})
