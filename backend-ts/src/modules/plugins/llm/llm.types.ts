/**
 * 插件 v6 `ctx.llm` 的公开类型。
 *
 * 这一层刻意与宿主内部 `LLMService` 的 snake_case chunk 解耦：
 * 插件消费稳定的 kebab-case 协议，宿主 adapter 的差异留在 `LlmService` 内部。
 */

export interface PluginLlmMessage {
  role: "user" | "assistant" | "system";
  content: string;
}

export interface PluginLlmRequest {
  /** 必填。GuaDa 已无全局默认模型，禁止静默取第一个模型。 */
  modelId: string;
  messages: PluginLlmMessage[];
  system?: string;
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
    }
  | { type: "block-end"; index: number; block: unknown }
  | { type: "usage"; usage: PluginLlmUsage }
  | {
      type: "finish";
      reason: PluginLlmFinishReason;
      error?: { code?: string; message: string };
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
