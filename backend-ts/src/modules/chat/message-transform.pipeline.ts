/**
 * L1 消息变换管线 — provider 无关、按模型能力参数化的上下文变换。
 *
 * 职责边界（见 docs/message-pipeline-normalization-plan.md §3/§4）：
 * - 存储层（L0）只做事件投影，不认识「模型能力」；
 * - 本管线（L1）在「折叠视图 → LLM 请求上下文」之间做一次性归一化，
 *   全部步骤为纯函数（Message[] → Message[]，副本变换，不污染 store 缓存）；
 * - wire 级协议映射留给各 adapter（L3），本层不出现任何协议词汇。
 *
 * 步骤顺序即注册顺序（run() 按 registration order 执行）：
 *   0. kb-ref-projection  — KB 引用块 → 引用清单文本（结构化块不进协议层；
 *                          存储原样保留，前端按 chips 渲染 kbRefs）
 *   1. media-projection   — 模型/协议不支持对应输入类型时，image 块与
 *                          file 媒体块（video/audio/pdf）→ 含文件路径（请求时桥接的
 *                          绝对物理路径）的英文占位文本（不内联 base64；文案点明可凭路径
 *                          调用工具，纯文本模型上 image_view 返回视觉助手的文字描述）
 *   2. media-path-annotation — 多模态模型：image/file 媒体块后追加只读绝对路径注解文本块
 *                          （normalized-copy 文案，模型可用工具二次处理文件）
 *   3. file-path-bridge   — 'workspace' 形态的 file 块引用（会话工作目录相对路径）
 *                          → 绝对路径副本，使 adapter 侧的 fileBlockToText 无需会话上下文；
 *                          存储层仍保留相对引用（工作目录迁移后仍可重新桥接）
 *   4. reasoning-policy   — 无思考能力 → 剥离全部 reasoning；有思考能力 →
 *                          逐消息按产出身份（provider + protocol + model）判定：
 *                          同身份保真保留（含签名）；跨模型/来源未知从出站请求中
 *                          剥离（不回放、不转正文）；replayReasoningHistory=false
 *                          时仅当前轮保留
 *                          （剥离含 metadata 中的 signature/redactedData 思考私有元数据）
 *   5. empty-content-compat — assistant 空 content 兼容（KIMI 等，重建为 '\n' 文本块）
 */

import { Logger } from '@nestjs/common';
import {
  Message,
  ContentBlock,
  FileRef,
} from '../../common/types/conversation.types';
import { resolveModelVisiblePath, resolveRefPhysicalPath, normalizeRefType } from '../llm-core/utils/attachment.util';
import {
  mediaKindLabel,
  mediaKindOfAttachment,
  type MediaInputKind,
} from '../llm-core/utils/model-capabilities.util';
import { kbRefsToText } from '../../common/utils/kb-ref.util';
import { isSameReasoningIdentity } from '../llm-core/thinking/reasoning-relay';

// 模型族判定已迁至 llm-core（chat adapter 的 backfill 默认值要用），此处保留原导出路径兼容既有引用。
export { isFullReasoningRelayModel } from '../llm-core/thinking/reasoning-relay';

// ═══ 上下文 ═══

