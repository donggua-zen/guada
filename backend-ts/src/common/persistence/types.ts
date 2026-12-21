/**
 * JSONL 持久化 — 事件类型与基础接口
 * 分层事件模型（回合制）：
 *   turn/start + turn/finish（回合：一次输入 = 用户 + 助手，一对一轮回）
 *   step/start + step/end（调用括号：一次模型调用 + 其工具执行；
 *                         log-only，让辅助调用与失败尝试在日志留痕、给调用级元数据锚点）
 *   user/message + assistant/message + tool/result（消息级三事件，内容平铺内嵌）
 *   turn/delete（删除本轮对话 = 按回合 id 遮蔽整个轮次；整轮次重答 = turn/delete 旧轮次 + 正常回答流程）
 *   message/prune（内容裁剪）、compaction/start + summary + end（压缩括号）、compaction/error（压缩失败）
 * 回放产出扁平消息 surface（MessageNode IS-A Message，带 seq/turnId 归属标签）。
 */

import type {
  Message,
  ContentBlock,
  FileRef,
  TokenUsage,
} from '../types/conversation.types';
import type { RequestMetrics } from '../types/request-metrics.types';

// ─── 事件类型 ───

export type EventType =
  | 'session/init'
  | 'session/rotate'
  | 'envelope'
  | 'turn/start'
  | 'turn/resume'
  | 'turn/finish'
  | 'step/start'
  | 'step/end'
  | 'user/message'
  | 'assistant/message'
  | 'tool/result'
  | 'turn/delete'
  | 'message/prune'
  | 'thinking/prune'
  | 'tool_image/prune'
  | 'compaction/start'
  | 'compaction/summary'
  | 'compaction/end'
  | 'compaction/error'
  | 'compaction/result'
  | 'command/run'
  | 'command/done'
  | 'message/meta'
  | 'ask/asked'
  | 'ask/answered'
  | 'session/mode_changed'
  | 'context/stats'
  | 'goal/change'
  | 'sub_agent/link'
  | 'turn/retry'
  | 'context/window_changed'
  /**
   * 辅助对话继承信封：data.event 内层是父会话的一条原始事件。
   * 模型侧由 replayer 递归折叠（父历史对模型可见）；前端读路径
   * （SessionReplayService）整体过滤，子会话时间线从空白开始。
   */
  | 'side_chat/inherit'
  /**
   * 个人助理「新对话」边界：模型侧折叠时清空此前的可见消息，
   * 前端仍保留完整时间线并渲染分隔线。仅出现在 sessionType='assistant' 的会话。
   */
  | 'assistant/segment';

// ─── 基础事件 ───

export interface BaseEvent {
  type: EventType;
  seq: number;
  time: number; // Unix 毫秒
  data: Record<string, unknown>;
}

// ─── 回合级事件（turn/start + turn/finish）───

/**
 * 创建回合外壳（一次输入回合：用户 + 助手，一对一）。
 */
export interface TurnCreateData {
  turnId: string;
  /** 回合种类（统一 'turn'） */
  kind: 'turn';
  metadata?: Record<string, unknown> | null;
}

/**
 * 续传回合:断点恢复(resume)时重开既有回合括号。
 * 不新建外壳(目标回合已存在),仅把重放游标 currentTurnId 指回目标回合,
 * 使续传落库的 assistant/message、tool/result 正确归入该回合。
 */
export interface TurnResumeData {
  turnId: string;
}

/**
 * 回合完成：回合级事实收口（finishReason / 耗时 / 模型 / 异常）。
 * Token 字段收敛（usage 聚合只落一次）：
 * - usage 聚合不落盘——读侧从回合内 assistant/message.metadata.usage 累加
 *   （前端 TurnItem 早已读侧聚合；turn.metadata.usage 此前为死写）；
 * - 占用快照唯一载体是 context/stats（本事件不携带 usedTokens/effectiveContextWindow——
 *   与最后一次 context/stats 同值，属冗余双写）。
 * 消费方：replayer 只作回合边界（清游标，不消费 data）；
 * 前端 streamProjector 取 finishReason/modelName/errorDetail/totalDurationMs 写 turn.metadata。
 */
export interface TurnFinishData {
  turnId: string;
  /** 模型结束原因（stop / tool-calls / error / timeout / user_cancel 等） */
  finishReason?: string;
  /** 整轮耗时 ms */
  totalDurationMs?: number;
  /** 异常详情（若有） */
  errorDetail?: unknown;
  /** 所用模型 */
  modelName?: string;
}

/**
 * 小轮次上下文占用锚点（每次 LLM 请求落库后写入）。
 *
 * Token 收敛后是唯一的占用快照载体（turn/finish 不再携带 token 字段）：
 * 流式中意外退出时，冷启动扫描事件页仍能恢复到最后一个完成的小轮次，
 * 不会因为回合未收口而显示 0。
 */
