/**
 * 工具调用分组的展开状态解析。
 *
 * 显式覆盖（用户点击写入的 group.id -> 是否展开）优先；
 * 无覆盖时按运行态派生：进行中的最后一组展开，其余收起。
 */
import { findToolResponse } from '@/utils/subAgentLink';
import type { ToolCall } from '@/utils/toolDisplay';
import type { ToolCallResponseEntry } from '@/types/message';
import type { DisplayItem } from '@/utils/messageUtils';

/**
 * 展开覆盖的只读视图。
 *
 * 不要求调用方提供真正的 Map：状态表（disclosureState）是模块级单例、按复合键索引，
 * 只需要 `get` 一个能力。Map 天然满足该接口，测试与既有调用无需改动。
 */
export interface GroupExpandOverrides {
  get(key: string): boolean | undefined
}

export function resolveGroupExpanded(
  overrides: GroupExpandOverrides,
  groupId: string,
  isActive: boolean,
): boolean {
  return overrides.get(groupId) ?? isActive;
}

/** 用户点击后的覆盖值（取反当前有效状态）。 */
export function nextGroupExpandOverride(
  overrides: GroupExpandOverrides,
  groupId: string,
  isActive: boolean,
): boolean {
  return !resolveGroupExpanded(overrides, groupId, isActive);
}

/**
 * 流式期间「正在进行」的分组下标；-1 = 没有活动组（所有组都该收起）。
 *
 * 规则一句话：**只有流末尾那一组本身是可折叠过程组时，它才是进行中的**。
 *
 * 为什么不是「从尾部向前找第一个可折叠组」：那样会让卡片出现后前一组仍然保持展开。
 * - 独立工具卡（待办 / 计划 / 询问 / 子代理 / 工作流）：模型确实调了工具，卡片出现
 *   就说明前面那组已经跑完。旧实现跳过它，导致 `[过程][待办卡]` 里过程组明明已收尾
 *   却一直摊着（bug 现象：上一步的「已执行 1 个步骤」不闭合）。
 * - 事件卡（压缩摘要 / 上下文提示 / 后台作业完成通知）：不是 AI 调用的产物，只是
 *   时间线上的一次记录。按同一规则一律终结前一组——语义统一、好解释；
 *   代价是"通知卡插入时正在跑的组会先收起"，后续看实际效果再定是否特殊处理。
 */
export function resolveActiveGroupIndex(
  groups: readonly { isCollapsible: boolean }[],
): number {
  const last = groups.length - 1;
  if (last < 0) return -1;
  return groups[last]!.isCollapsible ? last : -1;
}

export function isToolCallExecuting(
  tool: ToolCall,
  index: number,
  responses?: ReadonlyArray<Partial<ToolCallResponseEntry>>,
  isStreaming?: boolean,
): boolean {
  if (tool.outcome) return false;
  if (isStreaming !== true) return false;
  return !findToolResponse(tool, index, responses);
}

/** 分组内仍在执行的 DisplayItem（工具调用执行中，或对应块还在思考）。 */
export function findExecutingItems(
  items: ReadonlyArray<DisplayItem>,
  isStreaming?: boolean,
): DisplayItem[] {
  return items.filter((item) => {
    if (item.type === 'think') return !!item.source.state?.isThinking;
    if (item.type === 'tool') {
      const calls = item.toolCalls ?? [];
      return calls.some((tool, i) =>
        isToolCallExecuting(tool, i, item.toolResponses, isStreaming),
      );
    }
    return false;
  });
}

/** 分组是否忙碌（存在未完成步骤）。标题「正在…」/微光动画按此判定，而非组位置。 */
export function hasUnfinishedSteps(
  items: ReadonlyArray<DisplayItem>,
  isStreaming?: boolean,
): boolean {
  return findExecutingItems(items, isStreaming).length > 0;
}

/**
 * 分组内容行数估算（不读 DOM）——用于判断"这个分组值不值得播展开动画"。
 *
 * 不能读 DOM：折叠态用 `content-visibility: hidden` 让子树退出布局，scrollHeight 恒为 0。
 * 折算口径：思考正文 60 字符/行；每个工具调用按 2 行（行头 + 参数摘要）；
 * 作业通知行固定 1 行。
 */
export function estimateGroupLines(items: ReadonlyArray<DisplayItem>): number {
  let lines = 0;
  for (const item of items) {
    if (item.type === 'think') {
      lines += Math.ceil((item.reasoningContent?.length ?? 0) / 60);
    } else if (item.type === 'tool') {
      lines += 2 + (item.toolCalls?.length ?? 0) * 2;
    } else if (item.type === 'notice') {
      lines += 1;
    }
  }
  return lines;
}

/**
 * 折叠组的 body 子树是否应该挂载。
 *
 * 为什么不是只靠 CSS：旧实现用 `content-visibility: hidden` 让折叠组退出布局/绘制，
 * 省的是布局与绘制，组件实例、响应式订阅与 DOM 都还在（实测一个会话 62 个折叠组、
 * 内部 2378 个节点）。长会话里这些节点会让「一次全量布局」（窗口最大化/还原）变贵，
 * 因此收起态改为不挂载。
 *
 * 三个例外必须保留挂载：
 * - 不可折叠组（独立渲染工具卡，如计划卡）：正文就是内容本身；
 * - 展开态：显然；
 * - 收起动画进行中：此刻摘掉子树，收起动画会当场塌掉（0fr 没有可裁剪的内容）。
 */
export function shouldMountGroupBody(input: {
  isCollapsible: boolean
  isExpanded: boolean
  isAnimating: boolean
}): boolean {
  if (!input.isCollapsible) return true
  return input.isExpanded || input.isAnimating
}

/**
 * 分组标题的语义阶段（收起/展开共用）：
 * - thinking：组内没有工具（纯思考），或工具已全部完成、当前又在流式思考；
 * - executing-tools：有工具调用正在执行；
 * - completed-tools：非忙碌且组内有工具——标题走聚合完成文案，不看思考项。
 */
export type GroupTitlePhase = 'thinking' | 'executing-tools' | 'completed-tools';

export function resolveGroupTitlePhase(
  items: ReadonlyArray<DisplayItem>,
  isStreaming?: boolean,
): GroupTitlePhase {
  const hasTools = items.some(
    (item) => item.type === 'tool' && (item.toolCalls?.length ?? 0) > 0,
  );
  if (!hasTools) return 'thinking';
  const executing = findExecutingItems(items, isStreaming);
  if (executing.some((item) => item.type === 'tool')) return 'executing-tools';
  // 工具全部完成；若思考块仍在流式，标题跟随思考态
  if (executing.length > 0) return 'thinking';
  return 'completed-tools';
}

