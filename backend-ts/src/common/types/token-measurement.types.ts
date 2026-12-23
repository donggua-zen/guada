/**
 * 统一 token 计量类型（单一测量模型：surface + 锚点 baseline + signed delta）。
 *
 * 一次测量基于一个会话快照 revision：
 * - surfaceTokens：当前完整请求 surface（systemPrompt + tools + 消息节点）的本地估算；
 * - baseline：锚点基准（provider usage 或同锚点完整启发式价格）；
 * - surfaceDeltaTokens：当前 surface 相对锚点 surface 的有符号重计价；
 * - totalTokens = max(0, baseline.tokens + surfaceDeltaTokens)，作为唯一占用/压缩口径。
 */
import type { StreamUsage } from './stream-chunk.types';

/** assistant metadata 上的锚点事实（仅日志/回放记账，不发往 LLM） */
export interface TokenAnchorMeta {
  version: 1;
  /** 生成该 assistant 的完整请求 header 规范指纹 */
  headerHash: string;
  /** 该 assistant 响应落库后的完整 surface 本地定价（system + tools + 消息 + assistant 输出） */
  surfaceTokens: number;
}

/** 回放态保存的最新成功请求锚点 */
export interface TokenAnchor {
  messageId: string;
  headerHash: string;
  surfaceTokens: number;
  usage: StreamUsage;
}

/** 逐消息节点定价（顺序与可见视图一致，供压缩选边界） */
export interface TokenSurfaceNode {
  index: number;
  messageId: string;
  turnId?: string | null;
  tokens: number;
}

export interface TokenMeasurementBaseline {
  kind: 'usage' | 'estimated';
  tokens: number;
  usage?: StreamUsage;
}

export type TokenMeasurementReason =
  | 'usage'
  | 'anchor-usage-below-heuristic'
  | 'estimated-no-anchor'
  | 'estimated-header-mismatch';

export interface TokenMeasurement {
  revision: number;
  headerHash: string;
  reason: TokenMeasurementReason;
  baseline: TokenMeasurementBaseline;
  surfaceDeltaTokens: number;
  totalTokens: number;
  /** 当前完整请求 surface：systemPrompt + tools + 消息节点 */
  surfaceTokens: number;
  envelopeTokens: {
    systemPrompt: number;
    tools: number;
  };
  /** 仅消息节点（不含 system/tools），供压缩按消息选保留边界 */
  nodes: TokenSurfaceNode[];
  /** 诊断用锚点事实 */
  anchor?: {
    messageId: string;
    headerHash: string;
    surfaceTokens: number;
    usageTotal: number;
  };
}