export interface ContextStatsData {
  /** 所属回合（前端重答/删除回合过滤用） */
  turnId: string;
  /** 当前完整请求 token（envelope + 可见视图） */
  usedTokens: number;
  /** 有效上下文窗口（压缩有效窗口：总窗口 − 封顶输出预留） */
  effectiveContextWindow: number;
  /** 输入 + 输出共享总窗口（请求 preflight 使用；旧数据缺省） */
  totalContextWindow?: number;
  /** 压缩决策扣掉的输出预留（0..21K；旧数据缺省） */
  outputReserveTokens?: number;
  /** 可见视图消息数 */
  messageCount?: number;
  /** 细分 token */
  breakdown?: {
    systemPrompt: number;
    history: number;
    tools: number;
  };
  /** 本次请求的媒体负载（图片 base64 字节/预算/张数；旧锚点缺省） */
  request?: RequestMetrics;
  /**
   * 可选：与 usedTokens 配套的启发式总量。
   * 仅“裁剪后修正占用”的锚点 stats 携带；普通每次请求的 stats 不带，
   * replayer 只有看到该字段才把事件当作 OccupancyAnchor。
   */
  heuristicTokens?: number;
  /** 可选：裁剪前实测占用（压缩历史 before/after 对比） */
  beforeTokens?: number;
}

// ─── 调用级括号（step/start + step/end：一次模型调用 + 其工具执行）───

/**
 * LLM 调用来源（step 事件的 source）。
 * 与 llm-core 的 UsageSource 同构（持久化层不反向依赖模块层，两边同步维护），
 * 另扩展插件 LLM seam 的 `plugin:<id>` 形态。
 */
export type StepSource =
  | 'main_turn'
  | 'subagent'
  | 'compaction'
  | 'session_title'
  | 'commit_message'
  | 'memory_sync'
  | 'image_recognition'
  | 'goal_verification'
  | 'other'
  | `plugin:${string}`;

/**
 * 请求侧媒体占位清单条目：本次请求被媒体预算替换为文本占位的图片。
 * 由 builder 把 media-budget 投影的 omittedRefs 映射到消息 id 后带出，
 * 供轨迹查看器标注「模型在该次请求里看到的是占位文本而非图片」。
 */
export interface StepMediaOverlayEntry {
  /** 被替换的消息 id（与事件日志消息 id 同一命名空间） */
  messageId: string;
  /** 消息内 image 块下标 */
  blockIndex: number;
  /** 替换后的占位文本 */
  placeholder: string;
}

/**
 * step/start：开一次模型调用括号（log-only，不参与消息 surface 折叠）。
 *
 * 主循环：turnId 归属当前回合，transient 携带本次请求尾部注入的瞬态消息
 * （verbatim——它们只存在于 wire 请求尾部，不落日志 surface，不记录就不可追溯）。
 * 辅助调用：turnId=null，fullInput 携带全量请求输入（预算有界，体积小）。
 */
export interface StepStartData {
  /** 归属回合（主循环）；辅助调用为 null */
  turnId: string | null;
  /** 回合内第几次调用（agent-engine iterationCount）；辅助调用为其自身轮次/次数序号 */
  step: number;
  /** 调用来源（与 usageContext.source / purpose 对齐） */
  source: StepSource;
  /** 本次请求模型（来自会话 modelConfig） */
  model?: string;
  provider?: string;
  /** 同一次逻辑请求的 id（主循环 = 预分配的 assistant messageId；重试/attempt 归组依据） */
  requestId: string;
  /** 主循环专用：本次请求尾部注入的瞬态消息（不落 surface，verbatim 记录） */
  transient?: Message[];
  /** 辅助调用专用：全量请求输入（预算有界） */
  fullInput?: Message[];
}

/**
 * step/end：收调用括号（log-only）。
 * 必须与 step/start 配对闭合（记录器 finally 兜底）；失败也要落 end（error 语义），
 * step/end 的收口纪律：agent-loop 在 finally 里收口。
 */
/** 流恢复摘要（step/end 审计） */
export interface StepStreamRecoverySummary {
  branch: "no_tool_committed" | "tool_settlement" | "continuation";
  attempt: number;
  maxAttempts: number;
  failureKind?: string;
  anchorId?: string;
  failedRequestId?: string;
  discardedTextChars?: number;
  discardedReasoningChars?: number;
  discardedToolCallChars?: number;
}

export interface StepEndData {
  requestId: string;
  /** 最终成功尝试的序号（streamWithTransportRetry 内部重试计数；无重试 = 0） */
  attemptIndex: number;
  /**
   * 该次调用的 token 用量（上游 usage 聚合）。仅辅助调用写——辅助调用不产生
   * assistant/message，无其它载体；主循环的 usage 由 assistant/message.metadata.usage
   * 承载（事实单载体），投影端从 OUT 区合成，本字段缺省即主循环路径。
   */
  usage?: TokenUsage;
  /** 上游 finishReason（stop / tool-calls / error / user_cancel 等，与 turn/finish 同源） */
  finishReason?: string;
  /** 从 step/start 到收口的耗时 ms */
  durationMs: number;
  /** 失败/中止时的错误（收口纪律：异常路径也要闭合） */
  error?: { name: string; message: string };
  /** 主循环：本次调用产出的 assistant 消息 id（OUT 区锚点；空消息/失败路径缺省） */
  assistantMessageId?: string;
  /** 媒体预算占位清单（本次请求被替换为文本占位的图片） */
  mediaOverlay?: StepMediaOverlayEntry[];
  /** 流恢复摘要（本次尝试是否因流失败被丢弃/工具结算） */
  streamRecovery?: StepStreamRecoverySummary;
  /** 输出长度续写摘要 */
  outputContinuation?: { attempt: number; maxAttempts: number };
}

