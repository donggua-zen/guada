/**
 * 三层对话模型 — 统一类型定义
 *
 * 结构：
 *   Turn（回合外壳，一次输入回合）→ Message[]（真实消息：一次 LLM 调用 / 一次注入）→ ContentBlock[]（内容块）
 *
 * 命名规范（一层一词，不跨层混用）：
 *   - Turn.kind   ：回合种类（统一 'turn'，一次用户输入 + 助手多轮次/多版本）
 *   - Message.role：协议值（user / assistant / tool），转 OpenAI 等协议时直接映射
 *   - Message.kind：逻辑归属（user=真实用户 / model=模型工作流），解决"注入的系统提示/图片"
 *   - Message.source：来源细分（user / plugin / model / tool），未来承载更细来源
 *   - ContentBlock.type  ：内容形态（text / reasoning / tool-call / tool-result / image / file）
 */

// ==================== ContentBlock（内容块，判别联合） ====================

/**
 * 附件引用（self-contained 契约）：上传响应、发送 payload、JSONL 块三端共用同一形状。
 * 物理文件在磁盘，引用与元数据内嵌于事件；base64 由 adapter 在边界现转。
 * mediaType 一律为真 MIME（归一入口 normalizeMediaType，见 common/utils/media-type.util）。
 */
export interface FileRef {
  /** MIME 类型（image/png、text/plain 等） */
  mediaType: string;
  /** 字节数 */
  bytes: number;
  /** 显示名（完整文件名，含扩展名） */
  name?: string;
  /** 引用锚点：按 refType 解释为存储引用 / 工作目录相对引用 / 本机绝对路径 */
  url?: string;
  /** 预览路径（图片缩略图，前端展示用），仅 store 形态的图片有值 */
  previewUrl?: string;
  /** 扩展名（不带点，如 png；前端文件展示用） */
  fileExtension?: string;
  /**
   * 图片原始像素尺寸（仅图片有值）。
   *
   * 用途：前端渲染时**在字节到达前就能占好位置**，避免图片加载完成后撑开布局
   * 导致整段正文跳动。转码阶段本来就会解出尺寸（TranscodeResult.width/height），
   * 此前只是没往 ref 上带。
   *
   * 缺省（历史 JSONL、外部图、非图片）→ 前端退化为「加载后按 naturalWidth 定尺寸」。
   */
  width?: number;
  height?: number;
  /**
   * 用户原始本机绝对路径（Electron 能取到 `getPathForFile` 时才有值）。
   *
   * 语义严格限定为「**模型可见的路径提示**」：L1 管线的路径注解 / 纯文本占位 /
   * 媒体预算淘汰占位优先用它，让模型知道内容来自哪个真实文件、可以直接用工具处理；
   * 但它**不是读字节的锚点**——字节仍由 `url` + `refType` 解析（会话副本），
   * 因此原图被移动/删除后模型照样能看到图片（路径提示与字节内联彼此独立）。
   *
   * 缺省（浏览器、粘贴截图、历史 JSONL）→ 路径提示回落到 url 解析出的物理路径。
   */
  originalPath?: string;
  /**
   * 引用形态 —— 决定 url 如何解析为物理路径。缺省视为 'store'（历史 JSONL 零迁移）：
   * - 'store'     ：UPLOAD_ROOT_DIR 下的存储引用（头像、壁纸、旧版聊天图片）
   * - 'workspace' ：会话工作目录内的相对引用（Web 非图片附件）
   * - 'session'   ：会话数据目录内的引用（Web/Electron 图片，url 内嵌 sessionId，
   *                 自包含：sessions/<id>/images|previews/...，随会话删除免费）
   * - 'local'     ：宿主本机绝对路径（Electron 非图片附件，不经上传）
   */
  refType?: FileRefType;
  /** @deprecated 旧数据读取回退（旧 JSONL/迁移数据的附件标识）；新写入不再产出 */
  attachmentId?: string;
}

/** 附件引用形态（见 FileRef.refType） */
export type FileRefType = 'store' | 'workspace' | 'session' | 'local';

