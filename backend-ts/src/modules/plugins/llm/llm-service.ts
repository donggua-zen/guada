/**
 * 插件 v6 `ctx.llm` 的宿主实现。
 *
 * 职责边界：
 * - 只做 provider/model 路由、模型能力读取、参数默认值、chunk 归一化；
 * - 真正的 wire 请求复用宿主 `LLMService.completions` 与现有 protocol adapter；
 * - 插件永远拿不到 provider 的 apiKey；
 * - 没有全局默认模型：调用方必须显式给 modelId。
 */

import type {
  ContentBlock,
  ImageBlock,
  Message,
} from "../../../common/types/conversation.types";
import type { LLMCompletionResult, ToolDefinition } from "../../llm-core/types/llm.types";
import type { ModelWithProvider } from "../../llm-core/provider-file.store";
import { toRuntimeProviderConfig } from "../../llm-core/utils/provider-runtime.util";
import { resolveEffectiveInputCapabilities } from "../../llm-core/utils/model-capabilities.util";
import {
  PluginLlmError,
  type PluginLlmAssistantState,
  type PluginLlmCallConfig,
  type PluginLlmContentBlock,
  type PluginLlmImagePart,
  type PluginLlmMessage,
  type PluginLlmModelInfo,
  type PluginLlmProviderInfo,
  type PluginLlmRequest,
  type PluginLlmResult,
  type PluginLlmSessionRequest,
  type PluginLlmToolCall,
  type PluginLlmToolDefinition,
  type PluginLlmUsage,
  type PluginSessionLlmScope,
  type PluginStreamChunk,
  type PreparedPluginLlmCall,
} from "./llm.types";

/** 宿主 LLMService 的最小结构，便于单测替身。 */
export interface LlmCompletionInvoker {
  completions(params: any): Promise<any>;
}

/** 宿主 provider store 的最小结构，便于单测替身。 */
export interface ProviderCatalog {
  listEnabledProviders(): any[];
  listModels(includeInactive?: boolean): any[];
  findModel(modelId: string): any;
}

export interface LlmServiceOptions {
  /** 解析某个会话当前使用的模型 id；不提供时 forSession() 会明确报错。 */
  resolveSessionModel?: (sessionId: string) => string | undefined;
  /** 插件级默认用量标签，例如 `plugin:image-workbench`。 */
  defaultPurpose?: string;
}

export class LlmService {
  constructor(
    private readonly llm?: LlmCompletionInvoker,
    private readonly providerStore?: ProviderCatalog,
    private readonly options: LlmServiceOptions = {},
  ) {}

  /** 当前启用的 provider，不含凭据。 */
  async listProviders(): Promise<PluginLlmProviderInfo[]> {
    if (!this.providerStore) return [];
    return this.providerStore.listEnabledProviders().map((provider: any) => ({
      id: String(provider.id),
      name: String(provider.name || provider.id),
      type: String(provider.type || ""),
      protocol: String(provider.protocol || "openai"),
      apiUrl: typeof provider.apiUrl === "string" ? provider.apiUrl : undefined,
    }));
  }

  /** 当前启用的模型；可按 provider 过滤。 */
  async listModels(providerId?: string): Promise<PluginLlmModelInfo[]> {
    if (!this.providerStore) return [];
    const wanted = providerId?.trim();
    return this.providerStore
      .listModels(false)
      .filter((model: any) => !wanted || String(model.provider?.id) === wanted)
      .map((model: any) => this.toModelInfo(model));
  }

  /** 解析指定模型；不存在或 provider 被禁用时 fail-loud。 */
  async resolveModelInfo(modelId: string): Promise<PluginLlmModelInfo> {
    return this.toModelInfo(this.resolveModel(modelId));
  }