/** 变换上下文：由会话层从 modelConfig / settings 派生 */
export interface TransformContext {
  /** 模型是否支持图片输入（inputCapabilities 含 'image' 且协议支持） */
  supportsImageInput: boolean;
  /** 模型/协议是否支持视频输入（显式 false 时才投影；使旧调用方缺省保持原行为） */
  supportsVideoInput?: boolean;
  /** 模型/协议是否支持音频输入 */
  supportsAudioInput?: boolean;
  /** 模型/协议是否支持 PDF 输入 */
  supportsPdfInput?: boolean;
  /** 是否处于思考模式（thinkingEffort 存在且非 'none'） */
  thinkingMode: boolean;
  /**
   * 模型是否具备思考能力（thinkingEfforts 菜单非空）。
   * false → 历史思考一律剥离；true → 按同模型/跨模型策略回放。
   * 与 thinkingMode 分离：用户把档位选成 none 只影响本次请求参数，不剥离历史。
   */
  reasoningCapable: boolean;
  /**
   * 历史思考回传策略（compat.replayReasoningHistory）：
   * - true（缺省）= 同身份全量回传；跨模型/来源未知从出站请求中省略；
   * - false = 仅当前轮保留（旧行为）。
   */
  replayReasoningHistory?: boolean;
  /**
   * 当前（最后一轮）回合 id：由会话层在 beginTurn 时记录。
   * 仅在 replayReasoningHistory=false 时用于「仅当前轮保留」判定；
   * 缺省/为 null 时全部视为最后一轮（保守回退）。
   */
  currentTurnId?: string | null;
  /** 供应商协议（providerId + protocol + modelName 组成逐消息身份） */
  providerProtocol?: string;
  /** 当前请求的供应商实例 id（与 protocol/modelName 组成逐消息身份） */
  providerId?: string;
  /** 当前请求的模型名：与每条 assistant 消息的产出模型比较（同身份保真/跨模型省略） */
  modelName?: string;
  /**
   * 会话工作目录的绝对路径。'workspace' 形态的附件引用（会话工作目录内的相对引用）
   * 需要它才能桥接为工具可读的绝对路径；缺省时该类引用按「无法桥接」降级（只给文件名）。
   * 它参与缓存指纹（见 transformKey），改变会使管线快照失效重建。
   */
  workspaceDir?: string | null;
}

// ═══ 步骤契约 ═══

export interface TransformStep {
  readonly name: string;
  apply(messages: Message[], ctx: TransformContext): Message[];
}

// ═══ 内置步骤（全部纯函数，导出供单测） ═══

/**
 * 步骤 0：KB 引用投影。
 * kb-ref 块（结构化引用，随用户消息落库）→ 引用清单文本。所有模型统一投影
 * （无协议原生支持该块类型，无能力参数）。存储层原样保留 kb-ref 块
 * （前端按 chips 渲染 kbRefs），仅在读取视图投影——与 image-projection 同构。
 */
export const kbRefProjectionStep: TransformStep = {
  name: 'kb-ref-projection',
  apply(messages) {
    return messages.map((msg) => {
      if (!msg.content.some((b) => b.type === 'kb-ref')) return msg;
      return {
        ...msg,
        content: msg.content.map((block): ContentBlock => {
          if (block.type !== 'kb-ref') return block;
          return { type: 'text', text: kbRefsToText(block.kbRefs) };
        }),
      };
    });
  },
};

/** 能力开关：显式 false 才投影（旧调用方缺省字段时保持既有行为） */
function mediaCapabilityDisabled(
  ctx: TransformContext,
  kind: MediaInputKind,
): boolean {
  if (kind === 'image') return !ctx.supportsImageInput;
  if (kind === 'video') return ctx.supportsVideoInput === false;
  if (kind === 'audio') return ctx.supportsAudioInput === false;
  return ctx.supportsPdfInput === false;
}

function mediaCapabilityEnabled(
  ctx: TransformContext,
  kind: MediaInputKind,
): boolean {
  if (kind === 'image') return ctx.supportsImageInput;
  if (kind === 'video') return ctx.supportsVideoInput === true;
  if (kind === 'audio') return ctx.supportsAudioInput === true;
  return ctx.supportsPdfInput === true;
}

/**
 * 步骤 1：媒体投影。
 * 不支持对应输入的模型：image 块与 file 媒体块（video/audio/pdf）→ 确定性占位文本
 * （含文件路径，英文）。工具结果内嵌媒体（tool-result.images/files）同口径处理：
 * 占位文本追加到 tool-result 的 content 尾部并从视图副本移除对应字段（存储层原样保留）。
 * 路径经请求时桥接为模型工具可读的绝对物理路径（存储层只存相对引用，引用不当路径用）；
 * 无法桥接（data: 内联/未配置上传目录）时明确告知无可用文件路径。
 * 纯信息占位，不内联 base64；存储层原样保留，仅在读取视图投影。
 */
