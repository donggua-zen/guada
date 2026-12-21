/**
 * 工具结果媒体的 wire 视图派生（provider 无关）
 *
 * 存储层把媒体引用挂在 `tool-result.images`（图片）与 `tool-result.files`
 * （video/audio/pdf）上，归属可追溯；
 * 本模块在请求组装边界把它们展开为一条隐藏 user 消息——多模态协议普遍不允许
 * tool 结果消息承载媒体（OpenAI tool / Gemini functionResponse 均为纯文本），
 * 媒体只能以 user 消息的媒体 part 送给模型。
 *
 * 为什么不在 L1 管线（message-transform.pipeline）做：
 * 管线输出必须与 store 折叠列表 1:1，压缩记账（shadowedCount + splice）依赖该性质；
 * 在管线里增删消息会让压缩切点错位（见 tool-pairing.guard.ts 顶部说明）。
 * 本模块与 ensureToolPairing 同层：只改本次 wire 视图，不写回存储。
 *
 * 顺序契约：连续的工具结果保持连续（OpenAI/Anthropic 要求 assistant 声明的
 * 每条 tool_call 紧随其 tool 结果），派生消息统一插在整组工具结果之后。
 */
import type {
  ContentBlock,
  FileRef,
  Message,
  ToolResultBlock,
} from '../../common/types/conversation.types';
import { resolveModelVisiblePath } from './utils/attachment.util';
import {
  mediaKindLabel,
  mediaKindOfAttachment,
  type MediaInputKind,
} from './utils/model-capabilities.util';

export interface ToolMediaExpansionContext {
  /** 模型是否支持图片输入；false 时不做图片展开（由 L1 管线投影为文本） */
  supportsImageInput: boolean;
  /** 模型/协议是否支持视频输入（仅 true 时展开 tool-result.files 中的视频） */
  supportsVideoInput?: boolean;
  /** 模型/协议是否支持音频输入（仅 true 时展开 tool-result.files 中的音频） */
  supportsAudioInput?: boolean;
  /** 模型/协议是否支持 PDF 输入（仅 true 时展开 tool-result.files 中的 PDF） */
  supportsPdfInput?: boolean;
  /** 会话工作目录绝对路径（媒体只读路径注解用） */
  workspaceDir?: string | null;
}

/** @deprecated 使用 ToolMediaExpansionContext；保留导出兼容既有调用 */
export type ToolImageExpansionContext = ToolMediaExpansionContext;

interface ExpanedFile {
  kind: 'video' | 'audio' | 'pdf';
  attachment: FileRef;
}

interface MediaGroup {
  toolCallId: string;
  name: string;
  images: NonNullable<ToolResultBlock['images']>;
  files: ExpanedFile[];
}

/**
 * 把连续工具结果里的 `tool-result.images` / `tool-result.files` 展开为整组之后
 * 的一条隐藏 user 消息。
 *
 * 每个带媒体的工具先输出对应标签（`[Image returned by ...]` / `[Video ...]` /
 * `[Audio ...]` / `[PDF ...]`），再逐个输出媒体块与只读绝对路径注解（与
 * mediaPathAnnotationStep 同文案），使模型能把媒体与具体工具对应起来。
 * 无媒体时原样返回入参（零拷贝）。
 *
 * 被 tool_image/prune 移出上下文的媒体（`prunedImages` / `prunedFiles`）不生成
 * 媒体块：路径文案直接追加到对应 tool-result.content，模型仍可按路径回看。
 * audio 同样遵循能力门控：支持用户音频输入的模型展开，不支持的由 L1 文本投影。
 */
export function expandToolResultMedia(
  messages: readonly Message[],
  ctx: ToolMediaExpansionContext,
): Message[] {
  const supportsImage = ctx.supportsImageInput === true;
  const supportsVideo = ctx.supportsVideoInput === true;
  const supportsAudio = ctx.supportsAudioInput === true;
  const supportsPdf = ctx.supportsPdfInput === true;
  if (!supportsImage && !supportsVideo && !supportsAudio && !supportsPdf) {
    return messages as Message[];
  }

  let changed = false;
  const out: Message[] = [];
  let i = 0;

  while (i < messages.length) {
    const message = messages[i];
    // 与 adapter 判定同口径：只有 source.kind === 'tool' 的消息会被映射为
    // 协议级 tool 结果（role='tool' 但 source 非 tool 的历史脏形态不在此展开）。
    if (message.source.kind !== 'tool') {
      out.push(message);
      i += 1;
      continue;
    }

    // 收集连续工具结果（保持原顺序），派生消息统一插在整组之后
    const groups: MediaGroup[] = [];
    let lastToolMessage: Message | undefined;
    while (i < messages.length && messages[i].source.kind === 'tool') {
      const toolMessage = messages[i];
      const sanitized = appendPrunedMediaPaths(toolMessage, ctx);
      if (sanitized !== toolMessage) changed = true;
      out.push(sanitized);
      lastToolMessage = sanitized;
      const block = sanitized.content.find(
        (b): b is ToolResultBlock => b.type === 'tool-result',
      );
      // 仅保留仍在上下文里的媒体；pruned* 已在 sanitize 时转成路径文案
      const images = supportsImage ? block?.images ?? [] : [];
      const files: ExpanedFile[] = [];
      for (const attachment of block?.files ?? []) {
        const kind = mediaKindOfAttachment(attachment);
        if (kind === 'video' && supportsVideo) {
          files.push({ kind: 'video', attachment });
        } else if (kind === 'audio' && supportsAudio) {
          files.push({ kind: 'audio', attachment });
        } else if (kind === 'pdf' && supportsPdf) {
          files.push({ kind: 'pdf', attachment });
        }
        // image 走 images 字段；其它文件保持文本语义
      }
      if (images.length > 0 || files.length > 0) {
        groups.push({
          toolCallId: block!.toolCallId,
          name: block!.name,
          images,
          files,
        });
      }
      i += 1;
    }

    if (groups.length === 0) continue;
    changed = true;
    out.push(buildDerivedMediaMessage(groups, lastToolMessage, ctx));
  }

  return changed ? out : (messages as Message[]);
}

