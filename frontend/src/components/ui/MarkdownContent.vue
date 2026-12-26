<template>
    <!-- 新链路：mdast + 组件树（默认）。图片 URL 存组件内部 ref，流式不闪 -->
    <MarkdownText
      v-if="useComponentRender"
      class="markdown-content"
      :text="renderedContent"
      :session-id="sessionId"
      :code-state-key="codeStateKey"
      :stream-ink-source="streamInkSource"
      :streaming="streaming"
      @click="handleClick"
      @contextmenu="handleContextMenu"
      @preview-image="(urls: string[], index: number) => emit('previewImage', urls, index)"
      v-bind="$attrs"
    />
    <!-- 旧链路：marked → HTML 字符串 → DiffDOM（保留作回退） -->
    <div v-else class="markdown-content" @click="handleClick" @contextmenu="handleContextMenu"
        @keydown="handleKeydown" @load.capture="handleImageEvent" @error.capture="handleImageEvent" v-bind="$attrs">
        <div ref="markdownContainerRef"></div>
    </div>
    <HtmlLinkMenu v-if="htmlMenu && htmlMenu.sessionId === sessionId" :target="htmlMenu" @close="htmlMenu = null" />
</template>
<script setup lang="ts">
import { watch, ref, shallowRef, onMounted, computed, onBeforeUnmount } from 'vue';

import { useI18n } from 'vue-i18n';
import { useMarkdown, delegateMarkdownCodeClick, createMarkedInstance } from "../../composables/useMarkdown";
import { workspacePathFromHref } from '@/utils/localPath';
import { openHtmlInBrowser, resolveHtmlLink } from '@/utils/htmlBrowser';
import HtmlLinkMenu, { type HtmlLinkTarget } from './HtmlLinkMenu.vue';
import { useDiffDOM } from "../../composables/useDiffDOM";
import { useThrottledValue } from "../../composables/useThrottledValue";
import { createGroupedBlockRenderer, type GroupedRenderResult } from "../../utils/markdownImageBlocks";
import { applyImageNaturalSize, renderMarkdownImageCard } from "../../utils/markdownImages";
import {
    loadImageObjectUrl,
    peekImageObjectUrl,
    invalidateImageObjectUrl,
} from "../../utils/markdownImageLoader";
import { DiffDOM } from 'diff-dom';
import MarkdownText from '@/components/markdown/MarkdownText.vue';
import { perfStart } from '../../utils/perf';
import { toast } from '@/components/ui/toastService';
// 图片卡片样式必须跟着组件走：卡片是 v-html 注入的节点，scoped 样式够不到，
// 放在组件里可保证任何消费方（对话流 / 临时预览页 / 未来新入口）都不会漏引入。
import '@/assets/markdown-images.css';

// 菜单是按需挂载的兄弟节点；调用方的样式、引用选区标记和事件仍只落在正文根节点。
defineOptions({ inheritAttrs: false });

const props = withDefaults(defineProps<{
    content: string;
    /** 流式正文：渲染值走节流（150ms），避免每个 SSE chunk 整篇 parse + 全树 diff */
    streaming?: boolean;
    /**
     * 消息所属会话。给了它才会把正文里的图片解析到该会话的工作目录，
     * 并启用卡片式展示 / 点击预览 / 失败重试。不传则保持原先的普通 `<img>` 行为
     * （知识库、插件文档等消费方无需关心工作目录）。
     */
    sessionId?: string;
    /** 仅正在追加的助手正文传入块引用。动效跟随渲染值，不消费原始 token。 */
    streamInkSource?: object;
    /** 仅聊天正文提供：按会话、回合和正文块区分代码块交互。 */
    codeStateKey?: string;
    /**
     * 可选：图片地址 → 已知原始尺寸。
     *
     * 正文里的图片只是文本（模型写的 `![](path)`），拿不到工具结果的 FileRef；
     * 调用方若有 `images: FileRef[]`（工具产图，含 width/height），把它映射进来，
     * 卡片就能在字节到达前用 aspect-ratio 占好位置，避免加载后跳版。
     * 缺省 = 不做预留，加载后按 naturalWidth 定尺寸（现状行为）。
     */
    imageSizes?: (src: string) => { width?: number; height?: number } | undefined;
    /**
     * 渲染方式。
     *
     * - `component`（默认）：mdast 增量解析 + Vue 组件树。节点有稳定 key，
     *   图片的 blob URL 存在组件内部 ref 里，流式追加时不会被父级重渲染触碰——不闪烁。
     * - `html`（回退）：旧链路（marked → HTML 字符串 → DiffDOM）。
     *   仅在需要对照排查时使用，新代码不要再依赖。
     */
    renderMode?: 'component' | 'html';
}>(), {
    streaming: false,
    sessionId: '',
    imageSizes: undefined,
    renderMode: 'component',
});

