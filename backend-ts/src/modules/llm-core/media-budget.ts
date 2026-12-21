/**
 * 请求级媒体字节预算（wire 视图裁剪，provider 无关）
 *
 * 问题：工具产出图（浏览器截图 / 桌面截图 / image_view）单张已被转码到 150KB 预算内，
 * 但**张数没有上限**；音视频/PDF 附件体积更大。存储层把 FileRef 挂在 tool-result
 * 或 file 块，请求边界展开后 adapter 每轮把**全部历史媒体**重新转 base64 塞进请求体。
 * token 计量对图片固定按 1500/张估算，压缩触发线是窗口的 0.9——一张 1M 窗口的会话
 * 可以带着上百张截图、请求体几十 MB，却永远触发不了压缩，直到撞上 provider/网关的
 * HTTP body 限制（413）。
 *
 * 本模块按**字节**做总账，与 token 预算正交：
 * - 最新一条真实用户消息的媒体受保护（用户刚发的媒体不应该被丢弃）；
 * - 但单文件超过按类型上限（image 20 / video 30 / audio 20 / pdf 20 MiB）时，
 *   即使受保护也降级为带路径的文本占位（避免必然 413 的请求）；
 * - 只改本次请求的 wire 副本，存储层原样保留（历史与前端展示不变）。
 *
 * 位置：必须排在 expandToolResultMedia 之后——非原生工具媒体已展开为顶层
 * image/file 块；原生媒体仍留在 tool-result.images/files 内，这里按
 * nativeToolResultMedia 一并统计与淘汰。与 ensureToolPairing 同层——
 * 只改本次请求视图，不写回存储。
 *
 * 压力状态（shrinkMediaBudgetForSession）：上游真的返回 413 时，把该会话的预算对半砍并
 * 重试一次（见 compaction-coordinator 的 request_error 恢复路径）。状态放模块级 Map 并带
 * TTL，不污染 ISessionContext 接口，风格对齐 coordinator 现有的 overflowRetries。
 */
import { Logger } from '@nestjs/common';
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

/** 默认请求媒体预算（MiB）：40 MiB 总账 */
export const DEFAULT_REQUEST_MEDIA_BUDGET_MB = 40;
/** 默认请求媒体预算（字节） */
export const DEFAULT_REQUEST_MEDIA_BUDGET_BYTES =
  DEFAULT_REQUEST_MEDIA_BUDGET_MB * 1024 * 1024;
/** 压力收缩的下限：低于此值再收缩没有意义（约 10 张图），交由上游错误兜底 */
export const MIN_REQUEST_MEDIA_BUDGET_BYTES = 2 * 1024 * 1024;
/** 压力状态 TTL：上游 413 恢复后一段时间内保持收紧，避免立刻反弹回原预算 */
export const MEDIA_BUDGET_PRESSURE_TTL_MS = 120_000;

/** 按媒体类型的单文件上限（MiB） */
export const MEDIA_FILE_LIMIT_MB: Record<MediaInputKind, number> = {
  image: 20,
  video: 30,
  audio: 20,
  pdf: 20,
};

/** 协议级单请求收紧上限：Gemini inlineData 请求总上限约 20MiB */
const PROTOCOL_MEDIA_BUDGET_CAP_MB: Record<string, number> = {
  gemini: 20,
};

/**
 * 淘汰边界的量化粒度（相对保留容量的比例）。
 *
 * 为什么需要量化：按「最新的、恰好填满预算的那一截」精确保留时，每新增一张图就会把
 * 最旧的一张挤成占位，裁剪点每轮前移一格。前缀缓存只能命中第一个差异点之前的部分——
 * 而差异点正好落在保留图片区的起点，于是**每次请求都要重发全部保留图片**（最贵的那部分）。
 *
 * 改为把淘汰数向上取整到**绝对下标**的整数倍：边界落在固定的下标上，追加新图不会移动它，
 * 于是连续若干次请求的 wire 逐字节一致（缓存可覆盖包含图片在内的整段历史），
 * 直到累计新图把最小淘汰数推过下一条边界才整体跳一格。
 *
 * 量化步长 = 保留容量 × 本比例。0.25 ⇒ 每 4 次请求约跳 1 次，最差仍保留约 3/4 的容量。
 * 注意：不能用「最少淘汰数 + 固定余量」——那个余量会随最少淘汰数一起每轮 +1，等于没锚定。
 */
export const MEDIA_BUDGET_EVICTION_OVERSHOOT = 0.25;

