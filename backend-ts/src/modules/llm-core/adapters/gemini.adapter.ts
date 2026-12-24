/**
 * Gemini GenerateContent 协议适配器。
 *
 * Provider quirks（本协议私有的兼容细节，新增兼容时在此登记）：
 * 1. 消息历史使用 startChat({ history })，最后一条消息单独 sendMessage 发送
 *    （history 传 messages.slice(0, -1)）。
 * 2. tool 结果 → functionResponse part（name/response.output 包装），role 恒为 'user'。
 * 3. 图片走 inlineData（base64 + mimeType）；远程 URL 不受支持，投影为引用文本。
 * 4. thinking 级别映射 thinkingConfig.thinkingLevel。
 *
 * 职责边界：内容归一化（图片投影/reasoning 策略）在 L1 管线完成；本文件只做
 * wire 映射 + fail-loud 断言（见 docs/message-pipeline-normalization-plan.md）。
 */
import { Injectable, Logger } from "@nestjs/common";
import {
  GoogleGenerativeAI,
  HarmCategory,
  HarmBlockThreshold,
  SchemaType,
  GenerateContentResult,
} from "@google/generative-ai";
import { IProtocolAdapter } from "./base.adapter";
import {
  LLMCompletionParams,
  StreamChunk,
} from "../types/llm.types";
import type { Message, ContentBlock } from "../../../common/types/conversation.types";
import { attachmentToPart, fileBlockToText } from "../utils/attachment.util";
import {
  assertNativeToolResultMedia,
  assertNoUnsupportedMediaContent,
} from "../utils/content.util";
import { mediaKindOfAttachment } from "../utils/model-capabilities.util";
import { ToolDefinition } from "../../tools/interfaces/tool-provider.interface";
import { StreamBlockTracker } from "../utils/block-lifecycle.util";
import { extractReasoningTokens } from "../utils/usage.util";
import { ProviderConfig, ConnectionTestResult, RemoteModel } from "../types/provider.types";
import { buildOutboundHeaders, buildSessionHeaders } from "../../../common/http/outbound-user-agent";
import { applyJsonMergePatch } from "../thinking/json-merge-patch";
import { ModelCapabilityService } from "../model-capability.service";
import { resolveEffectiveThinkingCompat } from "./openai.adapter";
import {
  composeGeminiThinkingConfig,
  resolveGeminiThinkingParam,
} from "../thinking/gemini-thinking";

import {
  UpstreamRateLimitError,
  UpstreamNetworkError,
  UpstreamRequestError,
  UpstreamStreamTruncatedError,
  UpstreamTimeoutError,
} from "../utils/upstream-errors";
import { getRetryAfterFromError } from "../utils/retry.util";
import { normalizeTransportError } from "../utils/retry-on-error.util";

// @Injectable() 不可省：emitDecoratorMetadata 只在类上有装饰器时才产出
// design:paramtypes。当前无构造参数故暂无实害，但缺装饰器会让"将来加依赖"
// 变成静默失败（Nest 零参构造），故一并补上。
@Injectable()
export class GeminiAdapter implements IProtocolAdapter {
  readonly protocol = "gemini";
  readonly displayName = "Gemini";
  readonly capabilities = {
    streaming: true,
    tools: true,
    vision: true,
    reasoning: true,
    nativeToolResultMedia: [] as const,
  };
  private readonly logger = new Logger(GeminiAdapter.name);

  constructor(private readonly capability: ModelCapabilityService) {}

  /**
   * 测试 Gemini API 连接
   */
  async testConnection(config: ProviderConfig): Promise<ConnectionTestResult> {
    try {
      const apiKey = config.apiKey || process.env.GEMINI_API_KEY;
      if (!apiKey) {
        return {
          success: false,
          message: "API Key 未配置",
        };
      }

      const genAI = new GoogleGenerativeAI(apiKey);
      // 使用一个轻量级模型进行测试；SDK 仅支持在 RequestOptions 里传自定义头
      const model = genAI.getGenerativeModel(
        { model: "gemini-2.5-flash" },
        { customHeaders: buildOutboundHeaders(config.headers) },
      );
      await model.generateContent("test");
      
      return {
        success: true,
        message: "连接成功",
      };
    } catch (error: any) {
      return {
        success: false,
        message: error.message?.includes("401") || error.message?.includes("API key not valid")
          ? "API Key 无效"
          : `连接失败: ${error.message}`,
        details: error,
      };
    }
  }

