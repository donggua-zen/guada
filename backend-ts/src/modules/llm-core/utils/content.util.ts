/**
 * 内容检查工具 — adapter 序列化边界的 fail-loud 最终防线。
 *
 * 设计原则（docs/message-pipeline-normalization-plan.md §3.3）：
 * 「投影是优化（L1 管线），断言是正确性（adapter 出口）」。
 * L1 管线已在不支持对应媒体输入的模型/协议上把媒体块投影为占位文本；若此处仍发现
 * 该媒体，说明有调用方绕过了管线（插件 / 子代理 / bot-gateway 直调），
 * 必须显式报错，而不是把媒体发给必然拒绝它的 API。
 */

import type { Message } from '../../../common/types/conversation.types';
import {
  mediaKindOfAttachment,
  type MediaInputKind,
} from './model-capabilities.util';

export interface MediaCapabilityFlags {
  supportsImageInput?: boolean;
  supportsVideoInput?: boolean;
  supportsAudioInput?: boolean;
  supportsPdfInput?: boolean;
}

/** 消息数组中是否存在图片内容（image 块或工具结果内嵌图片） */
export function hasImageBlock(messages: Message[]): boolean {
  return messages.some((m) =>
    m.content.some(
      (b) =>
        b.type === 'image' ||
        (b.type === 'tool-result' && (b.images?.length ?? 0) > 0),
    ),
  );
}

/** 消息数组中是否存在指定媒体类型（file 块或工具结果内嵌文件） */
export function hasMediaKind(
  messages: Message[],
  kind: Exclude<MediaInputKind, 'image'>,
): boolean {
  return messages.some((m) =>
    m.content.some((b) => {
      if (b.type === 'file') {
        return mediaKindOfAttachment(b.attachment) === kind;
      }
      if (b.type === 'tool-result') {
        return [...(b.files ?? []), ...(b.prunedFiles ?? [])].some(
          (file) => mediaKindOfAttachment(file) === kind,
        );
      }
      return false;
    }),
  );
}

function capabilityOf(
  caps: MediaCapabilityFlags,
  kind: MediaInputKind,
): boolean | undefined {
  switch (kind) {
    case 'image':
      return caps.supportsImageInput;
    case 'video':
      return caps.supportsVideoInput;
    case 'audio':
      return caps.supportsAudioInput;
    case 'pdf':
      return caps.supportsPdfInput;
  }
}

function hasUnsupportedKind(
  messages: Message[],
  kind: MediaInputKind,
): boolean {
  return kind === 'image'
    ? hasImageBlock(messages)
    : hasMediaKind(messages, kind);
}

/**
 * fail-loud 断言：模型/协议明确不支持某类媒体输入时，历史中不得残留对应媒体块。
 * 每类能力只有显式 false 才检查；undefined（未知/未声明）跳过断言（向后兼容旧调用方）。
 * @throws Error 含 protocol + model 定位信息
 */
export function assertNoUnsupportedMediaContent(
  messages: Message[],
  caps: MediaCapabilityFlags | undefined,
  protocol: string,
  model: string,
): void {
  if (!caps) return;
  const kinds: MediaInputKind[] = ['image', 'video', 'audio', 'pdf'];
  for (const kind of kinds) {
    if (capabilityOf(caps, kind) !== false) continue;
    if (!hasUnsupportedKind(messages, kind)) continue;
    const label =
      kind === 'pdf' ? 'PDF' : kind.charAt(0).toUpperCase() + kind.slice(1);
    throw new Error(
      `UNSUPPORTED_CONTENT: model "${model}" (${protocol}) does not support ${kind} input, ` +
        `but message history still contains ${label} content. ` +
        `This means the L1 message-transform pipeline was bypassed — ` +
        `media must be projected to text placeholders before reaching the adapter.`,
    );
  }
}

/**
 * @deprecated 使用 assertNoUnsupportedMediaContent（带全部媒体能力）；保留旧签名兼容。
 */
export function assertNoImageContent(
  messages: Message[],
  supportsImageInput: boolean | undefined,
  protocol: string,
  model: string,
): void {
  assertNoUnsupportedMediaContent(
    messages,
    { supportsImageInput },
    protocol,
    model,
  );
}