/**
 * 块生命周期计时（epoch ms）：由 BlockAssembler 在块首见/闭合时统一打点，
 * 随 block_end 权威块广播、随持久化落库，思考时长等派生视图均以此为准。
 */
export interface BlockTiming {
  /** 块首见时间（block_start / 首个增量到达） */
  startedAt: number;
  /** 块闭合时间（block_end / 流结束收口）；未闭合时缺省 */
  finishedAt?: number;
}

/** OpenAI Responses assistant message item 的 phase */
export type ResponsesMessagePhase = 'commentary' | 'final_answer';

/** 纯文本块 */
export interface TextBlock {
  type: 'text';
  text: string;
  timing?: BlockTiming;
  /** 块级注入标记（请求视图保留文本、wire 不携带；前端不渲染不重建）：
   *  'system' = 系统注入文案（如 sandbox 模式切换提示，<system_reminder> 包裹） */
  origin?: 'system';
  /** OpenAI Responses assistant message item 的 phase（回放元数据，UI 忽略）：
   *  'commentary' = 中间过程更新；'final_answer' = 最终回答。缺省时不回传。 */
  phase?: ResponsesMessagePhase;
}

/** KB 引用块（结构化引用，随用户消息落库）：LLM 侧由 L1 管线投影为清单文本
 *  （kbRefProjectionStep），前端按 chips 渲染 kbRefs（不渲染序列化文本） */
export interface KbRefBlock {
  type: 'kb-ref';
  kbRefs: Array<{
    id: string;
    name: string;
    description?: string;
  }>;
  timing?: BlockTiming;
}

/** 推理/思考块（与可见文本分离） */
export interface ReasoningBlock {
  type: 'reasoning';
  /** 推理文本 */
  summary: string;
  timing?: BlockTiming;
}

/**
 * 推理回放载荷（OpenAI Responses `reasoning` item）。
 *
 * `encryptedContent` 是上游签发的、与当前模型/账号绑定的不透明密文；只有
 * 同模型回放时才可原样带回，跨模型必须在 L1 管线清理（见
 * message-transform.pipeline 的 stripReasoning/degradeReasoning）。
 */
export interface ReasoningReplayItem {
  /** 上游 reasoning item id（部分兼容网关省略） */
  itemId?: string;
  /** OpenAI Responses 加密推理内容 */
  encryptedContent?: string;
  /** 可展示的推理摘要（回放时作为 summary_text 附带） */
  summary?: string;
  /**
   * 完整 reasoning item（上游 output_item.done / completed 的原样 JSON）。
   * summary-only item 也允许保存并原样回放；没有该字段时才回退到
   * itemId/encryptedContent/summary 的旧形态。
   */
  item?: Record<string, unknown>;
}

/**
 * 推理回放复位标记。
 *
 * 写在“去掉签名/密文后修复重试成功”的那条 assistant 消息 metadata 上，
 * 语义：该消息之前的历史推理不再保真回放（签名/密文与生成时的前缀绑定，
 * 前缀被上游拒绝后只能永久降级，避免每轮重复失败）。
 */
export interface ReasoningReplayReset {
  /** 触发复位的协议（anthropic / openai-response） */
  protocol: string;
  /** 诊断原因（invalid_signature / invalid_encrypted_content 等） */
  reason: string;
  /**
   * 复位作用域（可选）：缺省 = 只按 protocol 生效（兼容旧标记）；
   * 声明后仅对该 provider/model 产出的历史生效，避免同名跨供应商误伤。
   */
  providerId?: string;
  modelName?: string;
}