export const mediaProjectionStep: TransformStep = {
  name: 'media-projection',
  apply(messages, ctx) {
    const imageDisabled = !ctx.supportsImageInput;
    const videoDisabled = ctx.supportsVideoInput === false;
    const audioDisabled = ctx.supportsAudioInput === false;
    const pdfDisabled = ctx.supportsPdfInput === false;
    if (!imageDisabled && !videoDisabled && !audioDisabled && !pdfDisabled) {
      return messages;
    }
    const hasOmissible = (block: ContentBlock): boolean => {
      if (block.type === 'image') return imageDisabled;
      if (block.type === 'file') {
        const kind = mediaKindOfAttachment(block.attachment);
        if (kind === 'video') return videoDisabled;
        if (kind === 'audio') return audioDisabled;
        if (kind === 'pdf') return pdfDisabled;
        return false;
      }
      if (block.type === 'tool-result') {
        const hasImageProjection =
          imageDisabled &&
          ((block.images?.length ?? 0) > 0 ||
            (block.prunedImages?.length ?? 0) > 0);
        const hasFileProjection =
          [...(block.files ?? []), ...(block.prunedFiles ?? [])].some(
            (attachment) => {
              const kind = mediaKindOfAttachment(attachment);
              if (kind === 'video' || kind === 'audio' || kind === 'pdf') {
                return mediaCapabilityDisabled(ctx, kind);
              }
              // 工具结果里的 image 按图片能力投影
              if (kind === 'image') return imageDisabled;
              return false;
            },
          );
        return hasImageProjection || hasFileProjection;
      }
      return false;
    };

    return messages.map((msg) => {
      if (!msg.content.some(hasOmissible)) return msg;
      return {
        ...msg,
        content: msg.content.map((block): ContentBlock => {
          if (block.type === 'image') {
            if (!imageDisabled) return block;
            return {
              type: 'text',
              text: imageOmissionText(block.attachment, ctx),
            };
          }
          if (block.type === 'file') {
            const kind = mediaKindOfAttachment(block.attachment);
            if (kind !== 'video' && kind !== 'audio' && kind !== 'pdf') {
              return block;
            }
            if (!mediaCapabilityDisabled(ctx, kind)) return block;
            return {
              type: 'text',
              text: mediaOmissionText(kind, block.attachment, ctx),
            };
          }
          if (block.type === 'tool-result') {
            const images = [
              ...(block.images ?? []),
              ...(block.prunedImages ?? []),
            ];
            const imageOmissions = images
              .filter(() => imageDisabled)
              .map((attachment) => imageOmissionText(attachment, ctx));
            const shouldOmitFile = (attachment: FileRef): boolean => {
              const kind = mediaKindOfAttachment(attachment);
              if (kind === 'image') return imageDisabled;
              if (kind === 'video' || kind === 'audio' || kind === 'pdf') {
                return mediaCapabilityDisabled(ctx, kind);
              }
              // 其它文件（文本/Office 等）不参与媒体投影，保留在 content 里由适配器处理
              return false;
            };
            const fileOmissions: string[] = [];
            const keepFiles: FileRef[] = [];
            const keepPrunedFiles: FileRef[] = [];
            const collectFile = (
              attachment: FileRef,
              keep: FileRef[],
            ): void => {
              if (!shouldOmitFile(attachment)) {
                keep.push(attachment);
                return;
              }
              const kind = mediaKindOfAttachment(attachment);
              if (kind === 'image') {
                fileOmissions.push(imageOmissionText(attachment, ctx));
              } else if (
                kind === 'video' ||
                kind === 'audio' ||
                kind === 'pdf'
              ) {
                fileOmissions.push(mediaOmissionText(kind, attachment, ctx));
              }
            };
            for (const attachment of block.files ?? []) {
              collectFile(attachment, keepFiles);
            }
            for (const attachment of block.prunedFiles ?? []) {
              collectFile(attachment, keepPrunedFiles);
            }
            // prunedImages 也参与图片投影；这里保持既有 images/prunedImages 的同进同出行为
            const imageProjected = imageOmissions.length > 0;
            const fileProjected = fileOmissions.length > 0;
            const omissions = [
              ...imageOmissions,
              ...fileOmissions,
            ];
            if (omissions.length === 0) return block;
            // 从视图副本移除已投影的媒体：adapter 只读 content，保留会让 fail-loud
            // 断言误判；未投影的附件（例如支持的 audio/pdf）保留，供后续展开为隐藏
            // user 消息。存储层不受影响。
            const rest = { ...block };
            if (imageProjected) {
              delete rest.images;
              delete rest.prunedImages;
            }
            if (fileProjected) {
              if (keepFiles.length > 0) rest.files = keepFiles;
              else delete rest.files;
              if (keepPrunedFiles.length > 0) rest.prunedFiles = keepPrunedFiles;
              else delete rest.prunedFiles;
            }
            return {
              ...rest,
              content: `${rest.content}${rest.content ? '\n' : ''}${omissions.join('\n')}`,
            };
          }
          return block;
        }),
      };
    });
  },
};

