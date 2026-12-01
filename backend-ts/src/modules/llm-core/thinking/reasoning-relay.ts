import type { ThinkingCompatConfig } from './thinking-vocabulary';

/**
 * 全量思考回传模型族模式表（大小写不敏感，不锚定前后缀；连字符精确匹配，
 * 下划线/空格变体不命中，与既有用例边界一致）。
 * 覆盖 DeepSeek V4/V4.1 系：旧名（deepseek-v4 / -flash / -pro）与 2026-09
 * 官方改名（deepseek-v4-flash → deepseek-flash、deepseek-v4-pro → deepseek-pro）。
 */
export const FULL_REASONING_RELAY_PATTERNS: readonly RegExp[] = [
  /deepseek-v4/,
  /deepseek-flash/,
  /deepseek-pro/,
];

/**
 * 全量思考回传模型族判定（思考模式下历史轮次也不剥离思考）。
 * 模型名命中任一模式即命中（不分前后缀，大小写不敏感）。
 */
export function isFullReasoningRelayModel(modelName?: string): boolean {
  if (!modelName) return false;
  const lower = modelName.toLowerCase();
  return FULL_REASONING_RELAY_PATTERNS.some((p) => p.test(lower));
}

/**
 * 是否要求历史 assistant 消息持续回传思考（协议无关判定）。
 *
 * 显式 compat `requiresReasoningContentOnAssistantMessages` 优先；未声明回退
 * DeepSeek V4/V4.1 系名字启发式。
 *
 * 消费方：
 * - 会话层 `reasoningPolicyStep`：决定历史轮次是否剥离思考块；
 * - Responses 适配器：决定是否把思考块序列化为 `input` 里的 reasoning item
 *   （chat 协议对应 `reasoning_content`，anthropic 对应带签名的 thinking 块）。
 */
export function resolveReasoningHistoryRelay(
  modelName: string | undefined,
  compat:
    | Pick<
        ThinkingCompatConfig,
        'requiresReasoningContentOnAssistantMessages'
      >
    | undefined,
): boolean {
  const declared = compat?.requiresReasoningContentOnAssistantMessages;
  if (declared !== undefined) return declared;
  return isFullReasoningRelayModel(modelName);
}
