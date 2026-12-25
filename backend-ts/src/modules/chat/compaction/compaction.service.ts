/**
 * 压缩服务（v1.3：压缩编排从 ISessionContext 彻底移出）
 *
 * 压缩能力完全自包含、可插拔：
 * - 决策（shouldCompress）+ 编排（compress）+ 摘要 Provider 工厂 + 持久化 + 插件事件
 * - 只依赖 CompactionDataSource 窄接口操作会话，不感知 ISessionContext
 * - 压缩模型解析（SK_MOD_COMPRESS_MODEL）与 LLM 摘要、DB 历史、事件广播全部内聚于此
 *
 * 压缩能力缝合层：压缩逻辑集中在本服务，
 * 会话（Session 等价物）只暴露数据，不含任何压缩语义。
 */
import { Injectable, Logger } from "@nestjs/common";
import {
  CompressionEngine,
  SummaryMode,
  resolveSummaryInputBudgetTokens,
  resolveSummaryMaxOutputTokens,
  SUMMARY_MAX_OUTPUT_TOKENS_DEFAULT,
} from "./compression-engine";
import type { SummaryDegradation } from "./compression-engine";
import { LLMSummaryProvider } from "./llm-summary.provider";
import { LLMService } from "../../llm-core/llm.service";
import { SettingsStorage } from "../../../common/utils/settings-storage.util";
import { ProviderFileStore } from "../../llm-core/provider-file.store";
import { toRuntimeProviderConfig } from "../../llm-core/utils/provider-runtime.util";
import { EventBusService } from "../../../common/events/event-bus.service";
import { buildSessionLlmParams } from "../session-llm-request.builder";
import type { StepBracketWriter } from "../step-recorder";
import type { ContextStatsPayload } from "../types/event-chunk.types";
import {
  SG_MODELS,
  SK_MOD_COMPRESS_MODEL,
} from "../../../constants/settings.constants";
import type { Message } from "../../../common/types/conversation.types";
import type { CompactionDataSource } from "./types";
import { resolveCompactionThresholdTokens } from "./window-budget";
import { CompactionCancelledError } from "./compaction-cancelled.error";
import type { ISessionContext } from "../session-context";
import {
  HOOKS,
  type BeforeCompactionPayload,
} from "../types/hooks.contract";

export interface CompressOptions {
  abortSignal?: AbortSignal;
  /** 强制压缩（溢出恢复/手动路径）：跳过阈值判断 */
  force?: boolean;
  /** 触发来源（事件/诊断用；降级阶梯对所有触发源统一开放） */
  reason?: 'auto' | 'manual' | 'overflow';
  /**
   * 主请求前缀缓存是否仍可复用（由协调器按"模型是否刚切换"判定）。
   * false/缺省 → 摘要走序列化拼接分支（历史思考块不入文本、截断工具结果），不再假装能命中前缀缓存。
   */
  useStablePrefix?: boolean;
  /**
   * 手动压缩的附加指令（`/compact <instructions>` 的自由文本）。
   * 只拼进摘要提示词的 Additional Instructions，不进对话历史、不落库。
   */
  instructions?: string;
  /**
   * 钩子 payload 来源：确认二级压缩（摘要/丢弃）后发 compaction.before 事件
   * （记忆同步等订阅者须先于摘要完成；事件通道为唯一机制，替代旧 onBeforeCompaction 回调穿透）
   */
  hook?: { sessionContext: ISessionContext };
}

/** 压缩编排结果：刷新后的请求列表 + 压缩结果信息（供调用方广播 compaction_summary） */
export interface CompressOutcome {
  messages: Message[];
  /** 是否发生了二级压缩（遮蔽+摘要/丢弃） */
  compacted: boolean;
  /**
   * 是否真正替换了会话 surface（compacted 且遮蔽数 > 0）。
   * 溢出恢复据此决定能否 retry（只有 surface 真被替换才重试原请求）；
   * 未替换（跳过/失败）时调用方必须保留原始 provider 错误。
   */
  replaced: boolean;
  /** 遮蔽消息条数（compacted 时 > 0） */
  shadowedCount: number;
  /** 未压缩原因（compacted=false 时给出；tier-disabled/below-threshold 由本服务产出） */
  skipReason?: string;
  /** 遮蔽末位（分界点）消息 id（persistCompaction 的 lastCompactedMessageId / 前端标记依据） */
  shadowedEndId?: string;
  /** 摘要消息 id（compaction_summary 事件占位标识） */
  summaryMessageId?: string;
  /** 摘要文本（DISABLED 模式为空串） */
  summary?: string;
  /** 摘要输入降级统计（为适配窗口剥离工具结果/思考或丢弃最旧轮次时给出） */
  degraded?: SummaryDegradation;
  /** 压缩运行结束后当前完整请求统计（live 广播压缩事件时携带，前端即时更新环形指示器） */
  contextStats?: ContextStatsPayload;
}

