import { Injectable, Logger } from "@nestjs/common";
import {
  OpenAI,
  APIConnectionError,
  APIConnectionTimeoutError,
} from "openai";
import { IProtocolAdapter } from "./base.adapter";
import { ModelCapabilityService } from '../model-capability.service';
import {
  LLMCompletionParams,
  StreamChunk,
  StreamUsage,
} from "../types/llm.types";
import type {
  Message,
  ContentBlock,
  ReasoningReplayItem,
  ResponsesMessagePhase,
} from "../../../common/types/conversation.types";
import { logPreview } from "../../../common/utils/log-preview.util";
import { ToolDefinition } from "../../tools/interfaces/tool-provider.interface";
import { insecureFetch } from "../utils/tls.util";
import {
  parseRequestCompressionSetting,
  withRequestBodyCompression,
} from "../utils/compression.util";
import { buildOutboundHeaders, buildSessionHeaders } from "../../../common/http/outbound-user-agent";
import { applyJsonMergePatch } from "../thinking/json-merge-patch";
import {
  hasReasoningPayload,
  isSameReasoningIdentity,
  readReplayReasoningItems,
  reasoningSummaryText,
  type ReasoningModelIdentity,
} from "../thinking/reasoning-relay";
import { attachmentToPart, fileBlockToText } from "../utils/attachment.util";
import {
  assertNativeToolResultMedia,
  assertNoUnsupportedMediaContent,
} from "../utils/content.util";
import { mediaKindOfAttachment } from "../utils/model-capabilities.util";
import { StreamBlockTracker } from "../utils/block-lifecycle.util";
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
} from "../utils/stream-timeout.util";
import {
  UpstreamRateLimitError,
  UpstreamNetworkError,
  UpstreamRequestError,
  UpstreamResponseFailedError,
  UpstreamStreamTruncatedError,
  UpstreamTimeoutError,
} from "../utils/upstream-errors";
import { getRetryAfterFromError } from "../utils/retry.util";
import { createAbortError } from "../utils/abort-error.util";
import { normalizeTransportError } from "../utils/retry-on-error.util";
import { extractCachedTokens, extractReasoningTokens } from "../utils/usage.util";
import {
  ProviderConfig,
  ConnectionTestResult,
  RemoteModel,
} from "../types/provider.types";
import { resolveEffectiveThinkingCompat } from "./openai.adapter";

/** Responses assistant message item 的 phase 只接受协议定义的两个值 */
function normalizeResponsesMessagePhase(
  value: unknown,
): ResponsesMessagePhase | undefined {
  return value === "commentary" || value === "final_answer" ? value : undefined;
}

/** 从 Responses output/stream item 读取 message phase（非 message item 忽略） */
function readResponsesMessagePhase(item: any): ResponsesMessagePhase | undefined {
  if (!item || item.type !== "message") return undefined;
  return normalizeResponsesMessagePhase(item.phase);
}

/**
 * 判断是否为“历史加密推理失效”类 400。
 *
 * 官方 OpenAI 在组织/账号变化、密文过期或跨实例回放时返回
 * `invalid_encrypted_content`；部分兼容网关用更宽泛的文案。这里是
 * 唯一需要“去掉密文再试一次”的错误族。
 */
function isInvalidEncryptedContentError(error: any): boolean {
  const code = String(error?.code ?? error?.error?.code ?? "");
  const type = String(error?.type ?? error?.error?.type ?? "");
  const param = String(error?.param ?? error?.error?.param ?? "");
  const message = String(error?.message ?? "");
  const haystack = `${code} ${type} ${param} ${message}`;
  return (
    /invalid_encrypted_content/i.test(haystack) ||
    /could not be verified|could not be decrypted/i.test(haystack) ||
    /encrypted (?:reasoning )?content[\s\S]{0,80}(?:expired|invalid)/i.test(
      haystack,
    )
  );
}

/**
 * 上游不接受 `include: reasoning.encrypted_content` 的 400。
 *
 * 我们不主动探测该能力；首次请求默认 include，失败后按同一修复路径
 * 去掉密文/回放再试一次。仅在“尚未产出任何 chunk”时生效。
 */
function isEncryptedReasoningUnsupportedError(error: any): boolean {
  const status = Number(error?.status ?? error?.response?.status ?? 0);
  if (status !== 400 && status !== 422) return false;
  const code = String(error?.code ?? error?.error?.code ?? "");
  const type = String(error?.type ?? error?.error?.type ?? "");
  const param = String(error?.param ?? error?.error?.param ?? "");
  const message = String(error?.message ?? "");
  const haystack = `${code} ${type} ${param} ${message}`;
  const unsupported =
    /(unsupported|not supported|not_supported|unrecognized|unknown|invalid|unexpected|not a valid|not valid|extra inputs|additional propert|not allowed|not permitted)/i.test(
      haystack,
    );
  if (!unsupported) return false;
  // include 参数被拒（OpenAI 兼容网关常见文案）。
  if (/\binclude\b/i.test(haystack)) return true;
  // reasoning item 本身被拒（summary-only / 缺少 encrypted_content / 配对错误）。
  if (/(encrypted|reasoning)/i.test(haystack)) {
    return /(without its required|required .*reasoning|reasoning item|reasoning .*invalid|invalid .*reasoning|missing .*encrypted)/i.test(
      haystack,
    );
  }
  return false;
}

/**
 * OpenAI Responses API 适配器
 *
 * 基于 OpenAI Responses API（beta）实现，采用无状态设计，每次调用创建新客户端实例
 * 与 Chat Completions API 相比，Responses API 使用不同的事件格式和数据结构
 * 支持推理内容流式输出、工具调用增量累积等高级特性
 *
 * Provider quirks（本协议私有的兼容细节，新增兼容时在此登记）：
 * 1. 扁平 item 数组输入：message / function_call / function_call_output 三种 item，
 *    tool 结果经 call_id 关联（无 role=tool 概念）。
 * 2. 单个 input_text 时 content 收敛为字符串；空内容且无 function_call 的消息跳过。
 * 3. usage 兼容 prompt_cache_hit_tokens（与 openai adapter 同口径）。
 * 4. 图片：input_image 支持 data URL 与远程 URL。
 *
 * 职责边界：内容归一化（图片投影/reasoning 策略）在 L1 管线完成；本文件只做
 * wire 映射 + fail-loud 断言（见 docs/message-pipeline-normalization-plan.md）。
 */
// @Injectable() 不可省：emitDecoratorMetadata 只在类上有装饰器时才产出
// design:paramtypes，否则 Nest 会以零参数构造，capability 静默为 undefined
@Injectable()
export class OpenAIResponseAdapter implements IProtocolAdapter {
  readonly protocol = "openai-response";
  readonly displayName = "OpenAI Responses";
  readonly capabilities = {
    streaming: true,
    tools: true,
    vision: true,
    reasoning: true,
    promptCaching: true,
    modelDiscovery: true,
    nativeToolResultMedia: ["image", "pdf"] as const,
  };

  constructor(private readonly capability: ModelCapabilityService) {}

  private readonly logger = new Logger(OpenAIResponseAdapter.name);

  /**
   * 已确认不支持 encrypted reasoning（include 参数或 reasoning item 回放）的
   * provider:model。进程内记忆：首次 400 后本进程不再重复试探，避免每轮双请求。
   * 不写回供应商配置——能力探测结果不应污染用户 YAML。
   */
  private readonly encryptedReasoningUnsupported = new Set<string>();

  /**
   * 测试 OpenAI Responses API 连接
   */
  async testConnection(config: ProviderConfig): Promise<ConnectionTestResult> {
    try {
      const client = this.createClient(config);
      // 使用轻量级请求测试连接
      await client.responses.create({
        model: "gpt-4o-mini",
        input: "test",
      });
      return {
        success: true,
        message: "连接成功",
      };
    } catch (error: any) {
      return {
        success: false,
        message: error.message?.includes("401")
          ? "API Key 无效"
          : `连接失败: ${error.message}`,
        details: error,
      };
    }
  }

