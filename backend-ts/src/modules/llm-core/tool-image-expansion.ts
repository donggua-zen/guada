/**
 * 工具结果媒体的 wire 视图派生（provider 无关）
 *
 * 存储层把媒体引用挂在 `tool-result.images`（图片）与 `tool-result.files`
 * （video/audio/pdf）上，归属可追溯；本模块在请求组装边界按“模型能力 + 协议声明”
 * 分流：
 * - 协议原生 tool result 支持的媒体（`nativeToolResultMedia`）保留在 tool-result 内，
 *   由对应 adapter 直接序列化为协议原生内容块；
 * - 其余支持的媒体展开为整组工具结果之后的一条隐藏 user 消息（多模态协议普遍不允许
 *   Chat/Gemini 的 tool 结果承载媒体）；
 * - 不支持的媒体由 L1 管线投影为文本占位。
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
  /**
   * 协议原生 tool result 支持的媒体类型（必须已与模型输入能力取交集）。
   * 命中者留在 tool-result 内；未命中者转隐藏 user 消息。
   */
  nativeToolResultMedia?: readonly MediaInputKind[];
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

type MediaSupportMap = Record<MediaInputKind, boolean>;

/**
 * 把连续工具结果里的原生媒体保留在 tool-result 中，其余媒体展开为整组之后
 * 的一条隐藏 user 消息。
 *
 * 每个带待展开媒体的工具先输出对应标签（`[Image returned by ...]` /
 * `[Video ...]` / `[Audio ...]` / `[PDF ...]`），再逐个输出媒体块与只读绝对路径
 * 注解。原生媒体不出现在派生消息中，并会从 wire 的 tool-result 副本移除待展开媒体
 * 以避免 adapter 原生序列化时重复发送。
 *
 * 被 tool_image/prune 移出上下文的媒体（`prunedImages` / `prunedFiles`）不生成
 * 媒体块：路径文案直接追加到对应 tool-result.content，模型仍可按路径回看。
 */
