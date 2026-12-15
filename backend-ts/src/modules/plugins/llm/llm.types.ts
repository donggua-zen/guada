/**
 * 插件 v6 `ctx.llm` 的公开类型。
 *
 * 这一层刻意与宿主内部 `LLMService` 的 snake_case chunk 解耦：
 * 插件消费稳定的 kebab-case 协议，宿主 adapter 的差异留在 `LlmService` 内部。
 */

export interface PluginLlmToolDefinition {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, any>;
    required?: string[];
  };
}

export interface PluginLlmToolCall {
  toolCallId: string;
  name: string;
  /** 模型产出的原始 JSON 参数字符串。 */
  arguments: string;
  argumentsComplete?: boolean;
  /** Gemini 工具调用的 thought signature；插件只需原样回传。 */
  thoughtSignature?: string;
}

export type PluginLlmContentBlock =
  | { type: "text"; text: string }
  | { type: "reasoning"; summary: string }
  | ({ type: "tool-call" } & PluginLlmToolCall);

/**
 * assistant 的协议状态。插件不需要理解内部字段，只需把结果里的 state 原样带回下一次请求。
 */
export interface PluginLlmAssistantState {
  blocks?: PluginLlmContentBlock[];
  metadata?: Record<string, unknown>;
}

export interface PluginLlmImagePart {
  type: "image";
  /**
   * 图片地址：data:image/...;base64,... 或 http(s) URL。
   * 宿主 adapter 在请求边界解析为 base64 / URL；插件不需要自己转协议。
   */
  url: string;
  /** data URL 可省略，宿主会从 URL 解析；远程 URL 建议显式给出。 */
  mediaType?: string;
}

export type PluginLlmUserContentPart =
  | { type: "text"; text: string }
  | PluginLlmImagePart;

export type PluginLlmUserContent = string | PluginLlmUserContentPart[];

export type PluginLlmMessage =
  | { role: "user"; content: PluginLlmUserContent }
  | { role: "system"; content: string }
  | {
      role: "assistant";
      content?: string;
      toolCalls?: PluginLlmToolCall[];
      blocks?: PluginLlmContentBlock[];
      state?: PluginLlmAssistantState;
    }
  | {
      role: "tool";
      toolCallId: string;
      name?: string;
      content: string;
      isError?: boolean;
    };

export interface PluginLlmRequest {
  /** 必填。GuaDa 已无全局默认模型，禁止静默取第一个模型。 */
  modelId: string;
  messages: PluginLlmMessage[];
  system?: string;
  /** 本次调用允许模型调用的工具；不传则按纯文本调用。 */
  tools?: PluginLlmToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  /** 仅用于用量/上下文归因，不参与模型解析。 */
  sessionId?: string;
  /** 用量统计标签；PluginContext 默认补 `plugin:<id>`。 */
  purpose?: string;
}

export interface PluginLlmSessionRequest extends Omit<PluginLlmRequest, "modelId"> {
  modelId?: string;
}

export interface PluginLlmProviderInfo {
  id: string;
  name: string;
  type: string;
  protocol: string;
  apiUrl?: string;
}

export interface PluginLlmModelInfo {
  id: string;
  name: string;
  modelName: string;
  providerId: string;
  providerName: string;
  modelType: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  features?: string[];
  /** 模型输入能力，视觉判定以包含 image 为准。 */
  inputCapabilities?: string[];
}

export type PluginLlmFinishReason = string;

export type PluginStreamChunk =
  | { type: "block-start"; index: number; blockType: string }
  | { type: "text-delta"; index: number; text: string }
  | { type: "reasoning-delta"; index: number; text: string }
  | {
      type: "tool-call-delta";
      index: number;
      id: string;
      name?: string;
      argumentsDelta: string;
      thoughtSignature?: string;
    }
  | { type: "block-end"; index: number; block: PluginLlmContentBlock }
  | { type: "usage"; usage: PluginLlmUsage }
  | {
      type: "finish";
      reason: PluginLlmFinishReason;
      error?: { code?: string; message: string };
      state?: PluginLlmAssistantState;
    };

export interface PluginLlmUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens?: {
    read?: number;
    written?: number;
    missed?: number;
  };
}

export interface PluginLlmResult {
  text: string;
  model: string;
  modelId: string;
  usage?: PluginLlmUsage;
  finishReason?: string;
  /** 模型发起的工具调用；纯文本响应时缺省。 */
  toolCalls?: PluginLlmToolCall[];
  /** 规范化后的 assistant 内容块，含 text / reasoning / tool-call。 */
  blocks?: PluginLlmContentBlock[];
  /** 协议状态，供下一轮请求原样回传。 */
  state?: PluginLlmAssistantState;
}

export interface PluginLlmCallConfig {
  modelId: string;
  temperature?: number;
  maxTokens?: number;
}

export interface PreparedPluginLlmCall {
  readonly config: PluginLlmCallConfig;
  readonly modelInfo: PluginLlmModelInfo;
  /**
   * 一次性调用入口：绑定 prepareCall 时的 provider 配置快照，
   * 防止长调用期间配置热更新串模型。
   */
  stream(request: Omit<PluginLlmRequest, "modelId">): AsyncIterable<PluginStreamChunk>;
}

export interface PluginSessionLlmScope {
  complete(request: PluginLlmSessionRequest): Promise<PluginLlmResult>;
  stream(request: PluginLlmSessionRequest): AsyncIterable<PluginStreamChunk>;
  prepareCall(
    request?: Omit<PluginLlmCallConfig, "modelId"> & { modelId?: string },
    signal?: AbortSignal,
  ): Promise<PreparedPluginLlmCall>;
}

export type PluginLlmErrorCode =
  | "MODEL_REQUIRED"
  | "MODEL_NOT_FOUND"
  | "MODEL_DISABLED"
  | "MESSAGES_REQUIRED"
  | "SESSION_MODEL_UNRESOLVED"
  | "PREPARED_CALL_ALREADY_DISPATCHED"
  | "LLM_PERMISSION_REQUIRED";

export class PluginLlmError extends Error {
  constructor(
    readonly code: PluginLlmErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PluginLlmError";
  }
}