/** @deprecated 使用 mediaProjectionStep；保留导出兼容既有测试/调用 */
export const imageProjectionStep = mediaProjectionStep;

/** 非多模态模型的图片占位文案（image 块与 tool-result.images 共用） */
function imageOmissionText(
  attachment: FileRef,
  ctx: TransformContext,
): string {
  // 仅存储锚点 url 可桥接（attachmentId 是旧数据标识，不是路径）
  const imagePath = resolveModelVisiblePath(attachment, {
    workspaceDir: ctx.workspaceDir,
  });
  const pathInfo = imagePath
    ? `Image file path: ${imagePath}. To inspect it, call image_view with this path.`
    : 'No readable file path is available for this image (it was provided inline).';
  return (
    `[Image omitted: the current model accepts text input only and cannot view images. ` +
    `${pathInfo}]`
  );
}

/** video/audio/pdf 的能力不足占位文案（file 块与 tool-result.files 共用） */
function mediaOmissionText(
  kind: Exclude<MediaInputKind, 'image'>,
  attachment: FileRef,
  ctx: TransformContext,
): string {
  const label = mediaKindLabel(kind);
  const visiblePath = resolveModelVisiblePath(attachment, {
    workspaceDir: ctx.workspaceDir,
  });
  const pathInfo = visiblePath
    ? kind === 'pdf'
      ? ` PDF file path: ${visiblePath}. To inspect it, call doc_parse with file_path set to the absolute path above.`
      : ` ${label} file path: ${visiblePath}.`
    : ` No readable file path is available for this ${kind} (it was provided inline).`;
  const inputName = kind === 'pdf' ? 'PDF' : kind;
  return `[${label} omitted: the current model does not support ${inputName} input.${pathInfo}]`;
}

/**
 * 步骤 1b：多模态路径注解。
 * 支持对应输入的模型：image/file 媒体块后追加同消息 text 块，附上桥接后的绝对路径
 * （只读语义），使模型能用工具（image_view / read / run_command）直接处理文件，
 * 不必向用户询问路径。data: 内联（工具产出）无物理路径，跳过。存储层不受影响。
 */
export const mediaPathAnnotationStep: TransformStep = {
  name: 'media-path-annotation',
  apply(messages, ctx) {
    const annotateImage = ctx.supportsImageInput;
    const annotateVideo = ctx.supportsVideoInput === true;
    const annotateAudio = ctx.supportsAudioInput === true;
    const annotatePdf = ctx.supportsPdfInput === true;
    if (!annotateImage && !annotateVideo && !annotateAudio && !annotatePdf) {
      return messages;
    }
    let changed = false;
    const out = messages.map((msg) => {
      if (
        !msg.content.some(
          (b) => b.type === 'image' || b.type === 'file',
        )
      ) {
        return msg;
      }
      const content: ContentBlock[] = [];
      for (const block of msg.content) {
        content.push(block);
        if (block.type === 'image') {
          if (!annotateImage) continue;
          const imagePath = resolveModelVisiblePath(block.attachment, {
            workspaceDir: ctx.workspaceDir,
          });
          if (!imagePath) continue;
          changed = true;
          content.push({
            type: 'text',
            text:
              `[Image attachment (read-only): ${imagePath}. ]`,
          });
          continue;
        }
        if (block.type !== 'file') continue;
        const kind = mediaKindOfAttachment(block.attachment);
        if (kind !== 'video' && kind !== 'audio' && kind !== 'pdf') continue;
        if (!mediaCapabilityEnabled(ctx, kind)) continue;
        const mediaPath = resolveModelVisiblePath(block.attachment, {
          workspaceDir: ctx.workspaceDir,
        });
        if (!mediaPath) continue;
        changed = true;
        content.push({
          type: 'text',
          text: `[${mediaKindLabel(kind)} attachment (read-only): ${mediaPath}. ]`,
        });
      }
      return { ...msg, content };
    });
    return changed ? out : messages;
  },
};

