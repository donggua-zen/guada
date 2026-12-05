/**
 * 全局图片查看器状态。
 *
 * 为什么是全局单例：查看器此前由每个回合（TurnItem）、每个工具图网格
 * （ToolImageGrid）各持一份。这些容器会随分组折叠、diff、流式结构变化被卸载，
 * 而查看器是它们的子组件——容器一卸载，预览就跟着消失（用户看到的就是
 * 「AI 一执行新工具，正在看的图突然关闭」）。
 *
 * 集中到单例后：
 * - 实例数从「回合数 + 带图工具行数」降到 1
 * - 预览挂在 App 根部的宿主上，不随任何对话容器卸载
 * - 各图片处只负责「报一组地址」，不持有可见性状态
 */
import { defineStore } from 'pinia'
import { ref } from 'vue'

export const useImageViewerStore = defineStore('imageViewer', () => {
  const visible = ref(false)
  /** 本次预览的图片地址列表（blob: / http: / data:，由调用方解析好） */
  const urls = ref<string[]>([])
  /** 打开时定位到第几张 */
  const index = ref(0)

  /**
   * 打开预览。
   * @param list 可加载的地址列表（空数组会被忽略，避免闪一下空壳）
   * @param start 初始下标，越界自动收敛
   */
  function open(list: readonly string[], start = 0): void {
    const usable = list.filter((url) => typeof url === 'string' && url.length > 0)
    if (usable.length === 0) return
    urls.value = usable
    index.value = Math.min(Math.max(start, 0), usable.length - 1)
    visible.value = true
  }

  function close(): void {
    visible.value = false
  }

  return { visible, urls, index, open, close }
})