  /**
   * 从 OpenAI 兼容 API 同步模型列表
   * 部分第三方服务可能不支持 /v1/models，此时返回空列表
   */
  async syncRemoteModels(config: ProviderConfig): Promise<RemoteModel[]> {
    try {
      const client = this.createClient(config);
      const response = await client.models.list();
      return response.data.map((model) => ({
        id: model.id,
        created: model.created,
        owned_by: model.owned_by,
      }));
    } catch (error: any) {
      this.logger.warn(
        `Failed to sync remote models (API may not support /v1/models): ${error.message}`,
      );
      return [];
    }
  }

  async *chatCompletion(
    params: LLMCompletionParams,
  ): AsyncGenerator<StreamChunk> {
    // fail-loud 最终防线：L1 管线绕过时，不支持的媒体不得静默发给上游
    assertNoUnsupportedMediaContent(
      params.messages,
      params.modelCapabilities,
      this.protocol,
      params.model,
    );
    assertNativeToolResultMedia(
      params.messages,
      params.modelCapabilities?.nativeToolResultMedia ??
        this.capabilities.nativeToolResultMedia,
      this.protocol,
      params.model,
    );

    const client = this.createClient(params.providerConfig);
    const compat = resolveEffectiveThinkingCompat(params.providerConfig);

    /**
     * 构建一次请求体。
     *
     * replayEncrypted=false 用于加密内容被上游拒绝后的修复重试：丢弃历史
     * reasoning 回放与 encrypted_content（省略思考，绝不转可见正文）。
     */
    const buildRequest = async (
      replayEncrypted: boolean,
      includeEncrypted = true,
    ) => {
      const currentIdentity: ReasoningModelIdentity = {
        providerId: params.providerConfig?.id,
        protocol: params.providerConfig?.protocol || this.protocol,
        modelName: params.model,
      };
      const formattedInput = await this.formatInput(
        params.messages,
        params.system,
        currentIdentity,
        replayEncrypted,
        params.modelCapabilities,
      );
      const requestParams = this.buildRequestParam(params, formattedInput, {
        includeEncrypted,
      });
      // 条目 thinkingEffortsPatch：拼装完成后整体打 patch（RFC 7386，patch 优先）
      const patched = params.thinkingPatch
        ? applyJsonMergePatch(requestParams, params.thinkingPatch)
        : requestParams;
      // Responses 统一无状态：不落服务端存储。放在 patch 之后强制写回，
      // 防止 extraBody / thinkingPatch 覆盖隐私语义。
      (patched as any).store = false;
      return patched;
    };

    const requestTimeout = params.timeout ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const reasoningCapabilityKey = `${params.providerConfig?.id ?? ""}:${params.model ?? ""}`;
    const encryptedReasoningDisabled =
      this.encryptedReasoningUnsupported.has(reasoningCapabilityKey);
    let finalRequestParams = await buildRequest(
      !encryptedReasoningDisabled,
      !encryptedReasoningDisabled,
    );
    let repaired = false;
    /** 修复成功后要写入 finish 的复位原因；include/replay 不支持不是密文失效，不写。 */
    let replayResetReason: string | undefined;
    let emitted = false;

    /** 修复重试成功时，在 finish 上标记“该点之前的历史密文永久降级”。 */
    const decorate = (chunk: StreamChunk): StreamChunk => {
      if (!repaired || !replayResetReason || chunk.type !== "finish") {
        return chunk;
      }
      return {
        ...chunk,
        reasoningReplayReset: {
          protocol: this.protocol,
          reason: replayResetReason,
          ...(params.providerConfig?.id
            ? { providerId: params.providerConfig.id }
            : {}),
          ...(params.model ? { modelName: params.model } : {}),
        },
      };
    };

    const sessionHeaders = buildSessionHeaders(params.usageContext?.sessionId);
    while (true) {
      let response: any = null;
      try {
        // 单次尝试，传输重试由 AgentEngine 统一处理；本循环只负责
        // 加密推理被拒后的一次语义修复。
        response = await client.responses.create(finalRequestParams, {
          signal: params.abortSignal,
          timeout: requestTimeout,
          ...(Object.keys(sessionHeaders).length > 0
            ? { headers: sessionHeaders }
            : {}),
        });

        if (params.stream) {
          for await (const chunk of this.handleStreamResponse(
            response,
            params.abortSignal,
          )) {
            emitted = true;
            yield decorate(chunk);
          }
        } else {
          for await (const chunk of this.handleNonStreamResponse(response)) {
            emitted = true;
            yield decorate(chunk);
          }
        }
        return;
      } catch (error) {
        // 只修复“尚未产出任何 chunk”的，且只修一次；流中失败已越过可见输出
        // 边界，交给 AgentEngine 的恢复策略。
        const invalidEncrypted = isInvalidEncryptedContentError(error);
        const unsupportedReasoning =
          !invalidEncrypted &&
          isEncryptedReasoningUnsupportedError(error);
        if (
          !repaired &&
          !emitted &&
          (invalidEncrypted || unsupportedReasoning)
        ) {
          repaired = true;
          if (invalidEncrypted) {
            replayResetReason = "invalid_encrypted_content";
          } else {
            // 该 provider:model 不支持 include/回放：本进程记住，后续不再试探；
            // 不写复位标记（不是密文失效，不应永久降级历史）。
            this.encryptedReasoningUnsupported.add(reasoningCapabilityKey);
            replayResetReason = undefined;
          }
          this.logger.warn(
            `Responses encrypted reasoning rejected by upstream; retrying once without encrypted_content: ${(error as any)?.message ?? error}`,
          );
          finalRequestParams = await buildRequest(false, false);
          continue;
        }
        this.logger.error(
          `LLM Responses API error (${params.stream ? "stream" : "non-stream"}):`,
          error,
        );
        this.handleError(error, params.stream);
      } finally {
        this.cleanup(response);
      }
    }
  }

  /**
   * 创建 OpenAI 客户端实例
   */
  private createClient(providerConfig: any) {
    const compression = parseRequestCompressionSetting(providerConfig?.requestCompression);
    return new OpenAI({
      baseURL: providerConfig?.apiUrl || process.env.OPENAI_BASE_URL,
      apiKey:
        providerConfig?.apiKey ||
        process.env.OPENAI_API_KEY ||
        "sk-placeholder",
      // 默认带 GuaDa 标识 UA；自定义头优先（SDK 在自身 UA 之后展开 defaultHeaders）
      defaultHeaders: buildOutboundHeaders(providerConfig?.headers),
      // 请求体压缩（通用传输能力，按供应商配置启用：实例 > 类型卡）
      fetch: compression
        ? withRequestBodyCompression(insecureFetch, compression)
        : insecureFetch,
      timeout: DEFAULT_REQUEST_TIMEOUT_MS,
      maxRetries: 0, // 禁用 SDK 内置重试，由 AgentEngine 统一处理重试
    });
  }