// ─── 消息级三事件（user/message、assistant/message、tool/result）───

/**
 * user/message：用户消息（一次写入）。
 * kind 区分逻辑归属：
 *   - kind='user' ：用户真实输入（回合锚点）
 *   - kind='model'：自动注入的系统提示（metadata.hidden 标记）；历史数据中的
 *                   旧版工具图片注入消息也走此形态（新版图片内嵌于 tool/result.images）
 * role 由事件名隐含为 'user'。
 */
export interface UserMessageData {
  messageId: string;
  /** 逻辑归属（user=真实用户 / model=模型工作流注入） */
  kind: 'user' | 'model';
  /**
   * 原生内容块（统一格式：所有 user/message 事件 content 均存 ContentBlock[]，
   * 不再有 content 字符串 / files 附件平铺）。
   */
  blocks: import('../types/conversation.types').ContentBlock[];
  /**
   * 显式消息来源（队列投递等结构化入站消息写入）。
   * 折叠时优先采用；缺省由 kind 推导（kind='model' → source.plugin）。
   */
  source?: import('../types/conversation.types').MessageSource;
  metadata?: Record<string, unknown> | null;
}

/**
 * assistant/message：助手消息（一次 LLM 调用产出，一次写入）。
 * role 由事件名隐含为 'assistant'，kind 恒为 'model'。
 * content 原生存储 ContentBlock[]（text/reasoning/tool-call 判别联合），
 * 与内存/SSE 结构一致，零转换；旧平铺格式（content 字符串 + reasoningContent/toolCalls）
 * 已废弃，不兼容读取。
 * 归属由 turn/start ~ turn/finish 括号界定，无需 turnId。
 */
export interface AssistantMessageData {
  messageId: string;
  /** 内容块（原生判别联合，与三层 Message.content 同构） */
  content: ContentBlock[];
  files?: MessageFile[];
  metadata?: Record<string, unknown> | null;
}

/**
 * tool/result：工具结果（一次写入）。
 * role 由事件名隐含为 'tool'，kind 恒为 'model'。
 * 归属由 turn/start ~ turn/finish 括号界定，无需 turnId。
 */
export interface ToolResultData {
  messageId: string;
  /** 关联的工具调用 id */
  toolCallId: string;
  /** 工具名 */
  name?: string;
  content: string;
  /** 工具结果是否异常 */
  isError?: boolean;
  /**
   * 工具产出的图片引用（物化后的 FileRef，路径指针）。
   * 与 name/toolCallId 同一条事件落库，图片归属可直接追溯；
   * LLM 侧在请求组装边界派生为独立 user 消息，不在此处拆分。
   */
  images?: import('../types/conversation.types').FileRef[];
  /** 工具产出的其它媒体引用（video/audio/pdf），同样只存路径指针 */
  files?: import('../types/conversation.types').FileRef[];
  /** UI 渲染元数据（不进 LLM 上下文），来自 tool-result 块 */
  meta?: Record<string, unknown> | null;
  metadata?: Record<string, unknown> | null;
}

// ─── 文件元数据（内嵌于消息）───

/**
 * 文件元数据（self-contained）。
 * 物理文件在磁盘（如 ~/.guada/file_stores/...），事件内嵌完整元数据。
 */
export interface MessageFile {
  fileId: string;
  fileName: string;
  displayName: string;
  fileSize: number;
  fileType: string;
  fileExtension: string;
  url?: string;            // 相对存储路径
  previewUrl?: string;
  contentHash?: string;
}

// ─── 删除 / 裁剪 ───

/**
 * 删除本轮对话：按回合 id 遮蔽整个轮次（用户 + 助手一并隐藏）。
 * append-only：标记不可见，不物理删除。
 */
export interface TurnDeleteData {
  /** 要删除的回合 id（本轮对话整轮遮蔽） */
  turnId: string;
}

/**
 * message/prune 策略值。
 * - user_edit：用户编辑（两链路都应用，所见即所得）
 * - head_tail_prune：微压缩工具结果头尾裁剪（仅默认 LLM 链路应用，展示链路保留原文）
 * - thinking_strip：旧版逐消息思考剥离（仅回放兼容；新写入统一走 thinking/prune 分界事件）
 */
export const PRUNE_STRATEGY_USER_EDIT = 'user_edit';
export const PRUNE_STRATEGY_HEAD_TAIL = 'head_tail_prune';
export const PRUNE_STRATEGY_THINKING_STRIP = 'thinking_strip';

/**
 * 内容裁剪/思考剥离（微压缩，一级）：只改写内容，不改变可见性。
 */
