import { type ToolCall, resolveToolName } from './toolDisplay';
import { SUB_AGENT_TOOLS } from './subAgentTools';
import type { ToolCallResponseEntry } from '@/types/message';
import type { SubAgentLink } from '@/types/session';

export type { SubAgentLink };

/**
 * 解析工具调用对应的子代理会话，供工具行 / 结果通知提供"打开面板"入口。
 *
 * 关联键优先级（覆盖的时间窗不同，不是互斥）：
 * 1. `indexed` —— 会话级索引 `SessionState.subAgentLinks[toolCallId]`：由流帧 `subagent_link`
 *    与持久事件 `sub_agent/link` **双写**。前者负责"创建瞬间即可点"，后者负责"切会话/刷新/
 *    整页重拉后重建"。它不挂在消息树上，因此块对象重建不会把它抹掉。
 * 2. `response.meta.link` —— 后端子代理工具回传、随 `tool/result` 落库：覆盖旧会话
 *    （没有 `sub_agent/link` 事件）与回合结束后的长尾。
 *
 * 返回 null = 该行没有唯一可跳转的目标：非子代理工具、以及结果尚未到达的调用中工具。
 */
export function resolveSubAgentLink(
  tool: ToolCall,
  response?: Partial<ToolCallResponseEntry>,
  indexed?: SubAgentLink | undefined,
): SubAgentLink | null {
  const toolName = resolveToolName(tool);
  if (!SUB_AGENT_TOOLS.has(toolName)) return null;

  if (typeof indexed?.subSessionId === 'string' && indexed.subSessionId) {
    return {
      subSessionId: indexed.subSessionId,
      ...(indexed.name ? { name: indexed.name } : {}),
    };
  }

  const link = response?.meta?.link;
  if (
    link?.type === 'sub_agent' &&
    typeof link.subSessionId === 'string' &&
    link.subSessionId
  ) {
    return {
      subSessionId: link.subSessionId,
      ...(typeof link.name === 'string' && link.name ? { name: link.name } : {}),
    };
  }

  return null;
}

/**
 * 按 toolCallId 取出工具结果（不用数组下标：并行调用的结果到达顺序不保证与调用顺序一致，
 * 下标会错位串结果）。id 缺失或结果未到达时回退下标，保证既有渲染路径行为不变。
 */
export function findToolResponse(
  tool: ToolCall,
  index: number,
  responses?: ReadonlyArray<Partial<ToolCallResponseEntry>>,
): Partial<ToolCallResponseEntry> | undefined {
  if (!responses || responses.length === 0) return undefined;
  if (tool.id) {
    const hit = responses.find((r) => r?.toolCallId === tool.id);
    if (hit) return hit;
  }
  return responses[index];
}
