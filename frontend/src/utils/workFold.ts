/**
 * 工作段折叠（「已工作 N 秒」）。正常和异常收尾都保留末尾的正文或计划卡，
 * 将之前的工作收起。中途停在思考/工具上时，回合级终止提示也能作为落点。
 */
import type { DisplayGroup } from './messageUtils';
import { getToolRenderer } from './toolDisplay';

/** TurnItem 在折叠区外独立显示的提示。仅在没有末尾正文/计划卡时使用。 */
const FINISH_WITH_NOTICE: ReadonlySet<string> = new Set([
  'error', 'network_error', 'timeout', 'rate_limited',
  'user_cancel', 'interrupted', 'content_filtered',
]);

export type WorkFoldReason = 'foldable' | 'streaming' | 'no-anchor' | 'nothing-to-fold';

export interface WorkFoldPlan {
  enabled: boolean;
  reason: WorkFoldReason;
  /** 进折叠区的分组（前缀） */
  historyGroups: DisplayGroup[];
  /** 留在折叠区外的分组；只有回合级提示时可以为空。 */
  tailGroups: DisplayGroup[];
  /** 锚点分组在原列表的下标；无分组锚点（包括仅有回合级提示）时为 -1。 */
  anchorIndex: number;
  /** 模板还原全局分组下标的偏移；平铺时为 0，全部收起时为分组数。 */
  tailStartIndex: number;
}

const EMPTY_PLAN: WorkFoldPlan = {
  enabled: false,
  reason: 'nothing-to-fold',
  historyGroups: [],
  tailGroups: [],
  anchorIndex: -1,
  tailStartIndex: 0,
};

/** 分组是否为「计划卡」分组（组内任一工具用 plan 渲染器） */
export function isPlanGroup(group: DisplayGroup): boolean {
  return group.items.some(
    (item) =>
      item.type === 'tool' &&
      (item.toolCalls ?? []).some((tool) => getToolRenderer(tool)?.kind === 'plan'),
  );
}

/** 分组是否为「最终正文」锚点 */
export function isContentGroup(group: DisplayGroup): boolean {
  return group.type === 'content';
}

export function planWorkFold(input: {
  groups: readonly DisplayGroup[];
  isStreaming: boolean;
  finishReason?: string | null;
}): WorkFoldPlan {
  const { groups, isStreaming, finishReason } = input;
  if (groups.length === 0) return EMPTY_PLAN;

  const lastIndex = groups.length - 1;
  const last = groups[lastIndex]!;
  const hasAnswer = isContentGroup(last) || isPlanGroup(last);
  // 没有回答，也没有独立的终止提示：不能让整个回合只剩一行「已工作」。
  if (!hasAnswer && !FINISH_WITH_NOTICE.has(finishReason ?? '')) {
    return { ...EMPTY_PLAN, reason: 'no-anchor', tailGroups: [...groups] };
  }

  // 停在普通思考/工具组时，工作全部进折叠区。独立卡片和事件仍保留在外面。
  const foldAll = !hasAnswer && last.isCollapsible;
  const anchorIndex = foldAll ? -1 : lastIndex;
  const tailStartIndex = foldAll ? groups.length : lastIndex;

  // 恢复流式时即使还带着旧的结束原因也要平铺；只有锚点时不制造空入口。
  if (isStreaming || tailStartIndex === 0) {
    return {
      ...EMPTY_PLAN,
      reason: tailStartIndex === 0 ? 'nothing-to-fold' : 'streaming',
      tailGroups: [...groups],
      anchorIndex,
    };
  }

  return {
    enabled: true,
    reason: 'foldable',
    historyGroups: groups.slice(0, tailStartIndex),
    tailGroups: groups.slice(tailStartIndex),
    anchorIndex,
    tailStartIndex,
  };
}
