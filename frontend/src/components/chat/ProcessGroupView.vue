<!--
  单个展示分组的渲染单元（content / process / event 三类）。

  为什么抽出来：TurnItem 需要把「最终锚点之前的分组」整体包进一个工作段折叠区，
  锚点及其后的分组留在折叠区外。同一份分组渲染要在两处出现，模板不能复制粘贴。

  本组件只是把原先内联在 TurnItem 模板里的结构原样搬移，判定逻辑（标题文案、
  展开/收起、延迟挂载、动画）也一并搬移，DOM 结构与类名保持不变。
-->
<template>
  <!-- 事件卡：压缩/上下文提示/截图裁剪/作业完成通知，落在它真实发生的那一步 -->
  <EventCard v-if="isEventGroup" class="mt-1" :event="group.items[0].event" />

  <template v-else-if="group.type === 'content'">
    <template v-for="item in group.items" :key="item.id">
      <!-- data-quote-source：划词引用只接受助手正文（think/tool/event 不标记） -->
      <MarkdownContent class="message-item__text markdown-text" data-quote-source="assistant-body"
        :content="item.content || ''" :streaming="isStreaming" :session-id="sessionId"
        :stream-ink-source="isStreaming && item.source?.state?.isStreaming ? item.source : undefined"
        :code-state-key="sessionId && item.id ? turnPartKey(turnId, sessionId, 'body', item.id) : undefined"
        @preview-image="onPreviewImage" />
    </template>
  </template>

  <div v-else class="process-group">
    <!-- 分组标题 -->
    <!-- text-sm（Tailwind v4 = 14px/20px 行盒）：原先的 text-[14px] 只给字号，
         行盒继承 html{line-height:1.5} = 21px（奇数），图标居中余量会随容器奇偶变半像素 -->
    <div v-if="group.isCollapsible" class="process-group__header text-sm group"
      :class="{ 'gd-run-shimmer': busy, 'text-(--gd-color-text-subtle)': !busy }"
      role="button" tabindex="0" :aria-expanded="expanded"
      @click="toggle" @keydown.enter.prevent="toggle" @keydown.space.prevent="toggle">
      <template v-for="(parts, _) in [titleParts]" :key="_">
        <!-- 图标盒 16px（偶数）：20px 行盒内居中余量 2px 整数；奇数盒会得到 X.5px 余量。
             图标常驻、不参与 hover 互换——展开/收起的指示统一交给右端箭头，
             左侧不再出现「图标变箭头」的位移与重影。 -->
        <span class="relative w-4 h-4 shrink-0 flex items-center justify-center">
          <!-- 展开态固定用通用工具图标：展开后组内明细已可见，标题图标再随当前步骤
               （思考/不同工具）切换只会造成跳变；收起态才按当前步骤显示差异化图标。 -->
          <component :is="expanded ? ToolGenericIcon : parts.icon"
            v-bind="!expanded && parts.icon === ThinkingIcon ? { active: busy } : {}"
            class="group-header-icon absolute inset-0 w-4 h-4 text-(--gd-color-text-subtle)" />
        </span>
        <!-- 文字起点对齐内部行：图标 16px + ml-1.5（工具行/思考行同为 6px，标题不能短一档） -->
        <span class="shrink-0 ml-1.5">{{ parts.action }}</span>
        <!-- 文件类工具：文件名 chip（扩展名图标 + basename，hover 全路径）+ 目录串（次要色，优先截断） -->
        <template v-if="parts.file">
          <span class="group-file-chip inline-flex min-w-0 max-w-full items-center gap-1 ml-1.5"
            :class="{ 'is-openable': canOpenFile(parts) }"
            v-tooltip="parts.file.fullPath" @click="onFileClick(parts, $event)">
            <img :src="getFileIcon(parts.file.fileName)" class="w-4 h-4 shrink-0" alt="" />
            <span class="group-file-chip__name min-w-0 truncate text-(--gd-color-text)">{{ parts.file.fileName }}</span>
          </span>
          <span v-if="parts.file.dirPath" class="min-w-0 truncate ml-1.5 text-sm shrink-[2] text-(--gd-color-text-subtlest)"
            v-tooltip="parts.file.fullPath">{{ parts.file.dirPath }}</span>
        </template>
        <!-- 其余工具：单行参数摘要 -->
        <span v-else-if="parts.args" class="text-sm truncate ml-1.5"
          :class="{ 'text-(--gd-color-text-subtle)': !busy }">{{ parts.args }}</span>
        <!-- 展开箭头：与工具行/思考行同一套规则——收在右端、默认隐藏、hover 显示；
             闭合朝右（-90°），展开朝下。ml-auto 贴行尾，与「已工作」入口的箭头同一条竖线。 -->
        <ChevronDown12Regular class="w-4 h-4 shrink-0 ml-auto text-(--gd-color-text-subtlest) transition-all duration-200"
          :class="expanded ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 -rotate-90'" />
      </template>
    </div>
    <!-- 分组内容 -->
    <div class="process-group__collapsible"
      :class="{
        'is-expanded': contentVisible,
        'no-transition': instant,
      }">
      <div class="process-group__body">
        <div v-if="bodyMounted" ref="scrollEl" class="process-group__body-scroll"
          :class="{
            'py-2': group.isCollapsible,
            'no-mask': !group.isCollapsible,
            'is-hovering': scrollHover,
            'is-scrolling': scrollActive,
            'fade-top': canFadeTop,
            'fade-bottom': canFadeBottom,
          }"
          @mouseenter="onScrollHover(true)"
          @mouseleave="onScrollHover(false)"
          @pointerdown="markUserLayout"
          @scroll="onGroupScroll">
          <div ref="contentEl" class="process-group__body-content space-y-2"
            :class="{ 'process-group__body-content--nested': group.isCollapsible }">
            <template v-for="item in group.items" :key="item.id">
              <MessageThinkingSection v-if="item.type === 'think'"
                :reasoning-content="item.reasoningContent || ''"
                :is-thinking="item.source.state?.isThinking || false"
                :thinking-duration-ms="item.source.thinkingDurationMs"
                :thinking-started-at="item.source.thinkingStartedAt"
                :persist-key="itemKeyOf(item.id)" />
              <MessageToolCalls v-if="item.type === 'tool'"
                :tool-calls="item.toolCalls || []"
                :tool-responses="item.toolResponses"
                :is-streaming="isStreaming" :session-id="sessionId"
                :persist-key="itemKeyOf(item.id)" />
              <!-- 回合中段注入的作业通知：按工具行形态占用一行，位置即它在消息流里的位置 -->
              <EventCard v-if="item.type === 'notice'" variant="row" :event="item.event" />
            </template>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch, type Component } from 'vue';
