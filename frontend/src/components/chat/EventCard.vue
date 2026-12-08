<template>
  <div class="event-card w-full py-1.5">
    <!-- 命令执行事件 -->
    <div v-if="eventType === 'command'" class="event-card__command">
      <div class="flex items-center gap-1.5">
        <EventCommandIcon class="shrink-0 w-3.5 h-3.5 text-(--gd-color-text-subtlest)" />
        <span class="font-mono text-xs text-gray-500 dark:text-gray-400">
          /{{ commandName }}
        </span>
        <span v-if="outcome"
          class="rounded px-1.5 py-0.5 text-[10px] leading-none"
          :class="outcomeClass">
          {{ outcomeLabel }}
        </span>
      </div>
      <div v-if="outcome?.text" class="event-card__result">
        {{ outcome.text }}
      </div>
    </div>

    <!-- 压缩摘要事件 -->
    <div v-else-if="eventType === 'compaction'" class="event-card__compaction">
      <!-- 压缩中占位：同款 chip + loading（压缩完成后由 compaction_summary 原位替换为结果卡）。
           图标 14px（偶数）：奇数尺寸在 20px 行盒内的居中余量是半像素，
           会随容器（回合折叠、滚动）在两种奇偶相位间跳一个设备像素。 -->
      <span v-if="compressing" class="event-card__chip event-card__chip--static">
        <EventCompactionIcon class="shrink-0 w-3.5 h-3.5 animate-pulse" />
        <span>{{ t('chat.turn.contextCompacting') }}</span>
      </span>
      <!-- 压缩结果卡（纯裁剪/空跑：没有 compaction_summary，靠它说明本次做了什么） -->
      <span v-else-if="compressResult" class="event-card__chip event-card__chip--static">
        <EventCompactionIcon class="shrink-0 w-3.5 h-3.5" />
        <span>{{ compressResultLabel }}</span>
      </span>
      <template v-else>
        <!-- 压缩卡暂不提供展开：摘要内容不外露，图标与文案固定为「已完成」形态 -->
        <span class="event-card__chip event-card__chip--static">
          <EventCompactionIcon class="shrink-0 w-3.5 h-3.5" />
          <span>{{ compactLabel }}</span>
        </span>
      </template>
      <!-- 降级说明（摘要卡/结果卡共用；成功摘要后仍保留，刷新由 compaction_summary.degraded 重建） -->
      <div v-if="degradedLabel" class="event-card__result event-card__notice-detail">
        {{ degradedLabel }}
      </div>
    </div>

    <!-- 压缩失败：持久化事件卡（默认展开原始错误，便于定位限流/网络等原因） -->
    <div v-else-if="eventType === 'compaction-error'" class="event-card__compaction">
      <span class="event-card__chip event-card__chip--static event-card__chip--danger">
        <EventErrorIcon class="shrink-0 w-3.5 h-3.5" />
        <span>{{ compressionFailedTitle }}</span>
      </span>
      <div class="event-card__result event-card__error-detail">
        <div>{{ t('chat.turn.compressionFailedHint') }}</div>
        <div v-if="compactionError?.error" class="mt-1 font-mono whitespace-pre-wrap break-words">
          {{ compactionError.error }}
        </div>
      </div>
    </div>

    <!-- 后台作业完成通知（job-notice）：数据仍是 role='user' 消息（source.kind 命中即此分支），
         仅渲染形态对齐其它事件卡；将来注入事件有更好的形态时，本分支独立增删。 -->
    <div v-else-if="eventType === 'job-notice'" class="event-card__compaction">
      <!-- 整枚 chip 可点击展开；代表「发生了什么」的类型图标固定在左，可展开语义交给 hover
           （不再把展开箭头混在左侧——那个位置是类型图标的位置）。
           子代理结果另有一个独立的跳转按钮（不嵌进 button，避免按钮套按钮）。 -->
      <span class="event-card__chip-row">
        <button type="button" class="event-card__chip" :aria-expanded="expanded" @click="expanded = !expanded">
          <EventSubAgentIcon v-if="isSubagentNotice" class="shrink-0 w-3.5 h-3.5" />
          <EventJobIcon v-else class="shrink-0 w-3.5 h-3.5" />
          <span>{{ noticeLabel }}</span>
        </button>
        <button v-if="isSubagentNotice && subSessionId && openSubAgentSession" type="button"
          class="event-card__subagent-btn" v-tooltip="t('chat.toolCalls.openSubAgentPanel')"
          @click="openSubAgentSession(subSessionId)">
          <PanelRightExpand20Filled class="w-3.5 h-3.5" />
        </button>
        <button v-else-if="isSessionNotice && sessionTargetId" type="button"
          class="event-card__subagent-btn" v-tooltip="t('chat.turn.viewDelegatedSessionResult')"
          @click="openDelegatedSession">
          <PanelRightExpand20Filled class="w-3.5 h-3.5" />
        </button>
      </span>
      <div v-if="expanded && noticeText" class="event-card__summary">{{ noticeText }}</div>
    </div>

    <!-- 上下文窗口变化提示（模型切换 / 会话 token 上限调整） -->
    <div v-else-if="eventType === 'context-notice'" class="event-card__compaction">
      <span class="event-card__chip event-card__chip--static event-card__chip--warn">
        <EventContextIcon class="shrink-0 w-3.5 h-3.5" />
        <span>{{ t('chat.turn.contextWindowNoticeTitle') }}</span>
      </span>
      <div class="event-card__result event-card__notice-detail">
        {{ contextNoticeLabel }}
      </div>
    </div>

    <!-- 个人助理「新对话」边界：模型上下文从这里重新开始，历史仍保留在时间线上 -->
    <div v-else-if="eventType === 'assistant-segment'" class="py-4">
      <div class="flex items-center gap-3">
        <span class="h-px flex-1 bg-(--gd-color-border)" />
        <span class="shrink-0 text-xs font-medium text-(--gd-color-text-subtlest)">
          {{ t('assistant.divider') }}
        </span>
        <span class="h-px flex-1 bg-(--gd-color-border)" />
      </div>
      <div class="mt-1.5 text-center text-[11px] text-gray-400 dark:text-gray-500">
        {{ t('assistant.dividerHint') }}
      </div>
    </div>

    <!-- 工具截图裁剪完成（维护操作；原文件与路径保留） -->
    <div v-else-if="eventType === 'tool-image-prune'" class="event-card__compaction">
      <span class="event-card__chip event-card__chip--static">
        <EventPruneIcon class="shrink-0 w-3.5 h-3.5" />
        <span>{{ toolImagePruneLabel }}</span>
      </span>
      <div class="event-card__result">
        {{ toolImagePruneDetail }}
      </div>
    </div>

    <!-- 其他事件类消息：通用兜底（workflow 进度不落 JSONL，改由 workflow_run 工具行原地渲染，
         历史事件不再渲染卡片） -->
    <div v-else class="text-xs text-gray-400 dark:text-gray-500">
      {{ commandName || '事件' }}
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, inject } from "vue";
import { useI18n } from "vue-i18n";
import { useRouter } from "vue-router";
import {
  PanelRightExpand20Filled,
} from "@vicons/fluent";
import {
  EventCommandIcon,
  EventCompactionIcon,
  EventContextIcon,
  EventJobIcon,
  EventSubAgentIcon,
  EventErrorIcon,
  EventPruneIcon,
} from "@/components/icons/toolIcons";
import { stripSystemReminder } from "@/utils/messageUtils";
import { resolveNoticeEventType } from "@/utils/jobNotice";
import { formatBytes } from "@/utils/formatBytes";
import type { Turn, MessageBundle } from "@/types/message";

