import type { Message } from '../../../common/types/conversation.types';
import type { ThinkingCompatConfig } from './thinking-vocabulary';

/**
 * DeepSeek V4/V4.1 系模式表（大小写不敏感，不锚定前后缀；连字符精确匹配，
 * 下划线/空格变体不命中，与既有用例边界一致）。
 * 旧名（deepseek-v4 / -flash / -pro）与 2026-09 官方改名
 * （deepseek-v4-flash → deepseek-flash、deepseek-v4-pro → deepseek-pro）。
 *
 * 用途：`requiresReasoningContentOnAssistantMessages` 的默认值（DeepSeek 系
 * assistant 消息必须携带 reasoning_content 字段），对齐 DSH/pi-ai 对 deepseek
 * provider 的自动探测。
 */
export const FULL_REASONING_RELAY_PATTERNS: readonly RegExp[] = [
  /deepseek-v4/,
  /deepseek-flash/,
  /deepseek-pro/,
];

/** 模型名是否命中 DeepSeek V4 系（大小写不敏感，子串匹配）。 */
export function isFullReasoningRelayModel(modelName?: string): boolean {
  if (!modelName) return false;
  const lower = modelName.toLowerCase();
  return FULL_REASONING_RELAY_PATTERNS.some((p) => p.test(lower));
}

/**
 * assistant 消息是否必须携带 `reasoning_content` 字段（缺则补空串）。
 *
 * 显式 compat 优先；未声明回退 DeepSeek V4 系名字启发式（DSH 语义：这是
 * **字段占位**，不决定思考文本是否回放）。
 */
export function resolveBackfillReasoningContent(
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

/**
 * 产出该 assistant 消息的模型名。
 *
 * 实时路径由 BlockAssembler 写入 `source.model`；冷回放由 replayer 从
 * `metadata.modelName` 重建。导入/历史消息可能两者皆空，视为「来源未知」，
 * 按跨模型降级处理（保留文本、剥离签名）。
 */
export function producingModel(
  message: Pick<Message, 'source' | 'metadata'>,
): string {
  if (message.source?.kind === 'model' && message.source.model) {
    return message.source.model;
  }
  const meta = message.metadata as { modelName?: unknown } | undefined;
  return typeof meta?.modelName === 'string' ? meta.modelName : '';
}

/**
 * 该消息是否由当前请求模型产出（决定思考历史是保真回放还是降级回放）。
 * 只比较模型名：GuaDa 不持久化逐消息 provider/api，导入消息来源也可能缺失。
 */
export function isSameReasoningModel(
  message: Pick<Message, 'source' | 'metadata'>,
  currentModel: string | undefined,
): boolean {
  if (!currentModel) return false;
  const producer = producingModel(message);
  return producer !== '' && producer === currentModel;
}