import { useI18n } from 'vue-i18n';
import { ChevronDown12Regular } from '@vicons/fluent';
import { ToolGenericIcon } from '@/components/icons/toolIcons';
import ThinkingIcon from '@/components/icons/ThinkingIcon.vue';
import MarkdownContent from '../ui/MarkdownContent.vue';
import EventCard from './EventCard.vue';
import MessageThinkingSection from './message-item/MessageThinkingSection.vue';
import MessageToolCalls from './message-item/MessageToolCalls.vue';
import {
  getToolConfig, getToolIcon, resolveToolName as _resolveToolName, getArgsText, getArgsDisplay,
  hasToolAggregate, type ToolCall,
} from '@/utils/toolDisplay';
import { getThinkingPreview, formatDuration as formatThinkingDuration, type DisplayGroup, type DisplayItem } from '@/utils/messageUtils';
import type { FilePathDisplay } from '@/utils/pathDisplay';
import { getToolFileOpenTarget } from '@/utils/toolWorkspace';
import { getFileIcon } from '@/composables/useFileIcon';
import { perfCount } from '@/utils/perf';
import {
  resolveGroupExpanded, nextGroupExpandOverride, hasUnfinishedSteps, isToolCallExecuting,
  resolveGroupTitlePhase, estimateGroupLines, shouldMountGroupBody, type GroupExpandOverrides,
} from './groupExpansion';
import { disclosureKey, getDisclosure, setDisclosure } from '@/utils/disclosureState';
import { takeGroupPosition, turnPartKey } from '@/utils/turnInteractionState';

const props = defineProps<{
  group: DisplayGroup;
  /** 是否为流式过程中「正在跑的那一组」（该组默认展开） */
  isActive: boolean;
  isStreaming: boolean;
  turnId: string;
  sessionId?: string;
}>();

const emit = defineEmits<{
  'preview-image': [urls: string[], index: number];
}>();

const { t } = useI18n();

/** ChatPage provide；无工作区侧边栏的宿主（Bot 会话面板等）下为 null → 文件名不可点 */
const openWorkspaceFile = inject<((filePath: string) => void) | null>('workspace:openFile', null);

/** 事件卡分组（组内唯一项为 type='event'）：单独渲染，不进过程组 */
const isEventGroup = computed(
  () => props.group.items.length === 1 && props.group.items[0].type === 'event',
);

const onPreviewImage = (urls: string[], index: number) => emit('preview-image', urls, index);