const emit = defineEmits<{
    /** 需要打开大图预览：同组图片的地址列表 + 当前索引 */
    previewImage: [urls: string[], index: number];
    /**
     * 用户点了某张图片的「重试」。生产链路无需处理（换地址重请即可）；
     * 临时预览页用它模拟「文件稍后生成」的场景。
     */
    retryImage: [src: string];
}>();

const { t } = useI18n()
const htmlMenu = shallowRef<HtmlLinkTarget | null>(null);

/** Electron 原地址在 data-url，Web 读原始 href；anchor.href 已按 /chat/ 页面基址补全。 */
function linkHref(target: Element): string {
    const link = target.closest<HTMLAnchorElement>('a[data-url], a[href]');
    return link?.dataset.url ?? link?.getAttribute('href') ?? '';
}

function handleContextMenu(event: MouseEvent) {
    const sessionId = props.sessionId;
    const target = event.target as Element;
    if (!sessionId || event.defaultPrevented || target.closest('.markdown-image-card, img')) return;
    const link = resolveHtmlLink(linkHref(target));
    if (!link) return;
    // 不按 button 过滤：移动端长按也会派发 contextmenu。
    event.preventDefault();
    event.stopPropagation();
    htmlMenu.value = { ...link, sessionId, x: event.clientX, y: event.clientY };
}

// 统一委托复制及普通 Markdown 的展开/折行。提供 codeStateKey 时，MarkdownCode
// 自己管理展开/折行并阻止那两个按钮冒泡，避免把已恢复的状态切换两次。
const handleClick = (event: MouseEvent) => {
    delegateMarkdownCodeClick(event, (ok) => {
        if (ok) toast.success(t('chat.turn.codeCopied'));
        else toast.error(t('common.copyFailed'));
    });

    const target = event.target as HTMLElement;
    const card = target.closest<HTMLElement>('.markdown-image-card');
    if (!card) {
        const sessionId = props.sessionId;
        if (!sessionId || event.defaultPrevented) return;
        const href = linkHref(target);
        if (!href) return;
        const html = resolveHtmlLink(href);
        const path = html?.path ?? workspacePathFromHref(href);
        if (!path) return;
        event.preventDefault();
        event.stopPropagation(); // 避免 document 级外链委托再次打开
        if (html) {
            // Web 在用户点击的同步调用栈里预开标签页，不能等动态 import。
            void openHtmlInBrowser(path, sessionId, html.suffix);
        } else {
            void import('@/utils/workspacePreview').then(({ previewFile }) => previewFile(path, sessionId));
        }
        return;
    }
    // 图片嵌在 Markdown 链接里时也优先预览，不触发链接跳转
    event.preventDefault();
    event.stopPropagation();

    if (target.closest('[data-md-image-retry]')) {
        retryImage(card);
        return;
    }
    openImagePreview(card);
};

const handleKeydown = (event: KeyboardEvent) => {
    const target = event.target as HTMLElement;
    if (!target.classList?.contains('markdown-image-card')) return;
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    openImagePreview(target);
};

// ── 图片交互 ──

/** 该图片的重试次数：换一个带 `_mdRetry` 的地址强制浏览器重新请求 */
const imageRetries = new Map<string, number>();

