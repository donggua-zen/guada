import { TokenBreakdown, TurnFinish } from "./interfaces";
import type { Message, FileRef } from "../../common/types/conversation.types";
import type { RuntimeProviderConfig } from "../llm-core/utils/provider-runtime.util";

// ============================================================================
// DTO: 模型配置
// ============================================================================

/**
 * 模型特性标识
 *
 * 注意：没有 `thinking`——"能不能思考"由 `ModelConfig.thinkingEfforts`（档位菜单）
 * 唯一表达，不再用 features 里的布尔标记（两份信号必然漂移）。
 */
export type ModelFeature = "tools" | "vision" | "image";

/**
 * 模型调用参数
 *
 * 合并到 ModelConfig 中，避免调用方分别获取两份配置。
 */
export interface ModelConfig {
  /** 模型唯一标识 */
  id: string;
  /** 模型名称（用于 API 调用） */
  modelName: string;
  /** 显示名称 */
  name: string;
  /** 供应商运行时配置（由 ProviderFileStore 的实例+类型卡合并视图派生） */
  provider: RuntimeProviderConfig;
  /** 模型类型 */
  modelType: string;
  /**
   * 思考档位菜单（能力与档位是同一份数据）：
   * 空数组 = 不能思考（不发思考参数、不回传 reasoning、UI 不显示控件）。
   */
  thinkingEfforts: string[];
  /**
   * 是否具备思考能力（thinkingEfforts 菜单非空）。
   * 非思考模型一律剥离历史思考；有能力的模型按同模型/跨模型策略回放。
   */
  supportsReasoning?: boolean;
  /**
   * 历史思考回传的显式覆盖（compat.replayReasoningHistory）：
   * undefined/true = 同模型全量回传、跨模型降级为无签名文本；
   * false = 仅当前轮保留（旧行为）。
   */
  replayReasoningHistory?: boolean;
  /** 完整模型参数（含原生配置和运行时调用参数） */
  config: {
    contextWindow?: number;
    maxOutputTokens?: number;
    features?: ModelFeature[];
    inputCapabilities?: string[];
    // 运行时调用参数（与会话设置合并）
    temperature: number;
    topP: number;
    frequencyPenalty: number;
    [key: string]: any;
  };
}

// ============================================================================
// 会话运行模式
// ============================================================================

/**
 * 会话安全模式（三档词表，对 shell 与文件工具同时生效）
 *
 * - read-only: 只读——文件写入被拒绝，run_command 经沙盒 --read-only 执行（全盘只读）
 * - workspace-write: 工作区可写（默认）——文件工具限工作区内，shell 命令经沙盒
 *                    限制写入仅在工作目录内
 * - danger-full-access: 自由编辑——不启用沙盒，文件工具不限制工作目录，
 *                       可读写任意路径（高风险，UI 以红色警示）
 *
 * 模型不能自我提权：越界一律由系统询问用户（命令策略审批卡 / 文件写入审批卡），
 * 无人可应答时 fail-closed 拒绝；档位切换只由用户在界面上完成。
 *
 * 计划模式（原 plan）已从安全词表移除，列入后续待办——计划协作本质是只读执行的
 * 软引导，后续以独立协作状态回归，不与安全词表混同（与 plan-mode 正交）。
 */
export type SessionSandboxMode = import("../../common/services/sandbox-policy").SandboxMode;

/**
 * 获取消息选项
 */
export interface GetMessagesOptions {
  /** 排除的提示词部件（如 ["tool"] 跳过工具提示词） */
  exclude?: string[];
}

// ============================================================================
// ISessionContext: Agent 循环唯一依赖的会话抽象
// ============================================================================

/**
 * 会话上下文
 *
 * 为 Agent 循环提供类型安全、结构稳定的运行环境配置。
 * 屏蔽底层 session 结构差异，支持"持久化会话"和"内存虚拟会话"两种模式。
 *
 * 聚合了会话配置（模型、工具、提示词）和对话状态（消息历史、压缩），
 * 是 Agent 循环的唯一依赖接口。
 *
 * 设计原则：
 * - 只读视图：Agent 循环不应修改会话配置，所有方法返回快照或常量
 * - 懒加载：工具列表等昂贵操作按需执行
 * - 零泄漏：不暴露原始 session 对象，防止越界访问
 */