// ── 展开状态 ────────────────────────────────────────────────────────
// 状态存在模块级表里（disclosureState），不放在组件内：回合会被 ChatPanel 的有界窗口
// 回收成占位，组件卸载后本地 ref 会丢，表现为「展开分组 → 滚远 → 滚回来又收起」。
// 键带 turnId 前缀，回合删除时可整批清理。
// 缺省不落状态：由 resolveGroupExpanded 按运行态派生——流式中的活动组展开、其余收起。
const partKey = (kind: string, id: string): string => props.sessionId
  ? turnPartKey(props.turnId, props.sessionId, kind, id) : disclosureKey(props.turnId, id);
const groupKey = computed(() => partKey('process', props.group.id));
const itemKeyOf = (localId: string): string => partKey('step', localId);

/** 覆盖表视图：只读 get，避免把整张表交给渲染层 */
const overrides = computed<GroupExpandOverrides>(() => ({
  get: (key: string) => getDisclosure(key),
}));

const expanded = computed(() =>
  resolveGroupExpanded(overrides.value, groupKey.value, props.isActive),
);

/** 分组内容当前是否可见：不可折叠组（独立渲染工具卡 / 事件卡）永远直接渲染 */
const contentVisible = computed(() => !props.group.isCollapsible || expanded.value);

// ── 折叠组：收起态不挂载子树 ──────────────────────────────────────
/* 旧实现只加 `content-visibility: hidden`：省的是布局与绘制，组件实例、响应式订阅与
   DOM 都还在（实测一个会话 62 个折叠组、内部 2378 个节点）。长会话里这些节点会让
   一次全量布局（窗口最大化/还原）变贵，因此收起态直接不挂载。
   收起动画期间必须保留挂载，否则 0fr 没有可裁剪的内容、动画会当场塌掉。
   A/B 开关：localStorage['gd:lazy-groups']='0' 关闭（回到「常驻挂载」旧行为）。 */

/** 延迟挂载开关（模块级求值一次，与 gd:lazy-turns / gd:turn-cv 同一套约定） */
const lazyGroupsEnabled = (() => {
  try {
    return localStorage.getItem('gd:lazy-groups') !== '0';
  } catch {
    return true;
  }
})();

/** 过渡时长（与 CSS 的 grid-template-rows 保持一致） */
const GROUP_EXPAND_ANIMATION_MS = 150;
/** 动画期额外余量：后台标签页的 transitionend/合成器提交可能晚于过渡时长 */
const ANIMATION_SETTLE_MS = 60;
/** 估算行数超过该值就瞬时展开：大分组正是动画收益最低、单帧最贵的那类 */
const INSTANT_EXPAND_ESTIMATE_LINES = 60;

/** 大分组不播动画（展开和收起都瞬时，行为一致且可预期） */
const instant = computed(
  () => props.group.isCollapsible && estimateGroupLines(props.group.items) > INSTANT_EXPAND_ESTIMATE_LINES,
);

/**
 * 正在播放展开/收起动画的分组：这段时间内内容必须保持挂载，
 * 动画结束后（GROUP_EXPAND_ANIMATION_MS + 余量）才允许卸载。
 * 语义：先让高度动画走完，再摘子树。
 */
const animatingGroupIds = ref<Set<string>>(new Set());
const animatingTimers = new Map<string, ReturnType<typeof setTimeout>>();

function markGroupAnimating(groupId: string): void {
  const next = new Set(animatingGroupIds.value);
  next.add(groupId);
  animatingGroupIds.value = next;
  const prev = animatingTimers.get(groupId);
  if (prev !== undefined) clearTimeout(prev);
  animatingTimers.set(groupId, setTimeout(() => {
    animatingTimers.delete(groupId);
    if (!animatingGroupIds.value.has(groupId)) return;
    const rest = new Set(animatingGroupIds.value);
    rest.delete(groupId);
    animatingGroupIds.value = rest;
  }, GROUP_EXPAND_ANIMATION_MS + ANIMATION_SETTLE_MS));
}

// ── 组内滚动条显隐 + 底部跟随 + 溢出渐隐 ──────────────────────
/* 滚动条伪元素对容器 :hover 的响应在 Chromium 下不稳定，
   与 ScrollContainer 一致改用类切换；滚动中额外保持一小段时间，
   键盘/程序化滚动同样可见。 */
const scrollHover = ref(false);
const scrollActive = ref(false);
let scrollActiveTimer: ReturnType<typeof setTimeout> | null = null;

const scrollEl = ref<HTMLElement | null>(null);
const contentEl = ref<HTMLElement | null>(null);
/** 组内上方/下方是否还有隐藏内容（决定对应边的渐隐） */
const canFadeTop = ref(false);
const canFadeBottom = ref(false);
let contentResizeObserver: ResizeObserver | null = null;