  /**
   * TODO: 实现 Gemini 模型列表同步
   * 使用 GET https://generativelanguage.googleapis.com/v1/models
   */
  async syncRemoteModels(config: ProviderConfig): Promise<RemoteModel[]> {
    // Gemini 官方 API 目前不提供公开的模型列表接口
    this.logger.warn("Gemini model list sync not yet implemented");
    return [];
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

    const providerConfig = params.providerConfig || {};
    const apiKey = providerConfig.apiKey || process.env.GEMINI_API_KEY;

    if (!apiKey) {
      throw new Error("Gemini API Key is missing");
    }

    // 中止检查：请求前（legacy Gemini SDK 无原生 signal 支持，显式检查补偿）
    this.throwIfAborted(params.abortSignal);

    const genAI = new GoogleGenerativeAI(apiKey);

    // 转换工具格式
    const tools = params.tools?.length
      ? [{ functionDeclarations: this.convertTools(params.tools) }]
      : undefined;

    // 模型配置对象 = Gemini 的"请求体"等价物（generationConfig 含 thinkingConfig）
    const modelConfig: Record<string, any> = {
      model: params.model,
      generationConfig: this.buildGenerationConfig(params),
      safetySettings: this.getSafetySettings(),
      tools,
      // system 为请求 envelope 独立字段 → Gemini systemInstruction 槽
      ...(params.system ? { systemInstruction: params.system } : {}),
    };
    // 条目 thinkingEffortsPatch：装配完成后整体打 patch（RFC 7386，patch 优先）
    const patchedModelConfig = params.thinkingPatch
      ? applyJsonMergePatch(modelConfig, params.thinkingPatch)
      : modelConfig;
    const sessionHeaders = buildSessionHeaders(params.usageContext?.sessionId);
    const model = genAI.getGenerativeModel(
      patchedModelConfig as any,
      { customHeaders: buildOutboundHeaders(providerConfig.headers, sessionHeaders) },
    );

    // 历史与当前输入统一走 formatMessages：最后一条消息可能是 tool 结果，
    // 必须转换成 functionResponse 而不是原样透传给 SDK。
    const contents = await this.formatMessages(
      params.messages,
      params.modelCapabilities,
    );
    const chat = model.startChat({ history: contents.slice(0, -1) });

    try {
      // 最后一条消息的 parts 作为当前输入（无消息时发空串）
      const lastContent = contents[contents.length - 1];
      const contentToSend: any = Array.isArray(lastContent?.parts)
        ? lastContent.parts
        : (lastContent?.parts ?? "");

      // 单次尝试，重试由 AgentEngine 统一处理
      const result = await chat.sendMessageStream(contentToSend);

      // 等待期间可能已中止：开流后再查一次
      this.throwIfAborted(params.abortSignal);

      yield* this.handleGeminiStream(result as any, params.abortSignal);
    } catch (err: any) {
      // 用户中止：直接抛出，不打上游错误日志
      if (params.abortSignal?.aborted) {
        throw err;
      }
      const status = err?.status;
      const msg = `Gemini API Error: ${status} - ${err?.message}`;
      // 429 → UpstreamRateLimitError（可重试）
      if (status === 429) {
        throw new UpstreamRateLimitError(msg, err, getRetryAfterFromError(err));
      }
      // 5xx → UpstreamNetworkError（可重试）
      if (status >= 500 && status < 600) {
        throw new UpstreamNetworkError(msg, err, status);
      }
      // 4xx → UpstreamRequestError（不可重试）
      if (status >= 400 && status < 500) {
        throw new UpstreamRequestError(msg, err, status);
      }

      // 无 status 的连接类错误：legacy SDK 没有 typed connection error，
      // 按错误码/消息归一化，否则 classifyError 会判成不可重试。
      const causeCode = err?.code ?? err?.cause?.code;
      const errText = `${err?.message ?? ""} ${err?.cause?.message ?? ""}`;
      if (causeCode === "UND_ERR_CONNECT_TIMEOUT" || /timed?\s*out|timeout/i.test(errText)) {
        throw new UpstreamTimeoutError(msg, err);
      }
      if (
        causeCode === "ECONNRESET" ||
        causeCode === "ECONNREFUSED" ||
        causeCode === "ETIMEDOUT" ||
        causeCode === "ENOTFOUND" ||
        causeCode === "EAI_AGAIN" ||
        causeCode === "EPIPE" ||
        /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|fetch failed/i.test(errText)
      ) {
        throw new UpstreamNetworkError(msg, err);
      }

      this.logger.error("Gemini API error:", err);
      // 码表兜底漏网的传输层错误（如 UND_ERR_SOCKET）统一归一化
      throw normalizeTransportError(err);
    }
  }

