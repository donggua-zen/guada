/**
 * 压缩策略档位（内置预设）
 *
 * 档位一次性决定：是否压缩（enabled）、触发阈值（triggerRatio）、
 * 保留尾预算（retainRatio）、摘要模式（summaryMode，含是否跑记忆同步影子轮）。
 * 会话侧（jsonl-session-context.buildCompactionConfig）把档位折算为
 * CompactionConfig{enabled, compressionTriggerRatio, compressionRetainRatio, summaryMode}，
 * 引擎/协调器只消费折算结果，不感知档位概念——调整数值只改本表。
 *
 * 存量兼容（读时映射，不写库）：
 * - 旧配置无 compressionTier：summaryMode==='disabled' → OFF；其余 → 默认档。
 * - 旧"保守"档（conservative）已下线：并入统一策略（与默认档同值），不迁移存储值。
 */
import { SummaryMode } from './compression-engine';

export enum CompressionTier {
  /**
   * 关闭自动压缩：自动路径（一级裁剪 + 阈值摘要）旁路。
   * 手动 /compact 与超窗恢复仍可经 force 执行——此时没有摘要模型，直接丢弃早期历史。
   */
  OFF = 'off',
  /** 统一策略：较早触发（85%）、压完保留 16%（存量值为 'aggressive'） */
  STANDARD = 'aggressive',
}

/** 缺省档位（旧配置映射与非法值回退目标）：统一策略 */
export const DEFAULT_COMPRESSION_TIER = CompressionTier.STANDARD;

/** 档位预设 */
export interface TierPreset {
  /** 是否启用压缩（OFF=false：自动/溢出路径旁路） */
  enabled: boolean;
  /** 触发阈值（占用/有效窗口 ≥ 此比例触发） */
  triggerRatio: number;
  /** 压缩保留尾预算（遮蔽区之外原样保留） */
  retainRatio: number;
  /** 摘要模式（MEMORY_SYNC 含压缩前记忆同步影子轮） */
  summaryMode: SummaryMode;
}

/**
 * ⚠️ 压缩前影子轮次的开关点（当前**禁用**）
 *
 * 各档的 summaryMode 都取 FAST（= 照常摘要、不跑影子轮次）：影子轮次会在摘要前串行插入
 * 最多 5 轮 LLM 调用，拉长压缩耗时，且其交互不入库、不发 SSE，只能靠
 * `<workspace>/.guada/logs/compression.jsonl` 审计。禁用后长期记忆改由模型在普通回合里
 * 用文件工具自行维护（索引与维护指南每回合注入，见 builtins/memory.plugin.ts）。
 *
 * FAST 与 MEMORY_SYNC 在引擎里除"是否触发 onBeforeCompaction"外零行为差异
 * （summaryProvider、摘要 prompt、保留比例均相同；见 compression-engine.ts 的 mode 使用）。
 * 重新启用 = 把下列预设置回 SummaryMode.MEMORY_SYNC（MemorySyncService 与路径牢笼代码保留休眠）。
 */
export const COMPRESSION_TIER_PRESETS: Record<CompressionTier, TierPreset> = {
  [CompressionTier.OFF]: {
    enabled: false,
    // 关闭档不参与门控；比值与统一策略一致，避免"关闭档数值"被误读成另一套策略
    triggerRatio: 0.85,
    retainRatio: 0.16,
    summaryMode: SummaryMode.DISABLED,
  },
  [CompressionTier.STANDARD]: {
    enabled: true,
    triggerRatio: 0.85,
    retainRatio: 0.16,
    summaryMode: SummaryMode.FAST,
  },
};

export function isCompressionTier(value: unknown): value is CompressionTier {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(COMPRESSION_TIER_PRESETS, value)
  );
}

/**
 * 解析智能体 settings.memory 的压缩档位：
 * ① 旧"保守"值 → 统一策略（并入默认档，不再单独生效）；
 * ② 合法档位 → 用之；③ 旧 summaryMode==='disabled' → OFF；④ 否则默认档。
 */
export function resolveCompressionTier(memory: any): CompressionTier {
  if (memory?.compressionTier === 'conservative') {
    return CompressionTier.STANDARD;
  }
  if (isCompressionTier(memory?.compressionTier)) {
    return memory.compressionTier;
  }
  if (memory?.summaryMode === 'disabled') {
    return CompressionTier.OFF;
  }
  return DEFAULT_COMPRESSION_TIER;
}