function retryImage(card: HTMLElement) {
    const source = card.dataset.mdImageSrc;
    if (!source) return;
    const nextRetry = (imageRetries.get(source) || 0) + 1;
    imageRetries.set(source, nextRetry);
    // 调用方可能需要切换图片来源（预览页模拟「文件稍后生成」）；
    // 必须在重渲染前通知，渲染时才能拿到新来源。
    emit('retryImage', source);
    // 结构随重试次数变化，必须重建缓存后重渲染
    blockRenderer.reset();
    lastRenderedHTML = '';
    renderWithDiffDOM();
    // 重试时 HTML 可能完全没变（同地址同 retry 之外的属性一致），
    // renderWithDiffDOM 会在 newHTML === lastRenderedHTML 处早退，
    // 因此必须显式把当前 DOM 里的卡片复位并重新取字节。
    const container = markdownContainerRef.value;
    container?.querySelectorAll<HTMLElement>('.markdown-image-card').forEach((el) => {
        if (el.dataset.mdImageSrc !== source) return;
        el.dataset.mdImageState = 'loading';
        const image = el.querySelector<HTMLImageElement>('img[data-md-image-blob]');
        if (!image) return;
        image.removeAttribute('src');
        image.dataset.mdImageBlob = 'pending';
        blobCardInflight.delete(image);
        const ref = readBlobTarget(image);
        if (ref) invalidateImageObjectUrl(ref.target);
        void hydrateOneCard(image);
    });
}

function openImagePreview(card: HTMLElement) {
    if (card.dataset.mdImageState !== 'ready') return;
    // 同组内左右切换，独立图片只预览自身
    const scope = card.closest<HTMLElement>('[data-md-image-gallery]') ?? markdownContainerRef.value;
    const cards = Array.from(scope?.querySelectorAll<HTMLElement>('.markdown-image-card[data-md-image-state="ready"]') || []);
    const urls = cards.map((item) => item.querySelector('img')?.src || '').filter(Boolean);
    const index = Math.max(0, cards.indexOf(card));
    if (!urls.length) return;
    emit('previewImage', urls, index);
}

/** 图片加载后按原始尺寸决定卡片显示宽度（小图不放大、长图收窄容器） */
function syncImageCard(image: HTMLImageElement, event: Event) {
    const card = image.closest<HTMLElement>('.markdown-image-card');
    if (!card) return;
    if (event.type === 'load' && image.naturalWidth) {
        card.dataset.mdImageState = 'ready';
        applyImageNaturalSize(card, image.naturalWidth, image.naturalHeight);
        return;
    }
    if (event.type === 'error') card.dataset.mdImageState = 'error';
}

function handleImageEvent(event: Event) {
    if (!(event.target instanceof HTMLImageElement)) return;
    syncImageCard(event.target, event);
}

/** 每张卡片在 loader 里的目标（仅用于发起加载，不做引用计数） */
interface BlobCardRef {
    target: { url: string; sessionId: string; fileKey: string }
    retry: number
}

/**
 * 正在取字节的 img，避免 diff 后重复下发。
 *
 * 不维护「卡片 → 引用」的持有表：图片生命周期绑**会话**，
 * 卡片卸载/被 diff 替换时不释放任何东西。此前用 per-card 引用计数，卡片一消失就
 * revoke，导致打开中的大图查看器跟着变「图片加载失败」。
 */
const blobCardInflight = new WeakSet<HTMLImageElement>()
/** 等待进入视口后再取字节的卡片（替代 loading="lazy"） */
const pendingBlobCards = new Set<HTMLImageElement>();

/** 从 data 属性还原 loader 需要的 target */
function readBlobTarget(image: HTMLImageElement): BlobCardRef | null {
    const url = image.dataset.mdImageUrl;
    const sessionId = image.dataset.mdImageSession;
    const fileKey = image.dataset.mdImageKey;
    if (!url || !sessionId || !fileKey) return null;
    const card = image.closest<HTMLElement>('.markdown-image-card');
    const retry = card ? (imageRetries.get(card.dataset.mdImageSrc || '') ?? 0) : 0;
    return { target: { url, sessionId, fileKey }, retry };
}

/** 把 blob URL 写进 img（若已被 diff 替换成别的节点则放弃） */
function applyBlobToImage(image: HTMLImageElement, url: string) {
    if (!image.isConnected) return;
    image.src = url;
    image.dataset.mdImageBlob = 'ready';
}

