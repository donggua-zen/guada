/**
 * JSONL 持久化 — 会话上下文（JSONL 版）
 *
 * 实现 ISessionContext 接口，消息持久化经 MESSAGE_STORE_TOKEN 注入的 IMessageStore 驱动。
 * 能力与 persistent-session-context.ts（DB 版）对齐：
 * - 设置合并（会话 > 智能体）、模型解析、插件决议、提示词拼接（system/插件/tools）
 * - 细粒度 Token 统计 + provider 真值锚点
 * - 运行模式切换检测（system 注入块）、reasoning content 策略、KIMI 兼容
 * - 压缩接入统一 CompressionEngine（一级裁剪 prune）
 */
import { Inject, Logger, Optional } from '@nestjs/common';
import {
  ISessionContext,
  ModelConfig,
  ModelFeature,
  SessionSandboxMode,
  GetMessagesOptions,
} from './session-context';
import {
  IMessageStore,
  MESSAGE_STORE_TOKEN,
} from '../../common/persistence/message-store.interface';
import {
  hasProviderPromptUsage,
  isTokenAnchorMeta,
} from '../../common/persistence/usage-metadata.util';
import type {
  TokenAnchor,
  TokenAnchorMeta,
  TokenMeasurement,
  TokenMeasurementBaseline,
  TokenMeasurementReason,
  TokenSurfaceNode,
} from '../../common/types/token-measurement.types';
import { providerUsageTotal } from '../../common/utils/usage-total.util';
import { hashCanonicalRequestHeader } from './token-request-header.util';
import type { Message, FileRef, ContentBlock } from '../../common/types/conversation.types';
import { TokenBreakdown, TurnFinish } from './interfaces';
import { AUTO_DURABLE_FRAMES, persistAutoDurableFrame } from './stream-durability';
import { ProviderFileStore } from '../llm-core/provider-file.store';
import { PluginManager } from '../plugins/plugin.manager';
import { PluginAgentRegistry } from '../plugins/registry/plugin-agent.registry';
import { SessionStreamManager } from './session-stream.manager';
import { PromptAssembler } from '../plugins/prompt-assembler.service';
import { WorkspaceService } from '../../common/services/workspace.service';
import { turnApprovalMemory } from '../../common/services/turn-approval-memory';
import { sudoPasswordMemory } from '../../common/services/sudo-password-memory';
import { TokenMeterService } from './token-meter.service';
import { generateOrderedMessageId } from '../../common/utils/ordered-id.util';
import { ID_PREFIXES, mintId } from '../../common/utils/id.util';
import {
  CompactionConfig,
  CompactionDataSource,
  CompactWrite,
  PruneWrite,
} from './compaction/types';
import type {
  CompactionErrorData,
  CompactionResultData,
  Envelope,
  StepEndData,
  StepStartData,
  ThinkingPruneData,
  ToolImagePruneData,
} from '../../common/persistence/types';
import {
  COMPRESSION_TIER_PRESETS,
  resolveCompressionTier,
} from './compaction/compression-tiers';
import { resolveContextWindowBudget } from './compaction/window-budget';
import { ToolExecutor } from '../tools/tool-executor.service';
import { toRuntimeProviderConfig } from '../llm-core/utils/provider-runtime.util';
import { resolveEffectiveInputCapabilities } from '../llm-core/utils/model-capabilities.util';
import type { MediaInputKind } from '../llm-core/utils/model-capabilities.util';
import type { AdapterRegistry } from '../llm-core/adapter-registry.service';
import { resolveSessionModel } from './session-model.resolver';
import {
  clampThinkingEffort,
  defaultThinkingEffort,
} from '../llm-core/thinking/thinking-effort-policy';
import type { ThinkingEffort } from '../llm-core/thinking/thinking-vocabulary';
import { ResolvedPluginInfo } from '../plugins/types/plugin.types';
import { KnowledgeBaseService } from '../knowledge-base/knowledge-base.service';
import type { ToolPolicy } from '../../common/types/tool-policy';
import { applyToolPolicy } from '../plugins/utils/tool-policy.util';
import { RemoteBindingStateService } from '../remote-workspace/remote-binding-state.service';
import { SESSION_STORE_TOKEN } from './session-store.facade';
import type { SessionStoreFacade } from './session-store.facade';
import { pickTitleInput } from './session-title.util';
import { mintPlanModeEpoch } from '../../common/utils/plan-mode-epoch.util';
import { normalizeSandboxMode } from '../../common/services/sandbox-policy';
import { wrapSystemReminder } from '../../common/utils/system-reminder.util';
import { ASSISTANT_AGENT_ID } from '../personal-assistant/personal-assistant.constants';
import { ASSISTANT_SYSTEM_PROMPT } from '../personal-assistant/personal-assistant.prompt';
import {
  ASSISTANT_FIXED_AGENTS_CONFIG,
  buildAssistantFixedRoleConfig,
  buildAssistantFixedSkillsConfig,
} from '../personal-assistant/personal-assistant.fixed-policy';
import {
  pickBaselineUserMessage,
  resolveBindingBaseline,
} from './injection-baseline.util';
import {
  TransformContext,
  createDefaultMessageTransformPipeline,
} from './message-transform.pipeline';

/**
 * 合并后的会话设置（与 DB 版一致）
 */
interface EffectiveSettings {
  systemPrompt: string;
  thinkingEffort?: string;
  memory: any;
  maxTokensLimit?: number | null;
  plugins?: any;
  skills?: Record<string, boolean>;
  agents?: Record<string, boolean>;
  attachments?: Record<string, string[]>;
  sandboxMode?: string;
  /** 计划模式（协作状态，正交于 sandboxMode；布尔而非档位） */
  planEnabled?: boolean;
  /** 计划周期标识：完整提醒按周期只落一份 */
  planModeEpoch?: string | null;
  referencedKbs?: string[];
  modelName?: string | null;
}

/**
 * envelope 内容等价比较（headerEquals 结构比较）：
 * 忽略 reason，逐字段比较 system/model/provider + tools 逐项。
 * parameters 优先对象引用短路（插件 schema 对象稳定），不等再 JSON 比较——
 * 常规路径引用必相等，字符串化只在罕见兜底时发生。
 */
function envelopeContentEqual(
  a: Omit<Envelope, 'reason'>,
  b: Omit<Envelope, 'reason'>,
): boolean {
  if ((a.system ?? '') !== (b.system ?? '')) return false;
  if ((a.model ?? '') !== (b.model ?? '')) return false;
  if ((a.provider ?? '') !== (b.provider ?? '')) return false;
  const at = a.tools ?? [];
  const bt = b.tools ?? [];
  if (at.length !== bt.length) return false;
  for (let i = 0; i < at.length; i++) {
    if (at[i]!.name !== bt[i]!.name) return false;
    if (at[i]!.description !== bt[i]!.description) return false;
    const ap = at[i]!.parameters;
    const bp = bt[i]!.parameters;
    if (ap !== bp && JSON.stringify(ap ?? null) !== JSON.stringify(bp ?? null)) {
      return false;
    }
  }
  return true;
}

/**
 * 上下文快照：以 store 版本号（lastProcessedSeq）为失效键的不可变视图缓存。
 * 消除一轮 agent 循环内的重复投影/变换/token 统计；append 走增量 O(Δ)。
 *
 * 单一数据源：快照只持有 view（对话历史）。完整请求列表（prelude + view）
 * 是 getMessages() 组装时刻的派生表达式，不作为状态存储——两份同构列表的手动同步
 * 即双数据源，是必须消除的冗余。
 *
 * 不可变契约：view 为只读共享引用，消费方禁止就地修改；getMessages 每次返回新数组
 * （引用复制），外部对数组结构的修改天然不影响快照。
 */
export interface ContextSnapshot {
  /** 版本号 = messageStore.getLastProcessedSeq()，写入后必变 */
  revision: number;
  /** 变换上下文指纹：模型能力变化即失效重建 */
  transformKey: string;
  /** 变换后的可见消息（不含 prelude）——唯一数据源，与 store 折叠态同序 */
  view: readonly Message[];
  /** system prompt 的启发式 token（prelude 不变则复用） */
  preludeTokens: number;
  /** 工具定义 token（与 preludeTokens 合成完整请求 envelope） */
  toolsTokens: number;
  /** 当前请求 header 的规范指纹（token 锚点可比性判据） */
  headerHash: string;
  /** 逐消息 token，与 view 同序 */
  perMessageTokens: readonly number[];
  /** perMessageTokens 前缀和：prefixTokens[i] = view[0..i] 的 token 累计（不含 prelude） */
  prefixTokens: readonly number[];
  /** 最新成功请求的 token 锚点（回放态派生；独立于消息 surface 存活） */
  tokenAnchor: TokenAnchor | null;
}

export class JsonlSessionContext implements ISessionContext, CompactionDataSource {
  readonly sessionId: string;
  readonly sessionType: 'web' | 'bot' | 'sub_agent' | 'side_chat' | 'assistant';
  readonly parentSessionId?: string | null;
  readonly agentId?: string | null;
  readonly botId?: string | null;
  readonly externalId?: string | null;

  private readonly logger = new Logger(JsonlSessionContext.name);

  // 初始化后构建完成的 DTO
  private modelConfig!: ModelConfig;
  /** system 提示词文本（envelope，与对话历史 surface 分离） */
  private systemText = '';
  private thinkingEffortValue!: string | undefined;
  /** 当前（最后一轮）回合 id：beginTurn 时记录，供 reasoning 策略判定「最后一轮」 */
  private currentTurnId: string | null = null;
  private resolvedPlugins: ResolvedPluginInfo[] = [];
  private effectiveSettings!: EffectiveSettings;
  /** 合并后的压缩配置（压缩侧经 CompactionDataSource.getCompressionConfig 消费） */
  private compactionConfig: CompactionConfig = {};
  /**
   * 压缩有效窗口（总窗口 − 封顶输出预留，最多扣 21K；见 compaction/window-budget.ts）。
   * 自动压缩阈值/微压缩/环形使用它；请求 preflight 使用 totalContextWindow。
   */
  private effectiveContextWindow!: number;
  /** 输入 + 输出共享总窗口（min(模型窗口, 会话 maxTokensLimit)） */
  private totalContextWindow!: number;
  /** 压缩决策实际扣掉的输出预留（0..21K） */
  private outputReserveTokens!: number;
  private _workspacePath!: string;
  private conversationStateLoaded = false;