const props = defineProps<{
  /** 事件源：kind='event' 外壳 turn，或 turn 内 role='event' 消息（两者均从 .metadata 读取事件字段） */
  event?: Turn | MessageBundle | null;
}>();

const { t } = useI18n();
const router = useRouter();
const expanded = ref(false);

/** 子代理面板跳转：宿主提供（ChatPage）；Bot 会话面板等无 provide 时按钮不渲染 */
const openSubAgentSession = inject<((subSessionId: string) => void) | null>(
  'workspace:openSubAgentSession',
  null,
);

const sourceKind = computed(() => {
  const source = (props.event as MessageBundle | null | undefined)?.source;
  return source && typeof source.kind === "string" ? source.kind : "";
});

/**
 * 事件类型：metadata.eventType 优先（event 外壳/束）；
 * 通知类消息数据保持 role='user' 不动，以 source.kind 作为渲染分流的兜底判定。
 * 判定统一走 utils/jobNotice（与后端 buildSource 的词表一一对应，有单测兜住）。
 */
const eventType = computed(() =>
  resolveNoticeEventType({
    declared: props.event?.metadata?.eventType,
    sourceKind: sourceKind.value,
  }),
);

const isSubagentNotice = computed(() => sourceKind.value === "sub_agent");
const isSessionNotice = computed(() => sourceKind.value === "session_work");
const subSessionId = computed(() => {
  if (!isSubagentNotice.value) return "";
  const source = (props.event as MessageBundle | null | undefined)?.source as
    | { subSessionId?: unknown }
    | undefined;
  return typeof source?.subSessionId === "string" ? source.subSessionId : "";
});
const sessionTargetId = computed(() => {
  if (!isSessionNotice.value) return "";
  const source = (props.event as MessageBundle | null | undefined)?.source as
    | { targetSessionId?: unknown }
    | undefined;
  return typeof source?.targetSessionId === "string" ? source.targetSessionId : "";
});