  /**
   * Gemini wire 流 → 规范 StreamChunk 词表
   *
   * Gemini 无原生块边界事件，由 StreamBlockTracker 合成生命周期；
   * 工具调用通常在流结束时一次性给出（完整 args，作为单个 delta 发出）。
   */
  /** 用户中止检查：legacy Gemini SDK 无原生 signal 支持，调用前与流式块间显式检查 */
  private throwIfAborted(abortSignal?: AbortSignal): void {
    if (abortSignal?.aborted) {
      throw new DOMException("Request aborted", "AbortError");
    }
  }

  private async *handleGeminiStream(result: any, abortSignal?: AbortSignal): AsyncGenerator<StreamChunk> {
    const tracker = new StreamBlockTracker();
    let finishReason: string | undefined;

    for await (const chunk of result.stream) {
      // 中止检查：SDK 无原生 signal，逐块检查近实时生效（for-await 退出时自动终结底层流）
      this.throwIfAborted(abortSignal);

      // finishReason 通常只在最后一个候选块上出现
      const candidateFinish = chunk.candidates?.[0]?.finishReason;
      if (
        candidateFinish &&
        candidateFinish !== "FINISH_REASON_UNSPECIFIED"
      ) {
        finishReason = candidateFinish;
      }

      // 逐 part 处理：thought part 进 reasoning，普通文本进 text，
      // functionCall 带 thoughtSignature。
      // 不能用 chunk.text()/chunk.functionCalls()：前者会把 thought 混进正文，
      // 后者只抽 name/args 并丢掉 part 上的签名。
      const parts = chunk.candidates?.[0]?.content?.parts ?? [];
      let toolIndex = 0;
      for (const part of parts) {
        if (typeof part?.text === "string" && part.text) {
          if ((part as any).thought === true) {
            for (const c of tracker.reasoningDelta(part.text)) yield c;
          } else {
            for (const c of tracker.textDelta(part.text)) yield c;
          }
        }
        const functionCall = (part as any).functionCall;
        if (functionCall) {
          for (const c of tracker.toolCallDelta(toolIndex, {
            toolCallId: functionCall.name, // Gemini 默认不提供唯一 ID，用名称代替
            name: functionCall.name,
            argumentsDelta: JSON.stringify(functionCall.args ?? {}),
            thoughtSignature: (part as any).thoughtSignature,
          })) {
            yield c;
          }
          toolIndex++;
        }
      }
    }

    // 部分 SDK 只在聚合后的 result.response 上给 finishReason；流结束时补读一次，
    // 避免把正常结束误判为截断。
    if (!finishReason) {
      try {
        const finalResponse = await result.response;
        const finalReason = finalResponse?.candidates?.[0]?.finishReason;
        if (
          finalReason &&
          finalReason !== "FINISH_REASON_UNSPECIFIED"
        ) {
          finishReason = finalReason;
        }
      } catch {
        // 聚合结果不可用时按截断处理
      }
    }

    // 没有 finishReason = 流在协议终止前结束。先闭合残留块（工具参数 false），
    // 再抛截断；绝不能合成 stop 让半截工具进入执行层。
    if (!finishReason) {
      for (const c of tracker.closeAll()) yield c;
      throw new UpstreamStreamTruncatedError(
        "Gemini stream ended without finishReason",
        { lastEventType: "stream_end" },
      );
    }

    // 正常收尾：先 finalize 工具参数，再闭块 → usage → finish
    tracker.finalizeAllToolCalls();
    for (const c of tracker.closeAll()) yield c;
    // Gemini 流结束后，尝试获取 usage_metadata（缓存统计 + token 统计）
    const usageMetadata =
      (result as any)?.response?.usageMetadata || (result as any)?.usageMetadata;
    if (usageMetadata) {
      const promptTokens = usageMetadata.promptTokenCount ?? 0;
      const completionTokens = usageMetadata.candidatesTokenCount ?? 0;
      const reasoningTokens = extractReasoningTokens(usageMetadata);
      yield {
        type: "usage",
        usage: {
          promptTokens,
          completionTokens,
          // 归一总输入+输出：Gemini totalTokenCount 可能不含 thoughtsTokenCount，
          // 锚点比较需纳入 provider 对原始思考的计费口径
          totalTokens: Math.max(
            usageMetadata.totalTokenCount ?? 0,
            promptTokens + completionTokens + (reasoningTokens ?? 0),
          ),
          reasoningTokens,
          cachedTokens: usageMetadata.cachedContentTokenCount
            ? { read: usageMetadata.cachedContentTokenCount }
            : undefined,
        },
      };
    }
    const normalizedFinish = finishReason.toUpperCase();
    yield {
      type: "finish",
      finishReason:
        normalizedFinish === "MAX_TOKENS"
          ? "length"
          : normalizedFinish === "STOP"
            ? "stop"
            : finishReason.toLowerCase(),
    };
  }