  /** 上下文快照缓存（见 ContextSnapshot 注释）；null = 未构建/已失效 */
  private snapshot: ContextSnapshot | null = null;
  /** prelude token 缓存（prelude 只在 initialize 构建一次，token 不变） */
  private preludeTokensValue: number | null = null;

  /** L1 消息变换管线（图片投影 / reasoning 策略 / 空 content 兼容，见 message-transform.pipeline.ts） */
  private readonly transformPipeline = createDefaultMessageTransformPipeline();

  // 消息视图直通 store（不再维护 this.history 双层缓存）：读取经
  // messageStore.loadContext（store 缓存写即更新，见 applyToCache）+ provider 变换（产生副本）。
  // prelude 保留缓存（构建贵：插件提示词收集 + 工具序列化；getPrelude/getTools 依赖）。
  /** prelude 构建时的分项 token（供 getTokenBreakdown 按需消费；history 每次现算） */
  private preludeTokenStats = {
    systemPrompt: 0,
    tools: 0,
  };

  private sandboxMode: SessionSandboxMode = 'workspace-write';

  /**
   * 计划模式（协作状态，正交于 sandboxMode）。
   * 开启后由 ToolExecutor 的计划门强制只读；提醒由注册的 provider 每轮提供。
   */
  private planEnabled = false;

  /**
   * 计划周期标识（随 settings.planModeEpoch 持久化）。
   * 完整提醒按周期只落一份；退出/重进生成新值，旧提醒自然失效。
   */
  private planModeEpoch: string | null = null;

  /** 工具范围锁定（瞬态、不入库）：影子轮次等场景仅允许指定插件的工具 */
  private toolScope: string | null = null;

  /** 逐回合工具白名单（瞬态、不入库）：Bot 安全模式按发送者身份注入，只收窄 */
  private transientToolPolicy: ToolPolicy | null = null;

  /** 路径牢笼（瞬态、不入库）：设置后文件工具只能访问该根内的路径，且牢笼内写入不受只读安全模式限制 */
  private pathJail: string | null = null;

  constructor(
    private readonly session: any,
    @Inject(MESSAGE_STORE_TOKEN) private readonly messageStore: IMessageStore,
    private readonly modelStore: ProviderFileStore,
    private readonly pluginManager: PluginManager,
    private readonly promptAssembler: PromptAssembler,
    private readonly workspaceService: WorkspaceService,
    private readonly tokenMeter: TokenMeterService,
    private readonly streamManager: SessionStreamManager,
    private readonly knowledgeBaseService: KnowledgeBaseService,
    private readonly bindingState: RemoteBindingStateService,
    /** 会话存储门面（可选）：仅用于持久化运行期需要落库的会话设置（计划模式开关） */
    @Optional() @Inject(SESSION_STORE_TOKEN)
    private readonly sessionMetaStore?: SessionStoreFacade,
    /**
     * "有人能应答审批"的探针（可选，由 SessionEventsService 提供：是否有任一在线前端事件连接）。
     * 用回调而不是直接注入服务，避免上下文对事件服务的直接依赖与潜在循环。
     */
    private readonly answerSurfaceProbe?: () => boolean,
    /** 协议适配器注册表（解析工具结果原生媒体能力；单测可缺省） */
    private readonly adapterRegistry?: AdapterRegistry,
  ) {
    this.sessionId = session.id;
    this.sessionType = session.sessionType || 'web';
    this.parentSessionId = session.parentId || null;
    this.agentId = session.agentId || null;
    this.botId = session.botId || null;
    this.externalId = session.externalId || null;
  }

  // ═══ 初始化 ═══

  async initialize(): Promise<void> {
    // 1. 解析工作目录
    this._workspacePath =
      await this.workspaceService.resolveSessionWorkspaceDir(this.session);

    // 1b. 逐回合安全策略（仅服务端注入的瞬态字段，挂在会话克隆顶层，不落库）
    this.transientToolPolicy = (this.session?.toolPolicy as ToolPolicy) ?? null;

    // 2. 解析模型、合并设置
    const model = await this.resolveModel();
    const merged = this.buildEffectiveSettings();
    const features = model?.config?.features || [];

    // 3. 构建 DTO
    this.modelConfig = this.buildModelConfig(model, merged);
    // 能力 = 档位菜单（唯一信号）：菜单为空即不能思考，不发参数也不回传 reasoning。
    // 存量设置与当前模型不匹配时（换模型后档位不在菜单里）用请求侧同一套策略调整，
    // 使「回传判定」与「实际发出的档位」始终一致。
    const menu = this.modelConfig.thinkingEfforts as ThinkingEffort[];
    this.thinkingEffortValue =
      menu.length > 0
        ? clampThinkingEffort(
            menu,
            // 会话从未选过档位 → 默认中间档（不是 none）：默认开启思考
            merged.thinkingEffort ?? defaultThinkingEffort(menu),
          ).effort
        : undefined;
    this.effectiveSettings = merged;
    this.compactionConfig = await this.buildCompactionConfig(merged.memory);
    const windowBudget = resolveContextWindowBudget({
      contextWindow: model?.config?.contextWindow,
      maxOutputTokens: model?.config?.maxOutputTokens,
      maxTokensLimit: merged.maxTokensLimit,
    });
    this.totalContextWindow = windowBudget.totalContextWindow;
    this.effectiveContextWindow = windowBudget.effectiveContextWindow;
    this.outputReserveTokens = windowBudget.outputReserveTokens;

    // 4. 恢复持久化的安全模式（三档词表持久化于 settings.sandboxMode，未知值回退默认）
    // Windows 已取消用户可选 read-only：历史值/非法值在此归一化，并落库一次。
    const savedSandboxMode = this.session.settings?.sandboxMode;
    if (savedSandboxMode !== undefined) {
      const normalized = normalizeSandboxMode(savedSandboxMode);
      this.sandboxMode = normalized;
      if (normalized !== savedSandboxMode) {
        this.logger.log(
          `Normalized sandbox mode for session ${this.sessionId}: ${String(savedSandboxMode)} -> ${normalized}`,
        );
        await this.persistSandboxModeSettings();
      }
    }

    // 4b. 恢复持久化的计划模式（布尔，缺省关；与 sandboxMode 各读各的，互不影响）
    this.planEnabled = this.session.settings?.planEnabled === true;
    // 计划周期：老会话/新会话首次进入时补一个并落库，保证完整提醒只落一份
    this.planModeEpoch = this.session.settings?.planModeEpoch ?? null;
    if (this.planEnabled && !this.planModeEpoch) {
      this.planModeEpoch = mintPlanModeEpoch();
      await this.persistPlanModeSettings();
    }

    // 5. 插件决议放在最后：所有字段已赋值，handler 可通过 getSettings() 正常读取
    if (features.includes('tools')) {
      this.resolvedPlugins = await this.pluginManager.resolvePlugins(
        this,
        merged.plugins,
      );
    }

    // 6. 安全模式工具白名单（仅服务端注入的逐回合瞬态）：决议结果上收窄，
    //    enabledTools/allTools/enabledToolKits 三者一致，否则 tool_use 可绕过
    if (this.transientToolPolicy) {
      this.resolvedPlugins = applyToolPolicy(
        this.resolvedPlugins,
        this.transientToolPolicy,
      );
    }
  }

  // ═══ 消息读取（直通 store：每次从当前折叠视图派生，无会话层历史缓存）═══

  /**
   * 读取当前可见消息视图：直通 messageStore.loadContext（store 缓存写即更新——
   * appendCompact/appendPrune/appendMessages 等均经 applyToCache 增量折叠），
   * 再经 L1 消息变换管线归一化（图片投影 / reasoning 策略 / 空 content 兼容）。
   *
   * 管线步骤均为纯函数，在副本上执行，不污染 store 缓存态（loadContext 返回缓存对象引用）。
   */
  // ═══ 消息读取（快照缓存：以 lastProcessedSeq 为版本号，一轮内重复读取 O(1)）═══

  /** 变换上下文（模型能力派生；与 buildSnapshot 共用，避免两处漂移） */
  private buildTransformCtx(): TransformContext {
    const shouldLoadReasoning =
      this.thinkingEffortValue && this.thinkingEffortValue !== 'none';
    const mediaCaps = resolveEffectiveInputCapabilities(this.modelConfig);
    return {
      supportsImageInput: mediaCaps.supportsImageInput,
      supportsVideoInput: mediaCaps.supportsVideoInput,
      supportsAudioInput: mediaCaps.supportsAudioInput,
      supportsPdfInput: mediaCaps.supportsPdfInput,
      thinkingMode: !!shouldLoadReasoning,
      // 能力与开关分离：菜单为空才是「不能思考」；用户选 none 只是本次不发思考参数，
      // 历史思考仍按同模型策略回放（thinking disabled 不剥离历史）。
      reasoningCapable:
        (this.modelConfig.thinkingEfforts?.length ?? 0) > 0,
      replayReasoningHistory: this.modelConfig.replayReasoningHistory !== false,
      currentTurnId: this.currentTurnId,
      providerProtocol: this.modelConfig.provider?.protocol,
      providerId: this.modelConfig.provider?.id,
      modelName: this.modelConfig.modelName,
      // 'workspace' 形态附件引用的桥接基准（见 file-path-bridge 步骤）
      workspaceDir: this._workspacePath ?? null,
    };
  }

  /** 变换上下文指纹：模型能力/思考模式/协议/回传策略/回合/工作目录变化即失效重建 */
  private transformKey(): string {
    const mediaCaps = resolveEffectiveInputCapabilities(this.modelConfig);
    return [
      mediaCaps.supportsImageInput ? 'img' : 'noimg',
      mediaCaps.supportsVideoInput ? 'vid' : 'novid',
      mediaCaps.supportsAudioInput ? 'aud' : 'noaud',
      mediaCaps.supportsPdfInput ? 'pdf' : 'nopdf',
      this.thinkingEffortValue && this.thinkingEffortValue !== 'none'
        ? 'think'
        : 'nothink',
      this.currentTurnId ?? '-',
      // 同模型身份判定按 providerId + protocol + modelName：切换任一项必须重建快照
      this.modelConfig.modelName ?? '-',
      (this.modelConfig.thinkingEfforts?.length ?? 0) > 0
        ? 'reasoning'
        : 'no-reasoning',
      this.modelConfig.replayReasoningHistory === false ? 'replay-last' : 'replay-all',
      this.modelConfig.provider?.protocol ?? '-',
      this.modelConfig.provider?.id ?? '-',
      // 工作目录参与指纹：'workspace' 形态附件引用桥接出的绝对路径由它派生，
      // 沿用旧快照会让模型拿到已经失效的路径。
      this._workspacePath ?? '-',
    ].join('|');
  }