  /**
   * 绑定一次调用的 provider 配置快照。
   * 返回的 stream 只能 dispatch 一次，避免长调用期间配置热更新串模型。
   */
  async prepareCall(
    config: PluginLlmCallConfig,
    signal?: AbortSignal,
  ): Promise<PreparedPluginLlmCall> {
    signal?.throwIfAborted();

    const model = this.resolveModel(config.modelId);
    const modelInfo = this.toModelInfo(model);
    const providerConfig = toRuntimeProviderConfig(model.provider);
    const callConfig: PluginLlmCallConfig = Object.freeze({
      modelId: model.id,
      ...(config.temperature === undefined ? {} : { temperature: config.temperature }),
      ...(config.maxTokens === undefined ? {} : { maxTokens: config.maxTokens }),
    });

    let dispatched = false;
    return Object.freeze({
      config: callConfig,
      modelInfo,
      stream: (request: Omit<PluginLlmRequest, "modelId">) => {
        if (dispatched) {
          throw new PluginLlmError(
            "PREPARED_CALL_ALREADY_DISPATCHED",
            "a prepared plugin LLM call can only be dispatched once",
          );
        }
        dispatched = true;
        return this.streamWithModel(model, providerConfig, {
          ...request,
          modelId: model.id,
          temperature: request.temperature ?? callConfig.temperature,
          maxTokens: request.maxTokens ?? callConfig.maxTokens,
        });
      },
    });
  }

  /** 流式调用。模型必须由调用方显式指定。 */
  stream(request: PluginLlmRequest): AsyncIterable<PluginStreamChunk> {
    const model = this.resolveModel(request.modelId);
    const providerConfig = toRuntimeProviderConfig(model.provider);
    return this.streamWithModel(model, providerConfig, request);
  }

  /** 非流式调用。 */
  async complete(request: PluginLlmRequest): Promise<PluginLlmResult> {
    const model = this.resolveModel(request.modelId);
    const messages = this.toHostMessages(request.messages, request.system);
    const result = (await this.callCompletions(
      model,
      toRuntimeProviderConfig(model.provider),
      request,
      messages,
      false,
    )) as LLMCompletionResult;

    return {
      text: String(result?.content ?? ""),
      model: model.modelName,
      modelId: model.id,
      usage: this.mapUsage(result?.usage),
      finishReason: result?.finishReason,
      ...this.toResultExtras(result?.blocks),
    };
  }

  /**
   * 显式会话作用域：只有在调用方主动使用 forSession() 时才解析会话模型。
   * 没有 resolver 或会话无模型时明确报错，不静默回退。
   */
  forSession(sessionId: string): PluginSessionLlmScope {
    const resolve = (): string => {
      const modelId = this.options.resolveSessionModel?.(sessionId);
      if (!modelId) {
        throw new PluginLlmError(
          "SESSION_MODEL_UNRESOLVED",
          `session "${sessionId}" has no resolvable model`,
        );
      }
      return modelId;
    };

    return {
      complete: (request: PluginLlmSessionRequest) =>
        this.complete({
          ...request,
          modelId: request.modelId ?? resolve(),
          sessionId: request.sessionId ?? sessionId,
        }),
      stream: (request: PluginLlmSessionRequest) =>
        this.stream({
          ...request,
          modelId: request.modelId ?? resolve(),
          sessionId: request.sessionId ?? sessionId,
        }),
      prepareCall: (request = {}, signal?: AbortSignal) =>
        this.prepareCall(
          {
            modelId: request.modelId ?? resolve(),
            temperature: request.temperature,
            maxTokens: request.maxTokens,
          },
          signal,
        ),
    };
  }

  // ── 内部 ──

  private resolveModel(modelId?: string): ModelWithProvider {
    if (!this.providerStore) {
      throw new PluginLlmError(
        "MODEL_REQUIRED",
        "LLM service is not available in this host build",
      );
    }
    const id = typeof modelId === "string" ? modelId.trim() : "";
    if (!id) {
      throw new PluginLlmError(
        "MODEL_REQUIRED",
        "modelId is required; call ctx.llm.listModels() to choose a model",
      );
    }

    const model = this.providerStore.findModel(id);
    if (!model) {
      throw new PluginLlmError(
        "MODEL_NOT_FOUND",
        `model "${id}" is not configured; call ctx.llm.listModels() to see available ids`,
      );
    }
    if (model.provider?.enabled === false) {
      throw new PluginLlmError(
        "MODEL_DISABLED",
        `model "${id}" belongs to a disabled provider`,
      );
    }
    return model as ModelWithProvider;
  }

  private toModelInfo(model: any): PluginLlmModelInfo {
    const config = model?.config ?? {};
    return {
      id: String(model.id),
      name: String(model.name || model.modelName || model.id),
      modelName: String(model.modelName || model.id),
      providerId: String(model.provider?.id || ""),
      providerName: String(model.provider?.name || model.provider?.id || ""),
      modelType: String(model.modelType || "text"),
      contextWindow:
        typeof config.contextWindow === "number" ? config.contextWindow : undefined,
      maxOutputTokens:
        typeof config.maxOutputTokens === "number" ? config.maxOutputTokens : undefined,
      features: Array.isArray(config.features) ? [...config.features] : undefined,
      inputCapabilities: Array.isArray(config.inputCapabilities)
        ? [...config.inputCapabilities]
        : undefined,
    };
  }

