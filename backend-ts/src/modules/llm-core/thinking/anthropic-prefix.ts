/**
 * Anthropic thinking 前缀绑定摘要。
 *
 * Anthropic 的 thinking signature 不是“思考文本的校验和”，而是绑定
 * “产生该 thinking 时的请求前缀”（system + tools + 该 assistant 之前的
 * 全部消息）。只要前缀发生变化（压缩、工具结果裁剪、system/tools 变更、
 * 图片卸载），旧签名就不再匹配，整个请求会被上游 400 拒绝。
 *
 * 本模块在每次请求前按消息顺序计算链式 SHA-256：
 *
 *   d0     = sha256(seed || 0x00 || stableStringify(身份 + system + tools))
 *   d(i+1) = sha256(d(i) || 0x00 || stableStringify(project(messages[i])))
 *
 * `digests[i]` 是第 i 条消息之前的前缀摘要；assistant 消息在生成成功时把
 * 本次请求的 `finalDigest` 写入 metadata，下一轮与 `digests[i]` 比较：
 * 缺失或不一致 → 视为 stale，丢弃签名并降级为可见文本。
 *
 * 投影刻意排除 metadata / signature / redactedData / timing / 附件 base64：
 * - 签名本身不参与哈希，避免“删掉一条签名导致后面全部级联失配”；
 * - `data:` 附件只取 mediaType/name/bytes，避免每轮哈希整段 base64。
 */

import { createHash } from 'crypto';
import type {
  ContentBlock,
  FileRef,
  Message,
} from '../../../common/types/conversation.types';
import type { ToolDefinition } from '../../tools/interfaces/tool-provider.interface';

export const ANTHROPIC_PREFIX_DIGEST_VERSION = 1;

const DIGEST_SEED = `guada/anthropic-prefix/v${ANTHROPIC_PREFIX_DIGEST_VERSION}`;

/**
 * 确定性 JSON 序列化：对象键递归排序、数组保序、undefined 省略。
 * tools 的 JSON Schema 与消息投影共用同一规则，避免键序抖动造成误判。
 */
export function stableStringify(value: unknown): string {
  return JSON.stringify(normalizeForStringify(value) ?? null);
}

function normalizeForStringify(value: unknown): unknown {
  if (
    value === undefined ||
    typeof value === 'function' ||
    typeof value === 'symbol'
  ) {
    return undefined;
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => normalizeForStringify(item) ?? null);
  }
  const source = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(source).sort()) {
    const normalized = normalizeForStringify(source[key]);
    if (normalized !== undefined) out[key] = normalized;
  }
  return out;
}

function chain(previous: string, value: unknown): string {
  return createHash('sha256')
    .update(previous)
    .update('\0')
    .update(stableStringify(value))
    .digest('hex');
}

/**
 * 附件稳定引用：优先 url；data URL 只取 mediaType/name/bytes（不哈希内容）。
 * 同一 data URL 的字节变化不会被摘要发现，这是刻意接受的性能取舍。
 */
function canonicalAttachment(ref: FileRef): Record<string, unknown> {
  const url = typeof ref.url === 'string' ? ref.url : '';
  const isDataUrl = url.startsWith('data:');
  return {
    mediaType: ref.mediaType ?? '',
    bytes: typeof ref.bytes === 'number' ? ref.bytes : 0,
    ...(ref.name ? { name: ref.name } : {}),
    ...(url && !isDataUrl ? { url } : {}),
    ...(isDataUrl ? { inline: true } : {}),
  };
}

function projectBlock(block: ContentBlock): unknown {
  switch (block.type) {
    case 'text':
      return { t: 'text', text: block.text };
    case 'reasoning':
      return { t: 'reasoning', text: block.summary };
    case 'tool-call':
      return {
        t: 'tool-call',
        id: block.toolCallId,
        name: block.name,
        args: block.arguments,
      };
    case 'tool-result':
      return {
        t: 'tool-result',
        id: block.toolCallId,
        name: block.name,
        content: block.content,
        error: block.isError === true,
        ...(block.images?.length
          ? { images: block.images.map(canonicalAttachment) }
          : {}),
        ...(block.files?.length
          ? { files: block.files.map(canonicalAttachment) }
          : {}),
      };
    case 'image':
      return { t: 'image', attachment: canonicalAttachment(block.attachment) };
    case 'file':
      return { t: 'file', attachment: canonicalAttachment(block.attachment) };
    default:
      return { t: (block as { type?: string }).type ?? 'unknown' };
  }
}

function projectMessage(msg: Message): unknown {
  return {
    role: msg.role,
    blocks: msg.content.map(projectBlock),
  };
}

export interface AnthropicPrefixInput {
  providerId?: string;
  model?: string;
  system?: string | null;
  tools?: ToolDefinition[] | null;
  messages: Message[];
}

export interface AnthropicPrefixDigests {
  /** digests[i] = 第 i 条消息之前的请求前缀摘要 */
  digests: string[];
  /** 全部输入消息之后的前缀摘要（写入本次新 assistant 消息） */
  finalDigest: string;
}

export function computeAnthropicPrefixDigests(
  input: AnthropicPrefixInput,
): AnthropicPrefixDigests {
  let digest = chain(DIGEST_SEED, {
    version: ANTHROPIC_PREFIX_DIGEST_VERSION,
    providerId: input.providerId ?? '',
    model: input.model ?? '',
    system: input.system ?? null,
    tools: input.tools ?? null,
  });

  const digests: string[] = [];
  for (const msg of input.messages) {
    digests.push(digest);
    digest = chain(digest, projectMessage(msg));
  }
  return { digests, finalDigest: digest };
}

/** 该消息是否有可回放的签名 thinking（用于判断修复重试是否有意义） */
export function hasSignedAnthropicThinking(messages: Message[]): boolean {
  return messages.some((msg) => {
    if (msg.role !== 'assistant') return false;
    const signature = msg.metadata?.signature;
    const redactedData = msg.metadata?.redactedData;
    return (
      (typeof signature === 'string' && signature.length > 0) ||
      typeof redactedData === 'string'
    );
  });
}

/**
 * 该端点是否需要主动校验 thinking 签名与前缀的绑定。
 *
 * 实测：官方 Anthropic 会校验；DeepSeek 的 Anthropic 端点、第三方中转站都接受
 * 前缀变化后的签名。主动校验在后者上只会把仍然可用的思考提前丢掉（压缩后保留的
 * 思考既不发、又占预算），因此默认只对官方形态启用：
 * 模型名含 `claude`，或端点是官方 `*.anthropic.com`。
 *
 * 显式 compat（true/false）优先于启发式；其余端点靠「签名被拒 → 去掉签名重试一次」
 * 的修复路径兜底（见 anthropic.adapter 的 chatCompletion）。
 */
export function shouldEnforceAnthropicPrefixBinding(input: {
  model?: string | null;
  apiUrl?: string | null;
  compat?: { prefixBoundThinkingSignatures?: boolean } | null;
}): boolean {
  const override = input.compat?.prefixBoundThinkingSignatures;
  if (typeof override === 'boolean') return override;
  if ((input.model ?? '').toLowerCase().includes('claude')) return true;
  return isOfficialAnthropicHost(input.apiUrl);
}

function isOfficialAnthropicHost(apiUrl: string | null | undefined): boolean {
  if (!apiUrl) return false;
  try {
    const host = new URL(apiUrl).hostname.toLowerCase();
    return host === 'anthropic.com' || host.endsWith('.anthropic.com');
  } catch {
    return false;
  }
}