export interface MessagePruneData {
  messageId: string;          // 目标消息
  newContent: string;         // 改写后内容（thinking_strip 为空串：reasoning 块保留、summary 置空）
  prunedBytes: number;        // 裁剪掉的字节数
  strategy: string;           // 策略，见 PRUNE_STRATEGY_*
  /** 影子价格：被裁剪内容的估算 token 数（供 token 计量消费方减去被遮蔽价格，同 compaction/prune） */
  prunedTokens?: number;
}

/**
 * 思考剥离分界事件（微压缩，一级）：一条事件覆盖整段前缀，替代逐消息 message/prune。
 *
 * 分界值用 messageId 而非 seq：side_chat/inherit 与分支/克隆导入会重编 seq，
 * 但会原样保留 messageId；按 id 定位分界消息后，其及之前的消息整段剥离思考。
 * 写侧保证分界线落在回合边界（第一个保留轮次之前的那条消息），因此天然整轮为界。
 */
export interface ThinkingPruneData {
  /** 分界线消息 id：该消息及其之前的消息全部剥离思考 */
  throughMessageId: string;
  /** 分界线所在回合 id（诊断用；继承/导入后仍有效） */
  throughTurnId?: string;
  /** 被剥离的回合数（含非真实用户轮次的注入型回合） */
  strippedTurns: number;
  /** 被剥离消息数（含非空 reasoning 的消息数） */
  strippedMessages: number;
  /** 剥离字符数 */
  prunedBytes: number;
  /** 影子价格：被剥离思考的估算 token 数 */
  prunedTokens?: number;
}

/**
 * 工具截图批量移出请求上下文（用户手动触发）。
 *
 * 与 message/prune 的区别：只改 LLM 视图里 tool-result 的 images → prunedImages，
 * 不改 content、不删文件；展示链路不应用。一次操作一条事件，用 keepFromSeq 做前缀分界，
 * 不携带 messageIds 列表（避免事件随消息数增长）。
 */
export interface ToolImagePruneData {
  /** 本次保留的最近用户轮数（审计/UI） */
  keepTurns: number;
  /** 保留边界：seq >= keepFromSeq 的消息保留；seq < keepFromSeq 的工具图移出上下文 */
  keepFromSeq: number;
  /** 边界首条消息 id（仅审计/可读性；重放不依赖） */
  boundaryMessageId?: string;
  /** 被移出上下文的截图张数 */
  imageCount: number;
  /** 被移出图片的 base64 字节数（与媒体预算口径一致） */
  prunedBytes: number;
  /** 影子 token：imageCount * 1500 */
  prunedTokens: number;
}

// ─── 压缩（括号式 compaction/*）───

export interface CompactionStartData {
  sourceCommandId?: string;
}

/**
 * 摘要输入降级统计（持久化镜像，与 chat/compaction 的 SummaryDegradation 同构）。
 * 持久化层不反向依赖模块层类型；字段增删需两边同步。
 */
export interface CompactionDegradationData {
  reason: 'budget-infeasible' | 'provider-window-exceeded';
  strippedToolResults: number;
  strippedReasoning: number;
  strippedImages: number;
  strippedFiles: number;
  truncatedRounds: number;
  droppedMessages: number;
  droppedTokens: number;
  summaryInputTokens: number;
  budgetTokens?: number;
}

export interface CompactionSummaryData {
  /** 遮蔽末位（分界点）消息 id——前端标记"已压缩"的唯一依据 */
  shadowedEndId?: string;
  /** 遮蔽消息条数（replayer O(1) 头删除用） */
  shadowedCount?: number;
  /** 旧格式：被遮蔽消息的离散 id 清单（防御回退，新写入不再产生） */
  shadowedMessageIds?: string[];
  summary: string;                // 摘要文本
  summaryMessageId: string;       // 摘要作为一条消息
  /** 摘要输入降级统计（为适配窗口剥离工具结果/思考或丢弃最旧轮次时写入） */
  degraded?: CompactionDegradationData;
  /** 摘要调用 usage（流式累积，记录调用 envelope） */
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    [key: string]: unknown;
  };
}

export interface CompactionEndData {
  sourceCommandId?: string;
}

/**
 * 压缩运行结果（独立单条事件，无 start/end 括号）——"一次运行一张卡"的持久化载体。
 *
 * 为什么需要它：一级微压缩是**逐条**写 message/prune 的（一次运行 N 条 = N 条被改写消息），
 * 而卡片要表达的是"这一次运行做了什么"（裁剪 N 处 + 剥离 M 条）。message/prune 没有运行标识，
 * 回放无法把它们聚合回一张卡。这里每次运行补写一条汇总事件，前端按 seq 建卡、
 * 位置由事件在回合内的 seq 顺序决定。
 *
 * 仅审计/UI 消费：不参与 LLM 视图折叠，也不改任何消息内容。
 */
export interface CompactionResultData {
  /** 触发来源：自动压力 / 用户手动 / 溢出恢复 */
  reason: 'auto' | 'manual' | 'overflow';
  /** 压缩层级：本地微压缩 / LLM 压缩 */
  tier: 'micro' | 'llm';
  /** 本次裁剪的工具结果条数 */
  pruneEvents: number;
  /** 本次剥离的历史思考条数（消息数） */
  thinkingStrippedCount: number;
  /** 是否真的做了 LLM 摘要压缩（false = 纯裁剪/空跑，卡片展示"未压缩"及原因） */
  compacted: boolean;
  /** 未压缩原因（compacted=false 时给出） */
  skipReason?: string;
  /** 摘要输入降级统计 */
  degraded?: CompactionDegradationData;
}