  private toHostMessages(
    messages: PluginLlmMessage[] | undefined,
    system?: string,
  ): { messages: Message[]; system?: string } {
    const list: Message[] = [];
    const systemParts: string[] = [];
    if (typeof system === "string" && system.trim()) systemParts.push(system);

    for (const item of messages || []) {
      if (!item || typeof item !== "object") continue;

      if (item.role === "system") {
        if (typeof item.content === "string" && item.content.trim()) {
          systemParts.push(item.content);
        }
        continue;
      }

      if (item.role === "user") {
        const content = this.userContentBlocks(item.content);
        if (content.length === 0) continue;
        list.push({
          id: `plugin_msg_${list.length}`,
          role: "user",
          kind: "user",
          source: { kind: "user" },
          metadata: {},
          content,
        });
        continue;
      }

      if (item.role === "assistant") {
        const blocks = this.assistantBlocks(item);
        if (blocks.length === 0) continue;
        list.push({
          id: `plugin_msg_${list.length}`,
          role: "assistant",
          kind: "model",
          source: { kind: "model", provider: "", model: "" },
          metadata: this.pickAssistantMetadata(item.state?.metadata),
          content: blocks,
        });
        continue;
      }

      if (item.role === "tool") {
        const toolCallId = String(item.toolCallId || "").trim();
        if (!toolCallId) {
          throw new PluginLlmError(
            "MESSAGES_REQUIRED",
            "tool message must include a non-empty toolCallId",
          );
        }
        list.push({
          id: `plugin_msg_${list.length}`,
          role: "tool",
          kind: "model",
          source: { kind: "tool", toolCallId },
          metadata: {},
          content: [
            {
              type: "tool-result",
              toolCallId,
              name: String(item.name || ""),
              content: typeof item.content === "string" ? item.content : "",
              ...(item.isError === true ? { isError: true } : {}),
            },
          ],
        });
      }
    }

    if (list.length === 0) {
      throw new PluginLlmError(
        "MESSAGES_REQUIRED",
        "messages must contain at least one non-empty user, assistant, or tool message",
      );
    }

    return {
      messages: list,
      system: systemParts.length > 0 ? systemParts.join("\n\n") : undefined,
    };
  }