/** 单张卡片取字节（失败落 error 态，可点重试） */
async function hydrateOneCard(image: HTMLImageElement) {
    if (blobCardInflight.has(image)) return;
    const ref = readBlobTarget(image);
    if (!ref) return;

    // 命中缓存：同步写入，避免闪烁
    const cached = peekImageObjectUrl(ref.target, ref.retry);
    if (cached) {
        applyBlobToImage(image, cached);
        return;
    }

    blobCardInflight.add(image);
    try {
        const url = await loadImageObjectUrl(ref.target, { retry: ref.retry });
        applyBlobToImage(image, url);
    } catch (error) {
        const card = image.closest<HTMLElement>('.markdown-image-card');
        if (card) card.dataset.mdImageState = 'error';
        console.warn('[MarkdownContent] 图片取字节失败', {
            sessionId: ref.target.sessionId,
            key: ref.target.fileKey,
            error: error instanceof Error ? error.message : String(error),
        });
    } finally {
        blobCardInflight.delete(image);
        pendingBlobCards.delete(image);
    }
}

/**
 * 水合：给「未写 src 的 blob 卡片」取字节。
 *
 * 必须在**每次** innerHTML / diffDOM 之后调用——diff 会替换掉 img 节点，
 * 旧节点上的 src 与 WeakMap 记录都不会跟过来。
 *
 * 视口门控：走 fetch 后 `loading="lazy"` 失效，长会话（25+ 张图）会一次性全拉，
 * 所以复用一个独立的 IntersectionObserver，进入视口才真正请求。
 */
function hydrateImageCards() {
    const container = markdownContainerRef.value;
    if (!container) return;
    const observer = ensureBlobCardObserver();

    container.querySelectorAll<HTMLImageElement>('img[data-md-image-blob="pending"]').forEach((image) => {
        // 已缓存：立即显示，不必等视口
        const ref = readBlobTarget(image);
        if (!ref) return;
        const cached = peekImageObjectUrl(ref.target, ref.retry);
        if (cached) {
            applyBlobToImage(image, cached);
            return;
        }
        if (observer) {
            pendingBlobCards.add(image);
            observer.observe(image);
            return;
        }
        // 无 IntersectionObserver（测试/老环境）：直接取
        void hydrateOneCard(image);
    });
}

let blobCardObserver: IntersectionObserver | null = null;

function ensureBlobCardObserver(): IntersectionObserver | null {
    if (blobCardObserver) return blobCardObserver;
    if (typeof IntersectionObserver === 'undefined') return null;
    blobCardObserver = new IntersectionObserver((entries) => {
        for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const image = entry.target as HTMLImageElement;
            blobCardObserver?.unobserve(image);
            if (!pendingBlobCards.has(image)) continue;
            pendingBlobCards.delete(image);
            void hydrateOneCard(image);
        }
    }, { rootMargin: '200px 0px', threshold: 0 });
    return blobCardObserver;
}

/** 把 blob URL 写进 img（若已被 diff 替换成别的节点则放弃） */
function syncAllImageCards() {
    markdownContainerRef.value?.querySelectorAll<HTMLImageElement>('.markdown-image-card img').forEach((image) => {
        const card = image.closest<HTMLElement>('.markdown-image-card');
        if (!card || card.dataset.mdImageState === 'error' || card.dataset.mdImageState === 'blocked') return;
        if (!image.complete) return;
        if (image.naturalWidth) {
            card.dataset.mdImageState = 'ready';
            applyImageNaturalSize(card, image.naturalWidth, image.naturalHeight);
        } else {
            card.dataset.mdImageState = 'error';
        }
    });
}

// ── Markdown 实例 ──
// 图片渲染依赖「消息所属会话」，不同消息上下文不同；useMarkdown() 是模块单例
// （只有首次 options 生效），所以有图片上下文时建独立实例，其余消费方沿用单例。
const { marked: sharedMarked } = useMarkdown();
const imageContextEnabled = computed(() => Boolean(props.sessionId));
const marked = imageContextEnabled.value
    ? createMarkedInstance({
        escapeHtml: true,
        renderImage: ({ src, alt, title }) => renderMarkdownImageCard({
            src,
            alt,
            title,
            sessionId: props.sessionId,
            retry: imageRetries.get(src) || 0,
            // 已知尺寸时用于加载前预留（来自工具结果 FileRef.width/height）
            ...(props.imageSizes?.(src) ?? {}),
        }),
    })
    : sharedMarked;

// 流式节流：leading 立即、trailing 必达；非流式（静态文档/面板切换）走原值立即渲染，
// 不会出现"切内容后仍显示上一份"的滞后（与 PlanPanel 的条件节流策略一致）。
const STREAM_RENDER_INTERVAL_MS = 150;
const throttledContent = useThrottledValue(() => props.content, STREAM_RENDER_INTERVAL_MS);
const renderedContent = computed(() => (props.streaming ? throttledContent.value : props.content));