const noticeLabel = computed(() => {
  if (isSubagentNotice.value) return t("chat.turn.viewSubagentResult");
  if (isSessionNotice.value) return t("chat.turn.viewDelegatedSessionResult");
  return t("chat.turn.viewProcessOutput");
});

function openDelegatedSession(): void {
  if (sessionTargetId.value) {
    void router.push(`/chat/${encodeURIComponent(sessionTargetId.value)}`);
  }
}

const noticeText = computed(() => {
  if (!expanded.value) return "";
  const blocks = (props.event as MessageBundle | null | undefined)?.blocks;
  const text = (blocks ?? [])
    .map((b) => (typeof b?.content === "string" ? b.content : ""))
    .join("\n");
  return stripSystemReminder(text);
});

const compressing = computed(() => !!props.event?.metadata?.compressing);
const compressResult = computed(() => props.event?.metadata?.compressResult ?? null);
const compactionError = computed(
  () => props.event?.metadata?.compactionError ?? null,
);
const commandName = computed(() => props.event?.metadata?.commandName ?? "");
const outcome = computed(() => props.event?.metadata?.commandOutcome ?? null);
const compactInfo = computed(() => props.event?.metadata?.compactInfo ?? null);
const toolImagePrune = computed(
  () => props.event?.metadata?.toolImagePrune ?? null,
);
const toolImagePruneLabel = computed(() => {
  const info = toolImagePrune.value;
  if (!info) return "";
  return t("chat.turn.toolImagePruned", {
    count: info.imageCount ?? 0,
    size: formatBytes(info.prunedBytes ?? 0),
  });
});
const toolImagePruneDetail = computed(() => {
  const info = toolImagePrune.value;
  if (!info) return "";
  return t("chat.turn.toolImagePrunedDetail", {
    turns: info.keepTurns ?? 0,
  });
});
const shadowedCount = computed(
  () =>
    compactInfo.value?.shadowedCount ??
    compactInfo.value?.shadowedMessageIds?.length ??
    0,
);
/** 压缩失败原因 → i18n key（未知分类降级为通用标题） */
const COMPRESSION_ERROR_KEYS: Record<string, string> = {
  rate_limited: "chat.turn.compressionFailedReason.rateLimited",
  network_error: "chat.turn.compressionFailedReason.networkError",
  timeout: "chat.turn.compressionFailedReason.timeout",
  request_error: "chat.turn.compressionFailedReason.requestError",
  unknown: "chat.turn.compressionFailedReason.unknown",
};

const compressionFailedTitle = computed(() => {
  const kind = compactionError.value?.errorKind;
  const key = typeof kind === "string" ? COMPRESSION_ERROR_KEYS[kind] : undefined;
  return t(key ?? "chat.turn.compressionFailedReason.unknown");
});

const contextNotice = computed(
  () => props.event?.metadata?.contextNotice ?? null,
);