  /**
   * 将内部三层消息格式转换为 Responses API 输入格式
   *
   * Responses API 使用扁平化的 item 数组结构，支持 message、function_call、
   * function_call_output，以及 reasoning item。
   * 工具调用结果通过 function_call_output 类型传递，需要关联 call_id；
   * 多模态内容（文本、图片）统一映射为 input_text 和 input_image 类型。
   *
   * currentModel：当前请求模型。逐条 assistant 消息比较产出身份：
   * - 同身份（provider + protocol + model）且存有可回放 item → 原样插入
   *   reasoning item（完整 item 优先，兼容旧版 encrypted_content 形态）；
   * - 跨身份 / 来源未知 / 无 item → 不回放（L1 已剥离，这里再防御一次）；
   * - 任何情况都不把思考降级为 output_text 可见文本。
   */
  private async formatInput(
    messages: Message[],
    system: string | undefined,
    current: ReasoningModelIdentity,
    replayEncrypted: boolean,
    modelCapabilities?: LLMCompletionParams["modelCapabilities"],
  ): Promise<any[]> {
    const items: any[] = [];
    // Responses API：system 以首条 message item 形式出现（无 system 时不插）
    if (system) {
      items.push({ type: "message", role: "system", content: system });
    }

    for (const msg of messages) {
      // tool 结果消息（source.kind === 'tool'）→ function_call_output
      if (msg.source.kind === "tool") {
        const tr = msg.content.find(
          (b): b is Extract<ContentBlock, { type: "tool-result" }> =>
            b.type === "tool-result",
        );
        items.push({
          type: "function_call_output",
          call_id: msg.source.toolCallId,
          output: await this.buildToolResultOutput(tr, modelCapabilities),
        });
        continue;
      }

      // 思考历史：仅同一模型身份（provider + protocol + model）且存在可回放
      // item 时原生回放。跨模型/来源未知的 reasoning 块已由 L1 管线剥离；
      // 这里绝不把思考降级为 assistant 可见文本（否则下一轮模型会把上一轮
      // 思考当成自己说过的正文，持续在正文里推理）。
      const reasoningTexts =
        msg.role === "assistant"
          ? msg.content
              .filter(
                (b): b is Extract<ContentBlock, { type: "reasoning" }> =>
                  b.type === "reasoning",
              )
              .map((b) => b.summary)
              .filter((s) => typeof s === "string" && s.length > 0)
          : [];
      const sameModel = isSameReasoningIdentity(msg, current);
      const replayItems =
        sameModel && replayEncrypted ? readReplayReasoningItems(msg) : [];
      for (const item of replayItems) {
        if (item.item && typeof item.item === "object") {
          // 完整 item 原样回放（可含 encrypted_content，也可能只有 summary）。
          items.push({ ...item.item, type: "reasoning" });
          continue;
        }
        // 旧版 metadata：只有 itemId/encryptedContent/summary。
        const summaryText =
          item.summary ||
          (replayItems.length === 1 ? reasoningTexts.join("\n") : "");
        items.push({
          type: "reasoning",
          ...(item.itemId ? { id: item.itemId } : {}),
          encrypted_content: item.encryptedContent,
          ...(summaryText
            ? { summary: [{ type: "summary_text", text: summaryText }] }
            : {}),
        });
      }

      const isAssistant = msg.role === "assistant";
      // 文本 part 类型按角色区分：OpenAI 原生 Responses 只允许 assistant 用
      // output_text/refusal，用 input_text 会 400（Invalid value: 'input_text'）。
      // 单文本块时 content 会收敛为字符串、不触发该校验；多文本块（例如上游注入的
      // 前导空白块 + 真正文）必然走 parts 数组，因此必须按角色取类型。
      const textPartType = isAssistant ? "output_text" : "input_text";

      // 按 ContentBlock 块拆分 content
      const buildContentParts = async (
        blocks: ContentBlock[],
      ): Promise<any[]> => {
        const contentParts: any[] = [];
        for (const block of blocks) {
          if (block.type === "text") {
            if (block.text) contentParts.push({ type: textPartType, text: block.text });
          } else if (block.type === "image") {
            // 统一助手解析字节（本地文件带 LRU 缓存），此处只做协议映射；
            // 传整个附件对象：attachmentToPart 按 refType 分派物理路径。
            const part = await attachmentToPart(
              block.attachment,
              block.attachment.mediaType,
            );
            if (part?.kind === "base64") {
              contentParts.push({
                type: "input_image",
                image_url: `data:${part.mimeType};base64,${part.base64}`,
                detail: "auto",
              });
            } else if (part?.kind === "url") {
              contentParts.push({
                type: "input_image",
                image_url: part.url,
                detail: "auto",
              });
            }
          } else if (block.type === "file") {
            // PDF 走 Responses 原生 input_file；audio 走 input_audio（内联 audio_url，
            // 官方文档支持 wav/mp3/m4a/webm/ogg；远程 URL 回退文本）。
            // video 理解走 video_read 工具，不走直接 content part，L1 已投影为文本。
            const attachment = block.attachment;
            const kind = mediaKindOfAttachment(attachment);
            if (kind === "pdf" && modelCapabilities?.supportsPdfInput) {
              const part = await attachmentToPart(attachment, attachment.mediaType);
              if (part?.kind === "base64") {
                contentParts.push({
                  type: "input_file",
                  filename: attachment.name ?? "document.pdf",
                  file_data: `data:${part.mimeType};base64,${part.base64}`,
                });
                continue;
              }
            }
            if (kind === "audio" && modelCapabilities?.supportsAudioInput) {
              const part = await attachmentToPart(attachment, attachment.mediaType);
              const audioMime =
                part?.kind === "base64"
                  ? this.resolveResponsesAudioMime(part.mimeType)
                  : null;
              if (part?.kind === "base64" && audioMime) {
                contentParts.push({
                  type: "input_audio",
                  audio_url: `data:${audioMime};base64,${part.base64}`,
                });
                continue;
              }
            }
            // 文件引用投影成文本 part，与普通文本同角色处理——assistant 消息里出现
            // input_text 一样会被原生 Responses 拒绝。
            contentParts.push({
              type: textPartType,
              text: fileBlockToText(attachment),
            });
          }
        }
        return contentParts;
      };
      // 收敛判断按本角色实际使用的 part 类型：assistant 的文本 part 是 output_text，
      // 仍写死 input_text 会让 assistant 单文本块从字符串退化成单元素数组。
      const collapseContent = (contentParts: any[]): string | any[] => {
        if (contentParts.length === 1 && contentParts[0].type === textPartType) {
          return contentParts[0].text;
        }
        return contentParts.length > 0 ? contentParts : "";
      };

      // tool-call 块 → function_call items
      const toolCalls = msg.content.filter(
        (b): b is Extract<ContentBlock, { type: "tool-call" }> =>
          b.type === "tool-call",
      );

      // Responses 的 phase 属于单个 assistant message item；带 phase 的历史文本
      // 按 phase 分组生成独立 message item，避免把 commentary 和 final_answer
      // 合并成同一条输入消息。无 phase 的旧数据保持原有单 message item 形态。
      const hasPhasedText =
        isAssistant &&
        msg.content.some(
          (block) =>
            block.type === "text" &&
            block.text.length > 0 &&
            normalizeResponsesMessagePhase(block.phase) !== undefined,
        );

      if (hasPhasedText) {
        type PhaseGroup = {
          phase?: ResponsesMessagePhase;
          blocks: ContentBlock[];
        };
        const groups: PhaseGroup[] = [];
        let currentGroup: PhaseGroup | undefined;
        for (const block of msg.content) {
          if (block.type === "text") {
            if (!block.text) continue;
            const phase = normalizeResponsesMessagePhase(block.phase);
            if (!currentGroup || currentGroup.phase !== phase) {
              currentGroup = { phase, blocks: [] };
              groups.push(currentGroup);
            }
            currentGroup.blocks.push(block);
          } else if (block.type === "image" || block.type === "file") {
            // 非文本媒体跟随当前分组；没有当前分组时进入无 phase 组。
            if (!currentGroup) {
              currentGroup = { blocks: [] };
              groups.push(currentGroup);
            }
            currentGroup.blocks.push(block);
          }
        }
        for (const group of groups) {
          const content = collapseContent(await buildContentParts(group.blocks));
          if (content === "") continue;
          items.push({
            type: "message",
            role: "assistant",
            content,
            ...(group.phase ? { phase: group.phase } : {}),
          });
        }
      } else {
        const baseMessage: any = {
          type: "message",
          role: isAssistant ? "assistant" : "user",
        };
        baseMessage.content = collapseContent(await buildContentParts(msg.content));

        // 跳过空内容且无工具调用的消息
        if (baseMessage.content === "" && toolCalls.length === 0) {
          continue;
        }

        if (baseMessage.content !== "" || toolCalls.length === 0) {
          items.push(baseMessage);
        }
      }

      for (const tc of toolCalls) {
        items.push({
          type: "function_call",
          call_id: tc.toolCallId,
          name: tc.name,
          arguments: tc.arguments,
        });
      }
    }

    return items;
  }

