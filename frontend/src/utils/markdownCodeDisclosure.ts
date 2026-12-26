import { computed, inject, onBeforeUnmount, shallowRef, watch, type InjectionKey } from 'vue'
import { getDisclosure, setDisclosure } from './disclosureState'

/** 只由传入了 codeStateKey 的 MarkdownText 提供；普通 Markdown 不接管按钮。 */
export const markdownCodeScope: InjectionKey<{
  readonly key?: string
  readonly text: string
  readonly streaming: boolean
  readonly generation: number
  readonly version: string
}> = Symbol('markdown-code-scope')

type Action = 'expand' | 'wrap'

export function useCodeDisclosure(offset: () => number | undefined) {
  const scope = inject(markdownCodeScope, null)
  if (!scope) return

  const block = computed(() => scope.key && offset() !== undefined ? `${scope.key}:${offset()}` : '')
  const savedKey = (action: Action) => `${block.value}:${scope.version}:${action}`
  // 流式追加不改变已选状态，也不为每个 token 计算正文版本或写入全局表。
  // 仅在初次挂载、非追加重置、流结束或被动卸载时读版本（所有代码块共享一次计算）。
  const draft = shallowRef<{ key: string; text: string; expand?: boolean; wrap?: boolean }>()
  const saveDraft = () => {
    const choice = draft.value
    draft.value = undefined
    // 结算会更换 parser，generation 归零；只把选择带到同一正文的追加版本。
    if (!choice || choice.key !== block.value || !scope.text.startsWith(choice.text)) return
    for (const action of ['expand', 'wrap'] as const) {
      const value = choice[action]
      if (value !== undefined) setDisclosure(savedKey(action), value)
    }
  }
  watch([block, () => scope.streaming, () => scope.generation], ([key, streaming], [, wasStreaming]) => {
    if (streaming) {
      const expand = key ? getDisclosure(savedKey('expand')) : undefined
      const wrap = key ? getDisclosure(savedKey('wrap')) : undefined
      draft.value = expand === undefined && wrap === undefined ? undefined : { key, text: scope.text, expand, wrap }
    } else if (wasStreaming) {
      saveDraft()
    }
  }, { immediate: true })
  onBeforeUnmount(saveDraft)

  const read = (action: Action): boolean => {
    if (!block.value) return false
    return (scope.streaming ? draft.value?.[action] : getDisclosure(savedKey(action))) ?? false
  }
  const toggle = (event: MouseEvent, action: Action): void => {
    if (!block.value) return
    event.stopPropagation() // 这一按钮受 Vue 控制，不再由外层委托二次切换 DOM
    const next = !read(action)
    if (scope.streaming) draft.value = { ...draft.value, key: block.value, text: scope.text, [action]: next }
    else setDisclosure(savedKey(action), next)
  }
  return { read, toggle }
}