/**
 * 压缩失败（独立单条事件，无 start/summary 括号）。
 *
 * 真实失败才落库；用户主动取消只走瞬态流事件。仅审计/UI 消费，
 * 不参与 LLM 视图折叠，也不计入压缩历史（历史只统计成功的压缩运行）。
 */
export interface CompactionErrorData {
  /** 稳定错误分类（前端据此映射 i18n；未知分类降级为原文展示） */
  errorKind: 'rate_limited' | 'network_error' | 'timeout' | 'request_error' | 'unknown';
  /** 上游错误原文（截断，避免整页 HTML 撑大事件日志） */
  error: string;
  /** 触发来源：自动压力 / 用户手动 / 溢出恢复 */
  trigger: 'auto' | 'manual' | 'overflow';
  /** 压缩层级：本地微压缩 / LLM 摘要压缩 */
  tier: 'micro' | 'llm';
  /** 上游 HTTP 状态（若有） */
  status?: number;
  /** 上游建议的重试等待毫秒（若有） */
  retryAfterMs?: number;
}

/**
 * 导入路径合成的压缩点（外部来源 → 本项目 compaction 三事件）。
 *
 * 语义：在第 `beforeTurnIndex` 个回合之前插入一次压缩。
 * `shadowedCount` 按**折叠视图头部前缀**计算（replayer 的 splice 语义），调用方需顺序模拟：
 * 第一次压缩 = 该点之前的消息条数；之后每次 = 1 + 距上次压缩点新增的消息条数
 * （上一次的摘要节点占折叠视图头部一条）。
 */
export interface ImportCompactionPoint {
  /** 0 = 第一个回合之前；= turns.length = 全部回合之后 */
  beforeTurnIndex: number;
  /** 摘要正文 */
  summary: string;
  /** 折叠视图头部要遮蔽的消息条数 */
  shadowedCount: number;
  /** 遮蔽末位消息 id（前端"已压缩"标记的依据；可缺省） */
  shadowedEndId?: string;
  /** 摘要消息 id（缺省由导入方生成） */
  summaryMessageId?: string;
  /** 压缩事件时间戳（缺省 now；导入时用源时间） */
  time?: number;
}

// ─── 命令执行(事件类消息,command/run + command/done)───
// 由 command/run 开启、command/done 收尾。S0 起不再折叠进 ReplayState.messages
// （command 事件对 LLM 视图无意义），仅落盘供事件页读盘独立折叠展示。
// 注:当前项目尚无命令执行来源(MCP 的 command 仅是 stdio 配置),此类型为预留机制。

export interface CommandRunData {
  commandId: string;
  /** 命令名(如 /plan、/compact) */
  name: string;
  /** 命令参数 */
  args?: unknown;
  metadata?: Record<string, unknown> | null;
}

export interface CommandDoneData {
  commandId: string;
  /** 执行结果 kind(success / error / rejected) */
  kind: 'success' | 'error' | 'rejected';
  /** 结果文本 */
  text?: string;
  /** 关联的源事件 seq(可选) */
  sourceEventSeq?: number;
  metadata?: Record<string, unknown> | null;
}

// ─── 统一交互（审批/询问共用；无超时）───

/** 交互请求事件：工具/引擎发起 ask（挂起等待用户应答） */
export interface AskAskedData {
  /** 临时凭证 id（uuid，发起时生成；前端应答回传匹配等待者） */
  requestId: string;
  /** 卡片分类：approval=审批（ask 特例）/ ask=询问 */
  kind: import("../types/ask.types").AskKind;
  /** 卡片类型（显式分类，审计/诊断用；旧记录可能缺省） */
  cardKind?: import("../types/ask.types").AskCardKind;
  title?: string;
  questions: import("../types/ask.types").AskQuestion[];
}

/** 交互应答事件：用户已应答（每次 asked 必有 answered；用户停止时标 cancelled） */
export interface AskAnsweredData {
  requestId: string;
  answers?: import("../types/ask.types").AskAnswerItem[];
  cancelled?: boolean;
}

// ─── 会话模式变更（协作状态 + 安全档位快照，审计/还原用）───

/**
 * 会话模式变更事件：计划模式开关（协作状态）与安全档位的快照。
 *
 * 无状态透传（replayer 不折叠）——**事实源是 session.settings**，本事件只作审计与
 * 切换历史；前端指示器由 stream 帧驱动，不依赖本事件重放。
 * 携带 sandboxMode 是为了让后续把安全档位切换也升级为 log 事件时无需改结构。
 */
export interface SessionModeChangedData {
  /** 计划模式（协作状态，正交于 sandboxMode） */
  planEnabled: boolean;
  previousPlanEnabled: boolean;
  /** 变更时的安全档位快照（本事件不改变它，仅记录） */
  sandboxMode: import("../services/sandbox-policy").SandboxMode;
  /** 变更来源：user=界面开关 / tool=submit_plan 审批通过 */
  source: 'user' | 'tool';
  /** source='tool' 时的关联工具调用 id */
  toolCallId?: string;
}