export interface ISessionContext {
  // === 身份标识 ===
  readonly sessionId: string;
  readonly sessionType: "web" | "bot" | "sub_agent" | "side_chat" | "assistant";
  /** 父会话 ID（子代理场景下为主会话 ID，主会话场景下为 null） */
  readonly parentSessionId?: string | null;
  /** 当前会话绑定的智能体 ID（无智能体时为 null） */
  readonly agentId?: string | null;
  /** 机器人 ID（仅 bot 会话有值） */
  readonly botId?: string | null;
  /** 外部 ID（bot 会话中为 "platform:type:nativeId"，nativeId 即平台 conversationId） */
  readonly externalId?: string | null;

  // === 安全模式 ===
  /** 获取当前会话安全模式（read-only | workspace-write | danger-full-access） */
  getSandboxMode(): SessionSandboxMode;
  /** 设置会话安全模式（运行时切换，如 UI 政策控件） */
  setSandboxMode(mode: SessionSandboxMode): Promise<void>;
  /**
   * 当前会话是否存在"人能应答审批"的面（命令策略层 fail-closed 用）。
   *
   * 判据是"有任一在线前端事件连接"：审批卡经 `ask_requested` 全局广播下发，任何连接都能
   * 应答，不要求它正看着本会话。
   *
   * false = 没有人会看到审批卡：子代理会话、机器人会话、以及桌面/网页全部离线
   * （页面关掉/未打开）。这类场景下需要人工批准的操作一律直接拒绝，避免无限挂起。
   */
  hasAnswerSurface(): boolean;
  /** 工具范围锁定（瞬态、不入库，正交于安全模式）：仅允许指定插件的工具；null = 不限制（影子轮次等场景使用） */
  setToolScope(pluginId: string | null): void;
  /** 读取当前工具范围锁定 */
  getToolScope(): string | null;
  /**
   * 逐回合工具白名单（瞬态、不入库）：Bot 安全模式按发送者身份注入的只收窄策略。
   * null = 不限制。决议结果与执行器都以此为准。
   */
  getToolPolicy?(): import("../../common/types/tool-policy").ToolPolicy | null;
  /**
   * 路径牢笼（瞬态、不入库，正交于安全模式）。
   *
   * 设置后文件工具只能访问该根目录内的路径（读/写/编辑/glob/grep 一律受限），
   * 且牢笼内的写入不受安全模式只读限制——供记忆维护这类系统级写入使用。
   * null = 不限制（普通对话）。
   */
  setPathJail(root: string | null): void;
  /** 读取当前路径牢笼（null = 不限制） */
  getPathJail(): string | null;

  // === 计划模式（协作状态） ===
  /**
   * 计划模式开关。与安全模式正交：不改写 sandboxMode，也不与其共用词表。
   * 开启后由 ToolExecutor 的计划门强制只读（写类工具硬拒、run_command 走只读沙盒），
   * 由注册的 turn reminder provider 每轮提供引导；模型只能经 submit_plan 审批后退出。
   */
  getPlanEnabled(): boolean;
  /**
   * 设置计划模式（运行时切换；用户从界面开关，或 submit_plan 审批通过后关闭）。
   * 实现负责持久化——模型发起的退出必须自己落库，否则重启后计划模式复活。
   */
  setPlanEnabled(enabled: boolean): Promise<void>;
  /**
   * 当前计划周期标识（随 settings.planModeEpoch 持久化）。
   * 完整提醒按周期只落一份；压缩遮蔽后由 provider 自动补一份。
   */
  getPlanModeEpoch(): string | null;

  // === 模型配置 ===
  /** 获取完整模型配置（含运行时调用参数） */
  getModelConfig(): ModelConfig;
  /** 当前协议原生 tool result 支持的媒体类型（未声明/未知协议返回空数组） */
  getNativeToolResultMedia?(): import("../llm-core/utils/model-capabilities.util").MediaInputKind[];
  /** 检查模型是否支持指定特性 */
  supportsFeature(feature: ModelFeature): boolean;

  // === 提示词与上下文 ===
  /** 获取思考强度配置 */
  getThinkingEffort(): string | undefined;