const logger = new Logger('MediaBudget');

function readIntEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  const parsed = raw === undefined ? NaN : Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

/** 默认请求媒体预算（字节）：env CHAT_REQUEST_MEDIA_BUDGET_MB，夹在 1..256 MiB */
export function getRequestMediaBudgetBytes(): number {
  return (
    readIntEnv('CHAT_REQUEST_MEDIA_BUDGET_MB', DEFAULT_REQUEST_MEDIA_BUDGET_MB, 1, 256) *
    1024 *
    1024
  );
}

/** 协议级预算收紧上限；无特殊限制返回 undefined */
export function getProtocolMediaBudgetCapBytes(
  protocol?: string | null,
): number | undefined {
  if (!protocol) return undefined;
  const mb = PROTOCOL_MEDIA_BUDGET_CAP_MB[protocol.trim().toLowerCase()];
  return mb ? mb * 1024 * 1024 : undefined;
}

/** 某类媒体的单文件上限（字节） */
export function getMediaFileLimitBytes(
  kind: MediaInputKind,
  overrides?: Partial<Record<MediaInputKind, number>>,
): number {
  const override = overrides?.[kind];
  if (typeof override === "number" && Number.isFinite(override) && override > 0) {
    return override;
  }
  return MEDIA_FILE_LIMIT_MB[kind] * 1024 * 1024;
}

// ─── 会话级压力状态 ───

interface MediaBudgetPressure {
  bytes: number;
  expiresAt: number;
}

const pressureBySession = new Map<string, MediaBudgetPressure>();

/**
 * 当前生效的媒体预算：无压力记录（或已过期）时用默认值，否则用收缩后的值。
 * 过期记录顺手清理，避免长时间运行的进程累积。
 */
export function getMediaBudgetBytesForSession(
  sessionId: string,
  nowMs: number = Date.now(),
): number {
  const pressure = pressureBySession.get(sessionId);
  if (!pressure) return getRequestMediaBudgetBytes();
  if (pressure.expiresAt <= nowMs) {
    pressureBySession.delete(sessionId);
    return getRequestMediaBudgetBytes();
  }
  return pressure.bytes;
}

/**
 * 上游报「请求体过大」后收缩该会话的预算（对半砍）。
 * @returns 新的预算字节；已到下限时返回 null（调用方保留原始错误，不再重试）
 */
export function shrinkMediaBudgetForSession(
  sessionId: string,
  nowMs: number = Date.now(),
): number | null {
  const current = getMediaBudgetBytesForSession(sessionId, nowMs);
  const next = Math.floor(current / 2);
  if (next < MIN_REQUEST_MEDIA_BUDGET_BYTES) return null;
  pressureBySession.set(sessionId, {
    bytes: next,
    expiresAt: nowMs + MEDIA_BUDGET_PRESSURE_TTL_MS,
  });
  return next;
}

/** 清除压力状态（模型/窗口变化、会话结束后调用；不改变正在进行中的请求） */
export function clearMediaBudgetPressure(sessionId: string): void {
  pressureBySession.delete(sessionId);
}

// ─── 投影 ───

export interface MediaBudgetProjectionOptions {
  /** 本次请求允许的媒体总字节；缺省读 env */
  maxMediaBytes?: number;
  /** 会话工作目录（占位文案里解析模型可读的绝对路径用） */
  workspaceDir?: string | null;
  /** 是否保护最后一条真实用户消息的媒体（默认 true） */
  preserveLatestUserMedia?: boolean;
  /**
   * 淘汰量化的过冲比例（0..0.9，默认 MEDIA_BUDGET_EVICTION_OVERSHOOT）。
   * 0 = 精确填充（缓存不友好）；越大越省缓存但单次多丢图。测试可注入。
   */
  evictionOvershoot?: number;
  /** 按媒体类型的单文件上限覆盖（字节；测试注入用，缺省用 MEDIA_FILE_LIMIT_MB） */
  maxFileBytesByKind?: Partial<Record<MediaInputKind, number>>;
  /**
   * 协议原生 tool result 支持的媒体类型；缺省不限制（仅在 tool-result 中统计
   * 声明为原生的类型，已展开到隐藏 user 的媒体作为顶层块正常统计）。
   */
  nativeToolResultMedia?: readonly MediaInputKind[];
}