  /**
   * 构建 function_call_output.output：
   * - 无原生媒体 → 保持字符串（兼容旧行为）；
   * - 含协议原生工具结果媒体（image/pdf）→ content 数组 input_text/input_image/input_file。
   */
  private async buildToolResultOutput(
    tr: Extract<ContentBlock, { type: "tool-result" }> | undefined,
    modelCapabilities?: LLMCompletionParams["modelCapabilities"],
  ): Promise<any> {
    if (!tr) return "";
    const native = new Set(
      modelCapabilities?.nativeToolResultMedia ??
        this.capabilities.nativeToolResultMedia ??
        [],
    );
    const images = native.has("image") ? tr.images ?? [] : [];
    const files = (tr.files ?? []).filter((file) => {
      const kind = mediaKindOfAttachment(file);
      return (
        (kind === "pdf" && native.has("pdf")) ||
        (kind === "image" && native.has("image"))
      );
    });
    if (images.length === 0 && files.length === 0) {
      return tr.content;
    }

    const parts: Array<Record<string, any>> = [];
    const pushText = (text: string) => {
      if (text) parts.push({ type: "input_text", text });
    };
    pushText(tr.content);
    const pushImage = async (attachment: typeof images[number]) => {
      const part = await attachmentToPart(attachment, attachment.mediaType);
      if (part?.kind === "base64") {
        parts.push({
          type: "input_image",
          image_url: `data:${part.mimeType};base64,${part.base64}`,
          detail: "auto",
        });
      } else if (part?.kind === "url") {
        parts.push({
          type: "input_image",
          image_url: part.url,
          detail: "auto",
        });
      } else {
        pushText(fileBlockToText(attachment));
      }
    };
    for (const image of images) await pushImage(image);
    for (const file of files) {
      const kind = mediaKindOfAttachment(file);
      if (kind === "image") {
        await pushImage(file);
        continue;
      }
      const part = await attachmentToPart(file, file.mediaType);
      if (part?.kind === "base64") {
        parts.push({
          type: "input_file",
          filename: file.name ?? "document.pdf",
          file_data: `data:${part.mimeType};base64,${part.base64}`,
        });
      } else {
        pushText(fileBlockToText(file));
      }
    }
    return parts.length > 0 ? parts : tr.content;
  }

  /**
   * Responses API 内联音频支持的 MIME 归一（官方格式：wav/mp3/m4a/webm/ogg）。
   * pcm 需附带采样率 format 对象，当前不自动推断；flac 等其它格式返回 null 回退文本。
   */
  private resolveResponsesAudioMime(mimeType: string): string | null {
    const bare = mimeType.split(";")[0]!.trim().toLowerCase();
    if (bare === "audio/wav" || bare === "audio/x-wav" || bare === "audio/wave") {
      return "audio/wav";
    }
    if (bare === "audio/mpeg" || bare === "audio/mp3") return "audio/mpeg";
    if (bare === "audio/mp4" || bare === "audio/m4a" || bare === "audio/x-m4a") {
      return "audio/mp4";
    }
    if (bare === "audio/webm") return "audio/webm";
    if (bare === "audio/ogg") return "audio/ogg";
    return null;
  }

  /**
   * 构建请求参数并注入供应商特定配置（可被子类覆盖）
   *
   * 根据模型特性动态注入 thinking 配置，仅当供应商声明支持且模型配置包含 thinking 特性时才启用
   * Responses API 使用 max_output_tokens 替代 max_tokens，其他参数保持兼容
   */
  protected buildRequestParam(
    params: any,
    formattedInput: any[],
    options?: { includeEncrypted?: boolean },
  ) {
    const requestParams: any = {
      model: params.model,
      input: formattedInput,
      stream: params.stream,
    };

    Object.assign(requestParams, params.extraBody || {});
    // 无状态响应：不落服务端存储（与 encrypted reasoning 回放配套）
    requestParams.store = false;

    if (params.temperature !== undefined && params.temperature !== null) {
      requestParams.temperature = params.temperature;
    }
    if (params.topP !== undefined && params.topP !== null) {
      requestParams.top_p = params.topP;
    }
    if (
      params.frequencyPenalty !== undefined &&
      params.frequencyPenalty !== null
    ) {
      requestParams.frequency_penalty = params.frequencyPenalty;
    }
    if (params.maxTokens !== undefined && params.maxTokens !== null) {
      requestParams.max_output_tokens = params.maxTokens;
    }

    if (params.tools?.length) {
      requestParams.tools = this.convertTools(params.tools);
      requestParams.tool_choice = "auto";
    }

    // 处理思考强度（openai-responses 分派）：
    // - 强度档（非 none/on）→ reasoning:{effort: 映射值 ?? 档位名}
    // - 关闭（none，且模型声明可关）→ reasoning:{effort: off 映射值 ?? 'none'}
    //   Responses 协议没有独立开关字段，"关闭"就是一个 effort 值；
    //   不提供 thinkingFormat（responses 门控不含它）。
    // 拼法表达式接管时（thinkingPatchReplacesFormat）跳过内置写入，完全由表达式输出决定
    const compat = resolveEffectiveThinkingCompat(params.providerConfig);
    if (!params.thinkingPatchReplacesFormat) {
      if (params.thinkingEffort === 'none') {
        const off = this.capability.resolveThinkingOff(
          params.providerConfig?.id,
          params.model,
        );
        if (off.supported) {
          requestParams.reasoning = { effort: off.wire ?? 'none' };
        }
      } else if (
        params.thinkingEffort &&
        params.thinkingEffort !== 'on'
      ) {
        // OpenAI Responses API 使用 reasoning.effort 参数；
        // wire 值向能力服务查（缺省=档位名）；summary=auto 让上游返回
        // 可展示的思考摘要（同时是排查空 reasoning 的依据）。
        requestParams.reasoning = {
          effort:
            this.capability.resolveThinkingWireValue(
              params.providerConfig?.id,
              params.model,
              params.thinkingEffort,
            ) ?? params.thinkingEffort,
          summary: "auto",
        };
      }
    }

    // include 与拼法 patch 正交：只要本次确实启用思考且供应商未显式关闭，
    // 就请求 encrypted_content——否则下一轮没有可回放的原生载荷，只能省略
    // 历史思考（绝不能降级为正文）。首次被上游拒绝时由修复重试去掉 include。
    if (
      compat.includeEncryptedReasoning !== false &&
      options?.includeEncrypted !== false &&
      params.thinkingEffort &&
      params.thinkingEffort !== "none"
    ) {
      requestParams.include = ["reasoning.encrypted_content"];
    }

    return requestParams;
  }

  /**
   * 将内部扁平化工具定义转换为 OpenAI Responses API 格式
   */
  private convertTools(tools: ToolDefinition[]): any[] {
    return tools.map((tool) => ({
      type: "function",
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }));
  }

