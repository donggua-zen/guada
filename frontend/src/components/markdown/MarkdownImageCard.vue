<script setup lang="ts">
/**
 * Markdown 正文图片卡片（mdast `image` 节点）。
 *
 * ## 为什么这个组件是「不闪烁」的关键
 *
 * 旧实现把图片渲染成 HTML 字符串，blob URL 只能在 DOM 上临时存在：
 * 每次流式新块到达，DiffDOM 都会拿「无 src 的渲染产物」对比「有 src 的 DOM」，
 * 把 src 摘掉再由水合补回——一摘一补就是用户看到的闪烁。
 *
 * 现在 URL 是**组件内部的 ref**：
 * - 组件实例由父级的稳定 key 保持，不会因父级重渲染而重建
 * - `loadableUrl` 不变 → `<img src>` 的绑定值不变 → Vue 完全不触碰这个属性
 *
 * ## 生命周期
 *
 * URL 归属会话（见 `markdownImageLoader` 的会话级缓存）：组件卸载**不释放**，
 * 切换会话时整批回收。这样打开大图查看器期间，即使卡片被移除也不会导致裂图。
 */
import { computed, getCurrentInstance, inject, onMounted, ref, watch } from 'vue'
import { applyImageNaturalSize, resolveMarkdownImageTarget } from '@/utils/markdownImages'
import {
  loadImageObjectUrl,
  peekImageObjectUrl,
  type ImageFetchTarget,
} from '@/utils/markdownImageLoader'
import type { MarkdownRenderContext } from './MarkdownNode'

const props = defineProps<{
  url: string
  alt: string
  title?: string
  ctx: MarkdownRenderContext
}>()

const emit = defineEmits<{
  /** 点击卡片：请求打开大图预览（由 MarkdownText 汇总同组图片后上抛） */
  preview: [src: string]
}>()

/** 由 MarkdownText 注入：点击后请求预览（目前只预览当前这张） */
const previewViaProvide = inject<((src: string) => void) | null>('markdownPreviewImage', null)
const instance = getCurrentInstance()

type CardState = 'loading' | 'ready' | 'error' | 'blocked'

const plan = computed(() =>
  resolveMarkdownImageTarget(props.url, props.ctx.sessionId),
)

const state = ref<CardState>('loading')
/** 实际可加载的地址（blob: 或直链）；与 prop 的 `url`（Markdown 里的原始路径）区分命名 */
const loadableUrl = ref('')
/** 重试次数：每次 +1 会绕开缓存重新取字节 */
const retry = ref(0)

/**
 * 同步初始化「被拒绝」状态。
 *
 * 路径越界 / 协议非法这类问题在解析阶段就已知，不需要等 onMounted（也就不会在
 * SSR 或首帧出现一次「正在加载」后突然变成「不可用」）。
 */
if (plan.value.target.kind === 'blocked') state.value = 'blocked'

const blockedReason = computed(() =>
  plan.value.target.kind === 'blocked' ? plan.value.target.reason : '',
)

const ratioStyle = computed(() => {
  const { width, height } = plan.value
  if (!width || !height) return undefined
  return { '--md-image-ratio': `${width} / ${height}` }
})

const hasRatio = computed(() => Boolean(plan.value.width && plan.value.height))

const label = computed(() => props.alt.trim() || plan.value.fileName)

async function load() {
  const target = plan.value.target

  if (target.kind === 'blocked') {
    state.value = 'blocked'
    loadableUrl.value = ''
    return
  }
  if (target.kind === 'direct') {
    // 外部图直连：不做字节中转（第三方图床无 CORS）
    loadableUrl.value = target.url
    state.value = 'loading'
    return
  }

  state.value = 'loading'
  const cached = peekImageObjectUrl(target as ImageFetchTarget, retry.value)
  if (cached) {
    loadableUrl.value = cached
    return
  }
  try {
    loadableUrl.value = await loadImageObjectUrl(target as ImageFetchTarget, { retry: retry.value })
  } catch {
    state.value = 'error'
    loadableUrl.value = ''
  }
}

function onLoad(event: Event) {
  const img = event.target as HTMLImageElement
  state.value = 'ready'
  // 按真实尺寸写入 --md-image-width / --md-gallery-width / data-md-image-small。
  // 这段布局规则（单图最多半宽、长图收窄、小图隐藏说明）全在 markdown-images.css 里，
  // 漏掉它就会出现「图片撑满整行」——必须复用旧实现的同一份计算，不能在这里重写一遍。
  const card = (event.currentTarget as HTMLElement | null)?.closest<HTMLElement>('.markdown-image-card')
  if (card && img.naturalWidth) {
    applyImageNaturalSize(card, img.naturalWidth, img.naturalHeight)
  }
}

function onError() {
  state.value = 'error'
}

function retryLoad() {
  retry.value += 1
  void load()
}

function openPreview() {
  // 必须传**当前可加载的地址**（blob: 或 direct），不能传 props.url——
  // 那是 Markdown 里的原始路径（如 generated/a.png），查看器拿到它必然加载失败。
  if (state.value !== 'ready' || !loadableUrl.value) return
  // 画廊里的卡片由 MarkdownText 监听 @preview（需要组内切换）；
  // 段落内的单图没有监听者，走 provide 回落到「只预览自己」。
  const hasListener = Boolean(instance?.vnode.props?.onPreview)
  if (hasListener) emit('preview', loadableUrl.value)
  else previewViaProvide?.(loadableUrl.value)
}

function onKeydown(event: KeyboardEvent) {
  if (event.key !== 'Enter' && event.key !== ' ') return
  event.preventDefault()
  openPreview()
}

onMounted(load)
watch(() => props.url, () => { void load() })
</script>

<template>
  <span
    class="markdown-image-card"
    :data-md-image-src="loadableUrl"
    :data-md-image-state="state"
    :data-md-image-ratio="hasRatio ? 'true' : undefined"
    :style="ratioStyle"
    :tabindex="state === 'blocked' ? undefined : 0"
    :role="state === 'blocked' ? 'img' : 'button'"
    :aria-label="state === 'blocked' ? `图片不可用：${blockedReason}` : `查看图片：${label}`"
    :title="state === 'blocked' ? undefined : label"
    @click="openPreview"
    @keydown="onKeydown"
  >
    <span class="markdown-image-card__body">
      <!-- 被拒绝（越界/非法协议）：不发请求，直接说明原因 -->
      <span v-if="state === 'blocked'" class="markdown-image-card__blocked">
        <span class="markdown-image-card__blocked-title">图片不可用</span>
        <span class="markdown-image-card__blocked-reason">{{ blockedReason }}</span>
      </span>

      <template v-else>
        <img
          v-if="loadableUrl"
          :src="loadableUrl"
          :alt="label"
          :title="title"
          decoding="async"
          @load="onLoad"
          @error="onError"
        />
        <span v-if="state !== 'ready'" class="markdown-image-card__placeholder">
          <span class="markdown-image-card__spinner" aria-hidden="true" />
          <span class="markdown-image-card__message">
            {{ state === 'error' ? '图片加载失败' : '正在加载图片…' }}
          </span>
          <button
            v-if="state === 'error'"
            type="button"
            class="markdown-image-card__retry"
            @click.stop="retryLoad"
          >重试</button>
        </span>
        <span class="markdown-image-card__expand" aria-hidden="true">↗</span>
      </template>
    </span>
    <span class="markdown-image-card__caption">
      <span>{{ label }}</span>
      <span class="markdown-image-card__file">{{ plan.fileName }}</span>
    </span>
  </span>
</template>