export interface MediaBudgetProjectionResult {
  messages: Message[];
  /** 被替换为占位的 image 块数量（兼容旧字段） */
  omittedImageCount: number;
  /** 预算内保留的 image 块数量（兼容旧字段） */
  retainedImageCount: number;
  /** 被替换为占位的全部媒体数量（image/video/audio/pdf） */
  omittedMediaCount: number;
  /** 预算内保留的全部媒体数量 */
  retainedMediaCount: number;
  /** 全部媒体按 base64 计的字节数 */
  totalMediaBytes: number;
  /** 实际进入请求的媒体字节数 */
  projectedMediaBytes: number;
  /** 生效的预算 */
  maxMediaBytes: number;
  /**
   * 被替换为占位的媒体清单（下标 + 占位文本；omittedMediaCount 的明细版）。
   * builder 把 messageIndex 映射到消息 id 后作为 mediaOverlay 随参数带出，
   * 供轨迹 step 事件落盘（标注「模型该次请求看到的是占位而非媒体」）。
   */
  omittedRefs: MediaBudgetOmittedRef[];
}

/** 一条被占位替换的媒体（messageIndex 相对投影输入数组；placeholder 为替换文本） */
export interface MediaBudgetOmittedRef {
  messageIndex: number;
  blockIndex: number;
  /** 媒体种类；image 兼容旧轨迹，新类型为 video/audio/pdf */
  mediaKind: MediaInputKind;
  placeholder: string;
}

type MediaSlot = 'image-block' | 'file-block' | 'tool-image' | 'tool-file';

interface MediaBlockRef {
  messageIndex: number;
  blockIndex: number;
  slot: MediaSlot;
  attachmentIndex: number;
  mediaKind: MediaInputKind;
  attachment: FileRef;
  requestBytes: number;
  fileBytes: number;
  protected: boolean;
  oversize: boolean;
}

function mediaRefKey(ref: {
  messageIndex: number;
  blockIndex: number;
  slot: MediaSlot;
  attachmentIndex: number;
}): string {
  return `${ref.messageIndex}:${ref.blockIndex}:${ref.slot}:${ref.attachmentIndex}`;
}

/**
 * base64 编码后的字符数（= 请求体里占的字节数，ASCII 单字节）。
 * bytes 是落盘体积；解码后重新编码的 base64 长度由它唯一确定。
 */
function base64LengthFor(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  return Math.ceil(bytes / 3) * 4;
}

/** data URL 近似原始字节数 */
function rawBytesFromDataUrl(dataUrl: string): number {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) return 0;
  return Math.floor(((dataUrl.length - comma - 1) * 3) / 4);
}

/** 一个媒体块在请求体里的近似字节数 + 原始文件体积 */
function mediaBlockSizes(
  kind: MediaInputKind,
  attachment: FileRef,
): { requestBytes: number; fileBytes: number } {
  const url = attachment?.url;
  if (url?.startsWith('data:')) {
    return {
      requestBytes: url.length,
      fileBytes: rawBytesFromDataUrl(url),
    };
  }
  const bytes = attachment?.bytes;
  if (typeof bytes === 'number' && bytes > 0) {
    return { requestBytes: base64LengthFor(bytes), fileBytes: bytes };
  }
  // 既无字节数又无 data URL（远程 http 链接）：按一个保守中位值计，避免零成本漏算
  const conservative = kind === 'video' ? 5 * 1024 * 1024 : 200 * 1024;
  return {
    requestBytes: base64LengthFor(conservative),
    fileBytes: conservative,
  };
}

interface ExtractedMediaSlot {
  slot: MediaSlot;
  attachmentIndex: number;
  kind: MediaInputKind;
  attachment: FileRef;
}

/**
 * 从块提取媒体槽位：
 * - 顶层 image/file 块（slot: image-block/file-block）
 * - tool-result.images / tool-result.files（原生保留在 tool result 的媒体）
 */
function extractMediaSlots(
  block: ContentBlock,
  nativeToolResultMedia?: ReadonlySet<MediaInputKind>,
): ExtractedMediaSlot[] {
  if (block.type === 'image') {
    return [
      {
        slot: 'image-block',
        attachmentIndex: 0,
        kind: 'image',
        attachment: block.attachment,
      },
    ];
  }
  if (block.type === 'file') {
    const kind = mediaKindOfAttachment(block.attachment);
    if (kind === 'video' || kind === 'audio' || kind === 'pdf') {
      return [
        {
          slot: 'file-block',
          attachmentIndex: 0,
          kind,
          attachment: block.attachment,
        },
      ];
    }
    return [];
  }
  if (block.type === 'tool-result') {
    const slots: ExtractedMediaSlot[] = [];
    (block.images ?? []).forEach((attachment, attachmentIndex) => {
      if (nativeToolResultMedia && !nativeToolResultMedia.has('image')) return;
      slots.push({
        slot: 'tool-image',
        attachmentIndex,
        kind: 'image',
        attachment,
      });
    });
    (block.files ?? []).forEach((attachment, attachmentIndex) => {
      const kind = mediaKindOfAttachment(attachment);
      if (
        kind === 'image' ||
        kind === 'video' ||
        kind === 'audio' ||
        kind === 'pdf'
      ) {
        if (nativeToolResultMedia && !nativeToolResultMedia.has(kind)) return;
        slots.push({
          slot: 'tool-file',
          attachmentIndex,
          kind,
          attachment,
        });
      }
    });
    return slots;
  }
  return [];
}