/** 组内是否跟随底部：贴在底部时保持跟随；初始跟随（打开分组定位到最新一步） */
const groupFollowing = ref(true);
/** 组内上次账目的 scrollTop：区分「用户向上滚」与「程序化贴底后内容又长高」 */
let lastObservedGroupScrollTop = 0;
// 仅离底时有记录（含 0）。首帧若面板不可见，由内容 ResizeObserver 在可测时恢复。
let pendingGroupTop: number | undefined;
let groupPosition: ReturnType<typeof takeGroupPosition>;
/** 用户刚点击过组内：这段时间内的尺寸变化不吸底（展开/收起行进时保持阅读位置） */
let userLayoutUntil = 0;

const markUserLayout = (): void => {
  userLayoutUntil = performance.now() + 400;
};

/** 跟随态下贴底；用户刚点击过组内时保持视口位置（并按实际落点校正跟随态） */
const syncGroupScroll = (): void => {
  const el = scrollEl.value;
  if (!el || !contentVisible.value) return;
  if (pendingGroupTop !== undefined) {
    if (!el.clientHeight) return;
    el.scrollTop = pendingGroupTop;
    pendingGroupTop = undefined;
    groupFollowing.value = false;
    lastObservedGroupScrollTop = el.scrollTop;
    return;
  }
  if (performance.now() < userLayoutUntil) {
    // 展开/收起引发的尺寸变化不吸底；高度变化后已离底则解除跟随，
    // 避免紧随其后的流式增量突然把视图拽回底部
    groupFollowing.value = el.scrollHeight - el.clientHeight - el.scrollTop <= 2;
    return;
  }
  if (!groupFollowing.value) return;
  el.scrollTop = el.scrollHeight;
  lastObservedGroupScrollTop = el.scrollTop;
};

/**
 * 滚动：更新跟随态 + 触发滚动条显色 + 刷新两端渐隐。
 *
 * 不能只看「距底 ≤2px」：程序化贴底写入 scrollTop 后，scroll 事件是异步派发的；
 * 若在这两步之间流式内容又长高，事件到达时 scrollTop 仍是旧值、distance 变大，
 * 按几何判定会把 following 误关，表现为「滚动中突然不再置底」。因此只有 scrollTop
 * 真正变小（用户向上滚）才解除跟随；落在底部（含收缩钳制）则恢复跟随。
 */
const onGroupScroll = (): void => {
  const el = scrollEl.value;
  if (el) {
    const top = el.scrollTop;
    const distance = el.scrollHeight - el.clientHeight - top;
    if (distance <= 2) {
      groupFollowing.value = true;
    } else if (top < lastObservedGroupScrollTop - 1) {
      groupFollowing.value = false;
    }
    lastObservedGroupScrollTop = top;
  }
  markScrollActive();
};

/** 两端渐隐：用内容矩形判断，与滚动方向无关 */
const updateScrollEdges = (): void => {
  const el = scrollEl.value;
  const content = contentEl.value;
  if (!el || !content) {
    canFadeTop.value = false;
    canFadeBottom.value = false;
    return;
  }
  const er = el.getBoundingClientRect();
  const cr = content.getBoundingClientRect();
  canFadeTop.value = cr.top < er.top - 1;
  canFadeBottom.value = cr.bottom > er.bottom + 1;
};

/** 内容高度随流式输出变化：跟随态继续贴底，并重新判定两端渐隐 */
const syncContentObserver = (): void => {
  contentResizeObserver?.disconnect();
  contentResizeObserver = null;
  const content = contentEl.value;
  if (!content || typeof ResizeObserver === 'undefined') return;
  contentResizeObserver = new ResizeObserver(() => {
    syncGroupScroll();
    updateScrollEdges();
  });
  contentResizeObserver.observe(content);
};

onBeforeUnmount(() => {
  // 整组被动卸载才存。读滚动事件维护的账目，不在回收一批回合时逐个强制布局。
  if (groupPosition?.key === groupKey.value && contentVisible.value && !groupFollowing.value) {
    groupPosition.remember(pendingGroupTop ?? lastObservedGroupScrollTop);
  }
  for (const timer of animatingTimers.values()) clearTimeout(timer);
  animatingTimers.clear();
  contentResizeObserver?.disconnect();
  contentResizeObserver = null;
  if (scrollActiveTimer !== null) {
    clearTimeout(scrollActiveTimer);
    scrollActiveTimer = null;
  }
});

/** 分组 body 的子树是否挂载（收起且不在动画中 → 不挂载） */
const bodyMounted = computed(() => {
  if (!lazyGroupsEnabled) return true;
  return shouldMountGroupBody({
    isCollapsible: props.group.isCollapsible,
    isExpanded: contentVisible.value,
    isAnimating: animatingGroupIds.value.has(props.group.id),
  });
});