  // === 工具相关 ===
  /** 获取已决议的插件列表（resolvePlugins 的结果快照） */
  getResolvedPlugins(): import("../plugins/types/plugin.types").ResolvedPluginInfo[];
  /** 获取合并后的会话设置（指定字段或全部） */
  getSettings(field?: string): any;
  // === 统一交互（审批/询问共用 ask/* 审计；无超时） ===
  /** 记录交互请求事件（发起 ask 时写日志，审计源） */
  appendAskAsked(
    data: import("../../common/persistence/types").AskAskedData,
  ): Promise<void>;
  /** 记录交互应答事件（应答/取消后写日志；每次 asked 必有 answered） */
  appendAskAnswered(
    data: import("../../common/persistence/types").AskAnsweredData,
  ): Promise<void>;

  // === 会话模式（计划模式协作状态） ===
  /** 记录会话模式变更事件（审计/切换历史；事实源仍是 session.settings） */
  appendSessionModeChanged(
    data: import("../../common/persistence/types").SessionModeChangedData,
  ): Promise<void>;

  /**
   * 记录子代理关联（工具调用 → 子会话，一次性状态的事实源）。
   *
   * **必须在 publishStream(subagent_link) 之前调用**：流帧的 logSeq 取发布时刻的日志尾，
   * 先落库才能让该帧水位覆盖自身。返回写入后的 seq。
   * 用 `?` 是因为并非所有会话上下文实现都需要持久化能力。
   */
  appendSubAgentLink?(
    data: import("../../common/persistence/types").SubAgentLinkData,
  ): Promise<number>;

  /**
   * 记录轮次重试事件（turn/retry）。由 publishStream 在发布 retry 流帧前自动调用，
   * 保证 logSeq 覆盖自身；刷新后前端据此重建重试徽标。
   */
  appendTurnRetry?(
    data: import("../../common/persistence/types").TurnRetryData,
  ): Promise<number>;

  /** 记录上下文窗口变化提示（context/window_changed），同上由 publishStream 自动调用 */
  appendContextWindowChanged?(
    data: import("../../common/persistence/types").ContextWindowChangedData,
  ): Promise<number>;

  // === 流事件发布（唯一发布面，深层直发） ===
  /**
   * 发布流式事件到会话活跃流（deep 层模块直发入口：引擎、钩子订阅者、审批服务等）。
   *
   * 实现内组装 baseSeq 续传游标（"先入库后发事件"契约）后交 SessionStreamManager.publish
   * （eventBuffer 缓存 + 进程内扇出 + SSE 直投三合一）。无活跃流时静默丢弃。
   */
  publishStream(chunk: import("./types/event-chunk.types").SessionStreamEvent): Promise<void>;

  /**
   * 持久化一次小轮次上下文占用（冷启动/意外退出恢复用）。
   *
   * 与 publishStream 的实时 context_stats 分离：本方法只落盘，
   * 实时广播仍由调用方 publishStream。写入失败由调用方按 fail-soft 处理。
   */
  appendContextStats(
    turnId: string,
    stats: import("./types/event-chunk.types").ContextStatsPayload,
  ): Promise<void>;

  // === 轨迹（envelope + step 括号；log-only） ===
  /**
   * envelope 请求侧快照（system/tools/model/provider）：与上次写入比对，变更才落盘。
   * request/header 的 headerEquals 结构去重（reason: initial | change）。
   * 每 step 前调用一次；对比成本有引用短路 + 缓存 systemText，亚毫秒级。
   */
  appendEnvelopeIfNeeded(): Promise<void>;
  /** step/start：开一次模型调用括号（主循环含其工具执行；辅助调用为单次调用）。 */
  appendStepStart(
    data: import("../../common/persistence/types").StepStartData,
  ): Promise<number>;
  /** step/end：收调用括号（失败/中止也必须落 error 语义收口；与 step/start 配对）。 */
  appendStepEnd(
    data: import("../../common/persistence/types").StepEndData,
  ): Promise<number>;

  // === 压缩数据源 ===
  /** 获取实际生效的上下文窗口大小（压缩决策等场景使用；总窗口 − 封顶输出预留） */
  getEffectiveContextWindow(): number;
  /** 获取输入 + 输出共享总窗口（主请求 max_tokens preflight 使用） */
  getTotalContextWindow(): number;

  // === 工作目录 ===
  /** 获取会话工作目录路径 */
  readonly workspacePath: string;
  getWorkspacePath(): string;