  private buildGenerationConfig(params: LLMCompletionParams) {
    const config: any = {
      temperature: params.temperature,
      topP: params.topP,
      maxOutputTokens: params.maxTokens,
    };

    // 动态注入供应商私有参数（已废弃，改为由供应商内部管理）
    // const providerId = params.providerConfig?.provider;
    // if (providerId && providerId !== "custom") {
    //   TODO: 从供应商实例获取私有配置
    // }

    // Gemini 思考功能配置：
    // - 2.5/1.5 → thinkingBudget（token 预算）
    // - 3+/4 → thinkingLevel（离散档位；wire 大小写由 thinkingEffortsMap 决定）
    // 拼法表达式接管时（thinkingPatchReplacesFormat）跳过内置写入，完全由表达式输出决定
    if (!params.thinkingPatchReplacesFormat) {
      const compat = resolveEffectiveThinkingCompat(params.providerConfig);
      const param = resolveGeminiThinkingParam(
        params.model,
        compat.geminiThinkingParam,
      );
      const mappedValue = this.capability.resolveThinkingWireValue(
        params.providerConfig?.id,
        params.model,
        params.thinkingEffort,
      );
      const fields = composeGeminiThinkingConfig({
        effort: params.thinkingEffort,
        mappedValue,
        param,
        maxTokens: params.maxTokens,
      });
      if (fields.thinkingConfig) {
        config.thinkingConfig = fields.thinkingConfig;
      }
    }

    return config;
  }

  private async formatMessages(
    messages: Message[],
    modelCapabilities?: LLMCompletionParams["modelCapabilities"],
  ): Promise<any[]> {
    const result: any[] = [];
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];