/** token 数展示（千分位；缺省用 -，避免 NaN） */
const formatTokenCount = (value: number | undefined): string =>
  typeof value === "number" ? value.toLocaleString("en-US") : "-";

/** 上下文窗口提示文案：模型/窗口变化 + 当前占用 + 将自动压缩与否 */
const contextNoticeLabel = computed(() => {
  const notice = contextNotice.value;
  if (!notice) return "";
  const parts: string[] = [];
  if (typeof notice.previousEffectiveContextWindow === "number") {
    parts.push(
      t("chat.turn.contextWindowChanged", {
        model: notice.modelName ?? "",
        previous: formatTokenCount(notice.previousEffectiveContextWindow),
        current: formatTokenCount(notice.effectiveContextWindow),
      }),
    );
  } else {
    parts.push(
      t("chat.turn.contextWindowCurrent", {
        model: notice.modelName ?? "",
        current: formatTokenCount(notice.effectiveContextWindow),
      }),
    );
  }
  if (typeof notice.totalContextWindow === "number") {
    parts.push(
      t("chat.turn.contextWindowDetail", {
        total: formatTokenCount(notice.totalContextWindow),
        reserve: formatTokenCount(notice.outputReserveTokens ?? 0),
      }),
    );
  }
  parts.push(
    t(
      notice.overWindow
        ? "chat.turn.contextWindowOver"
        : "chat.turn.contextWindowNearLimit",
      {
        used: formatTokenCount(notice.usedTokens),
        ratio: Math.round((notice.triggerRatio ?? 0) * 100),
      },
    ),
  );
  parts.push(
    t(
      notice.willAutoCompact
        ? "chat.turn.contextWindowWillCompact"
        : "chat.turn.contextWindowAutoCompactOff",
    ),
  );
  return parts.join("");
});

/** 摘要输入降级说明（剥离/丢弃统计；成功摘要与结果卡共用） */
const degradedLabel = computed(() => {
  const degraded =
    compactInfo.value?.degraded ?? compressResult.value?.degraded ?? null;
  if (!degraded) return "";
  const parts: string[] = [];
  const stripped =
    (degraded.strippedToolResults ?? 0) +
    (degraded.strippedReasoning ?? 0) +
    (degraded.strippedImages ?? 0) +
    (degraded.strippedFiles ?? 0);
  if (stripped > 0) {
    parts.push(t("chat.turn.contextDegradedStripped", { count: stripped }));
  }
  if ((degraded.truncatedRounds ?? 0) > 0) {
    parts.push(
      t("chat.turn.contextDegradedTruncated", {
        rounds: degraded.truncatedRounds,
        tokens: formatTokenCount(degraded.droppedTokens),
      }),
    );
  }
  return parts.join("");
});

const compactLabel = computed(() =>
  shadowedCount.value > 0
    ? t("chat.turn.contextCompactedCount", { count: shadowedCount.value })
    : t("chat.turn.contextCompacted"),
);

/** 未压缩原因 → i18n key（未知原因回退 unknown，不把 key 直接暴露给用户） */
const SKIP_REASON_KEYS: Record<string, string> = {
  "below-threshold": "chat.turn.compressSkip.belowThreshold",
  "prune-sufficient": "chat.turn.compressSkip.pruneSufficient",
  "no-summary-provider": "chat.turn.compressSkip.noSummaryProvider",
  "retain-budget-exceeds-history": "chat.turn.compressSkip.retainBudget",
  "tier-disabled": "chat.turn.compressSkip.tierDisabled",
};

/** 压缩结果卡文案：裁剪/剥离条数 + 是否压缩（未压缩时给出原因；微压缩不显示"未压缩"） */
const compressResultLabel = computed(() => {
  const r = compressResult.value;
  if (!r) return "";
  const parts: string[] = [];
  if (r.pruneEvents > 0) {
    parts.push(t("chat.turn.contextPruned", { count: r.pruneEvents }));
  }
  if (r.thinkingStrippedCount > 0) {
    parts.push(t("chat.turn.contextThinkingStripped", { count: r.thinkingStrippedCount }));
  }
  if (r.compacted) {
    parts.push(t("chat.turn.contextCompacted"));
  } else if (r.tier !== "micro") {
    // 二级（LLM）压缩未发生：给出跳过原因；微压缩（tier=micro）不做二级，不显示"未压缩"
    const reason = t(
      SKIP_REASON_KEYS[r.skipReason] ?? "chat.turn.compressSkip.unknown",
    );
    parts.push(`${t("chat.turn.contextNotCompacted")}（${reason}）`);
  }
  return parts.join(" · ") || t("chat.turn.contextCompacted");
});