const useComponentRender = computed(() => props.renderMode === 'component');

// 块级渲染缓存：流式追加时复用稳定块的 HTML，只重渲染尾部块；
// 分组在 token 阶段完成（相邻纯图片段落合并成画廊），不做渲染后的 DOM 扫描。
const blockRenderer = createGroupedBlockRenderer(marked);

// ============================================
// DOM 节点级增量更新（使用 diff-dom）
// ============================================
const markdownContainerRef = ref<HTMLElement | null>(null);
let lastRenderedHTML = ''; // 保存上一次渲染的完整 HTML
let diffEngine: DiffDOM | null = null; // diff-dom 实例

// ── 离屏图片卡片：暂停无限 spinner ──
// 卡片 img 带 loading="lazy"：离屏图不会被浏览器取，也就永远不触发 load/error，
// data-md-image-state 停在 loading，spinner 的 infinite 动画在屏外持续空转。
// 实测一个长会话里有 25 张这样的卡片：1.8 秒内 111 次样式重算 / 216 次绘制，
// 全部暂停后降到 4 / 0。这里只打属性（CSS 负责暂停），不移除节点、不改布局；
// 滚回视口立即摘掉属性，spinner 恢复。
const OFFSCREEN_CARD_ATTR = 'data-md-image-offscreen';
const OFFSCREEN_CARD_ROOT_MARGIN = '200px 0px';
let offscreenCardObserver: IntersectionObserver | null = null;
const observedCardEls = new Set<HTMLElement>();

function ensureOffscreenCardObserver(): IntersectionObserver | null {
    if (offscreenCardObserver) return offscreenCardObserver;
    if (typeof IntersectionObserver === 'undefined') return null;
    offscreenCardObserver = new IntersectionObserver((entries) => {
        for (const entry of entries) {
            const card = entry.target as HTMLElement;
            if (entry.isIntersecting) card.removeAttribute(OFFSCREEN_CARD_ATTR);
            else card.setAttribute(OFFSCREEN_CARD_ATTR, 'true');
        }
    }, {
        rootMargin: OFFSCREEN_CARD_ROOT_MARGIN,
        threshold: 0,
    });
    return offscreenCardObserver;
}

/**
 * 与容器内容对齐观察集合。必须每次渲染后调用：
 * innerHTML / diff-dom 会替换卡片节点（DOM-only 属性也可能被 diff 丢掉），
 * 这里同时回收已离开容器的旧节点，避免 IO 强引用导致泄漏。
 */
function syncOffscreenCards() {
    const container = markdownContainerRef.value;
    if (!container) return;
    const observer = ensureOffscreenCardObserver();
    if (!observer) return;
    const cards = new Set(container.querySelectorAll<HTMLElement>('.markdown-image-card'));
    for (const el of observedCardEls) {
        if (cards.has(el)) continue;
        observer.unobserve(el);
        observedCardEls.delete(el);
    }
    for (const card of cards) {
        if (observedCardEls.has(card)) continue;
        observedCardEls.add(card);
        observer.observe(card);
    }
}

// 生命周期：初始化 diff-dom（仅旧 HTML 链路需要）
onMounted(() => {
    if (useComponentRender.value) return;
    diffEngine = useDiffDOM();
    initialRender(); // 初始渲染，直接使用 innerHTML
});

/**
 * 初始渲染：直接解析 Markdown，不进行 diff 对比
 */
const initialRender = () => {
    const container = markdownContainerRef.value;
    if (!container) return;

    const content = renderedContent.value;
    if (!content) {
        blockRenderer.reset();
        container.innerHTML = '';
        lastRenderedHTML = '';
        syncOffscreenCards();
        return;
    }

    const chars = content.length;

    // 块级渲染是同步的（marked async:false），只对同步 parse 计时。
    const parseSpan = perfStart('markdown.initial.parse');
    let result: GroupedRenderResult | null = null;
    try {
        result = blockRenderer.render(content);
    } catch (error) {
        console.error('[MarkdownContent] Markdown 解析失败:', error);
        return;
    } finally {
        parseSpan?.end({ chars, blocks: result?.blocks ?? 0, reused: result?.reused ?? 0 });
    }
    if (!result) return;

    const domSpan = perfStart('markdown.initial.dom');
    try {
        container.innerHTML = result.html;
        lastRenderedHTML = result.html;
    } finally {
        domSpan?.end({ chars });
    }
    syncAllImageCards();
    hydrateImageCards();
    syncOffscreenCards();
};