/** @deprecated 使用 mediaPathAnnotationStep；保留导出兼容既有测试/调用 */
export const imagePathAnnotationStep = mediaPathAnnotationStep;

/**
 * 步骤 1c：文件块引用桥接（'workspace' 引用 → 绝对路径副本）。
 *
 * 'workspace' 引用存的是会话工作目录内的相对路径（uploads/20260915/报告_ab12cd.pdf），
 * 而 adapter 侧的 fileBlockToText 只做纯文本投影、拿不到会话上下文。故在此把它改写成
 * 绝对路径形态的**块副本**（refType='local' = 本机绝对路径语义），使「引用 → 路径」
 * 的文案只在 fileBlockToText 一处实现——否则路径文案要在本层和 4 个 adapter 各写一遍。
 *
 * 存储层不受影响：被改写的是请求视图的副本，JSONL 里的引用仍是相对形态，
 * 工作目录改名/迁移后历史附件照样能重新桥接。
 * 无法桥接（无 workspaceDir / 引用越出工作目录）时不改写，下游退化为只给文件名。
 */
export const filePathBridgeStep: TransformStep = {
  name: 'file-path-bridge',
  apply(messages, ctx) {
    if (!ctx.workspaceDir) return messages;
    const bridgeAttachment = (att: FileRef): FileRef | null => {
      if (normalizeRefType(att.refType) !== 'workspace') return null;
      const absPath = resolveRefPhysicalPath(att, {
        workspaceDir: ctx.workspaceDir,
      });
      if (!absPath) return null;
      return { ...att, url: absPath, refType: 'local' };
    };
    let anyChanged = false;
    const out = messages.map((msg) => {
      const hasCandidate = msg.content.some(
        (b) =>
          b.type === 'file' ||
          (b.type === 'tool-result' && (b.files?.length ?? 0) > 0),
      );
      if (!hasCandidate) return msg;
      let msgChanged = false;
      const content = msg.content.map((block): ContentBlock => {
        if (block.type === 'file') {
          const bridged = bridgeAttachment(block.attachment);
          if (!bridged) return block;
          msgChanged = true;
          return { ...block, attachment: bridged };
        }
        if (block.type === 'tool-result' && block.files?.length) {
          let filesChanged = false;
          const files = block.files.map((att) => {
            const bridged = bridgeAttachment(att);
            if (!bridged) return att;
            filesChanged = true;
            return bridged;
          });
          if (!filesChanged) return block;
          msgChanged = true;
          return { ...block, files };
        }
        return block;
      });
      if (!msgChanged) return msg;
      anyChanged = true;
      return { ...msg, content };
    });
    return anyChanged ? out : messages;
  },
};

