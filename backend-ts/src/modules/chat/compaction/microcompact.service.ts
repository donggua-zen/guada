/**
 * 微压缩服务（一级编排：本地裁剪，无 LLM 调用）
 *
 * 流程：档位门控 → 统一压缩阈值 → 纯计划（microcompact.ts）→ 收益门槛 → start → 写入 → 占用锚点 → end。
 * - 档位 off（enabled=false）：与自动 LLM 压缩一起关闭（手动压缩仍可走二级）。
 * - 统一阈值：与二级 LLM 压缩共用 floor(effectiveWindow × compressionTriggerRatio)。
 * - 收益门槛：按当前 compressionRetainRatio 估算计划压缩量，裁剪收益需 >= 其 1/3
 *   （并保留 MICROCOMPACT_MIN_TOKEN_SAVINGS 绝对下限），且裁剪后必须真正低于统一阈值；
 *   任一不满足都不写库/不发事件，由协调器直接转二级压缩，避免小裁剪破坏前缀缓存后又做摘要。
 * - 事件与 LLM 压缩一致（compression_start/end），携带 tier='micro' 供前端区分。
 * - 写入：工具结果裁剪逐条 message/prune；思考剥离写一条 thinking/prune 分界事件
 *   （throughMessageId + 前缀整段剥离，避免逐消息事件膨胀）。随后 recordContextAnchor
 *   结算占用（否则 provider 增量口径会抵消裁剪收益，占用不降）。
 * - 失败 fail-open：微压缩异常不阻断回合；已发 start 时补 compression_error。
 */
import { Injectable, Logger } from '@nestjs/common';
import { TokenMeterService } from '../token-meter.service';
import type { CompactionDataSource, CompressionSaving } from './types';
import type { ISessionContext } from '../session-context';
import type {
  CompressionEndEvent,
  CompressionErrorEvent,
  CompressionStartEvent,
  ContextStatsPayload,
} from '../types/event-chunk.types';
import {
  buildMicrocompactPlan,
  computeRequiredPruneSavings,
  MICROCOMPACT_MIN_TOKEN_SAVINGS,
  type MicrocompactMessage,
} from './microcompact';
import { buildCompactionErrorRecord } from './compaction-error.util';
import { resolveCompactionThresholdTokens } from './window-budget';

export type MicrocompactSkipReason =
  | 'tier-disabled'
  | 'below-threshold'
  | 'nothing-to-do'
  | 'below-min-savings'
  | 'insufficient-savings'
  | 'still-above-threshold'
  | 'cancelled'
  | 'failed';

export interface MicrocompactOutcome {
  applied: boolean;
  reason?: MicrocompactSkipReason;
  /** 本次写入的工具结果裁剪条数 */
  toolPruneCount?: number;
  /** 本次剥离思考的消息数 */
  thinkingStripCount?: number;
  /** 估算总节省 token */
  totalTokenSavings?: number;
  /** 计划估算节省 token（未达门槛时也返回，供诊断） */
  plannedTokenSavings?: number;
  /** 本次所需的最小收益（token） */
  requiredTokenSavings?: number;
  /** 预计裁剪后的占用（用于判断是否仍超阈值） */
  projectedAfterTokens?: number;
  /** 压缩后占用（供事件与调用方复用） */
  contextStats?: ContextStatsPayload;
}

@Injectable()
export class MicrocompactService {
  private readonly logger = new Logger(MicrocompactService.name);

  constructor(private readonly tokenMeter: TokenMeterService) {}