// ─── 子代理关联（工具调用 ↔ 子会话，UI 与审计共用）───

/**
 * 子代理创建瞬间的关联键：`toolCallId`（父会话里触发 spawn 的那次调用）→ `subSessionId`。
 *
 * 为什么必须落库：它是**一次性状态**——工具结果里的 `meta.link` 要等子代理跑完才有，
 * 而前端在"切会话/刷新/整树重建"时会重放事件页；只走内存流帧的关联没有任何重建来源，
 * 一重建就永久丢失（见 subAgentLinks 会话级索引的前端实现）。
 *
 * 时序约束：必须在 `publishStream(subagent_link)` **之前** append，
 * 否则该流帧的 logSeq 落后于自身、客户端水位不自洽。
 */
export interface SubAgentLinkData {
  /** 触发 spawn 的工具调用 id（父会话 assistant 消息里的 tool-call 块 id） */
  toolCallId: string;
  /** 子代理会话 id */
  subSessionId: string;
  /** 显示名（spawn 参数里的 name，可缺省） */
  name?: string;
}

// ─── 轮次级重试信号（turn/retry）───

/**
 * LLM 流重试信号（引擎级，非模型输出）的**持久形态**。
 *
 * 为什么必须落库：它原本只作为流帧存在（回合内瞬态），刷新/新窗口即丢；
 * 而"上一次请求在重试"对用户是可见状态（徽标/倒计时/原因），没有别的重建来源。
 * 落库后：前端重放时按同一套应用逻辑恢复（已闭合回合不得被置回工作态）。
 */
export interface TurnRetryData {
  /** 所属回合外壳 id */
  turnId: string;
  /** 本次尝试的 assistant 消息 id（流恢复时是即将被丢弃的尝试） */
  messageId?: string;
  /** 重试来源：transport=传输层 / stream_recovery=流恢复 / continuation=长度续写 */
  retrySource?: string;
  /** 重试原因分类 */
  retryReason: string;
  /** 当前重试次数（1-based） */
  retryAttempt: number;
  /** 最大重试次数 */
  retryMaxAttempts: number;
  /** 等待毫秒数 */
  retryDelayMs: number;
  /** 流恢复 anchor（前一条消息 / 最后一个已提交工具结果） */
  anchorId?: string;
  /** 触发恢复的上游请求 id */
  failedRequestId?: string;
  /** 展示文案（后端生成，含原因） */
  message?: string;
}

// ─── 上下文窗口变化提示（context/window_changed）───

/**
 * 上下文窗口变化提示的**持久形态**（换模型 / 调整会话上限 / 窗口配置变化后，
 * 历史相对新窗口过大时给出）。纯 UI 提示，不影响请求；落库后刷新仍能看到。
 */
export interface ContextWindowChangedData {
  reason: 'model-switch' | 'token-limit' | 'model-config' | 'over-window';
  previousModelId?: string;
  previousModelName?: string;
  modelId?: string;
  modelName?: string;
  previousEffectiveContextWindow?: number;
  effectiveContextWindow?: number;
  totalContextWindow?: number;
  outputReserveTokens?: number;
  usedTokens?: number;
  triggerRatio?: number;
  willAutoCompact?: boolean;
  overWindow?: boolean;
}

// ─── 个人助理新对话边界（assistant/segment）───

/**
 * 个人助理的对话分段边界。
 *
 * 语义：该事件之后的消息构成新的模型可见上下文；之前的消息只保留在日志/UI。
 * 落库后 replayer 清空可见消息、回合游标、压缩括号、占用锚点与目标状态，
 * 因此模型不会看到上一段对话。
 */
export interface AssistantSegmentData {
  segmentId: string;
  createdAt: string;
  /** 可选来源标记（后续 new_session 模式区分） */
  mode?: 'segment';
}

// ─── 会话目标（goal：唯一事实源是 JSONL 事件日志）───

/** 目标生命周期状态 */
export type GoalPhase =
  | 'active'
  | 'paused'
  | 'blocked'
  | 'complete'
  | 'budget_limited';

/** 一次独立校验器的判定结果 */
export interface GoalVerificationResult {
  passed: boolean;
  reason: string;
  nextAction: string | null;
  at: number;
}

/**
 * 目标全量快照（goal/change 事件的 data.goal）。
 *
 * 事件只追加、快照整体替换：折叠态 = 最后一条有效 goal/change 的快照，
 * 不存在增量补丁，避免重放顺序敏感。
 */
export interface GoalSnapshot {
  goalId: string;
  /** 逻辑版本号：每次持久化变更 +1；CAS 依据，不是日志 seq */
  revision: number;
  objective: string;
  phase: GoalPhase;
  /** phase=blocked/budget_limited 时的原因 */
  blockedReason?: string | null;
  maxRounds: number;
  iteration: number;
  tokensUsed: number;
  tokenBudget: number | null;
  lastVerification?: GoalVerificationResult | null;
  createdAt: number;
  updatedAt: number;
}