/** 挂载后开始观察内容高度：跟随态贴底，并刷新两端渐隐 */
const refreshScrollEdges = async (): Promise<void> => {
  await nextTick();
  syncContentObserver();
  const el = scrollEl.value;
  if (el && props.sessionId && props.group.isCollapsible && groupPosition?.key !== groupKey.value) {
    groupPosition = takeGroupPosition(el, groupKey.value);
    pendingGroupTop = contentVisible.value ? groupPosition?.top : undefined;
    groupFollowing.value = pendingGroupTop === undefined;
  }
  // 以挂载时的实际位置作为账目基线，避免沿用上一次挂载的 scrollTop 误判上滚
  if (el) lastObservedGroupScrollTop = el.scrollTop;
  syncGroupScroll();
  updateScrollEdges();
};

watch(bodyMounted, (mounted) => {
  if (!mounted) {
    // 收起后子树上卸载：重置跟随态（下次展开回到最新一步）与两端渐隐
    groupFollowing.value = true;
    canFadeTop.value = false;
    canFadeBottom.value = false;
    return;
  }
  void refreshScrollEdges();
});

watch([contentVisible, groupKey], ([visible, key], [, previousKey]) => {
  if (!visible || previousKey !== key) {
    // 主动收起后重新展开仍定位最新一步，包括动画中又展开及关闭延迟挂载的情形。
    pendingGroupTop = undefined;
    userLayoutUntil = 0;
    groupFollowing.value = true;
  }
  void refreshScrollEdges();
});

onMounted(() => {
  void refreshScrollEdges();
});

const toggle = () => {
  const next = nextGroupExpandOverride(overrides.value, groupKey.value, props.isActive);
  setDisclosure(groupKey.value, next);
  // 收起时必须让内容多留一会儿：动画结束前摘掉子树，0fr 会当场塌掉。
  // 展开不需要（内容本来就要挂载）。
  if (!next && !instant.value) markGroupAnimating(props.group.id);
  // 展开/收起后容器高度变化：动画结束再判定两端渐隐
  setTimeout(updateScrollEdges, instant.value ? 0 : GROUP_EXPAND_ANIMATION_MS + 40);
  // 归因：点击次数 vs ChatPanel 的 chat.contentResize（每次尺寸变化 = 一帧重排）
  perfCount('turn.expand');
};

/** 鼠标进入/离开组内滚动区：切换滚动条显色 */
const onScrollHover = (hovering: boolean): void => {
  scrollHover.value = hovering;
};

/** 组内滚动：保持滚动条可见，停止滚动 700ms 后淡出 */
const markScrollActive = (): void => {
  updateScrollEdges();
  scrollActive.value = true;
  if (scrollActiveTimer !== null) clearTimeout(scrollActiveTimer);
  scrollActiveTimer = setTimeout(() => {
    scrollActiveTimer = null;
    scrollActive.value = false;
  }, 700);
};

// ── 分组标题 ────────────────────────────────────────────────────────
/** 分组是否忙碌（存在未完成步骤）：标题「正在…」/微光动画按此判定，而非组位置 */
const busy = computed(() => props.isStreaming && hasUnfinishedSteps(props.group.items, true));

/** 分组内的工具步骤数（思考项不计入） */
const countToolSteps = (items: ReadonlyArray<DisplayItem>): number =>
  items.reduce((sum, item) => sum + (item.type === 'tool' ? item.toolCalls?.length ?? 0 : 0), 0);

/**
 * 聚合模板安全替换：只有模板里真的含 {n} 才替换。
 * 插件只配 text、未配 aggregate 时，兜底模板可能不含占位符（如「正在执行个步骤」），
 * 此时返回 null，由调用方回落到通用步骤文案。
 */
const formatAggregateText = (template: string | undefined, n: number): string | null =>
  template?.includes('{n}') ? template.replace('{n}', String(n)) : null;

/** 分组内仍在执行的工具调用（忙碌步骤） */
const executingCallsOf = (group: DisplayGroup): ToolCall[] =>
  group.items.flatMap((item) =>
    item.type === 'tool'
      ? (item.toolCalls ?? []).filter((tool, i) => isToolCallExecuting(tool, i, item.toolResponses, true))
      : [],
  );

/**
 * 分组标题的当前状态段（正在进行的步骤/思考），配合已执行前缀拼接。
 * 同类型执行中调用 → 聚合文案（如「正在搜索 3 个网页」）；混合 → 通用步骤数。
 */