@Injectable()
export class CompactionService {
  private readonly logger = new Logger(CompactionService.name);

  constructor(
    private readonly compressionEngine: CompressionEngine,
    private readonly llmService: LLMService,
    private readonly settingsStorage: SettingsStorage,
    private readonly modelStore: ProviderFileStore,
    private readonly eventBus: EventBusService,
  ) {}

  /** 决策：token 压力是否达到压缩阈值 */
  async shouldCompress(ds: CompactionDataSource): Promise<boolean> {
    const total = await ds.getTokenCount();
    const window = ds.getEffectiveContextWindow();
    const ratio = total / window;
    const config = ds.getCompressionConfig();
    const triggerRatio = config.compressionTriggerRatio ?? 0.85;
    const thresholdTokens = resolveCompactionThresholdTokens(window, triggerRatio);
    this.logger.debug(
      `Token stats: ${total}/${window} (${(ratio * 100).toFixed(1)}%), trigger at ${triggerRatio}`,
    );
    return total >= thresholdTokens;
  }

  /**
   * 执行压缩编排：
   * pre_compact 事件 → 摘要 Provider 工厂（压缩模型解析+KV 前缀）→ CompressionEngine.execute
   * → DB 压缩历史 → memory.compacted 事件
   */
  async compress(
    ds: CompactionDataSource,
    opts: CompressOptions = {},
  ): Promise<CompressOutcome> {
    this.throwIfCancelled(opts.abortSignal);
    const config = ds.getCompressionConfig();
    // 档位关闭（enabled=false）：非 force 直接旁路（协调器已门控，此处防御）
    // 空跑也带占用：结果卡照常渲染，环形指示器同步到当前窗口（调小上限后不等到下一次请求）
    if (!opts.force && config.enabled === false) {
      this.logger.log('Skipping compression: disabled by compression tier');
      return {
        messages: await ds.getHistory(),
        compacted: false,
        replaced: false,
        shadowedCount: 0,
        skipReason: 'tier-disabled',
        contextStats: await ds.getContextStats(),
      };
    }
    const measurement = await ds.getTokenMeasurement();
    const currentTokens = measurement.totalTokens;
    this.throwIfCancelled(opts.abortSignal);
    const window = ds.getEffectiveContextWindow();
    // 触发 = 验收线（thresholdRatio；force 绕过）
    const thresholdTokens = resolveCompactionThresholdTokens(
      window,
      config.compressionTriggerRatio,
    );
    if (!opts.force && currentTokens < thresholdTokens) {
      this.logger.log(
        `Skipping compression: ${currentTokens} tokens < threshold ${thresholdTokens}`,
      );
      return {
        messages: await ds.getHistory(),
        compacted: false,
        replaced: false,
        shadowedCount: 0,
        skipReason: 'below-threshold',
        contextStats: await ds.getContextStats(),
      };
    }

    // 压缩账目诊断（只读，一行）：三方口径 + 保留预算。超限类问题靠这行定位
    // （视图口径 vs 展示口径 vs 前缀规模；锚点命中/被拒）。
    this.logCompactAccountDiagnostics(measurement, {
      currentTokens,
      window,
      triggerRatio: config.compressionTriggerRatio ?? 0.85,
      retainRatio: config.compressionRetainRatio ?? 0.16,
    });

    // resolveSummaryMode 在会话侧合并解析（session > agent > 全局），此处归一
    const summaryMode: SummaryMode = config.summaryMode ?? SummaryMode.DEFAULT;

    // 广播预压缩事件（摘要压缩即将开始，历史即将被遮蔽）
    this.eventBus.emit(HOOKS.MEMORY_PRE_COMPACT, {
      sessionId: ds.sessionId,
      timestamp: new Date().toISOString(),
    });

    // 摘要 Provider + 摘要输入硬预算（按**摘要模型窗口**计算）：
    // 压缩模型解析 + KV 前缀（prelude/tools 与主请求一致）
    const summaryRuntime =
      summaryMode === SummaryMode.DISABLED
        ? undefined
        : await this.buildSummaryRuntime(
            ds,
            opts.abortSignal,
            opts.useStablePrefix ?? true,
            config.compressionSummaryTokens,
          );
    this.throwIfCancelled(opts.abortSignal);

    const result = await this.compressionEngine.execute(ds.sessionId, {
      // 用户中止信号：阶段边界快速退出（中止后不落任何 compaction 写入）
      abortSignal: opts.abortSignal,
      // 引擎唯一数据源：请求消息列表（与主请求逐字节一致，含 reasoning 策略处理后）
      messages: await ds.getHistory(),
      // 统一 measurement：totalTokens 判阈值/预算，nodes 选边界，envelopeTokens 供 raw 摘要前缀
      measurement,
      contextWindow: window,
      triggerRatio: config.compressionTriggerRatio ?? 0.85,
      retainRatio: config.compressionRetainRatio ?? 0.16,
      // 摘要输入硬上限（摘要模型窗口 − 输出预留 − 安全余量）：超窗会话据此抬高保留量
      summaryInputBudgetTokens: summaryRuntime?.summaryInputBudgetTokens,
      // 摘要输入形态（raw=前缀缓存分支 / serialized=拼接分支）：预算循环按实际形态估算
      summaryInputFormat: summaryRuntime?.summaryInputFormat,
      // 手动压缩附加指令（/compact <instructions>）：只进摘要提示词，不落库
      ...(opts.instructions === undefined
        ? {}
        : { instructions: opts.instructions }),
      // 触发来源：manual 允许超窗时截断最旧遮蔽区（auto/溢出不截断）
      trigger: opts.reason ?? (opts.force ? 'manual' : 'auto'),
      // 手动/溢出路径：跳过触发判断（retain 仍按配置比例，不归零）
      force: opts.force ?? false,
      modelName: ds.getModelConfig().modelName,
      summaryProvider: summaryRuntime?.provider,
      summaryMode,
      // 压缩写经数据源窄接口（v1.4：引擎不再直插持久化；写入推进 store revision，读时重建快照）
      dataSource: ds,
      // 确认需要二级压缩后（引擎确认调用）：发 compaction.before 事件（parallel 等待订阅者
      // 完成——记忆同步是 LLM 轮次，须先于摘要；fail-open，失败不阻断压缩）
      onBeforeCompaction: opts.hook
        ? async () => {
            const payload: BeforeCompactionPayload = {
              sessionContext: opts.hook!.sessionContext,
              abortSignal: opts.abortSignal,
              summaryMode: config.summaryMode ?? SummaryMode.DEFAULT,
            };
            await this.eventBus.parallel(HOOKS.BEFORE_COMPACTION, payload);
          }
        : undefined,
      maxSummaryTokens: summaryRuntime?.maxSummaryTokens ?? SUMMARY_MAX_OUTPUT_TOKENS_DEFAULT,
    });
    this.logger.log(
      `[compaction] done: compacted=${result.compacted}, shadowed=${result.shadowedCount}`,
    );

    // 压缩后 surface：写入推进了 store revision，getHistory 触发快照按新 revision 重建
    const refreshed = await ds.getHistory();

    // 压缩后占用（两路径统一）：供 live 广播压缩事件，前端即时更新环形指示器
    const contextStats = await ds.getContextStats();
    // 压缩后占用留痕：压缩前实测 vs 压缩后结算值，供「压缩卡已出、环形指示器未动」对照
    this.logger.log(
      `[compaction] post before=${currentTokens} used=${contextStats.usedTokens} ` +
        `window=${contextStats.effectiveContextWindow} compacted=${result.compacted} shadowed=${result.shadowedCount}`,
    );

    // 广播压缩完成（供记忆缓存等模块清除状态；携带 sessionContext 供订阅者
    // 注入压缩后提醒——如 todo 遗忘防护）。压缩历史由 JSONL compaction 事件聚合，无 DB 写入。
    this.notifyCompacted(ds, result);

    return {
      messages: refreshed,
      compacted: result.compacted,
      replaced: result.compacted && result.shadowedCount > 0,
      shadowedCount: result.shadowedCount,
      ...(result.skipReason === undefined ? {} : { skipReason: result.skipReason }),
      shadowedEndId: result.shadowedEndId,
      summaryMessageId: result.summaryMessageId,
      summary: result.summary,
      ...(result.degraded === undefined ? {} : { degraded: result.degraded }),
      contextStats,
    };
  }