/** goal/change 事件负载：全量快照 or clear 墓碑 */
export interface GoalChangeData {
  operation:
    | 'create'
    | 'edit'
    | 'pause'
    | 'resume'
    | 'complete'
    | 'block'
    | 'budget_limited'
    | 'verification'
    | 'iteration'
    | 'clear';
  /** 变更后的全量快照；clear 为 null */
  goal: GoalSnapshot | null;
  /** clear 时的目标 id（墓碑保留，便于审计） */
  clearedGoalId?: string;
  /** 人类可读的变更原因（校验器判定、用户取消等） */
  reason?: string;
}

/** 读接口返回的视图：当前目标 + 折叠水位 + 首个重放错误 */
export interface GoalFoldState {
  goal: GoalSnapshot | null;
  /** 折叠水位（lastProcessedSeq），前端防晚到响应覆盖 */
  lastSeq: number;
  /** 严格重放遇到的首个错误；非空时 GoalService 拒绝推进 */
  failure: string | null;
}

// ─── 回放产物（扁平消息 surface）───

/**
 * 回合级元数据（展示链路从事件流即时收集 collectTurnMeta 的产物，不进入折叠态；
 * 供展示链路装配三层回合壳）。
 * turn/start 建 {startSeq}、turn/finish 填、turn/delete 删。
 */
export interface TurnMeta {
  /** turn/start 事件 seq（展示链路回合排序锚点） */
  startSeq: number;
  /** turn/start 事件携带的原始元数据（importTurns 等透传；展示链路合并进回合壳） */
  startMetadata?: Record<string, unknown>;
  finishReason?: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    cachedTokens?: number;
    totalTokens: number;
  };
  totalDurationMs?: number;
  modelName?: string;
  errorDetail?: unknown;
}

/** 扁平 surface 节点：Message + 归属/排序标签（IS-A Message，可直接当 Message 用） */
export interface MessageNode extends Message {
  /** 节点 seq（增量回扫/排序用） */
  seq: number;
  /** 归属回合（turn/delete 定位用；无宿主事件的独立节点 = null） */
  turnId: string | null;
  /**
   * 回合结束原因（turn/finish.finishReason 折叠时挂到该回合最后一条可见消息上；
   * finishReason 缺失但有 errorDetail → 'error'）。
   *
   * 仅节点注解，不属于 content/metadata：四个 adapter 均为白名单构造（只取
   * role + content），该字段与既有 seq/turnId 一样不会进入 LLM 请求体。
   * 生命周期随消息节点：turn/delete、assistant/segment、compaction 遮蔽自然移除，
   * 不需要独立清理。旧快照消息无该字段 → 微压缩回退正文判定。
   */
  turnFinishReason?: string;
}

/**
 * 视图占用锚点：`getTokenCount` 的权威基准来源（按事件顺序"后者覆盖"）。
 *
 * - `usage`：最后一条带 provider usage 的 assistant 消息（真实请求实测值）。
 * - `compaction`：compaction/end 携带的压缩后占用纠正值（usedTokens）+ 与之配套的启发式总量
 *   （heuristicTokens）。压缩会改写锚点之前的内容，provider 增量口径下裁剪收益被抵消，
 *   必须以纠正值为基准，否则压缩后占用不降。
 *
 * 顺序由回放保证：新回合的 assistant usage 事件晚于 compaction/end 时自然接管为 usage 锚点。
 * 旧数据（无 heuristicTokens 的 compaction/end）不设锚点 → 回退 usage 口径。
 */
export type OccupancyAnchor =
  | { kind: 'usage' }
  | { kind: 'compaction'; usedTokens: number; heuristicTokens: number };

/** 回放状态：纯扁平消息 surface（LLM 折叠态——零 turn 结构） */
export interface ReplayState {
  /** 全部消息节点（seq 序），替代三层 turns */
  messages: MessageNode[];
  /**
   * 当前回合游标：turn/start 设置、turn/finish 清除。
   * turn/start ~ turn/finish 括号内的消息事件归入该回合（消息事件不带 turnId）。
   */
  currentTurnId: string | null;
  /** 当前生效 envelope */
  envelope: Envelope | null;
  lastProcessedSeq: number;
  /**
   * 未闭合 compaction/start 的 seq（日志锁语义审计）。
   * 本项目 compaction 括号事件为原子批量写入 + torn-tail 修复，正常不会出现孤儿括号；
   * 此字段仅用于诊断检测（不改变折叠行为）。
   */
  openCompactionSeq?: number | null;
  /** 最新视图占用锚点（见 OccupancyAnchor）；缺省 = 无锚点（回退纯启发式） */
  occupancyAnchor?: OccupancyAnchor | null;
  /**
   * 会话目标当前快照（唯一事实源是 goal/change 事件，不是 _meta.db）。
   * 随 ReplayState 一起进 snapshot.json；旧快照无该字段 → null（等价「无目标」）。
   */
  goal?: GoalSnapshot | null;
  /** goal/change 严格重放的首个错误；非空时 GoalService 拒绝推进 */
  goalFailure?: string | null;
}

export interface Envelope {
  reason: string;
  system?: string;
  tools?: Array<{ name: string; description: string; parameters: Record<string, unknown> }>;
  model?: string;
  provider?: string;
}

