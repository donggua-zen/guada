/**
 * 模型输入能力与协议能力矩阵 — 多模态输入判定的单一入口。
 *
 * 能力声明（模型配置 inputCapabilities）表达「模型支持什么」；
 * 协议矩阵表达「当前适配器实际能发什么」。两者取交集才是本次请求的
 * 有效能力（effective capabilities）：任何一侧不支持，L1 都要把对应
 * 媒体投影成带路径的文本占位，adapter 出口再按同一组布尔做 fail-loud。
 */
import type { FileRef } from '../../../common/types/conversation.types';
import {
  isVisionImageMediaType,
  mimeFromExtension,
  normalizeExtension,
  normalizeMediaType,
} from '../../../common/utils/media-type.util';

export const INPUT_CAPABILITIES = [
  'text',
  'image',
  'video',
  'audio',
  'pdf',
] as const;

export type InputCapability = (typeof INPUT_CAPABILITIES)[number];

export type MediaInputKind = 'image' | 'video' | 'audio' | 'pdf';

/** 唯一合法输出能力；outputCapabilities 字段保留但不再允许配置其它值 */
export const DEFAULT_OUTPUT_CAPABILITIES = ['text'] as const;

const INPUT_CAPABILITY_SET = new Set<string>(INPUT_CAPABILITIES);

/** 所有协议都具备文本输入 */
const TEXT_ONLY: readonly InputCapability[] = ['text'];

/**
 * 各协议实际可发送的输入类型。
 *
 * - openai：Chat Completions 兼容形态（PDF file / input_audio / video_url 扩展）
 * - openai-response：Responses API（PDF input_file；audio input_audio 内联 audio_url；
 *   video 理解走 video_read 工具而非直接 content part，因此不在此声明）
 * - anthropic：Messages（PDF document + beta；video 为兼容端点扩展；audio 无原生 part）
 * - gemini：generateContent（图片/音视频/PDF 均 inlineData）
 * - mock：仅用于测试的文本/图片
 */
const PROTOCOL_INPUT_CAPABILITIES: Record<string, readonly InputCapability[]> = {
  openai: ['text', 'image', 'video', 'audio', 'pdf'],
  // Responses API：audio 使用 input_audio（GPT-6.3 Astra 起支持内联 audio_url）
  'openai-response': ['text', 'image', 'audio', 'pdf'],
  anthropic: ['text', 'image', 'video', 'pdf'],
  gemini: ['text', 'image', 'video', 'audio', 'pdf'],
  mock: ['text', 'image'],
};

export interface NormalizeInputCapabilitiesOptions {
  /** true = 遇到未知能力直接抛错（写入口）；false = 忽略未知值（读路径） */
  strict?: boolean;
}

/**
 * 归一输入能力：text 恒在首位、去重、规范序；未知值严格模式抛错。
 */
export function normalizeInputCapabilities(
  raw: unknown,
  opts: NormalizeInputCapabilitiesOptions = {},
): InputCapability[] {
  if (raw === undefined || raw === null) return ['text'];
  if (!Array.isArray(raw)) {
    if (opts.strict) {
      throw new Error('inputCapabilities must be an array of capability names');
    }
    return ['text'];
  }
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || !INPUT_CAPABILITY_SET.has(item.trim())) {
      if (opts.strict) {
        throw new Error(
          `Unknown input capability "${String(item)}"; expected one of ${INPUT_CAPABILITIES.join(', ')}`,
        );
      }
      continue;
    }
    seen.add(item.trim());
  }
  seen.add('text');
  return INPUT_CAPABILITIES.filter((cap) => seen.has(cap));
}

/** 协议实际支持的输入能力；未知协议返回 undefined（不限制，交给模型声明/插件适配器） */
export function protocolInputCapabilities(
  protocol?: string | null,
): readonly InputCapability[] | undefined {
  if (!protocol) return undefined;
  return PROTOCOL_INPUT_CAPABILITIES[protocol.trim().toLowerCase()];
}

/**
 * 按协议过滤输入能力：先做常规归一（或严格校验），再与协议允许列表取交集；
 * 协议未登记（插件/自定义协议）时不额外限制。
 */
export function filterInputCapabilitiesForProtocol(
  raw: unknown,
  protocol?: string | null,
  opts: NormalizeInputCapabilitiesOptions = {},
): InputCapability[] {
  const normalized = normalizeInputCapabilities(raw, opts);
  const allowed = protocolInputCapabilities(protocol);
  if (!allowed) return normalized;
  const effective = normalized.filter((cap) => allowed.includes(cap));
  return effective.includes('text') ? effective : ['text', ...effective];
}