  /** 微压缩主入口（agent PRE_STEP 每步调用；只做本地计算与写库，无 LLM 调用） */
  async maybeMicrocompact(
    context: ISessionContext,
    opts: {
      abortSignal?: AbortSignal;
      /**
       * 二级自动压缩是否仍可作为后续路径（false=熔断/不可用）。
       * 为 false 时降级回旧的最小收益规则，避免两级都不执行。
       */
      compactionEscalationAvailable?: boolean;
    } = {},
  ): Promise<MicrocompactOutcome> {
    const ds = context as unknown as CompactionDataSource;
    const config = ds.getCompressionConfig();
    // 档位 off：自动两级全关（手动压缩不受此门控）
    if (config.enabled === false) return { applied: false, reason: 'tier-disabled' };

    // 与二级 LLM 压缩共用同一阈值：达到阈值后由收益门槛决定走一级裁剪还是二级摘要
    const thresholdTokens = resolveCompactionThresholdTokens(
      ds.getEffectiveContextWindow(),
      config.compressionTriggerRatio,
    );
    const beforeTokens = await ds.getTokenCount();
    if (beforeTokens < thresholdTokens) return { applied: false, reason: 'below-threshold' };
    if (opts.abortSignal?.aborted) return { applied: false, reason: 'cancelled' };

    const modelName = ds.getModelConfig().modelName;
    const messages = (await ds.getHistory()) as MicrocompactMessage[];
    const plan = await buildMicrocompactPlan({
      messages,
      estimateTextTokens: (text) => this.tokenMeter.estimateTextTokens(modelName, text),
    });
    const escalationAvailable = opts.compactionEscalationAvailable !== false;
    const retainRatio = config.compressionRetainRatio ?? 0.2;
    const requiredSavings = escalationAvailable
      ? computeRequiredPruneSavings(beforeTokens, retainRatio)
      : MICROCOMPACT_MIN_TOKEN_SAVINGS;
    const projectedAfterTokens = Math.max(0, beforeTokens - plan.totalTokenSavings);
    if (plan.entries.length === 0 && !plan.thinkingStrip) {
      return {
        applied: false,
        reason: 'nothing-to-do',
        plannedTokenSavings: 0,
        requiredTokenSavings: requiredSavings,
        projectedAfterTokens: beforeTokens,
      };
    }
    const insufficientSavings = plan.totalTokenSavings < requiredSavings;
    // 二级可用时，裁剪后必须真正降到统一阈值以下才选择“只裁剪不摘要”；
    // 否则直接放弃裁剪转二级压缩，避免裁后仍超阈值再次触发压缩、造成两次缓存失效。
    const stillAboveThreshold =
      escalationAvailable && projectedAfterTokens >= thresholdTokens;
    if (insufficientSavings || stillAboveThreshold) {
      const reason = insufficientSavings
        ? escalationAvailable
          ? 'insufficient-savings'
          : 'below-min-savings'
        : 'still-above-threshold';
      this.logger.debug(
        `[micro] skipped: savings ${plan.totalTokenSavings} (required ${requiredSavings}), ` +
          `projectedAfter=${projectedAfterTokens}, threshold=${thresholdTokens} ` +
          `(beforeTokens=${beforeTokens}, retainRatio=${retainRatio}, escalationAvailable=${escalationAvailable}, reason=${reason})`,
      );
      return {
        applied: false,
        reason,
        plannedTokenSavings: plan.totalTokenSavings,
        requiredTokenSavings: requiredSavings,
        projectedAfterTokens,
      };
    }

    // 计划与门槛全部通过后才上报（避免每步闪烁"压缩中"占位卡）
    await context.publishStream({
      type: 'compression_start',
      reason: 'auto',
      tier: 'micro',
    } as CompressionStartEvent);

    try {
      for (const entry of plan.entries) {
        await ds.appendPrune({
          messageId: entry.messageId,
          newContent: entry.newContent,
          prunedBytes: entry.prunedBytes,
          strategy: entry.strategy,
          prunedTokens: entry.prunedTokens,
        });
      }
      // 思考剥离：一条分界事件覆盖整段前缀（旧逐消息 message/prune 仅回放兼容）
      if (plan.thinkingStrip) {
        await ds.appendThinkingPrune({
          throughMessageId: plan.thinkingStrip.throughMessageId,
          ...(plan.thinkingStrip.throughTurnId === undefined
            ? {}
            : { throughTurnId: plan.thinkingStrip.throughTurnId }),
          strippedTurns: plan.thinkingStrip.strippedTurns,
          strippedMessages: plan.thinkingStrip.strippedMessages,
          prunedBytes: plan.thinkingStrip.prunedBytes,
          prunedTokens: plan.thinkingStrip.prunedTokens,
        });
      }
      const savings: CompressionSaving[] = [
        ...plan.entries
          .filter((entry) => entry.prunedTokens > 0)
          .map((entry) => ({ index: entry.index, tokens: entry.prunedTokens })),
        ...(plan.thinkingStrip?.savings.filter((entry) => entry.tokens > 0) ?? []),
      ];
      // 占用锚点：与 compaction.service 的纯裁剪路径同范式
      // （锚点之前的节省需显式扣减，否则 provider 增量口径抵消裁剪收益）
      await ds.recordContextAnchor?.({ beforeTokens, savings });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`[micro] failed (fail-open): ${message}`);
      // 真实失败落一条 compaction/error（live 卡片与 replay 按 seq 去重）；
      // 本地存储写入失败时二次写入可能同样失败，落库失败仍要 fail-open。
      const record = buildCompactionErrorRecord(error, {
        trigger: 'auto',
        tier: 'micro',
      });
      let errorSeq: number | undefined;
      try {
        errorSeq = await ds.appendCompactionError?.(record);
      } catch (persistError) {
        this.logger.warn(
          `[micro] failed to persist error event: ${persistError instanceof Error ? persistError.message : String(persistError)}`,
        );
      }
      await context.publishStream({
        type: 'compression_error',
        error: message,
        ...(errorSeq === undefined ? {} : { seq: errorSeq }),
        errorKind: record.errorKind,
        trigger: 'auto',
        tier: 'micro',
        ...(record.status === undefined ? {} : { status: record.status }),
        ...(record.retryAfterMs === undefined ? {} : { retryAfterMs: record.retryAfterMs }),
      } as CompressionErrorEvent);
      return { applied: false, reason: 'failed' };
    }