/**
 * 步骤 2：reasoning 策略（存储原样保留，读取时按当前模式过滤）。
 *
 * 三分策略：
 * - 模型无思考能力（reasoningCapable=false）→ 剥离全部 reasoning 块与私有元数据；
 * - replayReasoningHistory=false（显式关闭）→ 仅最后一轮（turnId === currentTurnId）
 *   保留，历史轮次剥离；currentTurnId 缺省时全部视为最后一轮（保守回退）；
 * - 默认（同身份全量）→ 逐 assistant 消息比较产出身份与当前身份
 *   （providerId + protocol + modelName）：
 *     · 同身份 → 原样保留（含 signature/redactedData，保真回放）；
 *     · 跨模型/来源未知 → **剥离 reasoning 块与私有元数据**（出站省略；
 *       绝不降级为可见正文，否则模型会把上一轮思考当成自己说过的正文）；
 * - 修复复位标记（metadata.reasoningReplayReset）：标记之前的历史推理一律
 *   降级（保留文本、剥离签名/密文），标记及之后按正常策略——签名/密文被
 *   上游判定失效后无法恢复，只能让旧前缀永久降级。
 *
 * 注意：思考能力存在但用户把档位选成 none 时不再剥离历史（thinking disabled
 * 只影响请求参数）。空字段回填（requiresReasoningContentOnAssistantMessages）
 * 已下放到 chat adapter，本步骤不再注入合成空 reasoning 块。
 *
 * 剥离私有元数据的原因：signature/redactedData 是产生该思考的模型私有凭证，
 * 仅对其来源模型有效；残留会让 anthropic.adapter 继续注入 thinking/redacted_thinking。
 */
/**
 * 复位标记是否作用于当前请求。
 *
 * - legacy `true`：无协议信息，按全局复位处理；
 * - 对象：`protocol` 与当前供应商协议一致才生效；协议未知时不做门控。
 * - 带 `providerId` / `modelName` 作用域时，要求当前身份完整且一致，
 *   避免同名跨供应商时把别的供应商历史一并降级。
 */
function matchesReasoningReplayReset(
  marker: unknown,
  ctx: Pick<TransformContext, 'providerProtocol' | 'providerId' | 'modelName'>,
): boolean {
  if (marker === true) return true;
  if (!marker || typeof marker !== 'object') return false;
  const m = marker as {
    protocol?: unknown;
    providerId?: unknown;
    modelName?: unknown;
  };
  if (typeof m.protocol === 'string' && ctx.providerProtocol) {
    if (m.protocol !== ctx.providerProtocol) return false;
  }
  const scopedProvider =
    typeof m.providerId === 'string' && m.providerId ? m.providerId : undefined;
  const scopedModel =
    typeof m.modelName === 'string' && m.modelName ? m.modelName : undefined;
  if (scopedProvider || scopedModel) {
    if (!ctx.providerId || !ctx.modelName) return false;
    if (scopedProvider && scopedProvider !== ctx.providerId) return false;
    if (scopedModel && scopedModel !== ctx.modelName) return false;
  }
  return true;
}

export const reasoningPolicyStep: TransformStep = {
  name: 'reasoning-policy',
  apply(messages, ctx) {
    /** 清除工具块上的模型绑定签名（Gemini thoughtSignature） */
    const stripToolSignatures = (
      content: Message['content'],
    ): Message['content'] =>
      content.map((block) => {
        if (block.type !== 'tool-call' || !block.thoughtSignature) return block;
        const { thoughtSignature, ...rest } = block;
        return rest;
      });
    const hasToolSignature = (msg: Message): boolean =>
      msg.content.some(
        (block) => block.type === 'tool-call' && !!block.thoughtSignature,
      );
    // 剥离 = content 块 + 思考私有元数据一并清理；无思考元数据时不复制 metadata
    const stripReasoning = (msg: Message): Message => {
      const {
        signature,
        redactedData,
        reasoningItems,
        ...restMetadata
      } = msg.metadata ?? {};
      const metadataClean =
        signature === undefined &&
        redactedData === undefined &&
        reasoningItems === undefined;
      return {
        ...msg,
        metadata: metadataClean ? msg.metadata : restMetadata,
        content: stripToolSignatures(
          msg.content.filter((b) => b.type !== 'reasoning'),
        ),
      };
    };
    // 降级 = 保留思考文本，只清理模型私有的签名/加密元数据
    const degradeReasoning = (msg: Message): Message => {
      const {
        signature,
        redactedData,
        reasoningItems,
        ...restMetadata
      } = msg.metadata ?? {};
      const toolSig = hasToolSignature(msg);
      if (
        signature === undefined &&
        redactedData === undefined &&
        reasoningItems === undefined &&
        !toolSig
      ) {
        return msg;
      }
      return {
        ...msg,
        metadata: restMetadata,
        content: toolSig ? stripToolSignatures(msg.content) : msg.content,
      };
    };
    const isCurrentTurn = (msg: Message): boolean => {
      if (ctx.currentTurnId == null) return true;
      const turnId = (msg as { turnId?: string | null }).turnId ?? null;
      return turnId === ctx.currentTurnId;
    };

    // 修复复位水位：取最后一个与当前协议匹配的标记，其之前的历史推理
    // 不再保真回放（签名/密文被上游判定为失效后无法恢复）。
    let resetIndex = -1;
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (msg.role !== 'assistant') continue;
      if (
        matchesReasoningReplayReset(msg.metadata?.reasoningReplayReset, {
          providerProtocol: ctx.providerProtocol,
          providerId: ctx.providerId,
          modelName: ctx.modelName,
        })
      ) {
        resetIndex = i;
      }
    }

    return messages.map((msg, index) => {
      if (msg.role !== 'assistant') return msg;
      if (!ctx.reasoningCapable) return stripReasoning(msg);
      // replayLast：非当前轮整体剥离（比复位降级更强）
      if (ctx.replayReasoningHistory === false && !isCurrentTurn(msg)) {
        return stripReasoning(msg);
      }
      const sameIdentity = isSameReasoningIdentity(msg, {
        providerId: ctx.providerId,
        protocol: ctx.providerProtocol,
        modelName: ctx.modelName,
      });
      // 跨模型/来源未知优先于复位水位：不属于当前模型的思考一律从出站省略，
      // 不因为历史上发生过签名修复就重新降级成文本。
      if (!sameIdentity) return stripReasoning(msg);
      // 复位边界优先于“当前轮保留”：同一轮内修复前产生的推理也必须降级
      if (index < resetIndex) return degradeReasoning(msg);
      return msg;
    });
  },
};

