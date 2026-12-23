/**
 * 请求 header 规范指纹（token 锚点可比性判据）。
 *
 * 只有当前请求的完整形态与锚点请求完全一致（provider / protocol / model /
 * thinking / 采样参数 / system / tools / 能力与路径变换）时，provider usage
 * 才能作为锚点基准。用稳定序列化（递归排序对象 key）后 SHA-256 得到指纹，
 * 避免 schema key 顺序漂移导致误判。
 */
import { createHash } from 'crypto';

export interface TokenRequestHeaderInput {
  providerId?: string;
  providerProtocol?: string;
  modelName?: string;
  thinkingEffort?: string;
  temperature?: number;
  topP?: number;
  frequencyPenalty?: number;
  maxTokens?: number;
  systemText: string;
  tools: ReadonlyArray<{
    name: string;
    description?: string;
    parameters?: unknown;
  }>;
  workspaceDir?: string | null;
  capabilities?: {
    supportsImageInput?: boolean;
    supportsVideoInput?: boolean;
    supportsAudioInput?: boolean;
    supportsPdfInput?: boolean;
    reasoningCapable?: boolean;
    replayReasoningHistory?: boolean;
  };
}

function normalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => normalizeValue(item));
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const next = record[key];
      if (next !== undefined) out[key] = normalizeValue(next);
    }
    return out;
  }
  return value;
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(normalizeValue(value));
}

export function buildCanonicalRequestHeader(
  input: TokenRequestHeaderInput,
): Record<string, unknown> {
  const caps = input.capabilities ?? {};
  return {
    providerId: input.providerId ?? '',
    providerProtocol: input.providerProtocol ?? '',
    modelName: input.modelName ?? '',
    thinkingEffort: input.thinkingEffort ?? '',
    params: {
      temperature: input.temperature ?? null,
      topP: input.topP ?? null,
      frequencyPenalty: input.frequencyPenalty ?? null,
      maxTokens: input.maxTokens ?? null,
    },
    systemText: input.systemText ?? '',
    tools: (input.tools ?? []).map((tool) => ({
      name: tool.name ?? '',
      description: tool.description ?? '',
      parameters: tool.parameters ?? null,
    })),
    workspaceDir: input.workspaceDir ?? '',
    capabilities: {
      supportsImageInput: !!caps.supportsImageInput,
      supportsVideoInput: caps.supportsVideoInput !== false,
      supportsAudioInput: !!caps.supportsAudioInput,
      supportsPdfInput: !!caps.supportsPdfInput,
      reasoningCapable: !!caps.reasoningCapable,
      replayReasoningHistory: caps.replayReasoningHistory !== false,
    },
  };
}

export function hashCanonicalRequestHeader(
  input: TokenRequestHeaderInput,
): string {
  const canonical = buildCanonicalRequestHeader(input);
  return createHash('sha256').update(stableStringify(canonical)).digest('hex');
}