const getActiveStatusParts = (executing: ToolCall[]): { icon: Component; text: string } => {
  if (executing.length === 0) {
    return { icon: ThinkingIcon, text: t('chat.turn.thinkingActive') };
  }
  const refTool = executing[executing.length - 1] as ToolCall;
  const allSameType = executing.every(tc => _resolveToolName(tc as ToolCall) === _resolveToolName(refTool));
  if (allSameType) {
    const config = getToolConfig(refTool);
    const aggregateText = formatAggregateText(config.aggregate?.executing, executing.length);
    // 插件声明了带 {n} 的聚合模板时，即使只有 1 个也显示带数量的文案
    // （如「正在执行1条命令」「正在读取1个文件」）；未声明聚合的工具保留自己的
    // 动作文案（如 job_read 的「正在读取作业输出」），避免落到通用兜底「正在执行1个步骤」。
    // 多个执行中工具则优先聚合/通用步骤数。思考不走这里（executing 为空 → 正在思考…）。
    const text = executing.length > 1
      ? (aggregateText || t('chat.turn.executingSteps', { n: executing.length }))
      : ((hasToolAggregate(refTool) ? aggregateText : '')
        || config.text.executing
        || aggregateText
        || t('chat.turn.executingSteps', { n: 1 }));
    return { icon: getToolIcon(refTool), text };
  }
  return { icon: ToolGenericIcon, text: t('chat.turn.executingSteps', { n: executing.length }) };
};

/**
 * 分组内思考时长文案（多段思考按块级 timing 累加）。
 * 权威时长由 reasoning block_end 派生，未到时返回空串——标题只显示「已思考」，
 * 不补近似值（避免与 block_end 的累加逻辑冲突）。
 */
const thinkingDurationText = (group: DisplayGroup): string => {
  let totalMs = 0;
  for (const item of group.items) {
    if (item.type === 'think') totalMs += item.source.thinkingDurationMs ?? 0;
  }
  return totalMs > 0 ? formatThinkingDuration(totalMs) : '';
};

/** 分组标题展示片段；fileTool/fileOpenable 供收起态文件名打开工作区文件 */
interface GroupTitleParts {
  icon: Component;
  action: string;
  args: string;
  file?: FilePathDisplay | null;
  fileTool?: ToolCall;
  fileOpenable?: boolean;
}

// 统一的分组标题生成：busy=存在未完成步骤，expanded 由调用方传入。
// 展开态只显示「已执行 x 个步骤（有完成项时）+ 当前状态」，不再重复正文摘要（思考预览/工具参数）
const getGroupTitleParts = (group: DisplayGroup, isBusy: boolean, isExpanded: boolean): GroupTitleParts => {
  const toolSteps = countToolSteps(group.items);
  const allToolCalls = group.items.flatMap(i => i.type === 'tool' ? i.toolCalls || [] : []);
  const phase = resolveGroupTitlePhase(group.items, props.isStreaming);

  if (isExpanded) {
    if (isBusy) {
      const executing = executingCallsOf(group);
      const status = getActiveStatusParts(executing);
      const completedToolSteps = toolSteps - executing.length;
      // 状态段为空时只保留已执行前缀，绝不拼出「已执行N个步骤,」这种悬空分隔符。
      // 注意：status 必须作为插值参数传给 t()——vue-i18n 会把未传值的 {status}
      // 插成空串（模板只剩逗号），事后 .replace('{status}', …) 是找不到占位符的。
      const fallback = completedToolSteps > 0
        ? t('chat.turn.executedSteps', { n: completedToolSteps })
        : t('chat.turn.executingSteps', { n: Math.max(executing.length, 1) });
      const action = status.text
        ? (completedToolSteps > 0
          ? t('chat.turn.executedThenStatus', { m: completedToolSteps, status: status.text })
          : status.text)
        : fallback;
      return { icon: status.icon, action, args: '' };
    }
    // 已结束：有工具显示工具步骤总数；纯思考显示思考态
    if (toolSteps > 0) {
      return { icon: ToolGenericIcon, action: t('chat.turn.executedSteps', { n: toolSteps }), args: '' };
    }
    return { icon: ThinkingIcon, action: t('chat.turn.thinkingDone'), args: '' };
  }

  // 收起态：工具执行中 → 工具动作/聚合文案 + 参数摘要
  if (phase === 'executing-tools') {
    const executing = executingCallsOf(group);
    const refTool = executing[executing.length - 1] as ToolCall;
    const allExecutingSameType = executing.every(tc => _resolveToolName(tc as ToolCall) === _resolveToolName(refTool));

    // 聚合只统计**执行中**的调用（不含同组已完成的）：10 条已完成 + 1 条执行中
    // 必须显示「正在执行1条命令」，不能把已完成数也算进去。
    // 同类型多调用 → 聚合文案；单工具 → 动作 + 参数摘要。
    if (allExecutingSameType && executing.length > 1) {
      const config = getToolConfig(refTool);
      return {
        icon: getToolIcon(refTool),
        action: formatAggregateText(config.aggregate?.executing, executing.length)
          ?? t('chat.turn.executingSteps', { n: executing.length }),
        args: '',
      };
    }
    if (allExecutingSameType && executing.length === 1) {
      const config = getToolConfig(refTool);
      return {
        icon: getToolIcon(refTool),
        action: config.text.executing || t('chat.turn.executingSteps', { n: 1 }),
        args: getArgsText(refTool) || '',
        file: getArgsDisplay(refTool)?.file ?? null,
        fileTool: refTool,
        fileOpenable: false,
      };
    }
    return { icon: ToolGenericIcon, action: t('chat.turn.executingSteps', { n: executing.length }), args: '' };
  }

  // 收起态：纯思考，或工具已完成、当前正在思考 → 思考态（只有这种时候才显示思考）
  if (phase === 'thinking') {
    const thinkItem = group.items.find(i => i.type === 'think' && i.source.state?.isThinking)
      ?? group.items.find(i => i.type === 'think');
    const isThinking = thinkItem?.source.state?.isThinking;
    return {
      icon: ThinkingIcon,
      action: isThinking ? t('chat.turn.thinkingActive') : t('chat.turn.thinkingDone'),
      // 思考中实时跟最后一行摘要；结束后只显示时长，不再透出内容
      args: isThinking ? getThinkingPreview(thinkItem?.reasoningContent) : thinkingDurationText(group),
    };
  }

  // 收起 + 非忙碌 + 有工具：completed 聚合文案（等待下次响应的间隙/回合已结束），不显示思考
  const refTool = allToolCalls[allToolCalls.length - 1] as ToolCall;
  const allSameType = allToolCalls.every(tc => _resolveToolName(tc as ToolCall) === _resolveToolName(refTool));

  if (allSameType && allToolCalls.length > 1) {
    const config = getToolConfig(refTool);
    return {
      icon: getToolIcon(refTool),
      action: formatAggregateText(config.aggregate?.completed, allToolCalls.length)
        ?? t('chat.turn.executedSteps', { n: allToolCalls.length }),
      args: '',
    };
  }

  if (allSameType && allToolCalls.length === 1) {
    const config = getToolConfig(refTool);
    return {
      icon: getToolIcon(refTool),
      action: config.text.completed || t('chat.turn.executedSteps', { n: 1 }),
      args: getArgsText(refTool) || '',
      file: getArgsDisplay(refTool)?.file ?? null,
      fileTool: refTool,
      fileOpenable: true,
    };
  }

  // 混合工具 — 通用图标
  return { icon: ToolGenericIcon, action: t('chat.turn.executedSteps', { n: toolSteps }), args: '' };
};