  /**
   * 处理流式响应事件流 → 规范 StreamChunk 词表
   *
   * Responses API 的事件流映射：
   * - output_text.delta → text_delta；reasoning_*.delta → reasoning_delta
   * - output_item.added(function_call) 记录元信息并开块（id/name 首发携带）
   * - function_call_arguments.delta → tool_call_delta（火山引擎等厂商 delta 不带 call_id/name，靠 item_id 关联）
   * - completed/failed 收尾统一补发 block_end* → usage → finish
   */
  private async *handleStreamResponse(
    response: any,
    abortSignal?: AbortSignal,
  ): AsyncGenerator<StreamChunk> {
    const tracker = new StreamBlockTracker();
    let pendingFinish: string | null = null;
    let pendingUsage: StreamUsage | null = null;
    /** 是否收到过上游终止事件（completed/incomplete/failed）。
     * 没收到就结束 = 上游没发收尾事件，需进一步判断内容是否已收齐。 */
    let sawTerminal = false;
    /** response.failed 的结构化错误：收尾闭合块后再抛，保证组装器拿到半截内容 */
    let terminalFailure: UpstreamResponseFailedError | undefined;
    /** 最后一个上游事件类型（含非内容事件，仅诊断用） */
    let lastEventType = "";
    /** 最后一个「内容事件」类型：忽略 created/in_progress/metadata 这类信封事件。
     * 用于区分「内容已收齐只是缺 completed」与「真截断」。 */
    let lastContentEventType = "";

    /**
     * 加密推理回放载荷：按 reasoning item 收集 id/encrypted_content/summary。
     * store:false 下，只有回传 encrypted_content 才能让下一轮保留推理上下文。
     */
    type ReasoningLane = {
      itemId?: string;
      encryptedContent?: string;
      summary: string;
      /** 上游完整 reasoning item（summary-only 也保留，回放时原样使用） */
      item?: Record<string, unknown>;
    };
    const reasoningLanes = new Map<string, ReasoningLane>();
    let lastReasoningKey: string | undefined;
    let anonymousReasoningSeq = 0;

    const ensureReasoningLane = (itemId?: string): ReasoningLane => {
      const key = itemId
        ? `id:${itemId}`
        : (lastReasoningKey ?? `anon:${anonymousReasoningSeq++}`);
      let lane = reasoningLanes.get(key);
      if (!lane) {
        lane = { summary: "" };
        reasoningLanes.set(key, lane);
      }
      if (itemId) lane.itemId = itemId;
      lastReasoningKey = key;
      return lane;
    };

    /** 从 item 上捕获完整 item / 密文 / 摘要（added/done/completed 都可能携带） */
    const captureReasoningItem = (item: any): void => {
      if (!item || item.type !== "reasoning") return;
      const lane = ensureReasoningLane(
        typeof item.id === "string" ? item.id : undefined,
      );
      const summary =
        reasoningSummaryText(item.summary) ||
        reasoningSummaryText(item.content);
      if (summary) lane.summary = summary;
      // 只保存带实际载荷（summary/encrypted）的 item；added 的裸 id 不构成
      // 可回放 reasoning item，避免把空 item 发给上游。
      if (hasReasoningPayload(item)) {
        lane.item = item as Record<string, unknown>;
      }
      if (
        typeof item.encrypted_content === "string" &&
        item.encrypted_content
      ) {
        lane.encryptedContent = item.encrypted_content;
      }
    };

    /** 收集可回放条目（完整 item 优先；旧版只有密文的条目兼容） */
    const collectedReasoningItems = (): ReasoningReplayItem[] =>
      [...reasoningLanes.values()]
        .filter(
          (lane) =>
            (lane.item && typeof lane.item === "object") ||
            (typeof lane.encryptedContent === "string" &&
              lane.encryptedContent.length > 0),
        )
        .map((lane) =>
          lane.item
            ? // 新格式只存完整 item（其内部已含 summary/encrypted_content），
              // 避免 metadata 同时保存两份大字段。
              { item: lane.item }
            : {
                ...(lane.itemId ? { itemId: lane.itemId } : {}),
                encryptedContent: lane.encryptedContent,
                ...(lane.summary ? { summary: lane.summary } : {}),
              },
        );

    /**
     * Responses assistant message item 的 phase：按 item_id / output_index 记录。
     * phase 属于 message item，不属于 output_text.delta；added 是主来源，
     * done/completed 用于回填只在这些事件里给 phase 的兼容上游。
     */
    const messagePhaseByItemId = new Map<string, ResponsesMessagePhase>();
    const messagePhaseByOutputIndex = new Map<number, ResponsesMessagePhase>();
    const captureMessagePhase = (item: any, outputIndex?: number): void => {
      const phase = readResponsesMessagePhase(item);
      if (!phase) return;
      const itemId =
        typeof item?.id === "string" && item.id ? item.id : undefined;
      if (itemId) messagePhaseByItemId.set(itemId, phase);
      if (typeof outputIndex === "number") {
        messagePhaseByOutputIndex.set(outputIndex, phase);
      }
      tracker.setTextPhase(itemId, phase);
    };
    const resolveMessagePhase = (
      itemId?: unknown,
      outputIndex?: unknown,
    ): ResponsesMessagePhase | undefined => {
      if (typeof itemId === "string") {
        const phase = messagePhaseByItemId.get(itemId);
        if (phase) return phase;
      }
      if (typeof outputIndex === "number") {
        return messagePhaseByOutputIndex.get(outputIndex);
      }
      return undefined;
    };

    // 每工具一条 lane。并发 function_call 不能共用一个“当前工具”指针：
    // output_index 是 Responses 流里 added/done/delta 都稳定携带的关联键
    //（@ai-sdk/openai 亦以 output_index 建 ongoingToolCalls 表）；item.id/call_id 作别名。
    type ToolLane = {
      callId: string;
      name: string;
      index: number;
      outputIndex?: number;
      itemId: string;
      /** 已从 function_call_arguments.delta 累积的参数文本 */
      args: string;
      /** 来自 output_item.added / done / completed 的完整参数候选 */
      candidateArgs: string;
      /** 已由终态事件（done/completed）定型，重复事件不再追加 */
      finalized: boolean;
      /** 参数是否收齐：仅当收到终态载体（arguments.done / output_item.done /
       *  completed.output[]）才为 true。只有 delta 的 lane 可能是半截 JSON。 */
      complete: boolean;
    };
    const lanes: ToolLane[] = [];
    const byItemId = new Map<string, ToolLane>();
    const byOutputIndex = new Map<number, ToolLane>();
    const byCallId = new Map<string, ToolLane>();
    /** added 之前到达的 delta：item_id/output_index → 片段列表（不再静默丢弃） */
    const pendingDeltas = new Map<string, string[]>();
    /** done 先于 added 到达时的完整参数，待 added 建 lane 后回填 */
    const pendingFinalArgs = new Map<string, string>();
    let toolCallCounter = 0;

    const pendingKey = (itemId?: string, outputIndex?: number): string =>
      itemId ? `id:${itemId}` : `idx:${typeof outputIndex === "number" ? outputIndex : ""}`;

    const register = (lane: ToolLane): void => {
      if (lane.itemId) byItemId.set(lane.itemId, lane);
      if (typeof lane.outputIndex === "number") byOutputIndex.set(lane.outputIndex, lane);
      if (lane.callId) byCallId.set(lane.callId, lane);
    };

    const findLane = (
      itemId?: string,
      outputIndex?: number,
      callId?: string,
    ): ToolLane | undefined => {
      if (itemId) {
        const lane = byItemId.get(itemId);
        if (lane) return lane;
      }
      if (typeof outputIndex === "number") {
        const lane = byOutputIndex.get(outputIndex);
        if (lane) return lane;
      }
      if (callId) return byCallId.get(callId);
      return undefined;
    };

    const createLane = (
      item: any,
      outputIndex?: number,
    ): { lane: ToolLane; chunks: StreamChunk[] } => {
      const itemId = typeof item?.id === "string" ? item.id : "";
      const callId =
        typeof item?.call_id === "string" && item.call_id
          ? item.call_id
          : itemId || `call_${toolCallCounter}`;
      const lane: ToolLane = {
        callId,
        name: typeof item?.name === "string" ? item.name : "",
        index: toolCallCounter++,
        outputIndex: typeof outputIndex === "number" ? outputIndex : undefined,
        itemId,
        args: "",
        candidateArgs: "",
        finalized: false,
        complete: false,
      };
      lanes.push(lane);
      register(lane);
      return {
        lane,
        // 首帧带 id/name；参数随后由 delta/终态事件补
        chunks: tracker.toolCallDelta(lane.index, {
          toolCallId: lane.callId,
          name: lane.name,
        }),
      };
    };

    const appendArgs = (lane: ToolLane, delta: string): StreamChunk[] => {
      if (!delta) return [];
      lane.args += delta;
      return tracker.toolCallDelta(lane.index, { argumentsDelta: delta });
    };

    // 完整参数回填：已有参数是完整参数前缀时只补后缀（防重复拼接）；
    // 终态参数比已累积的短（说明 delta 已完整）则不覆盖；两者不一致也不覆盖，
    // 避免乱序/重复事件把 JSON 拼坏。
    //
    // 只要走到这里，就说明上游给了终态载体（arguments.done / output_item.done /
    // completed.output[]），参数视为收齐。
    const backfillArgs = (lane: ToolLane, fullArgs: string): StreamChunk[] => {
      if (!fullArgs) return [];
      lane.complete = true;
      if (lane.finalized) return [];
      if (!lane.args) {
        lane.args = fullArgs;
        lane.finalized = true;
        return tracker.toolCallDelta(lane.index, { argumentsDelta: fullArgs });
      }
      if (fullArgs.startsWith(lane.args)) {
        const suffix = fullArgs.slice(lane.args.length);
        lane.args = fullArgs;
        lane.finalized = true;
        return suffix
          ? tracker.toolCallDelta(lane.index, { argumentsDelta: suffix })
          : [];
      }
      if (lane.args.startsWith(fullArgs)) {
        lane.finalized = true;
        return [];
      }
      lane.finalized = true;
      this.logger.warn(
        `[responses.tool] ${lane.callId || "?"} final arguments mismatch accumulated prefix ` +
          `(${lane.args.length}/${fullArgs.length} chars); keep accumulated`,
      );
      return [];
    };

    // delta/done 可能先按 output_index 缓存、added 到达后才有 item.id；
    // 回放时两种键都要查，否则早到片段会丢。
    const takePending = <T>(
      map: Map<string, T>,
      lane: ToolLane,
    ): T | undefined => {
      const keys = [
        pendingKey(lane.itemId, lane.outputIndex),
        pendingKey(undefined, lane.outputIndex),
      ];
      for (const key of keys) {
        if (!map.has(key)) continue;
        const value = map.get(key) as T;
        map.delete(key);
        return value;
      }
      return undefined;
    };

    const flushPending = (lane: ToolLane): StreamChunk[] => {
      const chunks: StreamChunk[] = [];
      const deltas = takePending(pendingDeltas, lane);
      if (deltas) {
        for (const delta of deltas) chunks.push(...appendArgs(lane, delta));
      }
      const finalArgs = takePending(pendingFinalArgs, lane);
      if (finalArgs) {
        chunks.push(...backfillArgs(lane, finalArgs));
      }
      return chunks;
    };

    const handleAdded = (item: any, outputIndex?: number): StreamChunk[] => {
      if (!item || item.type !== "function_call") return [];
      let lane = findLane(
        typeof item.id === "string" ? item.id : undefined,
        outputIndex,
        typeof item.call_id === "string" ? item.call_id : undefined,
      );
      let chunks: StreamChunk[] = [];
      if (!lane) {
        const created = createLane(item, outputIndex);
        lane = created.lane;
        chunks = created.chunks;
      } else {
        if (!lane.itemId && typeof item.id === "string") lane.itemId = item.id;
        if (!lane.callId && typeof item.call_id === "string") lane.callId = item.call_id;
        if (!lane.name && typeof item.name === "string" && item.name) {
          lane.name = item.name;
          // added 之前已建 lane（done 先到）时，名字在这里补发给块头
          chunks.push(...tracker.toolCallDelta(lane.index, { name: lane.name }));
        }
        if (typeof outputIndex === "number" && typeof lane.outputIndex !== "number") {
          lane.outputIndex = outputIndex;
        }
        register(lane);
      }
      // 少数上游把完整参数直接放在 added.item.arguments；先存候选，终态再回填，
      // 避免与后续 delta 重复拼接。
      if (typeof item.arguments === "string" && item.arguments && !lane.args && !lane.candidateArgs) {
        lane.candidateArgs = item.arguments;
      }
      chunks.push(...flushPending(lane));
      return chunks;
    };

    const handleDelta = (
      itemId: string | undefined,
      outputIndex: number | undefined,
      delta: string,
    ): StreamChunk[] => {
      if (!delta) return [];
      const lane = findLane(itemId, outputIndex);
      if (!lane) {
        // delta 早于 output_item.added：按 item_id/output_index 缓存，added 到达后回放
        const key = pendingKey(itemId, outputIndex);
        const buffered = pendingDeltas.get(key) ?? [];
        buffered.push(delta);
        pendingDeltas.set(key, buffered);
        return [];
      }
      return appendArgs(lane, delta);
    };

    const handleFinal = (
      itemId: string | undefined,
      outputIndex: number | undefined,
      callId: string | undefined,
      fullArgs: string,
      item?: any,
    ): StreamChunk[] => {
      let lane = findLane(itemId, outputIndex, callId);
      const chunks: StreamChunk[] = [];
      if (!lane) {
        if (item) {
          const created = createLane(item, outputIndex);
          lane = created.lane;
          chunks.push(...created.chunks);
        } else {
          pendingFinalArgs.set(pendingKey(itemId, outputIndex), fullArgs);
          return chunks;
        }
      }
      // 名字可能只在终态 item 上出现（added 缺省），补发块头
      if (item && !lane.name && typeof item.name === "string" && item.name) {
        lane.name = item.name;
        chunks.push(...tracker.toolCallDelta(lane.index, { name: lane.name }));
      }
      chunks.push(...flushPending(lane));
      chunks.push(...backfillArgs(lane, fullArgs));
      return chunks;
    };

    // response.completed/incomplete/failed 的 output[] 是最后兜底：只出现在这里的
    // function_call 参数（有些中转不在流中发 done）也在此补齐。
    const handleOutputArray = (output: any): StreamChunk[] => {
      const chunks: StreamChunk[] = [];
      if (!Array.isArray(output)) return chunks;
      // 终态 response.output[] 的数组下标即 output_index（item 本身通常不再带该字段）
      output.forEach((item, arrayIndex) => {
        if (!item || item.type !== "function_call") return;
        chunks.push(
          ...handleFinal(
            typeof item.id === "string" ? item.id : undefined,
            typeof item.output_index === "number" ? item.output_index : arrayIndex,
            typeof item.call_id === "string" ? item.call_id : undefined,
            typeof item.arguments === "string" ? item.arguments : "",
            item,
          ),
        );
      });
      return chunks;
    };

    for await (const event of response) {
      // 中转/兼容层（sub2api）会在真正内容前注入占位 message 事件。它们不是
      // 模型输出，不能计入可见内容、完成判定或工具 lane。
      if ((event as any)?.sub2api_placeholder === true) {
        continue;
      }
      if (typeof event?.type === "string") {
        lastEventType = event.type;
        // 只把「内容事件」纳入完成判定：created/in_progress/metadata 等信封
        // 事件不代表内容推进，不能用来判定是否收齐。
        if (
          event.type.startsWith("response.output_") ||
          event.type.startsWith("response.function_call_arguments.") ||
          event.type.startsWith("response.reasoning") ||
          event.type.startsWith("response.content_part.")
        ) {
          lastContentEventType = event.type;
        }
      }
      switch (event.type) {
        case "response.output_text.delta":
          // item_id 区分上游的多个 message item：GPT6 会先发一个只含空格的
          // message（占位/前导），随后才是 reasoning 与真正文。按 item_id 分道
          // 后，空格块不会占住正文块（见 block-lifecycle.util 的说明）。
          for (const c of tracker.textDelta(
            event.delta,
            event.item_id,
            resolveMessagePhase(event.item_id, event.output_index),
          )) {
            yield c;
          }
          continue;

        case "response.output_text.done":
        case "response.reasoning_text.done":
        case "response.reasoning_summary_text.done":
          continue;

        case "response.reasoning_text.delta":
          // 原始推理文本：仅驱动 UI 的 reasoning 块，不作为回放 summary
          for (const c of tracker.reasoningDelta(event.delta)) yield c;
          continue;

        case "response.reasoning_summary_text.delta": {
          const lane = ensureReasoningLane(
            typeof event.item_id === "string" ? event.item_id : undefined,
          );
          if (typeof event.delta === "string") lane.summary += event.delta;
          for (const c of tracker.reasoningDelta(event.delta)) yield c;
          continue;
        }

        case "response.output_item.added":
          captureMessagePhase(event.item, event.output_index);
          captureReasoningItem(event.item);
          for (const c of handleAdded(event.item, event.output_index)) yield c;
          continue;

        case "response.function_call_arguments.delta":
          for (const c of handleDelta(event.item_id, event.output_index, event.delta)) yield c;
          continue;

        case "response.function_call_arguments.done":
          // 标准 Responses 事件：完整 arguments 在此；旧实现直接忽略是空参数根因之一
          for (const c of handleFinal(
            event.item_id,
            event.output_index,
            undefined,
            typeof event.arguments === "string" ? event.arguments : "",
          )) {
            yield c;
          }
          continue;

        case "response.output_item.done":
          if (event.item?.type === "message") {
            captureMessagePhase(event.item, event.output_index);
            continue;
          }
          if (event.item?.type === "reasoning") {
            captureReasoningItem(event.item);
            continue;
          }
          if (event.item?.type === "function_call") {
            for (const c of handleFinal(
              typeof event.item.id === "string" ? event.item.id : undefined,
              event.output_index,
              typeof event.item.call_id === "string" ? event.item.call_id : undefined,
              typeof event.item.arguments === "string" ? event.item.arguments : "",
              event.item,
            )) {
              yield c;
            }
          }
          continue;

        case "response.completed":
        case "response.incomplete": {
          sawTerminal = true;
          // completed 的 output[] 通常是加密 reasoning 的唯一完整来源
          (Array.isArray(event.response?.output)
            ? event.response.output
            : []
          ).forEach((item: any, outputIndex: number) => {
            captureMessagePhase(item, outputIndex);
            captureReasoningItem(item);
          });
          for (const c of handleOutputArray(event.response?.output)) yield c;
          const incompleteReason = event.response?.incomplete_details?.reason;
          pendingFinish =
            event.type === "response.incomplete"
              ? this.mapIncompleteFinishReason(incompleteReason)
              : "stop";
          if (event.response?.usage) {
            pendingUsage = {
              promptTokens: event.response.usage.input_tokens,
              completionTokens: event.response.usage.output_tokens,
              totalTokens: event.response.usage.total_tokens,
              reasoningTokens: extractReasoningTokens(event.response.usage),
              cachedTokens: extractOpenAICachedTokens(event.response.usage),
            };
          }
          continue;
        }

        case "response.failed": {
          sawTerminal = true;
          (Array.isArray(event.response?.output)
            ? event.response.output
            : []
          ).forEach((item: any, outputIndex: number) => {
            captureMessagePhase(item, outputIndex);
          });
          for (const c of handleOutputArray(event.response?.output)) yield c;
          // OpenAI Responses 把错误放在 response.error 下；部分兼容网关也放
          // 顶层 error。两处都读，避免再次出现 "Response failed: undefined"。
          const failure = event.response?.error ?? event.error;
          const message =
            typeof failure?.message === "string" && failure.message.length > 0
              ? failure.message
              : "Upstream response failed";
          const code =
            typeof failure?.code === "string" ? failure.code : undefined;
          const param =
            typeof failure?.param === "string" ? failure.param : undefined;
          const type =
            typeof failure?.type === "string" ? failure.type : undefined;
          const requestId =
            typeof event.response?.id === "string"
              ? event.response.id
              : typeof event.response_id === "string"
                ? event.response_id
                : undefined;
          const retryable = isRetryableResponseFailure(code, message, type);
          this.logger.error(
            `Response failed: code=${code ?? "?"} param=${param ?? "?"} ` +
              `requestId=${requestId ?? "?"} retryable=${retryable} message=${message}`,
          );
          terminalFailure = new UpstreamResponseFailedError(message, {
            code,
            param,
            type,
            requestId,
            retryable,
          });
          continue;
        }

        default:
          continue;
      }
    }

    // 收尾前回填只出现在 added/done 候选里的参数；仍为空的打诊断日志（不改变
    // 下游 {} 兜底语义，但下次可直接从日志看到是哪个 call 没收到参数）。
    for (const lane of lanes) {
      if (lane.candidateArgs) {
        for (const c of backfillArgs(lane, lane.candidateArgs)) yield c;
      }
      // 适配器出口的最终参数：与 BlockAssembler/agent-engine 的 [tool-args]
      // 日志对照，可判断模型流本身是否就没给参数。
      this.logger.log(
        `[responses.tool] final call_id=${lane.callId || "?"} name=${lane.name || "?"} ` +
          `output_index=${lane.outputIndex ?? "?"} argsLen=${lane.args.length} ` +
          `complete=${lane.complete} args=${logPreview(lane.args)}`,
      );
      if (!lane.args) {
        this.logger.warn(
          `[responses.tool] ${lane.callId || "?"} (${lane.name || "?"}, ` +
            `output_index=${lane.outputIndex ?? "?"}) finished with empty arguments`,
        );
      }
    }

    // 工具块闭合时带上参数完整性标记：下游据此拒绝执行半截参数。
    const closeAllChunks = (): StreamChunk[] => {
      const chunks = tracker.closeAll();
      for (const c of chunks) {
        if (c.type !== "block_end" || c.block?.type !== "tool-call") continue;
        const lane = c.block.toolCallId ? byCallId.get(c.block.toolCallId) : undefined;
        if (lane) c.block.argumentsComplete = lane.complete;
      }
      return chunks;
    };

    // 没有终止事件就结束了。这里不能再一刀切判截断——实测上游（兼容站）会
    // 间歇性省略 response.completed，但内容其实已经收齐（所有工具都收到
    // output_item.done / function_call_arguments.done，最后事件是 *_done）。
    // 误判会让完整回答被打成"网络中断"，用户看到明明写完的内容报错。
    //
    // 判定改为「内容是否收齐」：
    //   1. 有任一工具参数未收齐（只见过 delta/added）→ 真截断
    //   2. 全部收齐，最后事件是 *_done，且已经有可交付答案（正文或完整工具）
    //      → 内容完整，只是上游漏发 completed → 按成功收尾
    //   3. 其余（正文写到一半、或只有思考就断了）→ 真截断
    if (!sawTerminal) {
      // 先闭合块（携带完整性标记），让组装器拿到带 argumentsComplete 的权威块
      const closed = closeAllChunks();
      for (const c of closed) yield c;
      // 用户主动中止优先：SDK 被 abort 时 for-await 会"干净"结束，
      // 若先判截断会触发自动重试，违背用户意图。
      if (abortSignal?.aborted) {
        throw createAbortError("LLM stream aborted by user");
      }

      const incompleteTools = lanes.filter((l) => !l.complete);
      const lastIsDone = /\.(done|completed)$/.test(lastContentEventType);
      const hasVisibleContent = closed.some(
        (c) =>
          (c.type === "block_end" && c.block?.type === "tool-call") ||
          (c.type === "block_end" && c.block?.type === "text") ||
          (c.type === "block_end" && c.block?.type === "reasoning"),
      );
      // 只有「可交付的答案」（正文或已收齐的工具）才算内容完整。
      // 实测上游会在 reasoning item done 之后直接断流、不发 completed；
      // 若把思考当收齐内容，就会合成 stop，回合以空回答正常结束（用户无感失败）。
      const hasAnswerContent = closed.some(
        (c) =>
          c.type === "block_end" &&
          (c.block?.type === "text" ||
            (c.block?.type === "tool-call" &&
              c.block?.argumentsComplete === true)),
      );

      if (incompleteTools.length === 0 && lastIsDone && hasAnswerContent) {
        // 内容已收齐，上游只是没发 response.completed：按正常完成收尾，
        // 保留 usage 缺失（上游没给），只打 warn 供排查上游行为。
        this.logger.warn(
          `[responses.stream] ended without terminal event but content complete ` +
            `(last=${lastContentEventType || "?"}, tools=${lanes.length}); treating as stop`,
        );
        if (pendingUsage) {
          yield { type: "usage", usage: pendingUsage };
        }
        {
          const reasoningItems = collectedReasoningItems();
          yield {
            type: "finish",
            finishReason: "stop",
            ...(reasoningItems.length ? { reasoningItems } : {}),
          };
        }
        return;
      }

      // 没有可见内容、也没有收齐的工具：上游什么都没给就断了，按截断处理
      // （上层据此重试）。
      const toolSummary = lanes
        .map((l) => `${l.name || "?"}:${l.args.length}${l.complete ? "" : "!"}`)
        .join(",");
      this.logger.warn(
        `[responses.stream] ended without terminal event ` +
          `(last=${lastContentEventType || lastEventType || "?"}, tools=[${toolSummary}], ` +
          `incomplete=${incompleteTools.length}, visible=${hasVisibleContent})`,
      );
      throw new UpstreamStreamTruncatedError(
        `Responses stream ended without terminal event ` +
          `(last=${lastContentEventType || lastEventType || "?"}, tools=[${toolSummary}])`,
        {
          lastEventType: lastContentEventType || lastEventType || undefined,
          completeToolCallIds: lanes
            .filter((l) => l.complete && l.callId)
            .map((l) => l.callId),
          incompleteToolCallIds: lanes
            .filter((l) => !l.complete && (l.callId || l.itemId))
            .map((l) => l.callId || l.itemId),
        },
      );
    }

    // 收尾：先闭所有块（携带 argumentsComplete），failed 直接抛结构化错误，
    // 不再合成 finish{error} 让上层误当成正常终止。
    for (const c of closeAllChunks()) yield c;
    if (terminalFailure) {
      throw terminalFailure;
    }
    if (pendingUsage) {
      yield { type: "usage", usage: pendingUsage };
    }
    {
      const reasoningItems = collectedReasoningItems();
      yield {
        type: "finish",
        finishReason: pendingFinish || "stop",
        ...(reasoningItems.length ? { reasoningItems } : {}),
      };
    }
  }