/** 最后一条真实用户消息（source.kind === 'user'）的下标；找不到返回 -1 */
function findLatestRealUserMessageIndex(messages: readonly Message[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role === 'user' && message.source.kind === 'user') return i;
  }
  return -1;
}

/**
 * 占位文案：保留路径，模型可按需回看。
 * 与 media-projection 的占位同构——不内联 base64，只给模型一个可用的工具入口。
 */
function mediaOmittedText(
  kind: MediaInputKind,
  attachment: FileRef,
  workspaceDir: string | null,
  oversize: boolean,
): string {
  const visiblePath = resolveModelVisiblePath(attachment, {
    workspaceDir,
  });
  if (kind === 'image') {
    const pathInfo = visiblePath
      ? ` Image file path: ${visiblePath}. Call image_view with this path if you need to look at it again.`
      : '';
    const reason = oversize
      ? 'file exceeds the per-file media limit'
      : 'to keep the request body under the media budget';
    return `[Image omitted from this request ${reason}.${pathInfo}]`;
  }
  const label = mediaKindLabel(kind);
  const pathInfo = visiblePath
    ? kind === 'pdf'
      ? ` PDF file path: ${visiblePath}. Call doc_parse with this path if you need to inspect it again.`
      : ` ${label} file path: ${visiblePath}.`
    : ` No readable file path is available for this ${kind}.`;
  const reason = oversize
    ? `file exceeds the per-file media limit (${MEDIA_FILE_LIMIT_MB[kind]}MiB)`
    : 'to keep the request body under the media budget';
  return `[${label} omitted from this request ${reason}.${pathInfo}]`;
}

/**
 * 决定从最旧端淘汰多少项媒体（淘汰后必须真的装得下）。
 *
 * @param evictable 可淘汰媒体（旧→新顺序）
 * @param availableBytes 保护媒体之外剩余的预算
 * @param overshoot 过冲比例（0..0.9）
 */
function resolveEvictCount(
  evictable: readonly MediaBlockRef[],
  availableBytes: number,
  overshoot: number,
): number {
  if (evictable.length === 0) return 0;
  const minEvict = minEvictCount(evictable, availableBytes);
  if (minEvict <= 0) return 0;

  // 步长 = 保留容量 × 比例：决定"每隔约几步才跳一次边界"，也决定单次最多多丢多少项
  const keeping = evictable.length - minEvict;
  const ratio = Math.min(0.9, Math.max(0, overshoot));
  const step = Math.max(1, Math.round(keeping * ratio));
  // 关键：量化的是**绝对下标****，不是"最少淘汰数 + 余量"。
  const boundary = Math.ceil(minEvict / step) * step;
  return Math.min(evictable.length, boundary);
}

/**
 * 求最小淘汰数 k，使得 evictable[k..] 的字节和 ≤ availableBytes。
 * 返回 evictable.length 表示全部淘汰（仍装不下受保护媒体时由调用方放行）。
 */
function minEvictCount(
  evictable: readonly MediaBlockRef[],
  availableBytes: number,
): number {
  let suffix = 0;
  let k = evictable.length;
  for (let i = evictable.length - 1; i >= 0; i--) {
    suffix += evictable[i]!.requestBytes;
    if (suffix > availableBytes) {
      k = i + 1;
      break;
    }
    k = i;
  }
  return k;
}

function emptyResult(
  messages: readonly Message[],
  maxMediaBytes: number,
): MediaBudgetProjectionResult {
  return {
    messages: messages as Message[],
    omittedImageCount: 0,
    retainedImageCount: 0,
    omittedMediaCount: 0,
    retainedMediaCount: 0,
    totalMediaBytes: 0,
    projectedMediaBytes: 0,
    maxMediaBytes,
    omittedRefs: [],
  };
}