const titleParts = computed(() => getGroupTitleParts(props.group, busy.value, expanded.value));

/** 收起态分组标题文件名：可打开时阻止冒泡开预览，否则让点击展开分组 */
const canOpenFile = (parts: GroupTitleParts): boolean =>
  !!parts.fileOpenable &&
  !!parts.fileTool &&
  !!openWorkspaceFile &&
  !!getToolFileOpenTarget(parts.fileTool);

const onFileClick = (parts: GroupTitleParts, event: MouseEvent): void => {
  if (!parts.fileOpenable || !parts.fileTool || !openWorkspaceFile) return;
  const target = getToolFileOpenTarget(parts.fileTool);
  if (!target) return;
  event.stopPropagation();
  openWorkspaceFile(target.path);
};
</script>

<style scoped>
/* 中间处理过程分组 */
.process-group {
  margin: 16px 0;
}

.process-group:first-child {
  margin-top: 0;
}

.process-group__header {
  display: flex;
  align-items: center;
  max-width: 100%;
  border-radius: 6px;
  cursor: pointer;
  /* 只过渡文字色：过渡背景会在扫光类移除时把整行背景从实色淡出造成闪底 */
  transition: color 0.2s ease;
  user-select: none;
}

/* 行悬停高亮：整行文字提亮（text-fill 可继承，子文本随之变亮）。
   忙碌态由 gd-run-shimmer 自身声明透明填充，波纹不受影响，故排除该状态。 */
.process-group__header:not(.gd-run-shimmer):hover {
  color: var(--gd-color-text);
  -webkit-text-fill-color: var(--gd-color-text);
}

.process-group__header:not(.gd-run-shimmer):hover .group-header-icon {
  color: var(--gd-color-text);
}

/* 分组内容末项的时间线竖线不画：末项下方没有后续步骤，留着是一截悬空短线。
   竖线在子组件（MessageToolCalls / MessageThinkingSection）内部，故用 :deep 穿透。 */
:deep(.process-group__body .process-section:last-child .process-timeline) {
  display: none;
}