export function expandToolResultMedia(
  messages: readonly Message[],
  ctx: ToolMediaExpansionContext,
): Message[] {
  const supports: MediaSupportMap = {
    image: ctx.supportsImageInput === true,
    video: ctx.supportsVideoInput === true,
    audio: ctx.supportsAudioInput === true,
    pdf: ctx.supportsPdfInput === true,
  };
  const nativeSet = new Set<MediaInputKind>(ctx.nativeToolResultMedia ?? []);
  if (!Object.values(supports).some(Boolean)) {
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
      const sanitizedOrder = appendPrunedMediaPaths(toolMessage, ctx);
      const partitioned = partitionToolResultMedia(
        sanitizedOrder,
        ctx,
        supports,
        nativeSet,
      );
      if (partitioned.message !== toolMessage) changed = true;
      out.push(partitioned.message);
      lastToolMessage = partitioned.message;
      if (partitioned.group) groups.push(partitioned.group);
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
 * 压缩/摘要路径关闭工具媒体派生时使用：从 wire 视图剥离全部 tool-result 媒体字段，
 * 避免原生协议在摘要调用中意外携带图片/PDF。
 */
export function stripToolResultMediaForWire(
  messages: readonly Message[],
): Message[] {
  let changed = false;
  const out = messages.map((message) => {
    const hasMedia = message.content.some(
      (block) =>
        block.type === 'tool-result' &&
        ((block.images?.length ?? 0) > 0 ||
          (block.prunedImages?.length ?? 0) > 0 ||
          (block.files?.length ?? 0) > 0 ||
          (block.prunedFiles?.length ?? 0) > 0),
    );
    if (!hasMedia) return message;
    changed = true;
    return {
      ...message,
      content: message.content.map((block): ContentBlock => {
        if (block.type !== 'tool-result') return block;
        const {
          images: _images,
          prunedImages: _prunedImages,
          files: _files,
          prunedFiles: _prunedFiles,
          ...rest
        } = block;
        return rest;
      }),
    };
  });
  return changed ? out : (messages as Message[]);
}

interface PartitionedToolResult {
  message: Message;
  group?: MediaGroup;
}

/**
 * 将一条工具结果的媒体拆分为“原生保留”和“待派生隐藏 user 消息”两部分。
 * 返回的新消息副本仅移除待派生媒体并追加动态交付文案；存储消息保持不变。
 */
function partitionToolResultMedia(
  message: Message,
  ctx: ToolMediaExpansionContext,
  supports: MediaSupportMap,
  nativeSet: ReadonlySet<MediaInputKind>,
): PartitionedToolResult {
  const followupImages: FileRef[] = [];
  const followupFiles: ExpanedFile[] = [];
  let groupMeta: { toolCallId: string; name: string } | undefined;

  const content = message.content.map((block): ContentBlock => {
    if (block.type !== 'tool-result') return block;

    const originalImages = block.images ?? [];
    const originalFiles = block.files ?? [];
    const keepImages: FileRef[] = [];
    const keepFiles: FileRef[] = [];
    const movedImages: FileRef[] = [];
    const movedFiles: ExpanedFile[] = [];
    let imagesRemoved = false;
    let filesRemoved = false;

    for (const attachment of originalImages) {
      if (!supports.image) {
        // L1 管线理论上已投影；残留时保留原字段让 adapter fail-loud，避免静默丢失
        keepImages.push(attachment);
        continue;
      }
      if (nativeSet.has('image')) {
        keepImages.push(attachment);
      } else {
        movedImages.push(attachment);
        imagesRemoved = true;
      }
    }

    for (const attachment of originalFiles) {
      const kind = mediaKindOfAttachment(attachment);
      if (kind === 'image') {
        if (!supports.image) {
          keepFiles.push(attachment);
          continue;
        }
        if (nativeSet.has('image')) {
          keepFiles.push(attachment);
        } else {
          movedImages.push(attachment);
          filesRemoved = true;
        }
        continue;
      }
      if (kind === 'video' || kind === 'audio' || kind === 'pdf') {
        if (!supports[kind]) {
          // L1 管线已负责投影；残留则保留给 adapter fail-loud
          keepFiles.push(attachment);
          continue;
        }
        if (nativeSet.has(kind)) {
          keepFiles.push(attachment);
        } else {
          movedFiles.push({ kind, attachment });
          filesRemoved = true;
        }
      } else {
        // 普通文档/文本等不参与媒体投递，保持原有文本语义
        keepFiles.push(attachment);
      }
    }

    if (movedImages.length === 0 && movedFiles.length === 0) {
      return block;
    }

    groupMeta = { toolCallId: block.toolCallId, name: block.name };
    followupImages.push(...movedImages);
    followupFiles.push(...movedFiles);
    const next: ToolResultBlock = { ...block };
    if (imagesRemoved) {
      if (keepImages.length > 0) next.images = keepImages;
      else delete next.images;
    }
    if (filesRemoved) {
      if (keepFiles.length > 0) next.files = keepFiles;
      else delete next.files;
    }

    // 动态交付说明：仅当媒体被拆到后续 user 消息时追加；原生媒体留在 tool result 内，
    // 不追加“随后 user 消息”的承诺。只写 wire 副本，不落库。
    const followupKinds: MediaInputKind[] = [];
    if (movedImages.length > 0) followupKinds.push('image');
    for (const file of movedFiles) {
      if (!followupKinds.includes(file.kind)) followupKinds.push(file.kind);
    }
    const note = followingUserMessageNote(followupKinds);
    if (note) {
      next.content = `${block.content}${block.content ? '\n' : ''}${note}`;
    }
    return next;
  });

  const messageChanged = content.some(
    (block, index) => block !== message.content[index],
  );
  if (!messageChanged) {
    return { message };
  }

  const group: MediaGroup | undefined =
    groupMeta && (followupImages.length > 0 || followupFiles.length > 0)
      ? {
          toolCallId: groupMeta.toolCallId,
          name: groupMeta.name,
          images: followupImages,
          files: followupFiles,
        }
      : undefined;

  return {
    message: { ...message, content },
    ...(group ? { group } : {}),
  };
}

/** 待派生到后续 user 消息的媒体类型 → 动态交付说明 */
function followingUserMessageNote(kinds: readonly MediaInputKind[]): string {
  if (kinds.length === 0) return '';
  const unique = Array.from(new Set(kinds));
  const labels = unique.map((kind) => mediaKindLabel(kind));
  return `[${labels.join(', ')} will be provided in the following user message.]`;
}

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