/**
 * 步骤 3：空 content 兼容（按角色区分）。
 *
 * - assistant 空 content：原样保留，由 adapter 在 wire 边界决定跳过（无可见内容且无
 *   tool_calls 的 assistant 不发；对齐 DSH 的空 assistant 清理）。
 * - user/tool 等空 content：仍补单个 '\n' 文本块，避免“缺少 prompt/内容”类 400。
 *
 * 来源：DISABLED 检查点、reasoning 剥离后的 assistant、空 user 消息等。
 */
export const emptyContentCompatStep: TransformStep = {
  name: 'empty-content-compat',
  apply(messages) {
    return messages.map((msg) => {
      if (msg.content.length === 0 && msg.role !== 'assistant') {
        return { ...msg, content: [{ type: 'text', text: '\n' }] };
      }
      return msg;
    });
  },
};

// ═══ 管线 ═══

export class MessageTransformPipeline {
  private readonly logger = new Logger('MessageTransformPipeline');
  private readonly steps: TransformStep[] = [];

  register(step: TransformStep): this {
    this.steps.push(step);
    return this;
  }

  /** 按注册顺序执行全部步骤。每步在副本上变换，入参数组不被修改。 */
  run(messages: Message[], ctx: TransformContext): Message[] {
    let current = messages;
    for (const step of this.steps) {
      const before = countBlocks(current);
      current = step.apply(current, ctx);
      const after = countBlocks(current);
      if (before !== after) {
        this.logger.debug(
          `step[${step.name}] changed block count: ${before} -> ${after}` +
            ` (model=${ctx.modelName ?? 'unknown'}, protocol=${ctx.providerProtocol ?? 'unknown'})`,
        );
      }
    }
    return current;
  }
}

/** 组装默认管线（顺序即契约：KB 引用投影 → 媒体投影 → 媒体路径注解 → 文件块引用桥接 → reasoning → 空 content 兼容） */
export function createDefaultMessageTransformPipeline(): MessageTransformPipeline {
  return new MessageTransformPipeline()
    .register(kbRefProjectionStep)
    .register(mediaProjectionStep)
    .register(mediaPathAnnotationStep)
    .register(filePathBridgeStep)
    .register(reasoningPolicyStep)
    .register(emptyContentCompatStep);
}

function countBlocks(messages: Message[]): number {
  let n = 0;
  for (const m of messages) n += m.content.length;
  return n;
}