const outcomeLabel = computed(() => {
  if (!outcome.value) return "";
  const map: Record<string, string> = {
    success: "完成",
    error: "失败",
    rejected: "已拒绝",
  };
  return map[outcome.value.kind] ?? outcome.value.kind;
});

const outcomeClass = computed(() => {
  if (!outcome.value) return "";
  const map: Record<string, string> = {
    success: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
    error: "bg-red-500/10 text-red-500 dark:text-red-400",
    rejected: "bg-gray-500/10 text-gray-500 dark:text-gray-400",
  };
  return map[outcome.value.kind] ?? "bg-gray-500/10 text-gray-500";
});
</script>

<style scoped>
@reference "tailwindcss";

.event-card__result,
.event-card__summary {
  @apply mt-1.5 rounded-md bg-gray-50 dark:bg-gray-800/40 px-3 py-2 text-xs text-gray-500 dark:text-gray-400
    whitespace-pre-wrap break-words border border-gray-200/60 dark:border-gray-700/60;
}

/* 窗口变化/降级提示：暖色底突出"需要用户知道"的非致命状态 */
.event-card__notice-detail {
  @apply bg-amber-50 dark:bg-amber-900/20 text-amber-700 dark:text-amber-300
    border-amber-200/70 dark:border-amber-700/50;
}

/* 压缩失败：红色底突出未生效，原始错误全文常驻 */
.event-card__error-detail {
  @apply bg-red-50 dark:bg-red-900/20 text-red-700 dark:text-red-300
    border-red-200/70 dark:border-red-700/50;
}

/* ── 事件 chip ──────────────────────────────────────────────────────
   轮次内的事件只是流程的一小步，不该用通栏分隔线的重量（那是章节分隔的语法）。
   改为贴合内容宽度的淡底小块：无边框、12px、圆角 6px，靠底色勾边界。
   窄于内容区、左对齐——不再横着切一刀，因此不会比相邻的工具行更抢眼。 */
.event-card__chip {
  @apply inline-flex max-w-full items-center gap-1.5 rounded-md px-2 py-1 text-xs leading-4
    bg-(--gd-color-surface-subtle) text-(--gd-color-text-subtle)
    transition-colors select-none;
}
/* 可点击的 chip（作业通知）：hover 提亮一档，暗示可展开。
   注意不能写 `font: inherit`——font 简写会一并重置 font-size，
   把上面的 text-xs 覆盖回浏览器默认的 16px（曾经就踩过这个坑）。 */
button.event-card__chip {
  @apply cursor-pointer border-0;
  font-family: inherit;
}
button.event-card__chip:hover {
  background: var(--gd-color-surface-subtle-hover);
}
/* 静态 chip（压缩结果、维护事件）：不可点击 */
.event-card__chip--static {
  @apply cursor-default;
}

/* 需要用户留意但非致命的提示：暖色底。宽度同样贴合内容，不铺满 */
.event-card__chip--warn {
  @apply bg-amber-50 text-amber-700 dark:bg-amber-900/20 dark:text-amber-300;
}
/* 失败：红色底（此时才值得抢一点注意力） */
.event-card__chip--danger {
  @apply bg-red-50 text-red-600 dark:bg-red-900/20 dark:text-red-400;
}

/* chip 行：主 chip 与右侧独立跳转按钮并排（按钮不能嵌在 button 里） */
.event-card__chip-row {
  @apply inline-flex max-w-full items-center gap-1;
}

.event-card__subagent-btn {
  @apply flex shrink-0 cursor-pointer items-center rounded-md p-1 text-(--gd-color-text-subtlest)
    transition-colors;
  border: 0;
  background: transparent;
  font-family: inherit;
}
.event-card__subagent-btn:hover {
  background: var(--gd-color-surface-subtle);
  color: var(--gd-color-text-subtle);
}
</style>