      // 连续 tool 结果合并为一条 user content 的多个 functionResponse parts
      // （Gemini 要求同一 functionCall turn 的结果在同一 Content 中）。
      if (msg.source.kind === "tool") {
        const parts: any[] = [];
        while (i < messages.length && messages[i].source.kind === "tool") {
          const toolMsg = messages[i];
          const tr = toolMsg.content.find(
            (b): b is Extract<ContentBlock, { type: "tool-result" }> =>
              b.type === "tool-result",
          );
          parts.push({
            functionResponse: {
              name: tr?.name ?? "",
              response: { output: tr?.content ?? "" },
            },
          });
          i++;
        }
        i--; // 外层 for 会自增，退回最后一条 tool 消息
        result.push({ role: "user", parts });
        continue;
      }

      // 普通消息：按 ContentBlock 块拆分 parts
      const parts: any[] = [];
      for (const block of msg.content) {
        if (block.type === "text") {
          if (block.text) parts.push({ text: block.text });
        } else if (block.type === "image") {
          // 统一助手解析字节（本地文件带 LRU 缓存），此处只做协议映射；
          // 传整个附件对象：attachmentToPart 按 refType 分派物理路径。
          const part = await attachmentToPart(
            block.attachment,
            block.attachment.mediaType,
          );
          if (part?.kind === "base64") {
            parts.push({
              inlineData: {
                data: part.base64,
                mimeType: part.mimeType,
              },
            });
          } else if (part?.kind === "url") {
            // Gemini inlineData 不支持远程 URL，退回引用文本提示
            parts.push({ text: `[远程图片: ${part.url}]` });
          }
        } else if (block.type === "file") {
          const attachment = block.attachment;
          const kind = mediaKindOfAttachment(attachment);
          const supported =
            (kind === "pdf" && modelCapabilities?.supportsPdfInput) ||
            (kind === "video" && modelCapabilities?.supportsVideoInput) ||
            (kind === "audio" && modelCapabilities?.supportsAudioInput);
          if (supported) {
            const part = await attachmentToPart(attachment, attachment.mediaType);
            if (part?.kind === "base64") {
              parts.push({
                inlineData: {
                  data: part.base64,
                  mimeType: part.mimeType,
                },
              });
              continue;
            }
            // Gemini inlineData 不支持远程 URL（fileData 需要 Google 托管 URI），退回文本
          }
          parts.push({ text: fileBlockToText(attachment) });
        } else if (block.type === "tool-call") {
          const part: any = {
            functionCall: {
              name: block.name,
              args: block.arguments ? JSON.parse(block.arguments) : {},
            },
          };
          // Gemini 3+/4 的签名与 functionCall part 绑定，必须原样回传
          if (block.thoughtSignature) {
            part.thoughtSignature = block.thoughtSignature;
          }
          parts.push(part);
        }
      }

      // 空 assistant（无可见内容、无 functionCall）不发送；有 tool-call 时 parts
      // 包含 functionCall，自然保留。
      if (msg.role === "assistant" && parts.length === 0) {
        continue;
      }

      result.push({
        role: msg.role === "assistant" ? "model" : "user",
        parts,
      });
    }
    return result;
  }

  private convertTools(tools: ToolDefinition[]): any[] {
    return tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: {
        type: SchemaType.OBJECT as any, // Gemini SDK 类型定义较为严格，此处做兼容处理
        properties: tool.parameters?.properties || {},
        required: tool.parameters?.required || [],
      },
    }));
  }

  private getSafetySettings() {
    return [
      {
        category: HarmCategory.HARM_CATEGORY_HARASSMENT,
        threshold: HarmBlockThreshold.BLOCK_NONE,
      },
      {
        category: HarmCategory.HARM_CATEGORY_HATE_SPEECH,
        threshold: HarmBlockThreshold.BLOCK_NONE,
      },
      {
        category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT,
        threshold: HarmBlockThreshold.BLOCK_NONE,
      },
      {
        category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT,
        threshold: HarmBlockThreshold.BLOCK_NONE,
      },
    ];
  }
}