  /**
   * 处理非流式响应 → 同一词表的 chunk 数组（block_end* → usage → finish）
   *
   * 从 response.output 数组中提取文本、工具调用和推理内容
   */
  private *handleNonStreamResponse(response: any): Generator<StreamChunk> {
    if (!response || !response.output) {
      throw new Error("Invalid response from LLM Responses API");
    }

    // 非流式同样可能返回 failed；不能把空 output 当成功收尾。
    if (response.status === "failed" || response.error) {
      const failure = response.error ?? {};
      const message =
        typeof failure.message === "string" && failure.message.length > 0
          ? failure.message
          : "Upstream response failed";
      const code =
        typeof failure.code === "string" ? failure.code : undefined;
      const type =
        typeof failure.type === "string" ? failure.type : undefined;
      throw new UpstreamResponseFailedError(message, {
        code,
        param: typeof failure.param === "string" ? failure.param : undefined,
        type,
        requestId: typeof response.id === "string" ? response.id : undefined,
        retryable: isRetryableResponseFailure(code, message, type),
      });
    }

    let index = 0;
    const outputs = response.output || [];
    const reasoningItems: ReasoningReplayItem[] = [];
    for (const output of outputs) {
      if (output.type === "message") {
        const content = output.content?.[0];
        const phase = readResponsesMessagePhase(output);
        if (content?.type === "output_text") {
          yield {
            type: "block_end",
            index: index++,
            block: {
              type: "text",
              text: content.text,
              ...(phase ? { phase } : {}),
            },
          };
        }
      } else if (output.type === "function_call") {
        yield {
          type: "block_end",
          index: index++,
          block: {
            type: "tool-call",
            toolCallId: output.call_id || output.id,
            name: output.name,
            arguments: output.arguments || "{}",
            argumentsComplete: true,
          },
        };
      } else if (output.type === "reasoning") {
        const summary = reasoningSummaryText(output.summary);
        if (summary) {
          yield {
            type: "block_end",
            index: index++,
            block: { type: "reasoning", summary },
          };
        }
        // 完整 item 一律保留：summary-only item 也要能原样回放（不合成、
        // 不降级为正文）。空 item（无 summary/密文）不落库。
        if (hasReasoningPayload(output)) {
          reasoningItems.push({ item: output as Record<string, unknown> });
        }
      }
    }

    if (response.usage) {
      yield {
        type: "usage",
        usage: {
          promptTokens: response.usage.input_tokens,
          completionTokens: response.usage.output_tokens,
          totalTokens: response.usage.total_tokens,
          reasoningTokens: extractReasoningTokens(response.usage),
          cachedTokens: extractOpenAICachedTokens(response.usage),
        },
      };
    }
    const incompleteReason = response.incomplete_details?.reason;
    yield {
      type: "finish",
      finishReason:
        response.status === "incomplete"
          ? this.mapIncompleteFinishReason(incompleteReason)
          : "stop",
      ...(reasoningItems.length ? { reasoningItems } : {}),
    };
  }