  private userContentBlocks(
    content: Extract<PluginLlmMessage, { role: "user" }>["content"],
  ): ContentBlock[] {
    if (typeof content === "string") {
      if (!content.trim()) return [];
      return [{ type: "text", text: content }];
    }
    if (!Array.isArray(content)) return [];

    const blocks: ContentBlock[] = [];
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      if (part.type === "text") {
        const text = String(part.text || "");
        if (text.trim()) blocks.push({ type: "text", text });
        continue;
      }
      if (part.type === "image") {
        const image = this.toHostImageBlock(part);
        if (image) blocks.push(image);
      }
    }
    return blocks;
  }

  private toHostImageBlock(part: PluginLlmImagePart): ImageBlock | null {
    const url = String(part.url || "").trim();
    if (!url) return null;

    const mediaType = (
      String(part.mediaType || "").trim().split(";")[0] ||
      mediaTypeFromDataUrl(url) ||
      "image/png"
    ).toLowerCase();
    if (!mediaType.startsWith("image/")) return null;

    return {
      type: "image",
      attachment: {
        mediaType,
        bytes: estimateDataUrlBytes(url),
        url,
      },
    };
  }

  private assistantBlocks(
    item: Extract<PluginLlmMessage, { role: "assistant" }>,
  ): ContentBlock[] {
    const stateBlocks = item.state?.blocks;
    const sourceBlocks =
      Array.isArray(stateBlocks) && stateBlocks.length > 0
        ? stateBlocks
        : Array.isArray(item.blocks) && item.blocks.length > 0
          ? item.blocks
          : undefined;

    if (sourceBlocks) {
      return sourceBlocks
        .map((block) => this.toHostBlock(block))
        .filter((block): block is ContentBlock => Boolean(block));
    }

    const blocks: ContentBlock[] = [];
    if (typeof item.content === "string" && item.content.trim()) {
      blocks.push({ type: "text", text: item.content });
    }
    for (const call of item.toolCalls || []) {
      if (!call || typeof call !== "object") continue;
      blocks.push(this.toHostToolCallBlock(call));
    }
    return blocks;
  }

  private toHostBlock(block: PluginLlmContentBlock): ContentBlock | undefined {
    if (!block || typeof block !== "object") return undefined;
    if (block.type === "text") {
      return { type: "text", text: String(block.text || "") };
    }
    if (block.type === "reasoning") {
      return { type: "reasoning", summary: String(block.summary || "") };
    }
    if (block.type === "tool-call") {
      return this.toHostToolCallBlock(block);
    }
    return undefined;
  }

  private toHostToolCallBlock(call: PluginLlmToolCall): ContentBlock {
    const toolCallId = String(call.toolCallId || "").trim();
    if (!toolCallId) {
      throw new PluginLlmError(
        "MESSAGES_REQUIRED",
        "assistant tool call must include a non-empty toolCallId",
      );
    }
    return {
      type: "tool-call",
      toolCallId,
      name: String(call.name || ""),
      arguments:
        typeof call.arguments === "string"
          ? call.arguments
          : JSON.stringify(call.arguments ?? {}),
      argumentsComplete: call.argumentsComplete !== false,
      ...(call.thoughtSignature
        ? { thoughtSignature: String(call.thoughtSignature) }
        : {}),
    };
  }

  private pickAssistantMetadata(
    metadata: Record<string, unknown> | undefined,
  ): Message["metadata"] {
    const allowed = [
      "reasoningItems",
      "reasoningReplayReset",
      "signature",
      "redactedData",
      "anthropicPrefixDigest",
    ] as const;
    const picked: Record<string, unknown> = {};
    if (metadata) {
      for (const key of allowed) {
        if (metadata[key] !== undefined) picked[key] = metadata[key];
      }
    }
    return picked as Message["metadata"];
  }

  private toHostTools(
    tools: PluginLlmToolDefinition[] | undefined,
  ): ToolDefinition[] {
    return (tools || [])
      .filter(
        (tool) =>
          tool &&
          typeof tool === "object" &&
          typeof tool.name === "string" &&
          tool.name.trim().length > 0,
      )
      .map((tool) => ({
        name: tool.name.trim(),
        description: String(tool.description || ""),
        parameters:
          tool.parameters && typeof tool.parameters === "object"
            ? tool.parameters
            : { type: "object" as const, properties: {} },
      }));
  }

  private toResultExtras(
    blocks: ContentBlock[] | undefined,
  ): Pick<PluginLlmResult, "blocks" | "toolCalls" | "state"> {
    const mapped = (blocks || [])
      .map((block) => this.toPluginBlock(block))
      .filter((block): block is PluginLlmContentBlock => Boolean(block));
    const structured = mapped.some(
      (block) => block.type === "reasoning" || block.type === "tool-call",
    );
    if (!structured) return {};

    const toolCalls = mapped
      .filter(
        (
          block,
        ): block is Extract<PluginLlmContentBlock, { type: "tool-call" }> =>
          block.type === "tool-call",
      )
      .map((block) => ({
        toolCallId: block.toolCallId,
        name: block.name,
        arguments: block.arguments,
        ...(block.argumentsComplete === undefined
          ? {}
          : { argumentsComplete: block.argumentsComplete }),
        ...(block.thoughtSignature
          ? { thoughtSignature: block.thoughtSignature }
          : {}),
      }));

    const state = this.toAssistantState(mapped);
    return {
      blocks: mapped,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      ...(state ? { state } : {}),
    };
  }

  private toPluginBlock(block: any): PluginLlmContentBlock | undefined {
    if (!block || typeof block !== "object") return undefined;
    if (block.type === "text") {
      return { type: "text", text: String(block.text ?? "") };
    }
    if (block.type === "reasoning") {
      return { type: "reasoning", summary: String(block.summary ?? "") };
    }
    if (block.type === "tool-call") {
      return { type: "tool-call", ...this.toPluginToolCall(block) };
    }
    return undefined;
  }

  private toPluginToolCall(block: any): PluginLlmToolCall {
    return {
      toolCallId: String(block.toolCallId ?? ""),
      name: String(block.name ?? ""),
      arguments:
        typeof block.arguments === "string"
          ? block.arguments
          : JSON.stringify(block.arguments ?? {}),
      ...(typeof block.argumentsComplete === "boolean"
        ? { argumentsComplete: block.argumentsComplete }
        : {}),
      ...(block.thoughtSignature
        ? { thoughtSignature: String(block.thoughtSignature) }
        : {}),
    };
  }

  private toAssistantState(
    blocks?: PluginLlmContentBlock[],
    metadata?: Message["metadata"] | Record<string, unknown>,
  ): PluginLlmAssistantState | undefined {
    const picked = this.pickAssistantMetadata(
      metadata as Record<string, unknown> | undefined,
    );
    const hasMetadata = Object.keys(picked).length > 0;
    if ((!blocks || blocks.length === 0) && !hasMetadata) return undefined;
    return {
      ...(blocks && blocks.length > 0 ? { blocks: blocks.map((block) => ({ ...block })) } : {}),
      ...(hasMetadata ? { metadata: { ...picked } } : {}),
    };
  }

  private async callCompletions(
    model: ModelWithProvider,
    providerConfig: ReturnType<typeof toRuntimeProviderConfig>,
    request: PluginLlmRequest,
    messages: { messages: Message[]; system?: string },
    stream: boolean,
  ): Promise<any> {
    if (!this.llm) {
      throw new PluginLlmError(
        "MODEL_REQUIRED",
        "LLM service is not available in this host build",
      );
    }

    const tools = this.toHostTools(request.tools);
    const modelCapabilities = this.toModelCapabilities(model);
    return this.llm.completions({
      model: model.modelName,
      system: messages.system,
      messages: messages.messages,
      temperature: request.temperature,
      maxTokens: request.maxTokens,
      ...(tools.length > 0 ? { tools } : {}),
      ...(modelCapabilities ? { modelCapabilities } : {}),
      providerConfig: providerConfig as any,
      abortSignal: request.signal,
      purpose: request.purpose || this.options.defaultPurpose || "plugin",
      ...(request.sessionId
        ? { usageContext: { sessionId: request.sessionId } }
        : {}),
      stream,
    });
  }

  private toModelCapabilities(
    model: ModelWithProvider,
  ):
    | {
        supportsImageInput?: boolean;
        supportsVideoInput?: boolean;
        supportsAudioInput?: boolean;
        supportsPdfInput?: boolean;
        supportsReasoning?: boolean;
      }
    | undefined {
    const config = (model as any)?.config ?? {};
    const inputCapabilities = Array.isArray(config.inputCapabilities)
      ? config.inputCapabilities.map((item: unknown) => String(item))
      : [];
    const effective =
      inputCapabilities.length > 0
        ? resolveEffectiveInputCapabilities({
            config: { inputCapabilities },
            provider: (model as any).provider,
          })
        : undefined;
    const supportsReasoning =
      Array.isArray(config.thinkingEfforts) && config.thinkingEfforts.length > 0
        ? true
        : undefined;
    if (!effective && supportsReasoning === undefined) {
      return undefined;
    }
    return {
      ...(effective
        ? {
            supportsImageInput: effective.supportsImageInput,
            supportsVideoInput: effective.supportsVideoInput,
            supportsAudioInput: effective.supportsAudioInput,
            supportsPdfInput: effective.supportsPdfInput,
          }
        : {}),
      ...(supportsReasoning === undefined ? {} : { supportsReasoning }),
    };
  }

  private async *streamWithModel(
    model: ModelWithProvider,
    providerConfig: ReturnType<typeof toRuntimeProviderConfig>,
    request: PluginLlmRequest,
  ): AsyncGenerator<PluginStreamChunk, void, unknown> {
    const messages = this.toHostMessages(request.messages, request.system);
    let sawFinish = false;

    try {
      const result = await this.callCompletions(
        model,
        providerConfig,
        request,
        messages,
        true,
      );
      if (!isAsyncIterable(result)) {
        throw new Error("LLM service did not return a stream");
      }

      for await (const chunk of result as AsyncIterable<any>) {
        const mapped = this.mapStreamChunk(chunk);
        if (!mapped) continue;
        if (sawFinish) break;
        if (mapped.type === "finish") sawFinish = true;
        yield mapped;
      }
    } catch (error) {
      const aborted = request.signal?.aborted === true;
      yield {
        type: "finish",
        reason: aborted ? "aborted" : "error",
        error: {
          code: aborted ? "ABORTED" : "UPSTREAM_ERROR",
          message: error instanceof Error ? error.message : String(error),
        },
      };
      return;
    }

    if (!sawFinish) {
      yield { type: "finish", reason: "incomplete" };
    }
  }

  private mapStreamChunk(chunk: any): PluginStreamChunk | undefined {
    switch (chunk?.type) {
      case "block_start":
        return {
          type: "block-start",
          index: Number(chunk.index ?? 0),
          blockType: String(chunk.blockType ?? "text"),
        };
      case "text_delta":
        return {
          type: "text-delta",
          index: Number(chunk.index ?? 0),
          text: String(chunk.text ?? ""),
        };
      case "reasoning_delta":
        return {
          type: "reasoning-delta",
          index: Number(chunk.index ?? 0),
          text: String(chunk.text ?? ""),
        };
      case "tool_call_delta":
        return {
          type: "tool-call-delta",
          index: Number(chunk.index ?? 0),
          id: String(chunk.toolCallId || `tool-${chunk.index ?? 0}`),
          name: chunk.name ? String(chunk.name) : undefined,
          argumentsDelta: String(chunk.argumentsDelta ?? ""),
          ...(chunk.thoughtSignature
            ? { thoughtSignature: String(chunk.thoughtSignature) }
            : {}),
        };
      case "block_end": {
        const block = this.toPluginBlock(chunk.block);
        if (!block) return undefined;
        return {
          type: "block-end",
          index: Number(chunk.index ?? 0),
          block,
        };
      }
      case "usage":
        return { type: "usage", usage: this.mapUsage(chunk.usage) };
      case "finish": {
        const state = this.toAssistantState(
          undefined,
          this.pickAssistantMetadata(chunk as Record<string, unknown>),
        );
        return {
          type: "finish",
          reason: String(chunk.finishReason ?? "stop"),
          ...(state ? { state } : {}),
        };
      }
      default:
        return undefined;
    }
  }

  private mapUsage(usage: any): PluginLlmUsage | undefined {
    if (!usage) return undefined;
    const promptTokens = Number(usage.promptTokens ?? 0);
    const completionTokens = Number(usage.completionTokens ?? 0);
    return {
      promptTokens,
      completionTokens,
      totalTokens: Number(
        usage.totalTokens ?? promptTokens + completionTokens,
      ),
      ...(usage.cachedTokens ? { cachedTokens: { ...usage.cachedTokens } } : {}),
    };
  }
}