  /** 取快照：revision 与 transformKey 均未变则复用（O(1)），否则全量重建 */
  private async getSnapshot(): Promise<ContextSnapshot> {
    const revision = await this.messageStore.getLastProcessedSeq(this.sessionId);
    const key = this.transformKey();
    if (
      this.snapshot &&
      this.snapshot.revision === revision &&
      this.snapshot.transformKey === key
    ) {
      return this.snapshot;
    }
    this.snapshot = await this.buildSnapshot(revision, key);
    return this.snapshot;
  }

  /** 全量重建（唯一昂贵路径：冷启动 / 压缩 / 删除 / 切模型后） */
  private async buildSnapshot(
    revision: number,
    key: string,
  ): Promise<ContextSnapshot> {
    await this.ensureConversationStateLoaded();
    const ctx = this.buildTransformCtx();
    const rawMessages = await this.messageStore.loadContext({
      sessionId: this.sessionId,
      keepReasoningContent: ctx.thinkingMode,
    });
    const view = this.transformPipeline.run(rawMessages, ctx);
    const perMsg = await this.tokenMeter.estimatePerMessage(
      this.sessionId,
      this.currentModelName(),
      view,
    );
    const preludeTokens = await this.getPreludeTokens();
    return this.assembleSnapshot(
      revision,
      key,
      view,
      perMsg.map((x) => x.tokens),
      preludeTokens,
      this.preludeTokenStats.tools,
      await this.computeCurrentHeaderHash(),
      await this.readTokenAnchor(),
    );
  }

  /** 读取回放态的最新 token 锚点（store 未实现该能力时视为无锚点 → 完整估算） */
  private async readTokenAnchor(): Promise<TokenAnchor | null> {
    if (!this.messageStore.getTokenAnchor) return null;
    return (await this.messageStore.getTokenAnchor(this.sessionId)) ?? null;
  }