  /**
   * Responses `response.incomplete` 的 incomplete_details.reason → finishReason 词表。
   *
   * - max_output_tokens / model_context_window_exceeded：输出上限，统一 length
   *   （后者属于“成功响应但填满窗口”，同样交给 output continuation 续写）；
   * - content_filter：上游内容安全拦截，必须保留原值（曾一律写成 stop，
   *   导致 AgentEngine 把被拦的回合当作正常完成，连安全原因都丢失）；
   * - 其余/缺失：stop。
   */
  private mapIncompleteFinishReason(incompleteReason: unknown): string {
    if (
      incompleteReason === "max_output_tokens" ||
      incompleteReason === "model_context_window_exceeded"
    ) {
      return "length";
    }
    if (incompleteReason === "content_filter") return "content_filter";
    return "stop";
  }

  /**
   * 错误处理与转换
   */
  private handleError(
    error: any,
    isStream: boolean,
  ): never {
    this.logger.error(
      `LLM Responses API error (${isStream ? "stream" : "non-stream"}):`,
      error,
    );

    const status = error.status;
    const msg = `LLM Responses API Error: ${status} - ${error.message}`;

    // 连接阶段失败没有 HTTP status，需单独归一化才能被 AgentEngine 重试
    if (error instanceof APIConnectionTimeoutError) {
      throw new UpstreamTimeoutError(`LLM Responses API 连接超时: ${error.message}`, error);
    }
    if (error instanceof APIConnectionError) {
      throw new UpstreamNetworkError(`LLM Responses API 连接失败: ${error.message}`, error);
    }

    // 429 → UpstreamRateLimitError（可重试）
    if (status === 429) {
      throw new UpstreamRateLimitError(msg, error, getRetryAfterFromError(error));
    }
    // 5xx → UpstreamNetworkError（可重试）
    if (status >= 500 && status < 600) {
      throw new UpstreamNetworkError(msg, error, status);
    }
    // 4xx → UpstreamRequestError（不可重试）
    if (status >= 400 && status < 500) {
      throw new UpstreamRequestError(msg, error, status);
    }

    // 其他错误原样抛出
    throw normalizeTransportError(error);
  }