// ─── 分卷元数据 ───

export interface SegmentMeta {
  file: string;
  startSeq: number;
  endSeq: number | null;
  status: 'active' | 'archived';
  compactedAt?: string;
  /** 段累计写入字节(append 时累加,分卷判断依据) */
  bytes?: number;
}

export interface Manifest {
  sessionId: string;
  version: number;
  createdAt: string;
  segments: SegmentMeta[];
  /** 最近状态快照引用(恢复基准;seq 仅用于校验衔接,不用于跳读) */
  snapshot?: {
    file: string;
    /** 快照对应的分卷边界 seq(= 分卷时旧段最后一条 seq) */
    seq: number;
  };
}

// ─── 持久化后端接口 ───

/**
 * 物理持久化后端抽象（文件 / 数据库等，与业务存储 IMessageStore 解耦）。
 * JsonlBackend 为当前唯一实现；未来新增后端实现本接口并注册进 PersistenceModule 即可。
 */
export interface PersistenceBackend {
  createSession(sessionId: string, meta?: Partial<SessionMeta>): Promise<void>;
  getSession(sessionId: string): Promise<SessionMeta | null>;
  appendEvent(sessionId: string, event: BaseEvent): Promise<void>;
  appendEvents(sessionId: string, events: BaseEvent[]): Promise<void>;
  readEvents(sessionId: string, fromSeq?: number): Promise<BaseEvent[]>;
  getAllEvents(sessionId: string): Promise<BaseEvent[]>;
  splitSegment(sessionId: string): Promise<void>;
  readManifest(sessionId: string): Promise<Manifest>;
  writeManifest(sessionId: string, manifest: Manifest): Promise<void>;
  hasSession(sessionId: string): Promise<boolean>;
  /** 删除整个会话（含全部分卷） */
  deleteSession(sessionId: string): Promise<void>;
  /** 列出全部已建会话 id */
  listSessionIds(): Promise<string[]>;
  /** 写状态快照（原子；恢复时快照 + 跨卷增量，快照 seq 用于衔接校验与增量起点） */
  writeSnapshot(sessionId: string, snapshotSeq: number, state: unknown): Promise<void>;
  /** 读状态快照；无快照返回 null（回退全量重放） */
  readSnapshot(
    sessionId: string,
  ): Promise<{ snapshotSeq: number; state: unknown } | null>;
  /**
   * 从指定 seq 起读跨卷增量事件（含首条）。
   * 按 manifest 段 startSeq/endSeq 定位 fromSeq 所在段，段内定位后连同后续所有段返回；
   * 支持 fromSeq 落在分卷边界（= 下一段首条）与活跃段（endSeq=null）场景。
   * 恢复路径：快照 + readEventsFrom(snapshotSeq + 1)。
   * 严格性：seq 缺口（parse 成功但跳号）与归档段坏行 → 抛 CorruptSessionLogError；
   * 活跃段末尾坏行（torn 尾）→ 忽略坏行及其后（调用方可在冷加载时修复）。
   */
  readEventsFrom(sessionId: string, fromSeq: number): Promise<BaseEvent[]>;
  /**
   * 物理截断活跃段到指定字节偏移（修复 torn 尾后调用），并同步内存活跃段状态。
   * 仅允许在无活跃写入的冷加载路径使用。
   */
  truncateActiveSegment(
    sessionId: string,
    truncateTo: number,
    lastSeq: number,
    bytes: number,
  ): Promise<void>;
  /**
   * 扫描活跃段（供冷加载修复用）：返回事件 + torn 截断点 + seq 缺口信息。
   * gap 非空 = 硬损坏（调用方应抛 CorruptSessionLogError）；truncateTo 非空 = 可修复 torn 尾。
   */
  scanActiveSegment(
    sessionId: string,
  ): Promise<{
    events: BaseEvent[];
    truncateTo: number | null;
    gap: { expected: number; got: number } | null;
  }>;
  /** 读活跃段全部事件（旧恢复路径，保留兼容） */
  readActiveSegmentEvents(sessionId: string): Promise<BaseEvent[]>;
  /** 活跃段信息（分卷判断依据：bytes 超阈值触发分卷） */
  getActiveSegmentInfo(
    sessionId: string,
  ): Promise<{ file: string; endSeq: number | null; bytes: number } | null>;
}

/** PersistenceBackend 注入 token（接口无法按类型注入，必须显式 token） */
export const PERSISTENCE_BACKEND_TOKEN = 'PersistenceBackend';

export interface SessionMeta {
  id: string;
  title?: string;
  createdAt: string;
}

// ─── 常量 ───

/** 活跃段最大字节数:累计写入超过后分卷(新日志写新文件) */
export const SEGMENT_MAX_BYTES = 20 * 1024 * 1024; // 20MB

// 有序消息 id（ULID 基座）见 common/utils/ordered-id.util.ts：
// messageId = m_<ULID>（普通消息）/ c_<ULID>（压缩检查点，ASCII 'c' < 'm' → 恒排序在所有消息之前）

// 兼容重导出（避免破坏既有导入路径）
export type { Message, ContentBlock, FileRef, TokenUsage };