type ModelCapabilityCarrier =
  | {
      config?: { inputCapabilities?: string[] | null } | null;
      provider?: { protocol?: string | null } | null;
    }
  | null
  | undefined;

/** 从模型视图提取协议（显式入参优先） */
function protocolOf(
  model: ModelCapabilityCarrier,
  explicitProtocol?: string | null,
): string | null {
  return explicitProtocol ?? model?.provider?.protocol ?? null;
}

/** 模型声明与协议能力取交集；未声明时退化为 text */
export function resolveEffectiveInputCapabilities(
  model: ModelCapabilityCarrier,
  protocol?: string | null,
): {
  declared: InputCapability[];
  protocol: string | null;
  effective: InputCapability[];
  supportsImageInput: boolean;
  supportsVideoInput: boolean;
  supportsAudioInput: boolean;
  supportsPdfInput: boolean;
} {
  const declared = normalizeInputCapabilities(model?.config?.inputCapabilities);
  const proto = protocolOf(model, protocol);
  const protocolCaps = protocolInputCapabilities(proto);
  const effective = protocolCaps
    ? declared.filter((cap) => protocolCaps.includes(cap))
    : declared;
  return {
    declared,
    protocol: proto,
    effective,
    supportsImageInput: effective.includes('image'),
    supportsVideoInput: effective.includes('video'),
    supportsAudioInput: effective.includes('audio'),
    supportsPdfInput: effective.includes('pdf'),
  };
}

/** 提取附件扩展名（显式 fileExtension → name → url） */
function attachmentExtension(attachment: {
  fileExtension?: string | null;
  name?: string | null;
  url?: string | null;
}): string {
  if (attachment.fileExtension) {
    return normalizeExtension(attachment.fileExtension);
  }
  const fromName = attachment.name?.match(/\.([^./\\]+)$/)?.[1];
  if (fromName) return normalizeExtension(fromName);
  const fromUrl = attachment.url?.split(/[?#]/)[0]?.match(/\.([^./\\]+)$/)?.[1];
  return fromUrl ? normalizeExtension(fromUrl) : '';
}

/**
 * 判定附件属于哪种可原生发送的媒体输入；普通文档/文本/未知返回 'other'。
 * MIME 优先（缺省或非法时按扩展名补全）；SVG/ICO/PSD 等非视觉图片归 other。
 */
export function mediaKindOfAttachment(
  attachment:
    | Pick<FileRef, 'mediaType' | 'fileExtension' | 'name' | 'url'>
    | null
    | undefined,
): MediaInputKind | 'other' {
  if (!attachment) return 'other';
  const ext = attachmentExtension(attachment);
  const raw = (attachment.mediaType ?? '').trim();
  const rawBare = raw.split(';')[0]!.trim();
  const mediaType = normalizeMediaType(rawBare || null, ext);
  let bare = mediaType.split(';')[0]!.trim().toLowerCase();
  // 历史数据里的语义值（'pdf'/'video'/'audio'）或占位 MIME：按扩展名兜底
  if (bare === 'application/octet-stream' && ext) {
    bare = mimeFromExtension(ext).split(';')[0]!.trim().toLowerCase();
  }
  const legacy = raw.toLowerCase();
  if (legacy === 'pdf') return 'pdf';
  if (legacy === 'video') return 'video';
  if (legacy === 'audio') return 'audio';

  if (bare === 'application/pdf') return 'pdf';
  if (bare.startsWith('video/')) return 'video';
  if (bare.startsWith('audio/')) return 'audio';
  if (bare.startsWith('image/')) {
    return isVisionImageMediaType(bare) ? 'image' : 'other';
  }
  return 'other';
}

/** 媒体种类对应的英文展示名 */
export function mediaKindLabel(kind: MediaInputKind): string {
  switch (kind) {
    case 'image':
      return 'Image';
    case 'video':
      return 'Video';
    case 'audio':
      return 'Audio';
    case 'pdf':
      return 'PDF';
  }
}

/** 媒体种类对应的模型能力键 */
export function inputCapabilityOfMediaKind(
  kind: MediaInputKind,
): Exclude<InputCapability, 'text'> {
  return kind;
}
