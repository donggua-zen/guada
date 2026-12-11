import type { Message } from '../../../common/types/conversation.types';
import type { ThinkingCompatConfig } from './thinking-vocabulary';

/**
 * DeepSeek V4/V4.1 系模式表（大小写不敏感，不锚定前后缀；连字符精确匹配，
 * 下划线/空格变体不命中，与既有用例边界一致）。
 * 旧名（deepseek-v4 / -flash / -pro）与 2026-09 官方改名
 * （deepseek-v4-flash → deepseek-flash、deepseek-v4-pro → deepseek-pro）。
 *
 * 用途：`requiresReasoningContentOnAssistantMessages` 的默认值（DeepSeek 系
 * assistant 消息必须携带 reasoning_content 字段），用于 deepseek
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
 * 显式 compat 优先；未声明回退 DeepSeek V4 系名字启发式（这只是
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
 * `metadata.modelName` 重建。导入/历史消息可能两者皆空，视为「来源未知」。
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
 * 消息产出的完整身份（provider + protocol + model）。
 *
 * 逐消息持久化：`metadata.providerId` / `metadata.providerProtocol` /
 * `metadata.modelName`；实时内存态可回退 `source.provider` / `source.model`。
 * 任一项缺失都视为「来源未知」，不能构成同模型回放。
 */
export interface ReasoningModelIdentity {
  providerId?: string;
  protocol?: string;
  modelName?: string;
}

function nonEmpty(value: unknown): string {
  return typeof value === 'string' && value ? value : '';
}

export function producingIdentity(
  message: Pick<Message, 'source' | 'metadata'>,
): ReasoningModelIdentity {
  const meta = (message.metadata ?? {}) as {
    providerId?: unknown;
    providerProtocol?: unknown;
    modelName?: unknown;
  };
  const sourceProvider =
    message.source?.kind === 'model' ? message.source.provider : '';
  const sourceModel =
    message.source?.kind === 'model' ? message.source.model : '';
  return {
    providerId: nonEmpty(meta.providerId) || nonEmpty(sourceProvider),
    protocol: nonEmpty(meta.providerProtocol),
    modelName: nonEmpty(meta.modelName) || nonEmpty(sourceModel),
  };
}

/**
 * 该消息是否由当前请求的同一模型产出（provider + protocol + model 全部一致）。
 *
 * 缺任一项（老消息 / 导入消息 / 当前供应商信息不全）→ false，按跨模型处理。
 * 调用方据此决定「原生回放」还是「从出站请求中省略思考」。
 */
export function isSameReasoningIdentity(
  message: Pick<Message, 'source' | 'metadata'>,
  current: ReasoningModelIdentity | undefined,
): boolean {
  if (
    !current?.providerId ||
    !current.protocol ||
    !current.modelName
  ) {
    return false;
  }
  const producer = producingIdentity(message);
  if (!producer.providerId || !producer.protocol || !producer.modelName) {
    return false;
  }
  return (
    producer.providerId === current.providerId &&
    producer.protocol === current.protocol &&
    producer.modelName === current.modelName
  );
}

/**
 * 该消息是否由当前请求模型产出（仅按模型名，兼容旧调用方）。
 *
 * 新代码应使用 {@link isSameReasoningIdentity}：只比模型名无法区分
 * 同名模型跨 provider / 跨协议。
 */
export function isSameReasoningModel(
  message: Pick<Message, 'source' | 'metadata'>,
  currentModel: string | undefined,
): boolean {
  if (!currentModel) return false;
  const producer = producingModel(message);
  return producer !== '' && producer === currentModel;
}