  /**
   * 清理响应资源
   */
  private cleanup(response: any) {
    if (response && typeof response.controller?.abort === "function") {
      try {
        response.controller.abort();
      } catch (e) {
        // ignore
      }
    }
  }
}

/**
 * 从 OpenAI 协议 usage 对象中提取缓存 token 字段
 * 兼容 OpenAI 官方 (prompt_tokens_details.cached_tokens) 和 DeepSeek (prompt_cache_hit_tokens) 风格
 */
const TRANSIENT_RESPONSE_FAILURE_CODES = new Set([
  "server_error",
  "internal_error",
  "service_unavailable",
  "rate_limit_exceeded",
  "insufficient_quota",
  "overloaded",
  "timeout",
  // 上游聚合层（xingchiapi / sub2api 等）自身读流中断：瞬时错误，
  // 丢弃已产出的半截内容后重试即可。
  "upstream_stream_read_error",
  "upstream_stream_error",
  "upstream_error",
]);

const TRANSIENT_RESPONSE_FAILURE_RE =
  /\b(stream idle|stream stalled|stream interrupted|interrupted|timeout|timed out|overloaded|rate limit|server error|temporarily unavailable|ECONNRESET|EPIPE|ETIMEDOUT)\b/i;

/**
 * response.failed 是否允许传输层/Core Stream Recovery 重试。
 *
 * 重试判定规则：结构化 code 优先，
 * message 兜底。`invalid_value/param=url` 这类错误如果上游 message 明确写了
 * timeout，仍视为可重试（URL 拉取可能是瞬时超时）；想 fail-fast 的用户把
 * llmIncompleteOutputAction 设为 error。
 */
function isRetryableResponseFailure(
  code: string | undefined,
  message: string,
  type?: string,
): boolean {
  if (code && TRANSIENT_RESPONSE_FAILURE_CODES.has(code)) return true;
  if (TRANSIENT_RESPONSE_FAILURE_RE.test(message)) return true;
  // upstream_error / server_error 类型是上游侧故障（非请求校验），
  // 默认按瞬时错误处理；invalid_request_error / invalid_value 仍 fail-fast。
  if (type === "upstream_error" || type === "server_error") return true;
  return false;
}

/**
 * 从 Responses/OpenAI 协议 usage 对象中提取缓存 token 字段。
 * 兼容 Responses 的 input_tokens_details、Chat 的 prompt_tokens_details 与
 * DeepSeek 的 prompt_cache_hit_tokens（实现见 utils/usage.util）。
 */
function extractOpenAICachedTokens(
  rawUsage: any,
): { read?: number; missed?: number } | undefined {
  return extractCachedTokens(rawUsage);
}