  // ─── 摘要 Provider 工厂 ───

  /**
   * 压缩账目诊断（只读，一行日志）：输出统一 measurement 口径——
   * surfaceTokens（system+tools+messages）、envelopeTokens、baseline（usage/estimated）、
   * surfaceDeltaTokens、totalTokens、headerHash 与锚点事实。
   */
  private logCompactAccountDiagnostics(
    measurement: import('../../../common/types/token-measurement.types').TokenMeasurement,
    input: {
      currentTokens: number;
      window: number;
      triggerRatio: number;
      retainRatio: number;
    },
  ): void {
    const retainTokensEst = Math.floor(
      Math.min(input.window, measurement.totalTokens) * input.retainRatio,
    );
    this.logger.log(
      `[compact.diag.account] reason=${measurement.reason}` +
        ` baseline=${measurement.baseline.kind}:${measurement.baseline.tokens}` +
        ` surfaceTokens=${measurement.surfaceTokens}` +
        ` envelope=${measurement.envelopeTokens.systemPrompt}+${measurement.envelopeTokens.tools}` +
        ` surfaceDelta=${measurement.surfaceDeltaTokens} total=${measurement.totalTokens}` +
        ` header=${measurement.headerHash.slice(0, 12)} msgs=${measurement.nodes.length}` +
        ` window=${input.window} triggerRatio=${input.triggerRatio} retainRatio=${input.retainRatio}` +
        ` retainTokensEst=${retainTokensEst} currentTokens=${input.currentTokens}` +
        (measurement.anchor
          ? ` anchor=${measurement.anchor.messageId}:${measurement.anchor.surfaceTokens}/${measurement.anchor.usageTotal}`
          : ''),
    );
  }