  // === 游标控制 ===
  // === 对话状态管理 ===
  /** 初始化：加载历史消息、恢复压缩状态 */
  initialize(): Promise<void>;
  /**
   * 获取对话历史消息列表（surface，不含 system 提示词）。
   * 系统提示词走 getSystemText()（envelope，与历史分离）。
   *
   * 返回的数组是共享快照引用（只读契约），消费方禁止就地修改。
   */
  getHistory(): Promise<Message[]>;
  /** 系统提示词文本（envelope；请求组装经 builder 消费） */
  getSystemText(): string;
  /** 追加一次 LLM 调用/注入到历史并持久化（Message[]，三层） */
  appendMessages(messages: Message[]): Promise<void>;
  /** 插件注入一条隐藏 user 消息（落库成为历史；kind='model' + source.plugin + metadata.hidden） */
  injectUserPrompt(content: string, plugin: string): Promise<void>;
  /**
   * 持久化待保存的消息。
   *
   * ⚠️ 历史遗留：JSONL append 即实时落盘,persist 不再承担真实落盘职责,
   * 保留为空实现,未来可用于分卷/整理等杂活。
   */
  persist(): Promise<void>;
  /** 原子累加轮次总耗时并保存结束信息到 Turn.metadata */
  finalizeTurn(turnId: string, durationMs: number, finish: TurnFinish): Promise<void>;

  /**
   * agent 开始消费该回合时开回合:写 turn/start(先于 user/message,回合定界)。
   * 返回回合 turnId,作为后续 appendMessages / finalizeTurn 的归属游标。
   * @param options.replaceTurnId 整轮次重答:先写 turn/delete 遮蔽旧轮次,再开新回合
   */
  beginTurn(options?: {
    replaceTurnId?: string;
    preGenTurnId?: string;
  }): Promise<string>;

  /**
   * 删除本轮对话:写 turn/delete 事件(append-only),replayer 重放时 splice 移除该回合。
   * 与压缩遮蔽(visible=false,前端保留占位)语义区分:删除 = 视图彻底移除。
   */
  deleteTurn(turnId: string): Promise<void>;

  /**
   * 修复未闭合回合末尾的悬空 tool-call（补齐 isError 合成结果）。
   *
   * 命中上游「工具配对非法」错误后的自愈入口：这类 400 不是上下文长度问题，
   * 压缩无用，要动的是历史本身；修复成功即可重试原请求。可选能力——不支持时
   * 自愈退化为「请求侧 tool-pairing.guard 占位兜底 + 重试一次」。
   *
   * @returns 补写的合成结果条数（0 = 无开放回合或无悬空调用）
   */
  repairDanglingToolCalls?(): Promise<number>;

  /**
   * 追加用户消息:写 user/message(后于 turn/start),不建回合外壳、不返回三层结构。
   * 返回用户消息(三层 Message),供 agent-engine 广播 user_message 事件。
   * @param options.blocks 原生内容块（S2：结构化入站消息，存在时优先于 content/files 构造）
   * @param options.source 显式消息来源（P4b：队列投递写入；缺省折叠时按 kind 推导）
   */
  addUserMessage(
    content: string,
    files?: FileRef[],
    options?: {
      replaceTurnId?: string;
      knowledgeBaseIds?: string[];
      metadata?: Record<string, any>;
      blocks?: import('../../common/types/conversation.types').ContentBlock[];
      source?: import('../../common/types/conversation.types').MessageSource;
    },
  ): Promise<{ messageId: string; userMessage: any; autoTitleInput?: string }>;

  /** 生成唯一 ID（通用：attachmentId/turnId 等非消息 id） */
  generateId(): string;
  /** 生成下一个有序消息 id（m_<ULID>，按时间单调；遮蔽分界点标记依据） */
  generateMessageId(): string;
  /** 获取当前 Token 计数（当前视图按需估算，provider 真值锚点 + 启发式增量） */
  getTokenCount(): Promise<number>;
  /** 获取细粒度 Token 统计（系统提示词/历史/工具定义，按需计算） */
  getTokenBreakdown(): Promise<TokenBreakdown>;
  /** 会话上下文统计聚合（占用 + 窗口 + 视图消息数 + 细分），流事件与持久化锚点统一取数 */
  getContextStats(): Promise<{
    usedTokens: number;
    /** 压缩有效窗口（总窗口 − 封顶输出预留，最多 21K） */
    effectiveContextWindow: number;
    /** 输入 + 输出共享总窗口（请求 preflight 使用） */
    totalContextWindow: number;
    /** 压缩决策扣掉的输出预留（0..21K） */
    outputReserveTokens: number;
    messageCount: number;
    breakdown: TokenBreakdown;
  }>;
}