/** 模型请求的工具调用 */
export interface ToolCallBlock {
  type: 'tool-call';
  /** 供应商颁发的调用 id，与 tool-result 关联 */
  toolCallId: string;
  name: string;
  /** 模型产出的原始 JSON 参数字符串 */
  arguments: string;
  /**
   * 参数是否已收齐（收到上游终态载体才算完整）。
   *
   * 只有流式 delta、没收到 `output_item.done` / `completed.output[]` /
   * `function_call_arguments.done` 时，参数可能是半截 JSON。缺省视为 true
   * （非流式路径与历史数据没有该字段）。false 时工具一律不执行。
   */
  argumentsComplete?: boolean;
  /**
   * Gemini 3+/4 的 thought signature：与 functionCall part 绑定，
   * 多轮工具调用必须原样回传。跨模型时由 L1 管线清理。
   */
  thoughtSignature?: string;
  timing?: BlockTiming;
}

/** 工具执行结果（回传给模型） */
export interface ToolResultBlock {
  type: 'tool-result';
  toolCallId: string;
  name: string;
  content: string;
  isError?: boolean;
  /**
   * 工具产出的图片（物化后的 FileRef 路径指针，归属与 name/toolCallId 同块）。
   * 存储层原样落库；LLM 侧由请求组装边界按协议原生 tool result 能力与模型输入
   * 能力决定：原生协议保留在 tool-result 内，其余派生为隐藏 user 媒体消息，
   * 不支持的模型由 L1 管线投影为占位文本。
   */
  images?: FileRef[];
  /**
   * 被 tool_image/prune 移出请求上下文的图片（仅 LLM 视图；不落 tool/result 事件）。
   * 请求组装时转为路径文案；UI 展示链路不应用裁剪事件，仍读 images。
   */
  prunedImages?: FileRef[];
  /**
   * 工具产出的其它媒体文件（video/audio/pdf）。
   * 与 images 同口径：存储原样落库，LLM 侧由请求组装边界按模型/协议能力派生为
   * 隐藏 user 媒体消息；不支持的模型由 L1 投影为带路径的文本占位。
   */
  files?: FileRef[];
  /** 被裁剪移出请求上下文的工具结果文件（仅 LLM 视图；请求组装时转为路径文案） */
  prunedFiles?: FileRef[];
  /**
   * UI 渲染元数据（仅前端消费，不进 LLM 上下文）。
   * card 标识结果卡片类型（terminal/diff/read/...），其余为该卡片的结构化字段。
   */
  meta?: Record<string, any>;
}

/** 图片块：始终引用（attachment.url），不内联 base64；LLM 侧由 adapter 转 base64 */
export interface ImageBlock {
  type: 'image';
  attachment: FileRef;
}

/**
 * 通用文件块：引用为主。
 * - inline 为可选内联文本（小文本文件时由转换层填充）——TODO：暂不启用，统一走 attachment.url 引用。
 */
export interface FileBlock {
  type: 'file';
  attachment: FileRef;
  /** TODO：小文本文件内联内容（当前版本不填充，统一引用） */
  inline?: string;
}

/** 内容块判别联合 */
export type ContentBlock =
  | TextBlock
  | ReasoningBlock
  | ToolCallBlock
  | ToolResultBlock
  | ImageBlock
  | FileBlock
  | KbRefBlock;

export type ContentBlockType = ContentBlock['type'];

// ==================== Message（真实消息 = 一次 LLM 调用 / 一次注入） ====================

/** 协议值（role）：转 OpenAI 等协议时直接映射 system / user / assistant / tool；
 *  'event' 已废弃使用（2026-08-30：检查点改为 user + source.plugin='compact'；
 *  MessageRole 实际只用 system/user/assistant；保留类型值以兼容旧数据/代码） */
export type MessageRole = 'system' | 'user' | 'assistant' | 'tool' | 'event';

/** 逻辑归属（kind）：真实用户 / 模型工作流（含注入的系统提示、图片、工具结果） */
export type MessageKind = 'user' | 'model';