  /** 用户中止检查：压缩各阶段边界快速退出（与引擎内检查点同语义） */
  private throwIfCancelled(abortSignal?: AbortSignal): void {
    if (abortSignal?.aborted) {
      throw new CompactionCancelledError();
    }
  }

  /**
   * 构建摘要运行环境：
   * - provider：摘要模型 = SK_MOD_COMPRESS_MODEL 配置优先，回退会话当前模型
   * - maxSummaryTokens：摘要输出上限（思考与正文共用；缺省 32K，按模型 maxOutputTokens clamp）
   * - summaryInputBudgetTokens：摘要输入硬上限（按**摘要模型窗口**计算；超窗会话据此抬高保留量）
   * - summaryInputFormat：raw（前缀缓存可复用）/ serialized（模型刚切换或专用压缩模型）
   *
   * 分支判据：只有"摘要模型 = 会话模型，且上一次主请求也是该模型"时，请求前缀才可能命中
   * provider 的 warm prefix cache；否则按原消息发送只是徒增体积，改走序列化拼接。
   */
  private async buildSummaryRuntime(
    ds: CompactionDataSource,
    abortSignal: AbortSignal | undefined,
    useStablePrefix: boolean,
    compressionSummaryTokens?: number,
  ): Promise<{
    provider?: LLMSummaryProvider;
    maxSummaryTokens?: number;
    summaryInputBudgetTokens?: number;
    summaryInputFormat?: 'raw' | 'serialized';
  }> {
    const fallbackModel = ds.getModelConfig();
    const { model, dedicated } = await this.resolveCompressionModel(fallbackModel);
    if (!model?.modelName) return {};

    const system = ds.getSystemText();
    const tools = ds.getTools();
    // 专用压缩模型（不同模型/端点）没有主请求前缀可复用；模型刚切换同理。
    const usePrefix = useStablePrefix && !dedicated;
    const summaryInputFormat: 'raw' | 'serialized' = usePrefix
      ? 'raw'
      : 'serialized';

    // 前缀诊断：prefixed 模式 = 前缀（system+tools）+ 遮蔽区原消息 + 指令；
    // serialized 模式 = 单条 user 消息（指令 + 序列化对话），体积与实际发送形态相关。
    this.logger.log(
      `[compact.diag.prefix] mode=${summaryInputFormat} dedicated=${dedicated}` +
        ` systemChars=${system.length} tools=${tools.length} toolsJsonChars=${JSON.stringify(tools).length}`,
    );

    // 摘要输出上限：思考与正文共用同一 max_tokens（2000 会被思考吃光 → 空正文）。
    // 缺省 32K，按摘要模型声明的 maxOutputTokens 与 64K 上限收敛。
    const maxSummaryTokens = resolveSummaryMaxOutputTokens(
      compressionSummaryTokens,
      model.config?.maxOutputTokens,
    );
    // 摘要输入硬预算：摘要模型窗口 − 输出预留（摘要输出上限）− 安全余量 max(8K, 5%)。
    // 用**摘要模型自身**的窗口（专用压缩模型可能与会话模型不同）；网关计数差异由重试阶梯兜底。
    const summaryInputBudgetTokens = resolveSummaryInputBudgetTokens(
      model.config?.contextWindow,
      maxSummaryTokens,
    );
    this.logger.log(
      `[compact.diag.budget] modelWindow=${model.config?.contextWindow ?? 128000}` +
        ` summaryInputBudgetTokens=${summaryInputBudgetTokens}` +
        ` maxSummaryTokens=${maxSummaryTokens}` +
        ` mode=${summaryInputFormat} dedicated=${dedicated}`,
    );

    const provider = new LLMSummaryProvider(
      this.llmService,
      {
        modelName: model.modelName,
        provider: toRuntimeProviderConfig(model.provider),
        config: model.config,
        thinkingEfforts: model.thinkingEfforts,
      },
      {
        maxSummaryTokens,
        abortSignal,
        // 仅前缀缓存可复用时携带主请求前缀；序列化分支由 provider 组装单条 user 消息
        ...(usePrefix
          ? {
              prefix: {
                system,
                ...tools.length > 0 ? { tools } : {},
              },
            }
          : {}),
        // 专用压缩模型：buildParams 的 model/provider 来自会话主模型，需用摘要模型覆盖
        overrideModel: dedicated,
        // 复用主请求构建器：thinkingEffort/temperature/modelCapabilities 与主请求同源
        // → 前缀缓存最大命中（思考模式不一致会导致缓存失效）
        // 注：序列化分支会在 provider 内清掉 system/tools/thinkingEffort（无前缀可保）。
        // 注：生产注入的 ds 为 JsonlSessionContext（同时 implements ISessionContext + CompactionDataSource），
        // 运行时安全；此处仅类型窄化（builder 需 ISessionContext 的多个读取方法）。
        buildParams: (messages) =>
          buildSessionLlmParams(ds as unknown as import('../session-context').ISessionContext, {
            messages,
            purpose: 'compaction',
            stream: true,
            maxTokens: maxSummaryTokens,
            // 摘要输入已是序列化文本：不把 tool-result.images 展开成图片消息，
            // 避免图片 token 挤占摘要预算（图片以 [image ...] 文本标记保留语义）
            deriveToolResultImages: false,
          }),
        // 轨迹：摘要调用留痕（ds 运行时为 JsonlSessionContext，具备 step 写入面）
        stepWriter: typeof (ds as Partial<StepBracketWriter>).appendStepStart === 'function'
          ? (ds as unknown as StepBracketWriter)
          : undefined,
      },
    );
    return { provider, maxSummaryTokens, summaryInputBudgetTokens, summaryInputFormat };
  }