/**
 * 使用 diff-dom 进行增量更新
 * 专业的 DOM 差异对比和更新库
 */
const renderWithDiffDOM = () => {
    // 局部常量承载 ref 值：diff-dom 调用需要非空值
    const container = markdownContainerRef.value;
    if (!container) return;

    const content = renderedContent.value;

    // 内容变空（编辑清空/切换）时必须清掉旧 DOM，否则残留上一份内容
    if (!content) {
        blockRenderer.reset();
        if (lastRenderedHTML !== '') {
            container.innerHTML = '';
            lastRenderedHTML = '';
        }
        syncOffscreenCards();
        return;
    }

    // 1. 渲染为最新 HTML（稳定块复用缓存，尾部块重渲染并高亮）
    const parseSpan = perfStart('markdown.parse');
    let result: GroupedRenderResult | null = null;
    try {
        result = blockRenderer.render(content);
    } catch (error) {
        // 解析失败保留上一帧 DOM，避免整块内容被清空
        console.error('[MarkdownContent] Markdown 解析失败:', error);
        return;
    } finally {
        parseSpan?.end({ chars: content.length, blocks: result?.blocks ?? 0, reused: result?.reused ?? 0 });
    }
    if (!result) return;
    const newHTML = result.html;

    // 2. 与上一次渲染的 HTML 进行比较
    if (newHTML === lastRenderedHTML) {
        return;
    }
    const diffSpan = perfStart('markdown.diff');
    try {
        // 3. 创建临时容器
        const tempContainer = document.createElement('div') as HTMLElement;
        tempContainer.innerHTML = newHTML;

        // 4. 计算并应用差异
        if (!diffEngine) return;

        const diffs = diffEngine.diff(container, tempContainer);

        if (diffs && diffs.length > 0) {
            const applied = diffEngine.apply(container, diffs);

            if (applied !== false && applied !== undefined) {
                // 5. 更新记录
                lastRenderedHTML = newHTML;
            } else {
                console.error('[Markdown-DiffDOM] Failed to apply changes');
            }
        } else {
            lastRenderedHTML = newHTML;
        }
    } catch (error) {
        console.error('[Markdown-DiffDOM] Error:', error);

        // 降级方案：全量替换
        console.warn('[Markdown-DiffDOM] Fallback to full replacement');
        container.innerHTML = newHTML;
        lastRenderedHTML = newHTML;
    } finally {
        diffSpan?.end({ html: newHTML.length });
    }
    syncAllImageCards();
    hydrateImageCards();
    syncOffscreenCards();
};

// 监听渲染值变化（流式时是节流后的值）
watch(
    renderedContent,
    () => {
        // 组件化渲染时由 MarkdownText 自己响应 text 变化，这里不再跑旧链路
        if (useComponentRender.value) return;
        renderWithDiffDOM();
    },
);

onBeforeUnmount(() => {
    imageRetries.clear();
    offscreenCardObserver?.disconnect();
    offscreenCardObserver = null;
    observedCardEls.clear();
    blobCardObserver?.disconnect();
    blobCardObserver = null;
    pendingBlobCards.clear();
    // 注意：这里**不释放** blob URL。
    // 生命周期绑会话：同一会话可能有多个 MarkdownContent
    // 实例（每个回合一个），卸载清空会把其它实例正在显示的图——包括打开中的大图
    // 查看器——一起 revoke，表现为「点开预览就报图片加载失败」。
    // 真正的释放发生在切换会话时（见会话容器的 sessionId watch → releaseSessionImageUrls）。
});
</script>

<style scoped>
@reference "tailwindcss";

/* .markdown-content {
    position: relative;
} */

/* 新增内容的淡入动画 */
/* .markdown-content>* {
    animation: fadeIn 0.3s ease;
} */

@keyframes fadeIn {
    from {
        opacity: 0.7;
        transform: translateY(5px);
    }

    to {
        opacity: 1;
        transform: none;
    }
}
</style>