/** @deprecated 使用 expandToolResultMedia；保留导出兼容既有测试/调用 */
export const expandToolResultImages = expandToolResultMedia;

/**
 * 把工具结果里被裁掉的媒体（prunedImages / prunedFiles）转成路径文案，追加到
 * tool-result.content。返回新对象时一定已剥离对应 pruned 字段，避免未知字段进入 wire JSON。
 */
function appendPrunedMediaPaths(
  message: Message,
  ctx: ToolMediaExpansionContext,
): Message {
  let changed = false;
  const content = message.content.map((block) => {
    if (block.type !== 'tool-result') return block;
    const hasPrunedImages =
      (block.prunedImages?.length ?? 0) > 0;
    const hasPrunedFiles = (block.prunedFiles?.length ?? 0) > 0;
    if (!hasPrunedImages && !hasPrunedFiles) return block;
    changed = true;
    const placeholders: string[] = [];
    if (hasPrunedImages) {
      const pathText = block.prunedImages!
        .map((image) => {
          const imagePath = resolveModelVisiblePath(image, {
            workspaceDir: ctx.workspaceDir,
          });
          const fallback =
            image.name ??
            (image.url?.startsWith('data:') ? 'inline image' : image.url) ??
            'inline image';
          return imagePath ?? fallback;
        })
        .join(', ');
      const label =
        block.prunedImages!.length === 1
          ? `Image file path: ${pathText}.`
          : `Paths: ${pathText}.`;
      const subject =
        block.prunedImages!.length === 1 ? 'Image pruned' : 'Images pruned';
      placeholders.push(
        `[${subject} from context to save space. ${label} ` +
          `Call image_view with a path if you need to look at them again.]`,
      );
    }
    if (hasPrunedFiles) {
      for (const file of block.prunedFiles!) {
        const kind = mediaKindOfAttachment(file);
        const label =
          kind === 'video' || kind === 'audio' || kind === 'pdf'
            ? mediaKindLabel(kind)
            : 'File';
        const visiblePath = resolveModelVisiblePath(file, {
          workspaceDir: ctx.workspaceDir,
        });
        const fallback =
          file.name ??
          (file.url?.startsWith('data:') ? `inline ${kind}` : file.url) ??
          `inline ${kind}`;
        const pathText = visiblePath ?? fallback;
        placeholders.push(
          `[${label} file pruned from context to save space. ` +
            `${label} file path: ${pathText}.]`,
        );
      }
    }
    const { prunedImages: _prunedImages, prunedFiles: _prunedFiles, ...rest } =
      block;
    return {
      ...rest,
      content: `${rest.content}${rest.content ? '\n' : ''}${placeholders.join('\n')}`,
    };
  });
  return changed ? { ...message, content } : message;
}

/** 一组工具结果 → 一条隐藏 user 消息（标签 + 媒体块 + 只读路径注解） */
function buildDerivedMediaMessage(
  groups: MediaGroup[],
  lastToolMessage: Message | undefined,
  ctx: ToolMediaExpansionContext,
): Message {
  const content: ContentBlock[] = [];
  for (const group of groups) {
    if (group.images.length > 0) {
      content.push({
        type: 'text',
        text: `[Image returned by ${group.name || 'tool'}]`,
      });
      for (const image of group.images) {
        content.push({ type: 'image', attachment: image });
        appendReadOnlyPath(content, 'image', image, ctx);
      }
    }
    for (const file of group.files) {
      content.push({
        type: 'text',
        text: `[${mediaKindLabel(file.kind)} returned by ${group.name || 'tool'}]`,
      });
      content.push({ type: 'file', attachment: file.attachment });
      appendReadOnlyPath(content, file.kind, file.attachment, ctx);
    }
  }

  return {
    id: `${lastToolMessage?.id ?? 'tool'}:tool-images`,
    role: 'user',
    kind: 'model',
    source: { kind: 'plugin', plugin: 'image' },
    metadata: {
      hidden: true,
      // 调试/审计：派生消息对应的工具调用（不落库，仅 wire 视图）
      derivedFromToolResults: groups.map((group) => ({
        toolCallId: group.toolCallId,
        name: group.name,
      })),
    },
    content,
    ...(lastToolMessage?.createdAt
      ? { createdAt: lastToolMessage.createdAt }
      : {}),
  };
}

function appendReadOnlyPath(
  content: ContentBlock[],
  kind: MediaInputKind,
  attachment: FileRef,
  ctx: ToolMediaExpansionContext,
): void {
  const mediaPath = resolveModelVisiblePath(attachment, {
    workspaceDir: ctx.workspaceDir,
  });
  if (!mediaPath) return;
  content.push({
    type: 'text',
    text: `[${mediaKindLabel(kind)} attachment (read-only): ${mediaPath}. ]`,
  });
}