  /** 压缩模型解析：SK_MOD_COMPRESS_MODEL 配置优先，回退会话模型；dedicated=是否指向不同模型 */
  private async resolveCompressionModel(
    fallbackModel: any,
  ): Promise<{ model: any; dedicated: boolean }> {
    const compressionModelId = await this.settingsStorage.getSettingValue(
      SG_MODELS,
      SK_MOD_COMPRESS_MODEL,
      null,
    );
    if (!compressionModelId) return { model: fallbackModel, dedicated: false };
    try {
      const model = this.modelStore.findModel(compressionModelId);
      if (model) {
        const dedicated = compressionModelId !== fallbackModel?.id;
        this.logger.debug(
          `Using dedicated compression model: ${model.modelName}` +
            (dedicated ? '' : ' (same as session model)'),
        );
        return { model, dedicated };
      }
    } catch (error) {
      this.logger.error(`Failed to load compression model:`, error);
    }
    return { model: fallbackModel, dedicated: false };
  }

  // ─── 持久化与事件 ───

  /** 压缩完成后：DB 压缩历史 + 插件缓存失效事件（memory.compacted） */
  /** 广播压缩完成事件（仅摘要/丢弃路径；纯裁剪无历史条目，不广播） */
  private notifyCompacted(
    ds: CompactionDataSource,
    result: { compacted: boolean; summary?: string; shadowedEndId?: string },
  ): void {
    if (!result.compacted) return;
    this.eventBus.emit(HOOKS.MEMORY_COMPACTED, {
      sessionId: ds.sessionId,
      sessionContext: ds,
      timestamp: new Date().toISOString(),
    });
  }
}