/**
 * 按字节预算裁剪请求视图里的媒体（image + video/audio/pdf file 块）。
 *
 * 纯函数：不改入参，淘汰项生成一个新消息对象；没有任何媒体块时原样返回入参（零拷贝）。
 * 预算内 → 原样返回。超预算 → 保留受保护的最新用户媒体，其余从新到旧贪心装入；
 * 单文件超过类型上限时即使受保护也降级为占位。
 */
export function projectMessagesForMediaBudget(
  messages: readonly Message[],
  opts: MediaBudgetProjectionOptions = {},
): MediaBudgetProjectionResult {
  const maxMediaBytes = opts.maxMediaBytes ?? getRequestMediaBudgetBytes();
  const overshoot = opts.evictionOvershoot ?? MEDIA_BUDGET_EVICTION_OVERSHOOT;

  const refs: MediaBlockRef[] = [];
  const messagesWithMedia = new Set<number>();
  const nativeToolResultSet = opts.nativeToolResultMedia
    ? new Set(opts.nativeToolResultMedia)
    : undefined;
  messages.forEach((message, messageIndex) => {
    message.content.forEach((block, blockIndex) => {
      for (const slot of extractMediaSlots(block, nativeToolResultSet)) {
        const { requestBytes, fileBytes } = mediaBlockSizes(
          slot.kind,
          slot.attachment,
        );
        refs.push({
          messageIndex,
          blockIndex,
          slot: slot.slot,
          attachmentIndex: slot.attachmentIndex,
          mediaKind: slot.kind,
          attachment: slot.attachment,
          requestBytes,
          fileBytes,
          protected: false,
          oversize:
            fileBytes >
            getMediaFileLimitBytes(slot.kind, opts.maxFileBytesByKind),
        });
        messagesWithMedia.add(messageIndex);
      }
    });
  });

  if (refs.length === 0) {
    return emptyResult(messages, maxMediaBytes);
  }

  const latestUserIndex =
    opts.preserveLatestUserMedia === false
      ? -1
      : findLatestRealUserMessageIndex(messages);
  if (latestUserIndex >= 0) {
    for (const ref of refs) {
      if (ref.messageIndex === latestUserIndex) ref.protected = true;
    }
  }

  const totalMediaBytes = refs.reduce((sum, ref) => sum + ref.requestBytes, 0);
  const hasOversize = refs.some((ref) => ref.oversize);
  if (totalMediaBytes <= maxMediaBytes && !hasOversize) {
    return {
      messages: messages as Message[],
      omittedImageCount: 0,
      retainedImageCount: refs.filter((r) => r.mediaKind === 'image').length,
      omittedMediaCount: 0,
      retainedMediaCount: refs.length,
      totalMediaBytes,
      projectedMediaBytes: totalMediaBytes,
      maxMediaBytes,
      omittedRefs: [],
    };
  }

  // 受保护媒体超出全部预算时也不能丢（用户刚发的媒体），直接放行——由上游错误兜底。
  // 但单文件超类型上限的受保护媒体例外：必然 413，改为带路径占位。
  const retained = new Set<string>();
  let remainingBytes = maxMediaBytes;
  for (const ref of refs) {
    if (!ref.protected || ref.oversize) continue;
    retained.add(mediaRefKey(ref));
    remainingBytes -= ref.requestBytes;
  }

  // 可淘汰媒体：排除受保护与超限项，保持消息顺序（旧→新）。
  // 淘汰总是从最旧的一端开始，因此保留集合 = 可淘汰序列的一个后缀。
  const evictable = refs.filter((ref) => !ref.protected && !ref.oversize);
  const evictCount = resolveEvictCount(evictable, remainingBytes, overshoot);
  for (let i = evictCount; i < evictable.length; i++) {
    const ref = evictable[i]!;
    retained.add(mediaRefKey(ref));
  }

  const workspaceDir = opts.workspaceDir ?? null;
  const omittedRefs: MediaBudgetOmittedRef[] = [];

  const placeholderFor = (ref: MediaBlockRef): string => {
    const placeholder = mediaOmittedText(
      ref.mediaKind,
      ref.attachment,
      workspaceDir,
      ref.oversize,
    );
    omittedRefs.push({
      messageIndex: ref.messageIndex,
      blockIndex: ref.blockIndex,
      mediaKind: ref.mediaKind,
      placeholder,
    });
    return placeholder;
  };

  const refsByBlock = new Map<
    string,
    { images: MediaBlockRef[]; files: MediaBlockRef[] }
  >();
  for (const ref of refs) {
    const key = `${ref.messageIndex}:${ref.blockIndex}`;
    const entry = refsByBlock.get(key) ?? { images: [], files: [] };
    if (ref.slot === 'tool-image' || ref.slot === 'tool-file') {
      entry[ref.slot === 'tool-image' ? 'images' : 'files'].push(ref);
    }
    refsByBlock.set(key, entry);
  }

  const messagesWithBudget = messages.map((message, messageIndex) => {
    if (!messagesWithMedia.has(messageIndex)) return message;
    const content: ContentBlock[] = message.content.map((block, blockIndex) => {
      if (block.type === 'tool-result') {
        const blockRefs = refsByBlock.get(`${messageIndex}:${blockIndex}`);
        if (!blockRefs) return block;
        const retainedKey = (ref: MediaBlockRef) => mediaRefKey(ref);
        const next: ToolResultBlock = { ...block };
        const omissions: string[] = [];
        let changed = false;

        if (blockRefs.images.length > 0) {
          const omitted = blockRefs.images.filter(
            (ref) => !retained.has(retainedKey(ref)),
          );
          if (omitted.length > 0) {
            changed = true;
            for (const ref of omitted) omissions.push(placeholderFor(ref));
            const omittedIndexes = new Set(omitted.map((r) => r.attachmentIndex));
            const keptImages = (block.images ?? []).filter(
              (_attachment, index) => !omittedIndexes.has(index),
            );
            if (keptImages.length > 0) next.images = keptImages;
            else delete next.images;
          }
        }
        if (blockRefs.files.length > 0) {
          const omitted = blockRefs.files.filter(
            (ref) => !retained.has(retainedKey(ref)),
          );
          if (omitted.length > 0) {
            changed = true;
            for (const ref of omitted) omissions.push(placeholderFor(ref));
            const omittedIndexes = new Set(omitted.map((r) => r.attachmentIndex));
            const keptFiles = (block.files ?? []).filter(
              (_attachment, index) => !omittedIndexes.has(index),
            );
            if (keptFiles.length > 0) next.files = keptFiles;
            else delete next.files;
          }
        }
        if (!changed) return block;
        next.content = `${next.content}${next.content ? '\n' : ''}${omissions.join('\n')}`;
        return next;
      }

      const slots = extractMediaSlots(block);
      if (slots.length === 0) return block;
      const ref = refs.find(
        (item) =>
          item.messageIndex === messageIndex &&
          item.blockIndex === blockIndex &&
          item.slot !== 'tool-image' &&
          item.slot !== 'tool-file',
      );
      if (!ref) return block;
      if (retained.has(mediaRefKey(ref))) return block;
      return {
        type: 'text',
        text: placeholderFor(ref),
      };
    });
    return { ...message, content };
  });

  const retainedMedia = refs.filter((ref) => retained.has(mediaRefKey(ref)));
  const projectedMediaBytes = retainedMedia.reduce(
    (sum, ref) => sum + ref.requestBytes,
    0,
  );
  if (omittedRefs.length === 0) {
    return {
      messages: messages as Message[],
      omittedImageCount: 0,
      retainedImageCount: refs.filter((r) => r.mediaKind === 'image').length,
      omittedMediaCount: 0,
      retainedMediaCount: retained.size,
      totalMediaBytes,
      projectedMediaBytes,
      maxMediaBytes,
      omittedRefs: [],
    };
  }

  const omittedImageCount = omittedRefs.filter(
    (ref) => ref.mediaKind === 'image',
  ).length;
  const retainedImageCount = retainedMedia.filter(
    (ref) => ref.mediaKind === 'image',
  ).length;

  logger.warn(
    `[media-budget] omitted ${omittedRefs.length}/${refs.length} media ` +
      `(images ${omittedImageCount}, retained ${retained.size}, media ${(projectedMediaBytes / 1024 / 1024).toFixed(1)}MiB ` +
      `of ${(totalMediaBytes / 1024 / 1024).toFixed(1)}MiB, budget ${(maxMediaBytes / 1024 / 1024).toFixed(1)}MiB)`,
  );

  return {
    messages: messagesWithBudget,
    omittedImageCount,
    retainedImageCount,
    omittedMediaCount: omittedRefs.length,
    retainedMediaCount: retained.size,
    totalMediaBytes,
    projectedMediaBytes,
    maxMediaBytes,
    omittedRefs,
  };
}
