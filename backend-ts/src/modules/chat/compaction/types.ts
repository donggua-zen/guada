/**
 * 压缩能力契约（v1.3：压缩与会话彻底解耦）
 *
 * - CompactionConfig：合并后的压缩配置（会话侧负责设置合并，压缩侧只消费）
 * - CompactionDataSource：会话向压缩能力暴露的窄接口——压缩侧（CompactionService/协调器）
 *   只依赖此接口操作会话，ISessionContext 不再承载任何压缩方法（Session 无压缩语义）。
 *
 * 数据流：
 * - 引擎输入 = getHistory()（请求消息列表，与主请求逐字节一致，不含 prelude）
 * - 压缩后返回 = getHistory()（写入推进 store revision；下次读取按 revision 重建快照）
 * - KV 前缀 = getSystemText() + getTools()（与主请求一致的 system/工具定义）
 * - 压缩后 surface = getHistory()（读时按 revision 重建）
 */
import type { Message } from '../../../common/types/conversation.types';
import type { ToolDefinition } from '../../tools/interfaces/tool-provider.interface';
import type { ModelConfig } from '../session-context';
import type { TokenMeasurement } from '../../../common/types/token-measurement.types';
import type { SummaryDegradation, SummaryMode } from './compression-engine';
import type {
  CompactionErrorData,
  CompactionResultData,
  ThinkingPruneData,
  ToolImagePruneData,
} from '../../../common/persistence/types';

/** 合并后的压缩配置（档位折算产物） */
export interface CompactionConfig {
  /** 压缩总开关（关闭档=false：自动/溢出路径旁路；缺省视为启用，向后兼容） */
  enabled?: boolean;
  /** 触发 = 验收线（默认 0.8；prune 后 < 0.8 即达标，不触发 LLM） */
  compressionTriggerRatio?: number;
  /** 压缩保留尾预算（默认 0.2；遮蔽区之外原样保留） */
  compressionRetainRatio?: number;
  /**
   * 摘要输出上限覆盖（max_tokens）。思考与正文共用同一上限，缺省 32768，
   * 并按摘要模型声明的 maxOutputTokens 与 64K 上限收敛（见 resolveSummaryMaxOutputTokens）。
   */
  compressionSummaryTokens?: number;
  /** 兼容遗留：旧"目标线"不再承担验收/保留语义，仅保留字段防配置破坏 */
  compressionTargetRatio?: number;
  summaryMode?: SummaryMode;
}

/** 微压缩写载荷（MicrocompactService 经 CompactionDataSource.appendPrune 落库；strategy 区分工具裁剪/思考剥离） */
export interface PruneWrite {
  messageId: string;
  newContent: string;
  prunedBytes?: number;
  strategy?: string;
  prunedTokens?: number;
}

/** 二级遮蔽写载荷（分界点 id + 条数；遮蔽必为头部连续前缀，不再离散 id 清单） */
export interface CompactWrite {
  /** 遮蔽末位（分界点）消息 id——前端标记"已压缩"的唯一依据 */
  shadowedEndId: string;
  /** 遮蔽消息条数（replayer O(1) 头删除、快照播种 splice 依据） */
  shadowedCount: number;
  summary: string;
  mode?: string;
  usage?: import('../../../common/types/stream-chunk.types').StreamUsage;
  /** 摘要输入降级统计（剥离/丢弃过内容时写入；随 compaction/summary 持久化供前端摘要卡展示） */
  degraded?: SummaryDegradation;
}

/** 会话向压缩能力暴露的窄数据源接口 */
export interface CompactionDataSource {
  readonly sessionId: string;
  /** 原始对话历史（压缩引擎输入，与主请求逐字节一致，不含 system/插件提示） */
  getHistory(): Promise<Message[]>;
  /** 逐消息 token（与 getHistory() 同序；供压缩预算 O(1) 取值，避免逐条估算） */
  getPerMessageTokens(): Promise<number[]>;
  /** 会话模型配置（压缩模型解析的回退目标） */
  getModelConfig(): ModelConfig;
  /** 统一 token 测量（surface + 锚点 baseline + signed delta） */
  getTokenMeasurement(): Promise<TokenMeasurement>;
  /** 兼容取数：等价于 getTokenMeasurement().totalTokens */
  getTokenCount(): Promise<number>;
  /** 有效上下文窗口 */
  getEffectiveContextWindow(): number;
  /** 会话上下文统计聚合（占用 + 窗口 + 视图消息数 + 细分），压缩后广播事件统一取数 */
  getContextStats(): Promise<{
    usedTokens: number;
    effectiveContextWindow: number;
    messageCount: number;
    breakdown: import('../../../common/persistence/message-store.interface').TokenBreakdown;
  }>;
  /** 合并后的压缩配置 */
  getCompressionConfig(): CompactionConfig;
  /** KV 前缀：system 提示词文本（与主请求 envelope 一致） */
  getSystemText(): string;
  /** KV 前缀：工具定义（与主请求一致） */
  getTools(): ToolDefinition[];
  // ─── 压缩写（v1.4：写路径与读路径同层解耦，引擎不再直插持久化）───
  /** 微压缩写入（工具结果裁剪）：落库 + 快照 revision 推进（惰性全量重建） */
  appendPrune(data: PruneWrite): Promise<void>;
  /** 思考剥离分界写入：一条事件覆盖前缀（落库 + 快照 revision 推进）。
   *  @returns 写入后事件 seq（诊断/去重键） */
  appendThinkingPrune(data: ThinkingPruneData): Promise<number>;
  /** 工具截图批量移出请求上下文（一次操作一条事件；落库 + 快照 revision 推进）。
   *  后端实现为 JsonlSessionContext；不支持该能力的测试数据源可缺省。
   *  @returns 写入后事件 seq（live 事件卡去重键） */
  appendToolImagePrune?(data: ToolImagePruneData): Promise<number>;
  /** 压缩失败记录：写一条独立 compaction/error（真实失败才调用，取消不落库）。
   *  @returns 写入后事件 seq（live 事件卡去重键）；不支持的测试数据源可缺省。 */
  appendCompactionError?(data: CompactionErrorData): Promise<number>;
  /** 压缩运行结果：写一条独立 compaction/result（一次运行一条，卡片按 seq 建）。
   *  @returns 写入后事件 seq（live 事件卡与回放对齐键）；不支持的测试数据源可缺省。 */
  appendCompactionResult?(data: CompactionResultData): Promise<number>;
  /** 二级遮蔽写入：落库（写入推进 store revision；下次读取按 revision 重建快照）。
   *  @returns 摘要消息 id + 写入后版本号 */
  appendCompact(
    data: CompactWrite,
  ): Promise<{ summaryMessageId: string; endSeq: number }>;
  /** 纯裁剪（微压缩/工具截图裁剪）后的展示用 context/stats 写入（不带锚点语义）。 */
  recordPostPruneStats?(opts?: { beforeTokens?: number }): Promise<void>;
}