/* grid-template-rows 是布局属性，过渡期间每帧都要重排到滚动容器：300ms/60Hz ≈ 18 帧。
   收到 150ms（≈9 帧）；更大的分组交给 .no-transition 直接瞬时，别为动画付逐帧重排。 */
.process-group__collapsible {
  display: grid;
  grid-template-rows: 0fr;
  transition: grid-template-rows 0.15s cubic-bezier(0.4, 0, 0.2, 1);
}

.process-group__collapsible.is-expanded {
  grid-template-rows: 1fr;
}

/* 大分组瞬时展开/收起：单帧重排代价与内容体积成正比，逐帧动画收益趋零 */
.process-group__collapsible.no-transition {
  transition: none;
}

.process-group__body {
  min-height: 0;
  overflow: hidden;
}

/* 注意：A/B 开关（gd:lazy-groups=0）下收起态退出布局的规则写在 TurnItem 里——
   .turn-wrapper--eager-groups 挂在父组件根元素上，本组件 scoped 选择器够不到它。 */

.process-group__body-scroll {
  overflow-y: auto;
  overflow-x: hidden;
  /* 普通滚动方向：底部跟随由 syncGroupScroll 负责，不用列反转 */
  max-height: 420px;
}

/* 溢出渐隐：仅在对应方向还有内容时显示（由 updateScrollEdges 切类） */
.process-group__body-scroll.fade-top {
  -webkit-mask-image: linear-gradient(to bottom, transparent 0, black 16px);
  mask-image: linear-gradient(to bottom, transparent 0, black 16px);
}

.process-group__body-scroll.fade-bottom {
  -webkit-mask-image: linear-gradient(to bottom, black calc(100% - 16px), transparent 100%);
  mask-image: linear-gradient(to bottom, black calc(100% - 16px), transparent 100%);
}

.process-group__body-scroll.fade-top.fade-bottom {
  -webkit-mask-image: linear-gradient(to bottom,
      transparent 0, black 16px, black calc(100% - 16px), transparent 100%);
  mask-image: linear-gradient(to bottom,
      transparent 0, black 16px, black calc(100% - 16px), transparent 100%);
}

/* 组内内容：左缩进 + 细竖线（不占布局宽度） */
.process-group__body-content--nested {
  position: relative;
  margin-left: 8px;
  padding-left: 16px;
}

.process-group__body-content--nested::before {
  content: "";
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  border-left: 1px solid var(--gd-color-border);
}

/* 不可折叠的分组（单项内容）不需要遮罩、限高与缩进 */
.process-group__body-scroll.no-mask {
  -webkit-mask-image: none;
  mask-image: none;
  max-height: none;
  overflow: visible;
}

/* 组内滚动条：与 Markdown 代码块同一套几何/配色（8px 槽位、4px 圆角、
   1px 透明边内缩、轨道透明、--gd-md-scrollbar-thumb 颜色）；
   默认透明，悬停容器或滑块时才显色。只作用于分组内滚动区，不改全局滚动条。 */
.process-group__body-scroll::-webkit-scrollbar {
  width: 8px;
  height: 8px;
}

.process-group__body-scroll::-webkit-scrollbar-track {
  background-color: transparent;
  margin: 2px;
}

.process-group__body-scroll::-webkit-scrollbar-thumb {
  border: 1px solid transparent;
  background-color: transparent;
  background-clip: content-box;
  border-radius: 4px;
  transition: background-color 0.2s linear;
}

.process-group__body-scroll.is-hovering::-webkit-scrollbar-thumb,
.process-group__body-scroll.is-scrolling::-webkit-scrollbar-thumb,
.process-group__body-scroll::-webkit-scrollbar-thumb:hover {
  background-color: var(--gd-md-scrollbar-thumb);
}

/* 收起态分组标题：仅本地、已完成工具的文件名可点；hover 用主题色 + 下划线提示 */
.group-file-chip.is-openable {
  cursor: pointer;
}

.group-file-chip.is-openable:hover .group-file-chip__name {
  color: var(--gd-color-primary);
  text-decoration: underline;
  text-underline-offset: 2px;
}

/* 消息文本：字号/行高取自 markdown.css 的 --gd-md-* 体系（唯一旋钮 --gd-md-font-size），
   用户气泡与助手正文共用，避免同一份文字有两处尺寸真相。
   正文块与分组一起渲染，故这组排版随组件一起搬到这里。 */
.message-item__text {
  font-size: var(--gd-md-font-size);
  line-height: var(--gd-md-line-height);
  color: inherit;
  max-width: 100%;
  vertical-align: middle;
}

/* 助手正文的底部留白由父组件用 :deep 提供（.assistant-section 不在本组件作用域内）。 */
</style>
