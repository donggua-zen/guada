/**
 * 工作段折叠判定（「已工作 N 秒」）。
 *
 * 一轮助手回复里，模型可能先出一段正文、再调工具、再出正文……最终只有最后一段
 * 是「回答」。把最终回答之前的所有分组（思考、工具、中间正文）整体收进一个折叠区，
 * 只留最终回答在外面：完成态一眼看到结论，想复盘再展开。
 *
 * 折叠锚点只有两类，其余一律不折叠：
 * - **正文锚点**：最后一个分组是 content（最终回答）；
 * - **计划锚点**：最后一个分组里有计划卡（submit_plan / ExitPlanMode）。
 *   计划正文是要用户审阅的产物，不能被折进「已工作」——折进去等于默认不可见。
 *   注意只有「最后一个是计划」才豁免：审批通过后模型会继续输出最终正文，
 *   那时计划就不是最后一个了，正常跟着前面的工作一起折叠。
 *
 * 不折叠的情形（宁可平铺，也不藏内容）：
 * - 以工具调用收尾（没有正文/计划锚点）：折叠后整轮只剩一行「已工作」，什么都看不到；
 * - 流式中：内容正在长，收起会让人看不到进度；
 * - 异常终态：中断/失败时保留的部分输出正是用户要看的上下文。
 */

import type { DisplayGroup } from './messageUtils';
import { getToolRenderer } from './toolDisplay';

/**
 * 允许折叠的结束原因（正常完成）。
 *
 * 缺失时按正常处理：`turn/finish` 由后端每次收口必写，缺失只出现在极旧的历史数据；
 * 对这类数据按正常折叠，与「只有异常才豁免」的语义一致。
 */
const FOLDABLE_FINISH_REASONS: ReadonlySet<string> = new Set([
  // 上游正常收尾
  'stop',
  'tool_calls',
  'tool-calls',
  // 计划被用户驳回：这是完整的业务结论，不是半截输出
  'plan_rejected',
]);

/** 折叠判定的结论原因，便于单测与排障 */
export type WorkFoldReason =
  /** 可折叠：存在锚点，且锚点之前有工作 */
  | 'foldable'
  /** 流式中：不折叠 */
  | 'streaming'
  /** 异常终态：不折叠 */
  | 'abnormal'
  /** 最后一个分组既不是正文也不是计划：不折叠 */
  | 'no-anchor'
  /** 锚点就是第一个分组，没有可折叠的工作 */
  | 'nothing-to-fold';

export interface WorkFoldPlan {
  /** 是否启用折叠 */
  enabled: boolean;
  reason: WorkFoldReason;
  /** 进折叠区的分组（前缀） */
  historyGroups: DisplayGroup[];
  /** 留在折叠区外的分组（锚点及其后） */
  tailGroups: DisplayGroup[];
  /** 锚点在 flow（displayGroups）里的下标；未启用折叠时为 -1 */
  anchorIndex: number;
  /**
   * 同 anchorIndex，供模板在「折叠区外」那段循环里还原全局下标
   * （isActive 判定要用全局位置，不能用段内位置）。未启用折叠时为 0。
   */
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

/**
 * 该结束原因是否允许折叠。
 *
 * `undefined` / 空串按「正常」处理（旧数据）；任何未列入白名单的原因都视为异常，
 * 宁可平铺展示，也不把中断上下文藏起来。
 */
export function isFoldableFinishReason(finishReason: string | null | undefined): boolean {
  if (finishReason === null || finishReason === undefined) return true;
  const reason = finishReason.trim();
  if (!reason) return true;
  return FOLDABLE_FINISH_REASONS.has(reason);
}

/**
 * 计算一轮回复的折叠方案。
 *
 * 判定顺序有意如此：先找锚点（决定「有没有可折叠的形态」），再排除运行/异常
 * （决定「该不该折」）。这样即使异常轮次不折叠，reason 也仍能区分原因。
 */
export function planWorkFold(input: {
  groups: readonly DisplayGroup[];
  isStreaming: boolean;
  finishReason?: string | null;
}): WorkFoldPlan {
  const groups = input.groups;
  if (groups.length === 0) return EMPTY_PLAN;

  const lastIndex = groups.length - 1;
  const last = groups[lastIndex]!;

  // 双锚点两种形态：最终正文，或计划卡。
  if (!isContentGroup(last) && !isPlanGroup(last)) {
    return { ...EMPTY_PLAN, reason: 'no-anchor', tailGroups: [...groups] };
  }

  // 锚点之前没有工作 → 没有可折叠的东西，保持平铺（不制造一行空的「已工作」）。
  if (lastIndex === 0) {
    return { ...EMPTY_PLAN, reason: 'nothing-to-fold', anchorIndex: 0, tailGroups: [...groups] };
  }

  const historyGroups = groups.slice(0, lastIndex);
  const tailGroups = groups.slice(lastIndex);

  // 不折叠时「折叠区外」必须等于全部分组——模板只有一段循环，disabled 下不渲染折叠区，
  // 若这里只给锚点，前缀分组会整段消失。anchorIndex 保留真实位置供排障。
  const flat = (reason: WorkFoldReason): WorkFoldPlan => ({
    enabled: false,
    reason,
    historyGroups: [],
    tailGroups: [...groups],
    anchorIndex: lastIndex,
    tailStartIndex: 0,
  });

  if (input.isStreaming) return flat('streaming');
  if (!isFoldableFinishReason(input.finishReason)) return flat('abnormal');

  return {
    enabled: true,
    reason: 'foldable',
    historyGroups,
    tailGroups,
    anchorIndex: lastIndex,
    tailStartIndex: lastIndex,
  };
}