/**
 * 消息来源判别
 *
 * 【单一真相】“这条消息是不是人类输入”唯一由 source.kind 决定，
 * 判断请用 isUserFacingMessage()，不要再读 metadata.hidden
 * （metadata.hidden 为历史兼容字段，origin 判别字段已否决）。
 *
 * 各写入点约定：
 * - user    ：终端用户真实输入（前端可见）
 * - plugin  ：插件注入（interceptor=TURN_STOPPING 续跑 / todo=待办注入 /
 *             compact=压缩检查点），非人类输入；历史数据中的 image=旧版工具图片注入
 *             仍保留读取兼容（新版工具图片内嵌于 tool-result.images）
 * - model   ：模型产出（role=assistant）
 * - tool    ：工具结果（role=tool）
 * - sub_agent / scheduler / process_monitor：跨回合投递的入站消息（队列来源）
 */
export type MessageSource =
  | { kind: 'user' } // 用户真实输入
  | { kind: 'plugin'; plugin: string } // 注入的用户消息（图片/拦截器/命令/压缩/待办）
  | { kind: 'model'; provider: string; model: string } // 模型产出
  | { kind: 'tool'; toolCallId: string } // 工具结果（role='tool'）
  | { kind: 'sub_agent'; subSessionId: string; agentName?: string; jobId?: string } // 子代理结果回传
  | { kind: 'scheduler'; schedulerId: string } // 定时任务投递
  | { kind: 'process_monitor'; processId: string; jobId?: string } // 后台进程结束通知
  | { kind: 'session_work'; targetSessionId: string; address: string; title?: string; jobId?: string } // 委派会话结束通知
  | { kind: 'coordinator'; senderSessionId?: string }; // 协调者中继（未来：专家团/多代理）

/**
 * 消息是否面向用户的真实输入（单一真相 = source.kind）
 *
 * 后端语义：判断"是不是人说的话"（token 统计、模型可见性、审计等）。
 * 注意与前端显隐判定区分——前端展示用 isHiddenBlock（metadata.hidden 开关）：
 * 队列投递的通知（sub_agent/scheduler/process_monitor）非用户输入但仍需展示，
 * 前端显隐只看 metadata.hidden；本函数用于后端来源语义，两者不互相替代。
 */
export function isUserFacingMessage(
  message: Pick<Message, 'source'>,
): boolean {
  return message.source.kind === 'user';
}

/** 一次 LLM 调用的 token 明细 */
export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  /** 缓存明细（read=命中读取 / written=写入缓存 / missed=未命中） */
  cachedTokens?: {
    read?: number;
    written?: number;
    missed?: number;
  };
  totalTokens: number;
  /** 推理 token（单独统计，对应思考块） */
  reasoningTokens?: number;
}

/** 真实消息 */
export interface Message {
  id: string;
  /** 协议值（user / assistant / tool），转协议直接映射 */
  role: MessageRole;
  /** 逻辑归属（user=真实用户 / model=模型工作流） */
  kind: MessageKind;
  /** 来源细分（未来承载更细来源；当前 user/plugin/model/tool） */
  source: MessageSource;
  /** 调用级元数据：usage / retryInfo 等 */
  metadata: {
    usage?: TokenUsage;
    retryInfo?: unknown;
    [key: string]: unknown;
  };
  /** 内容块（判别联合，可并存多种类型） */
  content: ContentBlock[];
  createdAt?: number;
}

// ==================== Turn（回合外壳） ====================

/** 回合种类：'turn' 一次用户输入 + 助手回答（一对一）；'event' 事件类消息外壳（command/compaction 等，非对话） */
export type TurnKind = 'turn' | 'event';

/** 回合外壳：一次输入回合（user + assistant，一对一） */
export interface Turn {
  id: string;
  kind: TurnKind;
  /** 回合级元数据：finishReason / errorDetail / modelName / totalDurationMs */
  metadata: {
    /** 模型结束原因（stop / tool-calls / error / timeout / user_cancel 等，原样保留） */
    finishReason?: string;
    /** 异常详情 */
    errorDetail?: unknown;
    /** 所用模型 */
    modelName?: string;
    /** 整轮耗时 ms */
    totalDurationMs?: number;
    [key: string]: unknown;
  };
  /** 真实消息（一次输入回合：user 锚点 + assistant/tool） */
  messages: Message[];
  /** 可见性（删除 = 遮蔽） */
  visible: boolean;
  createdAt?: number;
}