function isAsyncIterable(value: any): value is AsyncIterable<any> {
  return value != null && typeof value[Symbol.asyncIterator] === "function";
}

/**
 * 未声明 `permissions: ["llm"]` 的 v6 插件拿到的拒绝实现。
 * 保留 ctx.llm 形状，调用时给出可执行错误，而不是静默降级。
 */
export class DeniedLlmService extends LlmService {
  private deny(): never {
    throw new PluginLlmError(
      "LLM_PERMISSION_REQUIRED",
      'plugin manifest must declare permissions: ["llm"] to use ctx.llm',
    );
  }

  override async listProviders(): Promise<PluginLlmProviderInfo[]> {
    this.deny();
  }

  override async listModels(): Promise<PluginLlmModelInfo[]> {
    this.deny();
  }

  override async resolveModelInfo(): Promise<PluginLlmModelInfo> {
    this.deny();
  }

  override async prepareCall(): Promise<PreparedPluginLlmCall> {
    this.deny();
  }

  override stream(): AsyncIterable<PluginStreamChunk> {
    this.deny();
  }

  override async complete(): Promise<PluginLlmResult> {
    this.deny();
  }

  override forSession(): PluginSessionLlmScope {
    this.deny();
  }
}

function mediaTypeFromDataUrl(url: string): string {
  const match = /^data:([^;,]+)[;,]/.exec(url);
  return match ? match[1].trim().toLowerCase() : "";
}

function estimateDataUrlBytes(url: string): number {
  if (!url.startsWith("data:")) return 0;
  const comma = url.indexOf(",");
  if (comma < 0) return 0;
  const meta = url.slice(5, comma);
  const payload = url.slice(comma + 1);
  if (/;base64/i.test(meta)) {
    const length = payload.replace(/\s/g, "").length;
    const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
    return Math.max(0, Math.floor((length * 3) / 4) - padding);
  }
  return Buffer.byteLength(payload, "utf8");
}