  /**
   * 当前请求 header 规范指纹：覆盖 provider/protocol/model/thinking/采样参数/
   * system/tools/workspace/模型能力与回放策略；任一变化都使旧 usage 锚点失效。
   */
  private async computeCurrentHeaderHash(): Promise<string> {
    const caps = resolveEffectiveInputCapabilities(this.modelConfig);
    const cfg = this.modelConfig.config ?? ({} as ModelConfig['config']);
    return hashCanonicalRequestHeader({
      providerId: this.modelConfig.provider?.id,
      providerProtocol: this.modelConfig.provider?.protocol,
      modelName: this.modelConfig.modelName,
      thinkingEffort: this.thinkingEffortValue,
      temperature: cfg.temperature,
      topP: cfg.topP,
      frequencyPenalty: cfg.frequencyPenalty,
      maxTokens: cfg.maxOutputTokens,
      systemText: this.systemText,
      tools: this.getTools().map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      })),
      workspaceDir: this._workspacePath,
      capabilities: {
        supportsImageInput: caps.supportsImageInput,
        supportsVideoInput: caps.supportsVideoInput,
        supportsAudioInput: caps.supportsAudioInput,
        supportsPdfInput: caps.supportsPdfInput,
        reasoningCapable: (this.modelConfig.thinkingEfforts?.length ?? 0) > 0,
        replayReasoningHistory:
          this.modelConfig.replayReasoningHistory !== false,
      },
    });
  }

  /** 组装快照（前缀和由视图派生；request 是 getMessages 时刻的派生表达式，不在此存储） */
  private assembleSnapshot(
    revision: number,
    key: string,
    view: Message[],
    perMessageTokens: number[],
    preludeTokens: number,
    toolsTokens: number,
    headerHash: string,
    tokenAnchor: TokenAnchor | null,
  ): ContextSnapshot {
    const prefixTokens: number[] = [];
    let acc = 0;
    for (const t of perMessageTokens) {
      acc += t;
      prefixTokens.push(acc);
    }
    return {
      revision,
      transformKey: key,
      view,
      preludeTokens,
      toolsTokens,
      headerHash,
      perMessageTokens,
      prefixTokens,
      tokenAnchor,
    };
  }

  /** 增量更新：新消息已落库（fold 后权威节点），只变换新增部分，O(Δ)。
   *  revision 由调用方（写入返回值）提供，本方法不查询 store——版本号写入时确定。
   *  变换指纹（含 currentTurnId：回合切换、能力/模式变化）不一致时增量拼接口径错误
   *  → 作废快照，下次 getSnapshot 全量重建（正常生命周期内 context 限单回合，此分支不触发）。 */
  private async appendToSnapshot(
    added: Message[],
    revision: number,
  ): Promise<void> {
    if (!this.snapshot || added.length === 0) return;
    // 修复复位标记会改变“标记之前的历史消息”的 L1 视图（签名/密文立即降级）。
    // 增量只变换新增消息，无法回头改写旧视图 → 作废快照，下次全量重建。
    if (
      added.some(
        (msg) =>
          msg.role === 'assistant' && msg.metadata?.reasoningReplayReset,
      )
    ) {
      this.snapshot = null;
      return;
    }
    // if (this.snapshot.transformKey !== this.transformKey()) {
    //   this.snapshot = null;
    //   return;
    // }
    const ctx = this.buildTransformCtx();
    const addedView = this.transformPipeline.run(added, ctx);
    const perMsg = await this.tokenMeter.estimatePerMessage(
      this.sessionId,
      this.currentModelName(),
      addedView,
    );
    const addedTokens = perMsg.map((x) => x.tokens);
    // 增量追加的助手消息带可信 usage + tokenAnchor metadata → 更新缓存锚点；
    // 带 usage 但缺锚点事实（旧日志/异常）→ 清空锚点，避免陈旧锚点继续生效。
    let nextAnchor = this.snapshot.tokenAnchor;
    for (const m of addedView) {
      if (m.role !== 'assistant' || !hasProviderPromptUsage(m.metadata)) continue;
      const meta = m.metadata as {
        usage?: import('../../common/types/stream-chunk.types').StreamUsage;
        tokenAnchor?: unknown;
      };
      if (isTokenAnchorMeta(meta.tokenAnchor) && providerUsageTotal(meta.usage) > 0) {
        nextAnchor = {
          messageId: m.id,
          headerHash: meta.tokenAnchor.headerHash,
          surfaceTokens: meta.tokenAnchor.surfaceTokens,
          usage: meta.usage!,
        };
      } else {
        nextAnchor = null;
      }
    }
    this.snapshot = {
      revision,
      transformKey: this.snapshot.transformKey,
      view: [...this.snapshot.view, ...addedView],
      preludeTokens: this.snapshot.preludeTokens,
      toolsTokens: this.snapshot.toolsTokens,
      headerHash: this.snapshot.headerHash,
      perMessageTokens: [
        ...this.snapshot.perMessageTokens,
        ...addedTokens,
      ],
      prefixTokens: this.extendPrefixTokens(
        this.snapshot.prefixTokens,
        addedTokens,
      ),
      tokenAnchor: nextAnchor,
    };
  }

  /** 前缀和增量扩展（O(k)，避免全量重算） */
  private extendPrefixTokens(
    prefixTokens: readonly number[],
    added: number[],
  ): number[] {
    const out = [...prefixTokens];
    let acc = prefixTokens.length > 0 ? prefixTokens[prefixTokens.length - 1] : 0;
    for (const t of added) {
      acc += t;
      out.push(acc);
    }
    return out;
  }

  /** system 文本 token（system 只构建一次，token 不变；懒算一次后缓存） */
  private async getPreludeTokens(): Promise<number> {
    if (this.preludeTokensValue === null) {
      await this.ensureConversationStateLoaded();
      this.preludeTokensValue = await this.tokenMeter.estimateTextTokens(
        this.currentModelName(),
        this.systemText,
      );
    }
    return this.preludeTokensValue;
  }

  /** system 提示词文本（envelope；builder 组装请求时消费） */
  getSystemText(): string {
    return this.systemText;
  }

  /**
   * 读取当前可见消息视图（变换后，不含 prelude）。
   * 共享快照引用——只读契约，消费方禁止就地修改。
   */
  private async loadVisibleMessages(): Promise<Message[]> {
    return (await this.getSnapshot()).view as Message[];
  }

  /** 可见消息视图（变换后，不含 prelude），压缩引擎数据源 */
  async getHistory(): Promise<Message[]> {
    return this.loadVisibleMessages();
  }

  /** 逐消息 token（与 getHistory() 同序，来自快照；供压缩预算 O(1) 取值） */
  async getPerMessageTokens(): Promise<number[]> {
    return [...(await this.getSnapshot()).perMessageTokens];
  }

  // ═══ 消息写入 ═══

  /**
   * 开回合:写 turn/start(先于 user/message,回合定界)。
   * 整轮次重答(replaceTurnId):先 turn/delete 遮蔽旧轮次,再开新回合。
   * 返回回合 turnId,作为后续 appendMessages / finalizeTurn 的归属游标。
   */
  async beginTurn(options?: {
    replaceTurnId?: string;
    preGenTurnId?: string;
  }): Promise<string> {
    // 整轮次重答的删除由 run() 先调 deleteTurn 完成(先删除再加载),beginTurn 只写 turn/start。
    const { turnId, revision } = await this.messageStore.beginTurn(this.sessionId, {
      replaceTurnId: options?.replaceTurnId,
      preGenTurnId: options?.preGenTurnId,
      // 模型名随 turn/start 落库：与实时 turn_start 广播字段对齐，
      // 保证流式中打开会话（历史页重建在途回合）也能立即显示模型
      modelName: this.modelConfig?.modelName,
    });
    // 记录当前回合 id：reasoning 策略以 turnId 判定「最后一轮」（见 message-transform.pipeline.ts）
    this.currentTurnId = turnId;
    // 审批卡的「本轮内自动放行」只活一个回合：新回合开始即恢复逐次询问
    turnApprovalMemory.beginTurn(this.sessionId);
    // 远程 sudo 密码的「本轮内记住」同样只活一个回合（密码只在内存，不落盘）
    sudoPasswordMemory.clearSession(this.sessionId);
    // turn/start 不改变消息视图，仅版本号前进 → 续期快照 revision（写入方提供），避免每轮误重建
    this.refreshSnapshotRevision(revision);
    return turnId;
  }

  /** 不改变视图的写入（turn/start、turn/finish）后：仅推进快照版本号，免全量重建。
   *  revision 由写入方返回值提供，不查询 store（版本号契约）。 */
  private refreshSnapshotRevision(revision: number): void {
    if (!this.snapshot) return;
    this.snapshot = {
      ...this.snapshot,
      revision,
    };
  }

  /**
   * 删除本轮对话:写 turn/delete 事件（store 折叠即 splice 移除）+ 失效快照。
   * 视图结构变化 → 快照作废；token 侧无需处理（TokenMeter 无状态，逐次现算）。
   */
  async deleteTurn(turnId: string): Promise<void> {
    await this.messageStore.deleteTurn(this.sessionId, turnId);
    this.snapshot = null;
  }

  /**
   * 修复未闭合回合末尾的悬空 tool-call（命中上游「配对非法」错误后的自愈）。
   * 委托 store 补写合成结果；视图结构变化 → 作废快照，主循环重试时会重读修好的历史。
   */
  async repairDanglingToolCalls(): Promise<number> {
    const repaired =
      (await this.messageStore.repairDanglingToolCalls?.(this.sessionId)) ?? 0;
    if (repaired > 0) this.snapshot = null;
    return repaired;
  }

  /**
   * 追加用户消息:写 user/message(后于 turn/start,归属由当前回合括号界定)。
   * 事件实时落盘,返回用户消息(三层 Message,供广播 user_message 事件)。
   */
  async addUserMessage(
    content: string,
    files?: FileRef[],
    options?: {
      replaceTurnId?: string;
      knowledgeBaseIds?: string[];
      metadata?: Record<string, any>;
      /** 原生内容块（S2：结构化入站消息，存在时优先于 content/files 构造） */
      blocks?: ContentBlock[];
      /**
       * 外部命令注入块（TagParserPipeline 解析产物，origin='system'）：
       * 已由管线冻结成形，原样追加在内部注入块之后（background first, material last）
       */
      injectedBlocks?: ContentBlock[];
      /** 显式消息来源（P4b：队列投递写入；缺省折叠时按 kind 推导） */
      source?: import('../../common/types/conversation.types').MessageSource;
    },
  ): Promise<{ messageId: string; userMessage: any; autoTitleInput?: string }> {
    const replaceTurnId = options?.replaceTurnId;
    // 注入检测（模式叙事 / 绑定变更）共用一次可见视图读取：两者都以「上一条真实 user 消息」为基准
    const prevUserMsg = pickBaselineUserMessage(
      await this.loadVisibleMessages(),
      replaceTurnId,
    );
    // 检测 sandbox / 计划模式切换 → system 注入块（origin='system'，前端不渲染；LLM 按 <system_reminder> 文本处理）
    const modeTransition = this.detectModeTransition(prevUserMsg);
    const modeNarration = modeTransition.narration;
    // 检测远程连接绑定变更 → system 注入块（基准随消息落库/删除，重答后自动重新注入）
    const bindingReminder = await this.detectBindingTransition(prevUserMsg);
    // 保留写入：下一条消息的模式切换 / 绑定变更检测基准（+审计）。
    // sshBindings 空数组也要写——缺字段会回退系统提示词快照，无法区分「当时确实没绑定」。
    // 计划模式退出额外写标记：provider 据此知道最近一次状态已是 exit，不再重复落退出说明。
    const enrichedMetadata: Record<string, any> = {
      ...options?.metadata,
      sandboxMode: this.sandboxMode,
      planEnabled: this.planEnabled,
      sshBindings: this.liveBindingIds(),
      ...(modeTransition.planExited
        ? {
            planModeReminder: 'exit',
            ...(this.planModeEpoch
              ? { planModeEpoch: this.planModeEpoch }
              : {}),
          }
        : {}),
    };

    // 注入块（消息伴随信息）：追加在用户 blocks 尾部（novel 区 → KV 前缀零损失）。
    // 注入瀑布顺序：背景在前（模式叙事 → 绑定变更 → KB 引用），材料在后（命令解析产物
    // ——用户要求做的事的上下文最贴近模型作答位置）
    const injectedBlocks: ContentBlock[] = [];
    if (modeNarration) {
      injectedBlocks.push({
        type: 'text',
        text: wrapSystemReminder(modeNarration),
        origin: 'system',
      });
    }
    if (bindingReminder) {
      injectedBlocks.push(bindingReminder);
    }
    if (options?.knowledgeBaseIds?.length) {
      // KB 明细展开（不存在的 id 静默跳过）；结构化落库为 KbRefBlock，
      // LLM 侧由 L1 管线投影为清单文本，前端按 chips 渲染
      const kbRefs = await this.knowledgeBaseService.findByIds(
        options.knowledgeBaseIds,
      );
      if (kbRefs.length > 0) {
        injectedBlocks.push({ type: 'kb-ref', kbRefs });
      }
    }
    if (options?.injectedBlocks?.length) {
      injectedBlocks.push(...options.injectedBlocks);
    }

    const { messageId, userMessage, revision } =
      await this.messageStore.addUserMessage(
        this.sessionId,
        content,
        files || [],
        {
          metadata: enrichedMetadata,
          blocks: options?.blocks,
          ...(injectedBlocks.length > 0 ? { injectedBlocks } : {}),
          source: options?.source,
        },
      );

    // 新 user 消息已入态：增量更新快照（返回值为 fold 后权威节点 + 写入后版本号），O(k)
    await this.appendToSnapshot([userMessage as Message], revision);

    // 只在新建聊天的首条消息落库后提供标题素材。复用写入前的历史基准，
    // 不为标题额外全量读历史；重答、注入消息和没有正文的附件不能触发。
    if (this.sessionType === 'web' && this.session.data?.titleRevision === 0 && !prevUserMsg && !replaceTurnId) {
      const autoTitleInput = pickTitleInput([userMessage]);
      if (autoTitleInput) return { messageId, userMessage, autoTitleInput };
    }
    return { messageId, userMessage };
  }

  async appendMessages(messages: Message[]): Promise<void> {
    if (!messages || messages.length === 0) return;

    // 原样写入（含 reasoning 内容）：思考内容属于数据，必须原样保存——
    // 若写侧按当前模式剥离/补占位，切换思考模式会永久丢失或污染真实思考内容。
    // 模式过滤只发生在读取侧（快照变换）。
    const prepared = await this.prepareTokenAnchorMessages(messages);
    const { added, revision } = await this.messageStore.appendMessages(
      this.sessionId,
      prepared,
    );
    // 增量更新快照（fold 后权威节点 + 写入时确定的版本号，O(k)）；
    // 无快照时由下次 getSnapshot 全量重建
    await this.appendToSnapshot(added, revision);
  }

  /**
   * 为带可信 provider usage 的 assistant 消息补充 tokenAnchor metadata：
   * - headerHash：当前请求 header 规范指纹；
   * - surfaceTokens：该 assistant 响应落库后的完整 surface 本地定价
   *   （system + tools + 既有视图 + 本批 assistant 之前消息 + assistant 自身）。
   * 这样锚点事实随 assistant/message 事件进入日志，replayer 折叠为 ReplayState.tokenAnchor，
   * 即使锚点消息之后被压缩/裁剪遮蔽，锚点仍可用于 signed delta。
   */
  private async prepareTokenAnchorMessages(
    messages: Message[],
  ): Promise<Message[]> {
    const hasAssistantUsage = messages.some(
      (msg) => msg.role === 'assistant' && hasProviderPromptUsage(msg.metadata),
    );
    if (!hasAssistantUsage) return messages;
    const snap = await this.getSnapshot();
    let runningSurface =
      snap.preludeTokens +
      snap.toolsTokens +
      (snap.prefixTokens.length > 0
        ? snap.prefixTokens[snap.prefixTokens.length - 1]
        : 0);
    const ctx = this.buildTransformCtx();
    const out: Message[] = [];
    for (const msg of messages) {
      const meta = (msg.metadata ?? {}) as {
        usage?: import('../../common/types/stream-chunk.types').StreamUsage;
        tokenAnchor?: unknown;
      };
      const isAssistantWithUsage =
        msg.role === 'assistant' && hasProviderPromptUsage(msg.metadata);
      const transformed = this.transformPipeline.run([msg], ctx);
      const tokens = await this.tokenMeter.estimateMessages(
        this.sessionId,
        this.currentModelName(),
        transformed,
      );
      if (
        isAssistantWithUsage &&
        providerUsageTotal(meta.usage) > 0 &&
        !isTokenAnchorMeta(meta.tokenAnchor)
      ) {
        const tokenAnchor: TokenAnchorMeta = {
          version: 1,
          headerHash: snap.headerHash,
          surfaceTokens: runningSurface + tokens,
        };
        out.push({
          ...msg,
          metadata: { ...(msg.metadata ?? {}), tokenAnchor },
        });
      } else {
        out.push(msg);
      }
      // 同批消息按顺序累计 surface（同批工具结果等应计入 assistant 之前的 surface；
      // 锚点 metadata 已在上面按“当时 runningSurface + 自身 tokens”快照）。
      runningSurface += tokens;
    }
    return out;
  }

  /**
   * 插件注入一条隐藏 user 消息（落库，成为历史的一部分；模型可见，前端可据 source/metadata 隐藏）。
   * 折叠形态：role='user' + kind='model' + source={kind:'plugin', plugin} + metadata.hidden（replayer 支持）。
   *
   * 系统级要求请用 wrapSystemReminder() 包裹文本：模型 wire 只带 role+content，
   * kind/metadata 不会发给模型，文本标签才是“这是系统提示”的唯一信号。
   */
  async injectUserPrompt(content: string, plugin: string): Promise<void> {
    if (!content) return;
    const message: Message = {
      id: this.generateMessageId(),
      role: 'user',
      kind: 'model',
      source: { kind: 'plugin', plugin },
      metadata: { plugin, hidden: true },
      content: [{ type: 'text', text: content }],
    };
    await this.appendMessages([message]);
  }

  async persist(): Promise<void> {
    // JSONL append 即实时落盘;persist 不再承担 flush,仅作为分卷判断点:
    // 活跃段 bytes 超阈值 → 先写快照(原子)再分卷(新日志写新文件)。
    await this.messageStore.maybeSplit(this.sessionId);
  }

  async finalizeTurn(
    turnId: string,
    durationMs: number,
    finish: TurnFinish,
  ): Promise<void> {
    // Token 字段收敛：turn/finish 只落回合事实（finishReason/modelName/errorDetail/耗时）。
    // 占用快照不再随 finalizeTurn 写入（与最后一次 context/stats 同值的冗余双写）——
    // 运行时路径每次请求落库后已有 context/stats 锚点，前端冷启动取最后一条即可。
    const revision = await this.messageStore.finalizeTurn(
      this.sessionId,
      turnId,
      durationMs,
      finish,
    );
    // turn/finish 不改变消息视图，仅版本号前进 → 续期快照 revision（写入方提供）
    this.refreshSnapshotRevision(revision);
  }

  generateId(): string {
    // JSONL 内通用 id（contentId/attachmentId）：统一铸造入口
    // （id-<uuid>，前缀见 ID_PREFIXES.id；与消息域 m_ ULID 分域，见 id.util.ts）
    return mintId(ID_PREFIXES.id);
  }

  /** 生成下一个有序消息 id（ULID 基座，同步；m_<ULID> 按时间单调，遮蔽分界点标记依据） */
  generateMessageId(): string {
    return generateOrderedMessageId('m');
  }

  // ═══ 身份与安全模式 ═══

  getSandboxMode(): SessionSandboxMode {
    return this.sandboxMode;
  }

  async setSandboxMode(mode: SessionSandboxMode): Promise<void> {
    const normalized = normalizeSandboxMode(mode);
    this.logger.debug(
      `Switching sandbox mode: ${this.sandboxMode} -> ${normalized}`,
    );
    this.sandboxMode = normalized;
  }

  getPlanEnabled(): boolean {
    return this.planEnabled;
  }

  getPlanModeEpoch(): string | null {
    return this.planModeEpoch;
  }

  /**
   * 设置计划模式并**持久化**（重启后据此恢复；与 sandboxMode 不同——后者只由界面写设置，
   * 而计划模式还会被模型经 submit_plan 审批通过后关闭，那条路径必须自己落库）。
   *
   * 进入计划模式时生成新的 epoch：完整提醒按周期只落一份，重进不会复用旧周期。
   * 退出时保留 epoch，供 provider 判定是否需要落一条退出说明。
   */
  async setPlanEnabled(enabled: boolean): Promise<void> {
    if (this.planEnabled === enabled) return;
    this.logger.debug(`Switching plan mode: ${this.planEnabled} -> ${enabled}`);
    this.planEnabled = enabled;
    if (enabled) this.planModeEpoch = mintPlanModeEpoch();
    await this.persistPlanModeSettings();
  }

  /**
   * 持久化 planEnabled + planModeEpoch。
   *
   * SessionStoreFacade.update 是顶层浅合并（settings 整体替换），因此必须读改写——
   * 只传 { planEnabled } 会抹掉同一会话的其它设置。
   */
  private async persistPlanModeSettings(): Promise<void> {
    if (!this.sessionMetaStore) return;
    try {
      const current = await this.sessionMetaStore.get(this.sessionId);
      const settings: Record<string, any> = {
        ...((current?.settings as Record<string, any>) ?? this.session?.settings ?? {}),
      };
      settings.planEnabled = this.planEnabled;
      settings.planModeEpoch = this.planModeEpoch;
      await this.sessionMetaStore.update(this.sessionId, { settings });
      // 同步内存里的会话记录，避免同一上下文后续读取拿到旧值
      if (this.session) this.session.settings = settings;
    } catch (error: any) {
      // 落库失败不阻断本次切换（内存态已生效，用户可再次切换纠正）
      this.logger.warn(
        `Failed to persist plan mode (${this.planEnabled}): ${error?.message}`,
      );
    }
  }

  /**
   * 持久化归一化后的 sandboxMode（仅历史 read-only / 非法值触发一次）。
   *
   * SessionStoreFacade.update 是顶层浅合并（settings 整体替换），因此同样读改写。
   */
  private async persistSandboxModeSettings(): Promise<void> {
    if (!this.sessionMetaStore) return;
    try {
      const current = await this.sessionMetaStore.get(this.sessionId);
      const settings: Record<string, any> = {
        ...((current?.settings as Record<string, any>) ?? this.session?.settings ?? {}),
        sandboxMode: this.sandboxMode,
      };
      await this.sessionMetaStore.update(this.sessionId, { settings });
      if (this.session) this.session.settings = settings;
    } catch (error: any) {
      this.logger.warn(
        `Failed to persist sandbox mode (${this.sandboxMode}): ${error?.message}`,
      );
    }
  }

  setToolScope(pluginId: string | null): void {
    this.toolScope = pluginId;
  }

  getToolScope(): string | null {
    return this.toolScope;
  }

  /** 逐回合工具白名单（Bot 安全模式）：构造时从会话克隆顶层读取，null = 不限制 */
  getToolPolicy(): ToolPolicy | null {
    return this.transientToolPolicy;
  }

  setPathJail(root: string | null): void {
    this.pathJail = root;
  }

  getPathJail(): string | null {
    return this.pathJail;
  }

  // ═══ 模型配置 ═══

  getModelConfig(): ModelConfig {
    return this.modelConfig;
  }

  /** 当前协议原生 tool result 支持的媒体类型（由 adapter capabilities 声明） */
  getNativeToolResultMedia(): MediaInputKind[] {
    const protocol = this.modelConfig?.provider?.protocol;
    if (!protocol || !this.adapterRegistry) return [];
    const declared =
      this.adapterRegistry.getEntry(protocol)?.capabilities?.nativeToolResultMedia;
    return Array.isArray(declared) ? [...declared] : [];
  }

  supportsFeature(feature: ModelFeature): boolean {
    return this.modelConfig?.config?.features?.includes(feature) || false;
  }

  getThinkingEffort(): string | undefined {
    return this.thinkingEffortValue;
  }

  // ═══ 工具与设置 ═══

  getResolvedPlugins(): ResolvedPluginInfo[] {
    return this.resolvedPlugins;
  }

  getSettings(field?: string): any {
    if (field) return (this.effectiveSettings as any)[field];
    return this.effectiveSettings;
  }

  /** 记录交互请求事件（透传 messageStore，审计源；统一 Ask） */
  async appendAskAsked(
    data: import('../../common/persistence/types').AskAskedData,
  ): Promise<void> {
    await this.messageStore.appendAskAsked(this.sessionId, data);
  }

  /** 记录交互应答事件（透传 messageStore，审计配对：每次 asked 必有 answered） */
  async appendAskAnswered(
    data: import('../../common/persistence/types').AskAnsweredData,
  ): Promise<void> {
    await this.messageStore.appendAskAnswered(this.sessionId, data);
  }

  /** 记录会话模式变更事件（透传 messageStore；审计/切换历史，事实源仍是 session.settings） */
  async appendSessionModeChanged(
    data: import('../../common/persistence/types').SessionModeChangedData,
  ): Promise<void> {
    await this.messageStore.appendSessionModeChanged(this.sessionId, data);
  }

  /**
   * 记录子代理关联事件（透传 messageStore）：工具调用 → 子会话的一次性事实源。
   * 调用方负责"先本方法、后 publishStream"的顺序。
   */
  async appendSubAgentLink(
    data: import('../../common/persistence/types').SubAgentLinkData,
  ): Promise<number> {
    return this.messageStore.appendSubAgentLink(this.sessionId, data);
  }

  /** 记录轮次重试事件（透传 messageStore；由 publishStream 在发布前自动调用） */
  async appendTurnRetry(
    data: import('../../common/persistence/types').TurnRetryData,
  ): Promise<number> {
    return this.messageStore.appendTurnRetry(this.sessionId, data);
  }

  /** 记录上下文窗口变化提示（透传 messageStore；由 publishStream 在发布前自动调用） */
  async appendContextWindowChanged(
    data: import('../../common/persistence/types').ContextWindowChangedData,
  ): Promise<number> {
    return this.messageStore.appendContextWindowChanged(this.sessionId, data);
  }

  /**
   * 发布流式事件（唯一发布面：引擎/钩子/审批等深层模块直发入口）。
   *
   * 组装 logSeq 落库游标（"先入库后发事件"：读本会话最后一条已入库事件的 seq）
   * 后交 SessionStreamManager.publish（缓存+进程内扇出+SSE 直投合一）；
   * 传输基座 baseSeq 由 manager 钳制推导，这里只提供日志真相。
   */
  async publishStream(
    chunk: import('./types/event-chunk.types').SessionStreamEvent,
  ): Promise<void> {
    // 持久态帧先落库（当前：retry / context_window_changed）：
    // logSeq 取"发布时刻的日志尾"，先入库才能让这条帧的水位覆盖自身，
    // 补发与去重才自洽。写失败只 warn——丢一条提示 < 卡住整条流。
    if (AUTO_DURABLE_FRAMES.has(chunk.type)) {
      try {
        await persistAutoDurableFrame(this, chunk);
      } catch (error) {
        this.logger.warn(
          `持久化流帧失败（继续实时）: ${chunk.type}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    const logSeq = await this.messageStore.getLastProcessedSeq(this.sessionId);
    this.streamManager.publish(this.sessionId, {
      ...chunk,
      logSeq,
    } as import('./types/event-chunk.types').WireStreamEvent);
  }

  /** 持久化小轮次上下文占用：写 context/stats（冷启动扫描锚点；不触发快照） */
  async appendContextStats(
    turnId: string,
    stats: import('./types/event-chunk.types').ContextStatsPayload,
  ): Promise<void> {
    await this.messageStore.appendContextStats(this.sessionId, {
      turnId,
      usedTokens: stats.usedTokens,
      effectiveContextWindow: stats.effectiveContextWindow,
      ...(stats.totalContextWindow === undefined
        ? {}
        : { totalContextWindow: stats.totalContextWindow }),
      ...(stats.outputReserveTokens === undefined
        ? {}
        : { outputReserveTokens: stats.outputReserveTokens }),
      ...(stats.messageCount === undefined
        ? {}
        : { messageCount: stats.messageCount }),
      ...(stats.breakdown === undefined
        ? {}
        : { breakdown: stats.breakdown }),
      ...(stats.request === undefined ? {} : { request: stats.request }),
      ...(stats.beforeTokens === undefined
        ? {}
        : { beforeTokens: stats.beforeTokens }),
    });
  }

  // ═══ 轨迹（envelope + step 括号；log-only）═══

  /**
   * envelope 去重缓存：
   * - undefined：尚未播种（首次调用从回放态取）
   * - null：播种过但回放态无 envelope（本会话从未写过）
   * - {envelope, pluginsRef}：上次写入/播种的 envelope；pluginsRef 是写入时的插件数组引用
   *   （快速指纹——三者未变则 envelope 必然未变，工具 schema 对象随插件定义稳定）
   */
  private envelopeCache:
    | undefined
    | null
    | { envelope: Envelope; pluginsRef: ResolvedPluginInfo[] | null };

  /** step/start：开一次模型调用括号（log-only）。 */
  async appendStepStart(data: StepStartData): Promise<number> {
    return this.messageStore.appendStepStart(this.sessionId, data);
  }

  /** step/end：收调用括号（log-only；失败/中止也必须落 error 语义收口）。 */
  async appendStepEnd(data: StepEndData): Promise<number> {
    return this.messageStore.appendStepEnd(this.sessionId, data);
  }

  /**
   * envelope 请求侧快照（system/tools/model/provider）：与上次写入比对，变更才落盘。
   *
   * request/header 的写入纪律：每 step 前调用一次，
   * headerEquals 结构去重（request-header.ts:44-54），未变化不写事件。
   * 对比成本三级：引用短路（插件数组 + systemText 字符串 + 模型名，亚微秒）→
   * 字段级比较（仅在身份变化时，parameters 对象引用相等短路）→ 落盘（真变更才发生）。
   * systemText 用缓存值（ensureConversationStateLoaded 重建，见 buildSystemText），不重算。
   */
  async appendEnvelopeIfNeeded(): Promise<void> {
    try {
      if (this.envelopeCache === undefined) {
        const seeded = await this.messageStore.getEnvelope(this.sessionId);
        this.envelopeCache = seeded ? { envelope: seeded, pluginsRef: null } : null;
      }
      const cached = this.envelopeCache;
      const system = this.systemText || undefined;
      const model = this.modelConfig?.modelName || undefined;
      // 快速短路：systemText / 模型 / 插件数组引用都未变 → envelope 必然未变
      if (
        cached &&
        cached.pluginsRef === this.resolvedPlugins &&
        cached.envelope.system === system &&
        cached.envelope.model === model
      ) {
        return;
      }
      const candidate = this.buildEnvelopeSnapshot();
      if (cached && envelopeContentEqual(cached.envelope, candidate)) {
        // 身份变了但内容没变（如插件数组重建但 schema 相同）：只更新指纹，不写事件
        this.envelopeCache = { envelope: cached.envelope, pluginsRef: this.resolvedPlugins };
        return;
      }
      const envelope: Envelope = { ...candidate, reason: cached ? 'change' : 'initial' };
      await this.messageStore.appendEnvelope(this.sessionId, envelope);
      this.envelopeCache = { envelope, pluginsRef: this.resolvedPlugins };
    } catch (error: any) {
      // 轨迹是观测性功能：失败只告警，绝不阻断对话主链路
      this.logger.warn(
        `[trajectory] appendEnvelopeIfNeeded failed: ${error?.message ?? error}`,
      );
    }
  }

  /** 组装当前请求侧快照（不含 reason；缺省字段不写，事件体最小化） */
  private buildEnvelopeSnapshot(): Omit<Envelope, 'reason'> {
    const toolDefs = this.getTools();
    return {
      ...(this.systemText ? { system: this.systemText } : {}),
      ...(toolDefs.length > 0
        ? {
            tools: toolDefs.map((t) => ({
              name: t.name,
              description: t.description,
              parameters: (t.parameters ?? {}) as Record<string, unknown>,
            })),
          }
        : {}),
      ...(this.modelConfig?.modelName ? { model: this.modelConfig.modelName } : {}),
      ...(this.modelConfig?.provider?.id
        ? { provider: this.modelConfig.provider.id }
        : {}),
    };
  }

  getEffectiveContextWindow(): number {
    return this.effectiveContextWindow;
  }

  getTotalContextWindow(): number {
    return this.totalContextWindow;
  }

  getOutputReserveTokens(): number {
    return this.outputReserveTokens;
  }

  /**
   * 是否有"人能应答审批"的面（命令策略层 fail-closed 的判据）。
   *
   * 两个来源任一为真即可：
   *  1. 有前端事件连接在线（probe 由 SessionEventsService 提供）——审批卡经 `ask_requested`
   *     全局广播下发，任何一条在线连接都能收到并应答，所以判据是"有连接在线"，而不是
   *     "这条连接正看着本会话"：判定发生在工具执行的那一刻，要求 watch 会把"用户切到
   *     别的会话/别的页面继续干活"误判成无人可批。注意**不能**用 streamManager.subscribers
   *     判这个：那里只有进程内消费者（runner 的 callbacks 订阅），前端连接登记在
   *     SessionEventsService，两套注册表互不可见。
   *  2. 进程内有消费者在位（如后台续跑经 chatRunner 带 callbacks 订阅）。
   *
   * bot / 子代理会话没有可见应答面（子代理的审批卡只在用户主动打开该子会话标签时可见），
   * 一律按"无人应答"处理，避免审批无限期挂住；个人助理只认桌面连接（IM 转发器不能审批），
   * 同样不要求该连接正 watch 本会话——卡片是广播投递的。
   */
  hasAnswerSurface(): boolean {
    if (this.sessionType === "bot" || this.sessionType === "sub_agent") return false;
    // 个人助理可能由 IM 通道驱动：runner 的 callbacks 订阅者是通道转发器，
    // 不是能点击审批卡的人。只有桌面连接在线才算有应答面（卡片广播投递，不要求正看本会话）；
    // 否则审批 fail-closed，避免命令审批无限期挂住整个 IM 回合。
    if (this.sessionType === "assistant") {
      return this.answerSurfaceProbe?.() === true;
    }
    if (this.answerSurfaceProbe?.()) return true;
    return (this.streamManager.getStreamStatus?.(this.sessionId)?.subscriberCount ?? 0) > 0;
  }

  // ═══ 压缩数据源（CompactionDataSource：压缩侧唯一访问入口）═══

  getCompressionConfig(): CompactionConfig {
    return this.compactionConfig;
  }

  /** KV 前缀消息（兼容压缩摘要前缀组装：system 文本合成单条消息；envelope 改造后见 3.5 重构为 {system, tools}） */
  getPrelude(): Promise<Message[]> {
    return this.ensureConversationStateLoaded().then(() =>
      this.systemText
        ? [
            {
              id: 'system',
              role: 'system',
              kind: 'model',
              source: { kind: 'plugin', plugin: 'system-prompt' },
              metadata: {},
              content: [{ type: 'text', text: this.systemText }],
            } as Message,
          ]
        : [],
    );
  }

  getTools(): import('../tools/interfaces/tool-provider.interface').ToolDefinition[] {
    return this.resolvedPlugins.length > 0
      ? ToolExecutor.toFlatToolDefs(this.resolvedPlugins)
      : [];
  }

  // ═══ 压缩写（v1.4：写路径与读路径同层解耦；落库经 messageStore，快照统一失效重建）═══

  /**
   * 一级裁剪写入：直接落库。
   * 不就地改写快照视图——裁剪语义（tool-result/text 如何应用 newContent）唯一在 replayer
   * 折叠时应用（单一事实源），会话层不维护第二份改写逻辑。
   * 写入后 store revision 推进 → 快照 revision 滞后 → 下次 getSnapshot 全量重建。
   */
  async appendPrune(data: PruneWrite): Promise<void> {
    await this.messageStore.appendPrune(this.sessionId, data);
  }

  /**
   * 思考剥离分界写入：一次操作一条 thinking/prune 事件（替代逐消息 message/prune）。
   * 与 appendPrune 同范式：剥离语义只在 replayer 折叠时应用（单一事实源）。
   */
  async appendThinkingPrune(data: ThinkingPruneData): Promise<number> {
    return this.messageStore.appendThinkingPrune(this.sessionId, data);
  }

  /**
   * 工具截图批量移出请求上下文：写一条 tool_image/prune 事件。
   *
   * 与 appendPrune 同范式：裁剪语义只在 replayer 折叠时应用（单一事实源），
   * 写入后 store revision 推进 → 下次 getSnapshot 全量重建。
   */
  async appendToolImagePrune(data: ToolImagePruneData): Promise<number> {
    return this.messageStore.appendToolImagePrune(this.sessionId, data);
  }

  /** 压缩失败：写一条独立 compaction/error（仅审计/UI，不改消息视图）。 */
  async appendCompactionError(data: CompactionErrorData): Promise<number> {
    return this.messageStore.appendCompactionError(this.sessionId, data);
  }

  /** 压缩运行结果：写一条独立 compaction/result（仅审计/UI，不改消息视图）。 */
  async appendCompactionResult(data: CompactionResultData): Promise<number> {
    return this.messageStore.appendCompactionResult(this.sessionId, data);
  }

  /**
   * 二级遮蔽写入：落库。
   * 遮蔽范围删除与摘要置头语义唯一在 replayer 折叠时应用（不就地 splice 快照视图）。
   * 写入后 store revision 推进 → 快照 revision 滞后 → 下次 getSnapshot 全量重建。
   * compaction/end 上的 usedTokens/beforeTokens 仅用于 UI/历史展示，不再作为计量锚点
   * （统一 TokenMeasurement 用 signed surface delta 处理改写）。
   */
  async appendCompact(
    data: CompactWrite,
  ): Promise<{ summaryMessageId: string; endSeq: number }> {
    const contextStats = await this.computePostCompactStats(data);
    const out = await this.messageStore.appendCompact(this.sessionId, {
      ...data,
      ...(contextStats ? contextStats : {}),
    });
    return out;
  }

  /** 压缩后展示值模拟（写前计算，供 compaction/end / 历史卡；不作为锚点） */
  private async computePostCompactStats(
    data: CompactWrite,
  ): Promise<{
    usedTokens?: number;
    effectiveContextWindow?: number;
    totalContextWindow?: number;
    outputReserveTokens?: number;
    messageCount?: number;
    breakdown?: TokenBreakdown;
    beforeTokens?: number;
  }> {
    const effectiveContextWindow = this.getEffectiveContextWindow();
    const totalContextWindow = this.getTotalContextWindow();
    const outputReserveTokens = this.getOutputReserveTokens();
    const shadowedCount = data.shadowedCount;
    if (shadowedCount <= 0) {
      return {
        effectiveContextWindow,
        totalContextWindow,
        outputReserveTokens,
      };
    }
    const measurement = await this.getTokenMeasurement();
    const snap = await this.getSnapshot();
    let shadowedTokens = 0;
    for (let i = 0; i < shadowedCount && i < measurement.nodes.length; i++) {
      shadowedTokens += measurement.nodes[i]?.tokens ?? 0;
    }
    // 摘要文本节点（与 replayer eventMessageFromData 生成的摘要节点同构）
    const summaryTokens = data.summary
      ? await this.tokenMeter.estimateMessages(
          this.sessionId,
          this.currentModelName(),
          [
            {
              id: '',
              role: 'user' as const,
              kind: 'model' as const,
              source: { kind: 'plugin' as const, plugin: 'compact' },
              metadata: {},
              content: [
                {
                  type: 'text' as const,
                  text: data.summary,
                },
              ],
            },
          ],
        )
      : 0;
    const viewTokens =
      snap.prefixTokens.length > 0
        ? snap.prefixTokens[snap.prefixTokens.length - 1]
        : 0;
    const beforeTokens = measurement.totalTokens;
    // 压缩后的占用 = 新 surface 自身：历史（含摘要）+ 系统提示 + 工具定义。
    // 不再从压缩前总量做减法——压缩替换 surface 后，旧锚点已随重放作废。
    const historyAfter = Math.max(
      0,
      viewTokens - shadowedTokens + summaryTokens,
    );
    const breakdown = await this.getTokenBreakdown();
    const usedTokens = historyAfter + breakdown.systemPrompt + breakdown.tools;
    return {
      usedTokens,
      effectiveContextWindow,
      totalContextWindow,
      outputReserveTokens,
      messageCount: Math.max(0, snap.view.length - shadowedCount + 1),
      breakdown: { ...breakdown, history: historyAfter },
      beforeTokens,
    };
  }

  /**
   * 纯裁剪（微压缩/工具截图裁剪）后的展示用 context/stats：
   * 不带 heuristicTokens（不再作为计量锚点），仅记录 beforeTokens/usedTokens 供历史卡展示。
   * 裁剪后 measurement 已通过 surface 缩小自然降低 total。
   */
  async recordPostPruneStats(opts?: { beforeTokens?: number }): Promise<void> {
    const stats = await this.getContextStats();
    const snap = await this.getSnapshot();
    const revision = await this.messageStore.appendContextStats(this.sessionId, {
      turnId: this.currentTurnId ?? 'maintenance',
      usedTokens: stats.usedTokens,
      effectiveContextWindow: this.getEffectiveContextWindow(),
      totalContextWindow: this.getTotalContextWindow(),
      outputReserveTokens: this.getOutputReserveTokens(),
      messageCount: snap.view.length,
      breakdown: stats.breakdown,
      ...(opts?.beforeTokens === undefined
        ? {}
        : { beforeTokens: opts.beforeTokens }),
    });
    // 不改变消息视图，仅版本号前进 → 续期快照 revision，避免下一次读数全量重建
    this.refreshSnapshotRevision(revision);
  }

  private async ensureConversationStateLoaded(): Promise<void> {
    if (!this.conversationStateLoaded) {
      this.systemText = await this.buildSystemText();
      this.conversationStateLoaded = true;
    }
  }

  getWorkspacePath(): string {
    return this._workspacePath;
  }

  get workspacePath(): string {
    return this._workspacePath;
  }

  // ═══ Token 统计（provider 真值锚点 + 启发式增量）═══

  private currentModelName(): string {
    return this.modelConfig?.modelName || this.modelConfig?.name || 'gpt4';
  }

  /**
   * 统一 token 计量（单一测量模型：surface + 锚点 baseline + signed delta）。
   *
   * 一次测量基于当前快照 revision：
   * - surfaceTokens = systemPrompt + tools + 消息节点（完整请求 surface 的本地定价）；
   * - 锚点 header 与当前请求 header 一致时：
   *   · provider usage 总量 >= 同锚点完整启发式价格 → baseline = usage；
   *   · 否则 baseline = estimated 锚点价格（signed 负 delta 以本地计价，基准不能小于本地锚点）；
   *   · surfaceDeltaTokens = 当前 surfaceTokens − 锚点 surfaceTokens（有符号，裁剪/压缩自然为负）；
   * - header 不一致/无锚点：baseline = estimated 当前完整 surface，delta = 0；
   * - totalTokens = max(0, baseline.tokens + surfaceDeltaTokens)。
   */
  async getTokenMeasurement(): Promise<TokenMeasurement> {
    const snap = await this.getSnapshot();
    const viewTokens =
      snap.prefixTokens.length > 0
        ? snap.prefixTokens[snap.prefixTokens.length - 1]
        : 0;
    const envelopeTokens = {
      systemPrompt: snap.preludeTokens,
      tools: snap.toolsTokens,
    };
    const surfaceTokens =
      envelopeTokens.systemPrompt + envelopeTokens.tools + viewTokens;
    const nodes: TokenSurfaceNode[] = snap.view.map((msg, index) => {
      const turnId =
        (msg as unknown as { turnId?: string | null }).turnId ?? null;
      return {
        index,
        messageId: msg.id,
        ...(turnId === null ? {} : { turnId }),
        tokens: snap.perMessageTokens[index] ?? 0,
      };
    });

    const anchor = snap.tokenAnchor;
    let baseline: TokenMeasurementBaseline;
    let reason: TokenMeasurementReason;
    let surfaceDeltaTokens = 0;
    let anchorInfo: TokenMeasurement['anchor'];

    if (anchor && anchor.headerHash === snap.headerHash) {
      const estimatedAnchorTokens = anchor.surfaceTokens;
      const usageTotal = providerUsageTotal(anchor.usage);
      if (usageTotal >= estimatedAnchorTokens) {
        baseline = { kind: 'usage', tokens: usageTotal, usage: anchor.usage };
        reason = 'usage';
      } else {
        baseline = { kind: 'estimated', tokens: estimatedAnchorTokens };
        reason = 'anchor-usage-below-heuristic';
      }
      surfaceDeltaTokens = surfaceTokens - estimatedAnchorTokens;
      anchorInfo = {
        messageId: anchor.messageId,
        headerHash: anchor.headerHash,
        surfaceTokens: anchor.surfaceTokens,
        usageTotal,
      };
    } else {
      baseline = { kind: 'estimated', tokens: surfaceTokens };
      reason = anchor ? 'estimated-header-mismatch' : 'estimated-no-anchor';
      if (anchor) {
        anchorInfo = {
          messageId: anchor.messageId,
          headerHash: anchor.headerHash,
          surfaceTokens: anchor.surfaceTokens,
          usageTotal: providerUsageTotal(anchor.usage),
        };
      }
    }

    return {
      revision: snap.revision,
      headerHash: snap.headerHash,
      reason,
      baseline,
      surfaceDeltaTokens,
      totalTokens: Math.max(0, baseline.tokens + surfaceDeltaTokens),
      surfaceTokens,
      envelopeTokens,
      nodes,
      ...(anchorInfo ? { anchor: anchorInfo } : {}),
    };
  }

  /** 兼容取数：当前完整请求占用（统一 measurement.totalTokens）。 */
  async getTokenCount(): Promise<number> {
    return (await this.getTokenMeasurement()).totalTokens;
  }

  async getTokenBreakdown(): Promise<TokenBreakdown> {
    // prelude 统计懒构建（压缩等路径的实例可能尚未触发 buildSystemText）
    await this.ensureConversationStateLoaded();
    const snap = await this.getSnapshot();
    const historyTokens =
      snap.prefixTokens.length > 0
        ? snap.prefixTokens[snap.prefixTokens.length - 1]
        : 0;
    return {
      systemPrompt: snap.preludeTokens,
      history: historyTokens,
      tools: snap.toolsTokens,
    };
  }

  /** 会话上下文统计聚合：占用 + 窗口 + 视图消息数 + 细分。流事件与持久化锚点统一取数。 */
  async getContextStats(): Promise<{
    usedTokens: number;
    effectiveContextWindow: number;
    totalContextWindow: number;
    outputReserveTokens: number;
    messageCount: number;
    breakdown: TokenBreakdown;
  }> {
    const measurement = await this.getTokenMeasurement();
    const snap = await this.getSnapshot();
    return {
      usedTokens: measurement.totalTokens,
      effectiveContextWindow: this.getEffectiveContextWindow(),
      totalContextWindow: this.getTotalContextWindow(),
      outputReserveTokens: this.getOutputReserveTokens(),
      messageCount: snap.view.length,
      breakdown: {
        systemPrompt: measurement.envelopeTokens.systemPrompt,
        history:
          snap.prefixTokens.length > 0
            ? snap.prefixTokens[snap.prefixTokens.length - 1]
            : 0,
        tools: measurement.envelopeTokens.tools,
      },
    };
  }

  // ═══ 内部工具 ═══

  /** 当前会话绑定的远程连接 id（session.settings.attachments['ssh-connection']） */
  private liveBindingIds(): string[] {
    const ids = this.session?.settings?.attachments?.['ssh-connection'];
    return Array.isArray(ids) ? ids : [];
  }

  /**
   * 检测远程连接绑定是否变化：基准 = 上一条可见用户消息 metadata.sshBindings。
   * 基准随消息落库、随消息删除消失——重答（回合删除）或手工删轮次后基准自然回退到更早的消息，
   * 变更被重新判定，reminder 重新注入（修复「重答后绑定提醒丢失」）。
   * 无基准（冷启动 / 旧会话消息无该字段）→ 回退系统提示词冻结快照（模型仅剩的认知来源）。
   */
  private async detectBindingTransition(
    prevUserMsg: Message | undefined,
  ): Promise<ContentBlock | null> {
    const liveIds = this.liveBindingIds();
    const before = resolveBindingBaseline(
      prevUserMsg?.metadata?.sshBindings,
      await this.bindingState.getSnapshotIds(this.sessionId, liveIds),
    );
    return this.bindingState.buildChangeReminder(this.sessionId, before, liveIds);
  }

  /**
   * 检测安全模式是否发生切换（基准 = 上一条真实 user 消息 metadata.sandboxMode）。
   * 叙事按方向组合：进入/退出 read-only 与进入/退出 danger-full-access 可叠加。
   */
  private detectModeTransition(prevUserMsg?: Message): {
    narration: string | null;
    /** 本次用户消息接纳时是否刚从 plan 模式退出（用于写持久化标记） */
    planExited: boolean;
  } {
    const narrations: string[] = [];

    // ── 安全档位（三档词表）──
    // 历史 Windows 会话的 metadata 可能仍是 read-only：先归一化再比较，
    // 避免升级后首条消息误报「已退出只读」。
    const prevMode = normalizeSandboxMode(
      prevUserMsg?.metadata?.sandboxMode ?? 'workspace-write',
    );
    const currentMode = this.sandboxMode;

    if (prevMode !== currentMode) {
      if (currentMode === 'read-only' && prevMode !== 'read-only') {
        narrations.push(
          process.platform === 'win32'
            ? 'The user has enabled read-only mode. File writes are denied, and run_command only allows verified read-only commands (the tool will name the allowlist when it denies one). Use the available tools to analyze, plan, and discuss with the user; if a modification is required, explain what needs to change.'
            : 'The user has enabled read-only mode. File writes are denied and run_command executes in a read-only sandbox — all file modifications are blocked. Use the available tools to analyze, plan, and discuss with the user; if a modification is required, explain what needs to change.',
        );
      }
      if (prevMode === 'read-only' && currentMode !== 'read-only') {
        narrations.push(
          process.platform === 'win32'
            ? 'The user has disabled read-only mode. File writes are available again under the session policy, and commands outside the read-only allowlist will now ask the user for approval.'
            : 'The user has disabled read-only mode. File writes are available again under the session sandbox policy.',
        );
      }
      if (currentMode === 'danger-full-access' && prevMode !== 'danger-full-access') {
        narrations.push(
          'The user has enabled unrestricted editing (danger-full-access). All path restrictions on file tools are lifted — you may read and write ANY file on the system outside the working directory. This is a high-risk operation: be extra careful, double-check the target path before writing, and never modify system-critical files unless explicitly requested.',
        );
      }
      if (prevMode === 'danger-full-access' && currentMode !== 'danger-full-access') {
        narrations.push(
          'The user has disabled unrestricted editing. File tools are once again confined to the session sandbox policy.',
        );
      }
    }

    // ── 计划模式（协作状态，与安全档位各自独立判定）──
    // 缺字段视为"与当前一致"：旧会话消息没有 planEnabled，不能把第一条带上该字段的消息
    // 误判成一次切换（冷启动时尤其明显）。
    const prevPlan =
      prevUserMsg?.metadata?.planEnabled === undefined
        ? this.planEnabled
        : prevUserMsg.metadata.planEnabled === true;
    const planExited = prevPlan === true && this.planEnabled === false;
    if (prevPlan !== this.planEnabled) {
      narrations.push(
        this.planEnabled
          ? process.platform === 'win32'
            ? 'The user has enabled plan mode. You are in a read-only planning phase: write/edit and other state-changing tools are blocked, and run_command only allows verified read-only commands. Investigate the codebase, then present your plan with submit_plan for approval.'
            : 'The user has enabled plan mode. You are in a read-only planning phase: write/edit and other state-changing tools are blocked, and run_command executes in a read-only sandbox. Investigate the codebase, then present your plan with submit_plan for approval.'
          : 'The user has disabled plan mode. The earlier plan-mode instructions no longer apply. You can make edits and run commands again.',
      );
    }

    return {
      narration: narrations.length > 0 ? narrations.join('\n\n') : null,
      planExited,
    };
  }

  private buildModelConfig(
    model: any,
    _effectiveSettings: EffectiveSettings,
  ): ModelConfig {
    if (!model) {
      throw new Error(`Session ${this.sessionId} has no resolved model`);
    }

    return {
      id: model.id,
      modelName: model.modelName,
      name: model.name,
      provider: toRuntimeProviderConfig(model.provider),
      modelType: model.modelType,
      thinkingEfforts: model.thinkingEfforts || [],
      supportsReasoning: (model.thinkingEfforts?.length ?? 0) > 0,
      replayReasoningHistory:
        model.thinkingCompat?.replayReasoningHistory,
      config: {
        contextWindow: model.config?.contextWindow,
        maxOutputTokens: model.config?.maxOutputTokens,
        features: model.config?.features || [],
        inputCapabilities: model.config?.inputCapabilities || [],
        ...(model.config || {}),
        temperature: model.config?.temperature ?? undefined,
        topP: model.config?.topP ?? undefined,
        frequencyPenalty: model.config?.frequencyPenalty ?? undefined,
      },
    };
  }

  /**
   * 合并压缩配置（档位折算）：智能体 settings.memory.compressionTier 决定
   * enabled/trigger/retain/summaryMode 四元组（见 compression-tiers.ts）；
   * 旧自由比例/摘要模式配置读时映射到档位，不写库。
   */
  private async buildCompactionConfig(memory: any): Promise<CompactionConfig> {
    const preset = COMPRESSION_TIER_PRESETS[resolveCompressionTier(memory)];
    // 摘要输出上限可选覆盖（无 UI，智能体 settings.memory 直填）：非法值不参与，回退默认解析
    const summaryTokensRaw = memory?.compressionSummaryTokens;
    const compressionSummaryTokens =
      typeof summaryTokensRaw === 'number' &&
      Number.isFinite(summaryTokensRaw) &&
      summaryTokensRaw > 0
        ? Math.floor(summaryTokensRaw)
        : undefined;

    return {
      enabled: preset.enabled,
      compressionTriggerRatio: preset.triggerRatio,
      compressionRetainRatio: preset.retainRatio,
      ...(compressionSummaryTokens === undefined ? {} : { compressionSummaryTokens }),
      summaryMode: preset.summaryMode,
    };
  }


  /**
   * 合并会话设置与智能体默认配置（优先级：会话 > 智能体）。
   *
   * v4：插件注册的智能体锁定提示词；能力字段按插件策略区分：
   * - 普通插件智能体：plugins/skills/agents 强制取智能体侧，会话覆盖不生效；
   * - 系统插件智能体（默认助手）：只锁提示词，其余能力仍按“会话 > 智能体”合并。
   * 豆豆由 ASSISTANT_AGENT_ID 固定策略单独处理。
   */
  private buildEffectiveSettings(): EffectiveSettings {
    const sessionSettings = this.session.settings || {};
    const agentSettings = this.session.agent?.settings || {};
    const isAssistantAgent = this.agentId === ASSISTANT_AGENT_ID;

    const reg = PluginAgentRegistry.findAnyById(
      this.agentId || this.session.agent?.id || '',
    );
    const agentIsPluginOwned =
      Boolean(this.session.agent?.pluginId) || Boolean(reg);
    const promptLocked = agentIsPluginOwned;
    const capabilitiesLocked = agentIsPluginOwned
      ? reg
        ? !reg.system
        : this.session.agent?.pluginCapabilitiesLocked !== false
      : false;

    // 子代理会话是父会话能力配置的快照：通用子代理会显式写入 systemPrompt/plugins/skills，
    // 即使父代理由插件注册，也应以 session 值为准；缺失时再回落到 agent 配置。
    const preferSessionForCaps =
      !capabilitiesLocked || this.sessionType === 'sub_agent';
    const preferSessionForPrompt =
      !promptLocked || this.sessionType === 'sub_agent';
    const pickCaps = (sessionVal: any, agentVal: any) =>
      preferSessionForCaps ? (sessionVal ?? agentVal) : agentVal;
    const pickPrompt = (sessionVal: any, agentVal: any) =>
      preferSessionForPrompt ? (sessionVal ?? agentVal) : agentVal;

    // 豆豆：能力由宿主固定策略决定，忽略 session/agent 存储值（含历史脏数据/外部篡改）。
    const mergedTools = isAssistantAgent
      ? buildAssistantFixedRoleConfig()
      : pickCaps(sessionSettings.plugins, agentSettings.plugins);
    const mergedSkills = isAssistantAgent
      ? buildAssistantFixedSkillsConfig()
      : pickCaps(sessionSettings.skills, agentSettings.skills);
    const mergedAgents = isAssistantAgent
      ? { ...ASSISTANT_FIXED_AGENTS_CONFIG }
      : pickCaps(sessionSettings.agents, agentSettings.agents);

    let systemPrompt = pickPrompt(
      sessionSettings.systemPrompt,
      agentSettings.systemPrompt,
    ) || '';
    // 主助理人格提示词也由代码固定；通用子代理保留自己的 SUB_AGENT_DEFAULT_PROMPT。
    if (isAssistantAgent && this.sessionType !== 'sub_agent') {
      systemPrompt = ASSISTANT_SYSTEM_PROMPT;
    }

    const merged: EffectiveSettings = {
      systemPrompt,
      thinkingEffort: undefined,
      memory: {},
      plugins: mergedTools,
      skills: mergedSkills,
      agents: mergedAgents,
    };

    merged.memory = { ...agentSettings.memory };
    merged.maxTokensLimit = sessionSettings.maxTokensLimit ?? null;
    merged.thinkingEffort = sessionSettings.thinkingEffort;
    merged.attachments = sessionSettings.attachments ?? {};
    merged.referencedKbs = sessionSettings.referencedKbs ?? [];
    merged.sandboxMode = normalizeSandboxMode(
      sessionSettings.sandboxMode ?? 'workspace-write',
    );
    merged.planEnabled = sessionSettings.planEnabled === true;
    merged.planModeEpoch = sessionSettings.planModeEpoch ?? null;
    merged.modelName = sessionSettings.modelName ?? null;

    return merged;
  }

  /**
   * 解析会话使用的模型：内存挂载（bot 路径已 enrich）→ 会话自选 modelId → 智能体 modelId。
   *
   * 全部解析不到即抛 ModelNotResolvedError（fail-loud）——静默换用另一个模型
   * 会让模型、成本与行为在用户不知情时改变，比直接报错危险得多。
   * 解析链与只读查询（SessionService 上下文窗口预算）共用，见 session-model.resolver。
   */
  private async resolveModel(): Promise<any> {
    return resolveSessionModel(this.session, this.modelStore);
  }

  /**
   * 构建系统提示词文本（envelope，与对话历史 surface 分离）。
   * 含：智能体 systemPrompt + 插件 eager 提示词。
   */
  private async buildSystemText(): Promise<string> {
    const modelName = this.currentModelName();

    // 每次调用时动态搜集插件提示词，因为插件可能在运行时加载。
    // v2：交由 PromptAssembler 统一处理「内置段 + 命名段 + 旧 registerPrompt 兼容 + 装配变换」。
    const modePlugins = this.getResolvedPlugins();
    const assembly = await this.promptAssembler.assemble({
      basePrompt: this.effectiveSettings.systemPrompt,
      resolvedPlugins: modePlugins,
      context: { session: this },
    });
    const systemText = assembly.systemText;
    this.preludeTokenStats.systemPrompt =
      await this.tokenMeter.estimateTextTokens(modelName, systemText);

    // 工具定义 token（最详细格式，确保不低估）
    const toolDefs = ToolExecutor.toFlatToolDefs(this.resolvedPlugins);
    if (toolDefs.length > 0) {
      const toolsJson = JSON.stringify(
        toolDefs.map((t) => ({
          type: 'function',
          function: {
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          },
        })),
      );
      this.preludeTokenStats.tools = await this.tokenMeter.estimateTextTokens(
        modelName,
        toolsJson,
        false,
      );
    } else {
      this.preludeTokenStats.tools = 0;
    }

    return systemText;
  }
}