    const contextStats = await ds.getContextStats();
    // 先落"本次运行结果"（一条 compaction/result），再广播：
    // 卡片是"一次运行一张"，位置由事件在回合内的 seq 顺序决定；message/prune 是逐条
    // 内容改写记录（一次运行 N 条），没有运行标识，无法聚合成一张卡，只做回放时的内容应用。
    // 落库失败不阻断广播（live 仍能看到卡片，只是回放不重建）。
    let resultSeq: number | undefined;
    try {
      resultSeq = await ds.appendCompactionResult?.({
        reason: 'auto',
        tier: 'micro',
        pruneEvents: plan.toolPruneCount,
        thinkingStrippedCount: plan.thinkingStripCount,
        compacted: false,
      });
    } catch (persistError) {
      this.logger.warn(
        `[micro] failed to persist result event: ${persistError instanceof Error ? persistError.message : String(persistError)}`,
      );
    }
    await context.publishStream({
      type: 'compression_end',
      reason: 'auto',
      tier: 'micro',
      pruneEvents: plan.toolPruneCount,
      thinkingStrippedCount: plan.thinkingStripCount,
      compacted: false,
      ...(resultSeq === undefined ? {} : { seq: resultSeq }),
      contextStats,
    } as CompressionEndEvent);
    this.logger.log(
      `[micro] applied: toolPrune=${plan.toolPruneCount}, thinkingStrip=${plan.thinkingStripCount}, savings=${plan.totalTokenSavings}`,
    );
    return {
      applied: true,
      toolPruneCount: plan.toolPruneCount,
      thinkingStripCount: plan.thinkingStripCount,
      totalTokenSavings: plan.totalTokenSavings,
      plannedTokenSavings: plan.totalTokenSavings,
      requiredTokenSavings: requiredSavings,
      projectedAfterTokens,
      contextStats,
    };
  }
}
