/**
 * Anthropic Messages 协议适配器。
 *
 * Provider quirks（本协议私有的兼容细节，新增兼容时在此登记）：
 * 1. thinking 块回传必须携带 signature（metadata.signature），无签名不回传；
 *    redacted_thinking（metadata.redactedData）原样回传。二者均以 L1 管线
 *    reasoning 策略保留该消息思考为前提——被剥离的消息其 metadata 中的
 *    signature/redactedData 已由管线清理（message-transform.pipeline.ts stripReasoning），
 *    本文件不做二次判断（reasoning 块是否存在即管线决策的结果）。
 * 2. 连续多条 tool 结果消息必须合并为单条 user 消息内的多个 tool_result block；
 *    assistant 的 tool_use 缺失对应 tool_result 时需注入空结果（patchMissingToolResults），
 *    否则 API 报 400。
 * 3. system prompt 使用顶层 system 字段（非消息数组）。
 * 4. 图片：base64 走 source.type=base64；远程 URL 走 source.type=url。
 *
 * 职责边界：内容归一化（图片投影/reasoning 策略）在 L1 管线完成；本文件只做
 * wire 映射 + fail-loud 断言（见 docs/message-pipeline-normalization-plan.md）。
 */
import { Injectable, Logger } from "@nestjs/common";
import Anthropic, {
  APIConnectionError,
  APIConnectionTimeoutError,
} from "@anthropic-ai/sdk";
import { IProtocolAdapter } from "./base.adapter";
import {
  LLMCompletionParams,
  StreamChunk,
  StreamUsage,
} from "../types/llm.types";
import type { Message, ContentBlock } from "../../../common/types/conversation.types";
import { attachmentToPart, fileBlockToText } from "../utils/attachment.util";
import {
  assertNativeToolResultMedia,
  assertNoUnsupportedMediaContent,
} from "../utils/content.util";
import { mediaKindOfAttachment } from "../utils/model-capabilities.util";
import { ToolDefinition } from "../../tools/interfaces/tool-provider.interface";
import { ProviderConfig, ConnectionTestResult, RemoteModel } from "../types/provider.types";
import { insecureFetch } from "../utils/tls.util";
import { extractReasoningTokens } from "../utils/usage.util";
import {
  parseRequestCompressionSetting,
  withRequestBodyCompression,
} from "../utils/compression.util";
import { buildOutboundHeaders, buildSessionHeaders } from "../../../common/http/outbound-user-agent";
import { applyJsonMergePatch } from "../thinking/json-merge-patch";
import { ModelCapabilityService } from "../model-capability.service";
import { resolveEffectiveThinkingCompat } from "./openai.adapter";
import {
  composeAnthropicThinkingFields,
  shouldSendAnthropicTemperature,
} from "../thinking/anthropic-thinking";
import {
  computeAnthropicPrefixDigests,
  hasSignedAnthropicThinking,
  shouldEnforceAnthropicPrefixBinding,
} from "../thinking/anthropic-prefix";
import type { AnthropicThinkingMode } from "../thinking/thinking-vocabulary";

import {
  UpstreamRateLimitError,
  UpstreamNetworkError,
  UpstreamRequestError,
  UpstreamStreamTruncatedError,
  UpstreamTimeoutError,
} from "../utils/upstream-errors";
import { getRetryAfterFromError } from "../utils/retry.util";
import {
  isInvalidThinkingSignatureError,
  normalizeTransportError,
} from "../utils/retry-on-error.util";

/**
 * Anthropic 协议适配器
 *
 * 使用 @anthropic-ai/sdk 与 Anthropic Messages API 通信。
 * 当前为基础版本，支持纯文本对话、工具调用（流式 + 非流式）。
 * TODO: Thinking Extended Thinking、多模态图片输入、错误详情提取
 */
// @Injectable() 不可省：emitDecoratorMetadata 只在类上有装饰器时才产出
// design:paramtypes。当前无构造参数故暂无实害，但缺装饰器会让"将来加依赖"
// 变成静默失败（Nest 零参构造），故一并补上。
@Injectable()
export class AnthropicAdapter implements IProtocolAdapter {
  readonly protocol = "anthropic";
  readonly displayName = "Anthropic";
  readonly capabilities = {
    streaming: true,
    tools: true,
    vision: true,
    reasoning: true,
    promptCaching: true,
    nativeToolResultMedia: ["image", "pdf"] as const,
  };
  private readonly logger = new Logger(AnthropicAdapter.name);

  constructor(private readonly capability: ModelCapabilityService) {}

  async testConnection(config: ProviderConfig): Promise<ConnectionTestResult> {
    try {
      const apiKey = config.apiKey || process.env.ANTHROPIC_API_KEY;
      if (!apiKey) {
        return { success: false, message: "API Key 未配置" };
      }

      const client = new Anthropic({
        apiKey,
        baseURL: config.apiUrl || undefined,
        defaultHeaders: buildOutboundHeaders(config.headers),
      });

      await client.messages.create({
        model: "claude-sonnet-4-20250514",
        max_tokens: 10,
        messages: [{ role: "user", content: "test" }],
      });

      return { success: true, message: "连接成功" };
    } catch (error: any) {
      const status = error.status || error.statusCode;
      if (status === 401 || status === 403) {
        return { success: false, message: "API Key 无效" };
      }
      return {
        success: false,
        message: `连接失败: ${error.message}`,
        details: error,
      };
    }
  }

  /**
   * 从 Anthropic 兼容 API 同步模型列表（若有）
   * GET https://api.anthropic.com/v1/models
   * 部分第三方服务可能不支持，此时返回空列表
   */
  async syncRemoteModels(config: ProviderConfig): Promise<RemoteModel[]> {
    try {
      const apiKey = config.apiKey || process.env.ANTHROPIC_API_KEY;
      if (!apiKey) return [];

      const baseUrl = (config.apiUrl || 'https://api.anthropic.com').replace(/\/+$/, '');
      const url = `${baseUrl}/v1/models`;

      const response = await insecureFetch(url, {
        // 自定义头优先：含 UA 时覆盖 GuaDa 默认 UA
        headers: buildOutboundHeaders(config.headers, {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'Content-Type': 'application/json',
        }),
      });

      if (!response.ok) {
        this.logger.warn(`Anthropic /v1/models returned ${response.status}, API may not support model listing`);
        return [];
      }

      const body = await response.json() as { data: Array<{ id: string; type: string; created_at?: string }> };
      return (body.data || []).map((m) => ({
        id: m.id,
        created: m.created_at ? new Date(m.created_at).getTime() : undefined,
      }));
    } catch (error: any) {
      this.logger.warn(`Failed to sync remote models (API may not support /v1/models): ${error.message}`);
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

    const providerConfig = params.providerConfig || {};
    const apiKey = providerConfig.apiKey || process.env.ANTHROPIC_API_KEY;

    if (!apiKey) {
      throw new Error("Anthropic API Key is missing");
    }

    const client = this.createClient(providerConfig);
    const includesPdf =
      params.modelCapabilities?.supportsPdfInput === true &&
      params.messages.some((m) =>
        m.content.some(
          (b) =>
            (b.type === "file" &&
              mediaKindOfAttachment(b.attachment) === "pdf") ||
            (b.type === "tool-result" &&
              (b.files ?? []).some(
                (file) => mediaKindOfAttachment(file) === "pdf",
              )),
        ),
      );
    const requestHeaders: Record<string, string> = {
      ...(includesPdf ? { "anthropic-beta": "pdfs-2024-09-25" } : {}),
      ...buildSessionHeaders(params.usageContext?.sessionId),
    };
    const hasRequestHeaders = Object.keys(requestHeaders).length > 0;

    const providerId = providerConfig.id;
    const compat = resolveEffectiveThinkingCompat(providerConfig);
    const effort = params.thinkingEffort;
    const thinkingMode: AnthropicThinkingMode =
      compat.anthropicThinkingMode ?? "adaptive";
    const maxTokens = params.maxTokens || 8192;

    // Anthropic thinking signature 绑定生成时的请求前缀：每次请求计算链式摘要，
    // 逐条 assistant 比较 metadata 中记录的摘要；失配/缺失即降级签名。
    // 只对官方形态启用（模型名含 claude / 官方域名）：第三方兼容端点实测不校验签名，
    // 主动校验会把仍然可用的思考提前丢掉；它们由签名被拒后的 400 修复兜底。
    const enforcePrefixBinding = shouldEnforceAnthropicPrefixBinding({
      model: params.model,
      apiUrl: providerConfig.apiUrl,
      compat,
    });
    const prefix = enforcePrefixBinding
      ? computeAnthropicPrefixDigests({
          providerId,
          model: params.model,
          system: params.system,
          tools: params.tools,
          messages: params.messages,
        })
      : undefined;

    /**
     * 构建一次请求体。
     *
     * replaySignatures=false 用于签名被上游拒绝后的修复重试：丢弃历史
     * thinking/redacted_thinking（不再发送签名，也不降级为可见文本）。
     */
    const buildRequest = async (replaySignatures: boolean) => {
      // system 为请求 envelope 独立字段（Anthropic 顶层 system 槽）
      const anthropicMessages = await this.formatMessages(params.messages, {
        prefixDigests: prefix?.digests,
        replaySignatures,
        allowEmptySignature: compat.allowEmptySignature === true,
        modelCapabilities: params.modelCapabilities,
      });

      const requestParams: Anthropic.MessageCreateParams = {
        model: params.model,
        max_tokens: maxTokens,
        messages: anthropicMessages,
        ...(params.system
          ? {
              system: [
                {
                  type: "text" as const,
                  text: params.system,
                  cache_control: { type: "ephemeral" as const },
                },
              ],
            }
          : {}),
        // 思考开启时不修改 temperature（Anthropic 语义）；compat 可整体禁用
        ...(params.temperature !== undefined &&
        shouldSendAnthropicTemperature({ effort, compatible: compat })
          ? { temperature: params.temperature }
          : {}),
        ...(params.topP !== undefined ? { top_p: params.topP } : {}),
        // 转换工具定义：Anthropic 格式为 {name, description, input_schema}
        ...(params.tools?.length
          ? { tools: this.convertTools(params.tools) }
          : {}),
      };

      // 处理思考功能：按模型形态写 thinking / output_config
      // - adaptive：Claude 5+/MiniMax M3
      // - enabled-effort：GLM-5.3 / Qwen3.8 等
      // - enabled-budget：老 Claude / Haiku 4.5
      // - effort-only：Kimi K3 / StepFun（不写 thinking）
      // 拼法表达式接管时（thinkingPatchReplacesFormat）跳过内置写入，完全由表达式输出决定
      if (!params.thinkingPatchReplacesFormat) {
        const mappedValue = this.capability.resolveThinkingWireValue(
          providerId,
          params.model,
          effort,
        );
        const fields = composeAnthropicThinkingFields({
          effort,
          mappedValue,
          mode: thinkingMode,
          maxTokens,
        });
        if (fields.thinking) {
          requestParams.thinking = fields.thinking as any;
        }
        if (fields.output_config) {
          requestParams.output_config = fields.output_config as any;
        }
      }

      // 条目 thinkingEffortsPatch：拼装完成后整体打 patch（RFC 7386，patch 优先）
      return params.thinkingPatch
        ? (applyJsonMergePatch(
            requestParams as any,
            params.thinkingPatch,
          ) as Anthropic.MessageCreateParams)
        : requestParams;
    };

    let finalRequestParams = await buildRequest(true);
    let repaired = false;
    let emitted = false;

    /** finish 统一补前缀摘要（仅主动校验的端点）；发生修复重试时补持久化复位标记。 */
    const decorate = (chunk: StreamChunk): StreamChunk => {
      if (chunk.type !== "finish") return chunk;
      return {
        ...chunk,
        ...(prefix ? { anthropicPrefixDigest: prefix.finalDigest } : {}),
        ...(repaired
          ? {
              reasoningReplayReset: {
                protocol: this.protocol,
                reason: "invalid_signature",
                ...(params.providerConfig?.id
                  ? { providerId: params.providerConfig.id }
                  : {}),
                ...(params.model ? { modelName: params.model } : {}),
              },
            }
          : {}),
      };
    };

    while (true) {
      try {
        if (params.stream) {
          const stream = await client.messages.create(
            {
              ...finalRequestParams,
              stream: true,
            },
            { signal: params.abortSignal, ...(hasRequestHeaders ? { headers: requestHeaders } : {}) },
          );

          for await (const chunk of this.handleStreamResponse(stream as any)) {
            emitted = true;
            yield decorate(chunk);
          }
        } else {
          const message = (await client.messages.create(
            {
              ...finalRequestParams,
              stream: false,
            },
            { signal: params.abortSignal, ...(hasRequestHeaders ? { headers: requestHeaders } : {}) },
          )) as Anthropic.Messages.Message;

          for await (const chunk of this.handleNonStreamResponse(message)) {
            emitted = true;
            yield decorate(chunk);
          }
        }
        return;
      } catch (error) {
        // 只修复“历史确有签名 thinking、尚未产出任何 chunk”的签名拒绝，且只修一次
        if (
          !repaired &&
          !emitted &&
          hasSignedAnthropicThinking(params.messages) &&
          isInvalidThinkingSignatureError(error)
        ) {
          repaired = true;
          this.logger.warn(
            `Anthropic thinking signature rejected by upstream; retrying once without signatures: ${(error as any)?.message ?? error}`,
          );
          finalRequestParams = await buildRequest(false);
          continue;
        }
        this.handleError(error, !!params.stream);
      }
    }
  }

  /**
   * 创建 Anthropic SDK 客户端（抽方法便于测试注入/覆写）。
   */
  protected createClient(providerConfig: any) {
    const compression = parseRequestCompressionSetting(providerConfig.requestCompression);
    return new Anthropic({
      apiKey: providerConfig.apiKey || process.env.ANTHROPIC_API_KEY,
      baseURL: providerConfig.apiUrl || undefined,
      // 默认带 GuaDa 标识 UA；自定义头优先（SDK 在自身 UA 之后展开 defaultHeaders）
      defaultHeaders: buildOutboundHeaders(providerConfig.headers),
      // 请求体压缩（通用传输能力，按供应商配置启用：实例 > 类型卡）
      fetch: compression
        ? withRequestBodyCompression(insecureFetch, compression)
        : insecureFetch,
      maxRetries: 0, // 禁用 SDK 内置重试，由 AgentEngine 统一处理重试
    });
  }

  /**
   * 处理流式响应：Anthropic 原生 content_block 流 → 规范 StreamChunk 词表
   *
   * Anthropic 协议自带块生命周期（content_block_start/delta/stop），映射近乎 1:1：
   * - text_delta / thinking_delta → text_delta / reasoning_delta
   * - input_json_delta → tool_call_delta（partial_json 分片原样透传）
   * - content_block_stop → block_end（携带本 adapter 组装的权威块）
   * - signature_delta / redacted_thinking 拦截缓存，随 finish 注入（多轮思考连续性回传）
   * - message_delta → usage + finish（usage 固定先于 finish）
   */
  private async *handleStreamResponse(
    stream: AsyncIterable<Anthropic.MessageStreamEvent>,
  ): AsyncGenerator<StreamChunk> {
    // 块 index → 中间态（Anthropic 的 index 是全局消息块索引，直接复用为输出 index）
    const blocks = new Map<
      number,
      { kind: "text" | "reasoning" | "tool-call"; text: string }
    >();
    const toolMeta = new Map<number, { id: string; name: string }>();
    const closedBlocks = new Set<number>();
    let sawFinish = false;
    let pendingSignature = "";
    let pendingRedactedData = "";
    // message_start 返回的 input_tokens（总输入 token 数），合并到 message_delta
    let inputTokensFromStart = 0;

    // 首个增量前合成 block_start
    const ensure = (
      index: number,
      kind: "text" | "reasoning" | "tool-call",
    ): StreamChunk[] => {
      if (!blocks.has(index)) {
        blocks.set(index, { kind, text: "" });
        return [{ type: "block_start", index, blockType: kind }];
      }
      return [];
    };

    for await (const event of stream) {
      switch (event.type) {
        case "message_start":
          inputTokensFromStart = (event as any).message?.usage?.input_tokens || 0;
          continue;

        case "content_block_start": {
          const block = event.content_block;
          if ((block as any).type === "redacted_thinking") {
            // 加密思考内容不进块流，缓存后随 finish 注入
            pendingRedactedData = (block as any).data || "";
            continue;
          }
          if (block.type === "thinking") {
            for (const c of ensure(event.index, "reasoning")) yield c;
            if (block.thinking) {
              blocks.get(event.index)!.text += block.thinking;
              yield { type: "reasoning_delta", index: event.index, text: block.thinking };
            }
            continue;
          }
          if (block.type === "text") {
            for (const c of ensure(event.index, "text")) yield c;
            if (block.text) {
              blocks.get(event.index)!.text += block.text;
              yield { type: "text_delta", index: event.index, text: block.text };
            }
            continue;
          }
          if (block.type === "tool_use") {
            toolMeta.set(event.index, { id: block.id, name: block.name });
            for (const c of ensure(event.index, "tool-call")) yield c;
            // tool_use 起始可能携带完整初始参数（parsed input）
            const initialArgs = block.input ? JSON.stringify(block.input) : "";
            if (initialArgs && initialArgs !== "{}") {
              blocks.get(event.index)!.text += initialArgs;
              yield {
                type: "tool_call_delta",
                index: event.index,
                toolCallId: block.id,
                name: block.name,
                argumentsDelta: initialArgs,
              };
            } else {
              yield {
                type: "tool_call_delta",
                index: event.index,
                toolCallId: block.id,
                name: block.name,
                argumentsDelta: "",
              };
            }
            continue;
          }
          continue;
        }

        case "content_block_delta": {
          const delta = event.delta;
          if (delta.type === "text_delta") {
            for (const c of ensure(event.index, "text")) yield c;
            blocks.get(event.index)!.text += delta.text || "";
            yield { type: "text_delta", index: event.index, text: delta.text || "" };
          } else if (delta.type === "thinking_delta") {
            for (const c of ensure(event.index, "reasoning")) yield c;
            blocks.get(event.index)!.text += delta.thinking || "";
            yield { type: "reasoning_delta", index: event.index, text: delta.thinking || "" };
          } else if (delta.type === "input_json_delta") {
            const partial = (delta as any).partial_json || "";
            for (const c of ensure(event.index, "tool-call")) yield c;
            blocks.get(event.index)!.text += partial;
            yield { type: "tool_call_delta", index: event.index, argumentsDelta: partial };
          } else if (delta.type === "signature_delta") {
            const sig =
              (delta as any).signature || (delta as any).signature_delta || "";
            // 分片到达时拼接；完整签名覆盖时等价于赋值
            if (sig) pendingSignature += sig;
          }
          continue;
        }

        case "content_block_stop": {
          const info = blocks.get(event.index);
          if (!info) continue;
          closedBlocks.add(event.index);
          if (info.kind === "tool-call") {
            const meta = toolMeta.get(event.index);
            yield {
              type: "block_end",
              index: event.index,
              block: {
                type: "tool-call",
                toolCallId: meta?.id || "",
                name: meta?.name || "",
                arguments: info.text,
                argumentsComplete: true,
              },
            };
          } else if (info.text) {
            yield {
              type: "block_end",
              index: event.index,
              block:
                info.kind === "text"
                  ? { type: "text", text: info.text }
                  : { type: "reasoning", summary: info.text },
            };
          }
          continue;
        }

        case "message_delta": {
          const usage = (event as any).usage;
          // 合并 message_start 缓存的 input_tokens + message_delta 的 output_tokens
          // Anthropic API input_tokens 不包含缓存部分，需手动加回
          const promptTokens = (inputTokensFromStart || usage?.input_tokens || 0)
            + (usage?.cache_read_input_tokens || 0)
            + (usage?.cache_creation_input_tokens || 0);
          const completionTokens = usage?.output_tokens || 0;
          const cachedTokens: StreamUsage["cachedTokens"] =
            usage?.cache_creation_input_tokens || usage?.cache_read_input_tokens
              ? { read: usage.cache_read_input_tokens, written: usage.cache_creation_input_tokens }
              : undefined;
          const streamUsage: StreamUsage = {
            promptTokens,
            completionTokens,
            totalTokens: promptTokens + completionTokens,
            reasoningTokens: extractReasoningTokens(usage),
            cachedTokens,
          };
          // usage 固定先于 finish
          yield { type: "usage", usage: streamUsage };
          sawFinish = true;
          const rawStopReason = event.delta?.stop_reason || "stop";
          // Anthropic 的输出上限是 max_tokens；归一化为跨协议统一的 length，
          // 供 output-token continuation 识别。
          const finish: Extract<StreamChunk, { type: "finish" }> = {
            type: "finish",
            finishReason: rawStopReason === "max_tokens" ? "length" : rawStopReason,
          };
          if (pendingSignature) {
            finish.signature = pendingSignature;
            pendingSignature = "";
          }
          if (pendingRedactedData) {
            finish.redactedData = pendingRedactedData;
            pendingRedactedData = "";
          }
          yield finish;
          continue;
        }

        default:
          // content_block_stop 已处理 / message_stop 等忽略
          continue;
      }
    }

    // 没有 message_delta = 流在协议终止前结束。先闭合残留块（工具参数 false），
    // 再抛截断；Core Stream Recovery 会决定丢弃正文/结算完整工具。
    if (!sawFinish) {
      for (const [index, info] of blocks) {
        if (closedBlocks.has(index)) continue;
        closedBlocks.add(index);
        if (info.kind === "tool-call") {
          const meta = toolMeta.get(index);
          yield {
            type: "block_end",
            index,
            block: {
              type: "tool-call",
              toolCallId: meta?.id || "",
              name: meta?.name || "",
              arguments: info.text,
              argumentsComplete: false,
            },
          };
        } else if (info.text) {
          yield {
            type: "block_end",
            index,
            block:
              info.kind === "text"
                ? { type: "text", text: info.text }
                : { type: "reasoning", summary: info.text },
          };
        }
      }
      throw new UpstreamStreamTruncatedError(
        "Anthropic stream ended without message_delta",
        { lastEventType: "stream_end" },
      );
    }
  }

  /**
   * 非流式响应 → 同一词表的 chunk 数组（block_end* → usage → finish）
   */
  private *handleNonStreamResponse(
    message: Anthropic.Messages.Message,
  ): Generator<StreamChunk> {
    let index = 0;
    let signature: string | undefined;
    for (const block of message.content) {
      if (block.type === "thinking" && block.thinking) {
        if (!signature && (block as any).signature) {
          signature = (block as any).signature;
        }
        yield {
          type: "block_end",
          index: index++,
          block: { type: "reasoning", summary: block.thinking },
        };
      } else if (block.type === "text" && block.text) {
        yield {
          type: "block_end",
          index: index++,
          block: { type: "text", text: block.text },
        };
      } else if (block.type === "tool_use") {
        yield {
          type: "block_end",
          index: index++,
          block: {
            type: "tool-call",
            toolCallId: block.id,
            name: block.name,
            arguments: JSON.stringify(block.input ?? {}),
            argumentsComplete: true,
          },
        };
      }
    }

    const usage = (message as any).usage;
    if (usage) {
      const promptTokens = (usage.input_tokens || 0)
        + (usage.cache_read_input_tokens || 0)
        + (usage.cache_creation_input_tokens || 0);
      const completionTokens = usage.output_tokens || 0;
      yield {
        type: "usage",
        usage: {
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
          reasoningTokens: extractReasoningTokens(usage),
          cachedTokens:
            usage.cache_creation_input_tokens || usage.cache_read_input_tokens
              ? { read: usage.cache_read_input_tokens, written: usage.cache_creation_input_tokens }
              : undefined,
        },
      };
    }
    const stopReason = (message as any).stop_reason;
    yield {
      type: "finish",
      finishReason: stopReason === "max_tokens" ? "length" : stopReason || "stop",
      ...(signature ? { signature } : {}),
    };
  }

  /**
   * 将内部三层消息格式转换为 Anthropic 格式
   * TODO: 多模态内容支持（image base64 → source）
   */
  private async formatMessages(
    messages: Message[],
    opts?: {
      /** 每条消息之前的请求前缀摘要（缺省 = 不做前缀绑定，保持旧行为） */
      prefixDigests?: string[];
      /** false = 本次修复重试强制不发送任何签名 thinking */
      replaySignatures?: boolean;
      /** 同模型但缺签名时，是否发送空 signature 的 thinking（缺省 false = 省略） */
      allowEmptySignature?: boolean;
      /** 模型能力（PDF/video 原生块按能力门控） */
      modelCapabilities?: LLMCompletionParams["modelCapabilities"];
    },
  ): Promise<Anthropic.Messages.MessageParam[]> {
    const result: Anthropic.Messages.MessageParam[] = [];

    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];

      // 合并连续的 tool 结果消息（source.kind === 'tool'）→ 单条 user 消息，每个工具一个 tool_result block
      if (msg.source.kind === "tool") {
        const toolBlocks: Anthropic.Messages.ContentBlock[] = [];
        // 收集当前及后续所有连续的 tool 结果消息
        while (i < messages.length && messages[i].source.kind === "tool") {
          const toolMsg = messages[i];
          const tr = toolMsg.content.find(
            (b): b is Extract<ContentBlock, { type: "tool-result" }> =>
              b.type === "tool-result",
          );
          toolBlocks.push({
            type: "tool_result",
            tool_use_id: tr?.toolCallId ?? "",
            content: await this.buildToolResultContent(tr, opts?.modelCapabilities),
            is_error: tr?.isError ?? false,
          } as any);
          i++;
        }
        i--; // for 循环会再 ++，抵消
        result.push({ role: "user", content: toolBlocks } as any);
        continue;
      }

      // 处理 assistant 消息：text + thinking（有签名时）+ tool_use
      // thinking/redacted_thinking 能否回传由 L1 reasoning 管线决定：
      // 被剥离的消息此处理应已无 reasoning 块、metadata 中也无 signature/redactedData
      if (msg.role === "assistant") {
        const blocks: any[] = [];

        // reasoning：有签名回传 thinking；无签名（跨模型/流中断/前缀失配）
        // 默认省略（allowEmptySignature 例外），绝不降级为可见正文。
        // thinking/redacted_thinking 能否回传由 L1 reasoning 管线与前缀摘要共同决定：
        // 前缀失配（含存量消息无摘要）时签名已失效，必须丢弃并降级，否则上游 400。
        const rawSignature = msg.metadata?.signature;
        const rawRedactedData = msg.metadata?.redactedData;
        const storedDigest =
          typeof msg.metadata?.anthropicPrefixDigest === "string"
            ? msg.metadata.anthropicPrefixDigest
            : undefined;
        const expectedDigest = opts?.prefixDigests?.[i];
        const prefixBound = opts?.prefixDigests
          ? storedDigest !== undefined && storedDigest === expectedDigest
          : true;
        const replaySignatures =
          opts?.replaySignatures !== false && prefixBound;
        const signature =
          replaySignatures &&
          typeof rawSignature === "string" &&
          rawSignature.length > 0
            ? rawSignature
            : undefined;
        const redactedData =
          replaySignatures && typeof rawRedactedData === "string"
            ? rawRedactedData
            : undefined;
        const droppedSignedReasoning =
          !replaySignatures &&
          ((typeof rawSignature === "string" && rawSignature.length > 0) ||
            typeof rawRedactedData === "string");
        // L1 可能已经把 redactedData 摘掉，adapter 看不到“丢掉过签名”；
        // 空 reasoning 块同样需要占位，避免空 assistant 被上游拒绝。
        const hadReasoningBlock = msg.content.some(
          (b) => b.type === "reasoning",
        );
        const reasoningText = msg.content
          .filter(
            (b): b is Extract<ContentBlock, { type: "reasoning" }> =>
              b.type === "reasoning",
          )
          .map((b) => b.summary)
          .filter((s) => typeof s === "string" && s.length > 0)
          .join("\n");
        if (reasoningText && signature) {
          blocks.push({
            type: "thinking",
            thinking: reasoningText,
            signature,
          });
        } else if (
          reasoningText &&
          opts?.allowEmptySignature === true &&
          opts?.replaySignatures !== false
        ) {
          // 显式兼容空签名端点：保留为 thinking（空 signature），不转正文。
          // replaySignatures=false（签名被拒后的修复重试）时仍彻底跳过 thinking。
          blocks.push({
            type: "thinking",
            thinking: reasoningText,
            signature: "",
          });
        }
        // 无签名且未开启 allowEmptySignature：省略该思考块。
        // 绝不降级为可见 text——否则下一轮模型会把思考当成正文继续。
        // 如果有 redactedData，原样回传 redacted_thinking block
        if (redactedData) {
          blocks.push({
            type: "redacted_thinking",
            data: redactedData,
          });
        }

        // 文本块
        const textBlocks = msg.content.filter(
          (b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text",
        );
        for (const tb of textBlocks) {
          if (tb.text) blocks.push({ type: "text", text: tb.text });
        }

        // 工具调用块 → tool_use
        const toolCalls = msg.content.filter(
          (b): b is Extract<ContentBlock, { type: "tool-call" }> =>
            b.type === "tool-call",
        );
        for (const tc of toolCalls) {
          blocks.push({
            type: "tool_use",
            id: tc.toolCallId,
            name: tc.name,
            input: tc.arguments ? JSON.parse(tc.arguments) : {},
          });
        }

        // 只有在有实际内容块时才返回；空 assistant（无可见内容/无 reasoning）跳过，
        // 避免把 content: "" 发给会拒绝空消息的端点。
        if (blocks.length > 0) {
          result.push({ role: "assistant", content: blocks });
        } else if (droppedSignedReasoning || hadReasoningBlock) {
          // 只剩被丢弃的签名/redacted thinking（或空 reasoning）：补占位文本，
          // 避免空 assistant 被拒
          result.push({
            role: "assistant",
            content: [{ type: "text", text: "[Thinking removed]" }],
          });
        }
        // 完全空且无 tool-call：不发该 assistant 消息
        continue;
      }

      // user 消息（含注入/普通用户输入）：text / image / file 块
      const blocks: any[] = [];
      for (const block of msg.content) {
        if (block.type === "text") {
          if (block.text) blocks.push({ type: "text", text: block.text });
        } else if (block.type === "image") {
          // 统一助手解析字节（本地文件带 LRU 缓存），此处只做协议映射
          // 注：source.type 是 Anthropic 协议的标准字段（base64/url），
          // 与本项目三层消息的 Message.source.kind 概念无关，勿混淆、勿改名。
          // 传整个附件对象：attachmentToPart 按 refType 分派物理路径。
          const part = await attachmentToPart(
            block.attachment,
            block.attachment.mediaType,
          );
          if (part?.kind === "base64") {
            blocks.push({
              type: "image",
              source: {
                type: "base64",
                media_type: part.mimeType,
                data: part.base64,
              },
            });
          } else if (part?.kind === "url") {
            // Anthropic Messages API 支持远程 URL source
            blocks.push({
              type: "image",
              source: { type: "url", url: part.url },
            });
          }
        } else if (block.type === "file") {
          const attachment = block.attachment;
          const kind = mediaKindOfAttachment(attachment);
          if (kind === "pdf" && opts?.modelCapabilities?.supportsPdfInput) {
            const part = await attachmentToPart(attachment, attachment.mediaType);
            if (part?.kind === "base64") {
              blocks.push({
                type: "document",
                source: {
                  type: "base64",
                  media_type: part.mimeType || "application/pdf",
                  data: part.base64,
                },
                ...(attachment.name ? { title: attachment.name } : {}),
              });
              continue;
            }
            if (part?.kind === "url") {
              blocks.push({
                type: "document",
                source: { type: "url", url: part.url },
                ...(attachment.name ? { title: attachment.name } : {}),
              });
              continue;
            }
            blocks.push({ type: "text", text: fileBlockToText(attachment) });
            continue;
          }
          if (kind === "video" && opts?.modelCapabilities?.supportsVideoInput) {
            const part = await attachmentToPart(attachment, attachment.mediaType);
            if (part?.kind === "base64") {
              blocks.push({
                type: "video",
                source: {
                  type: "base64",
                  media_type: part.mimeType,
                  data: part.base64,
                },
              });
              continue;
            }
            if (part?.kind === "url") {
              blocks.push({
                type: "video",
                source: { type: "url", url: part.url },
              });
              continue;
            }
            blocks.push({ type: "text", text: fileBlockToText(attachment) });
            continue;
          }
          // Anthropic Messages 无 audio 输入块（模型声明也不会开启）
          blocks.push({ type: "text", text: fileBlockToText(attachment) });
        }
      }
      if (blocks.length > 0) {
        result.push({ role: "user", content: blocks } as any);
      } else {
        result.push({ role: "user", content: "" });
      }
    }

    // 降级检查：确保每条 assistant 消息中的 tool_use 都有对应的 tool_result
    // 处理场景：用户中断、engine 崩溃等导致工具结果缺失
    this.patchMissingToolResults(result);

    return result;
  }

  /**
   * 构建 tool_result.content：
   * - 无原生媒体 → 字符串（兼容旧行为）；
   * - 含协议原生工具结果媒体（image/pdf）→ text/image/document block 数组。
   */
  private async buildToolResultContent(
    tr: Extract<ContentBlock, { type: "tool-result" }> | undefined,
    modelCapabilities?: LLMCompletionParams["modelCapabilities"],
  ): Promise<string | any[]> {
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
      return tr.content ?? "";
    }

    const blocks: any[] = [];
    if (tr.content) blocks.push({ type: "text", text: tr.content });
    for (const image of images) {
      const block = await this.toAnthropicImageBlock(image);
      if (block) blocks.push(block);
    }
    for (const file of files) {
      const kind = mediaKindOfAttachment(file);
      if (kind === "image") {
        const block = await this.toAnthropicImageBlock(file);
        if (block) blocks.push(block);
        continue;
      }
      const block = await this.toAnthropicPdfBlock(file);
      if (block) blocks.push(block);
    }
    return blocks.length > 0 ? blocks : tr.content ?? "";
  }

  private async toAnthropicImageBlock(attachment: {
    mediaType?: string;
    url?: string;
  }): Promise<any | null> {
    const part = await attachmentToPart(
      attachment as any,
      attachment.mediaType,
    );
    if (part?.kind === "base64") {
      return {
        type: "image",
        source: {
          type: "base64",
          media_type: part.mimeType,
          data: part.base64,
        },
      };
    }
    if (part?.kind === "url") {
      return {
        type: "image",
        source: { type: "url", url: part.url },
      };
    }
    return null;
  }

  private async toAnthropicPdfBlock(attachment: {
    mediaType?: string;
    name?: string;
    url?: string;
  }): Promise<any | null> {
    const part = await attachmentToPart(
      attachment as any,
      attachment.mediaType,
    );
    if (part?.kind === "base64") {
      return {
        type: "document",
        source: {
          type: "base64",
          media_type: part.mimeType || "application/pdf",
          data: part.base64,
        },
        ...(attachment.name ? { title: attachment.name } : {}),
      };
    }
    if (part?.kind === "url") {
      return {
        type: "document",
        source: { type: "url", url: part.url },
        ...(attachment.name ? { title: attachment.name } : {}),
      };
    }
    return null;
  }

  /**
   * 检查并修补缺失的 tool_result block。
   * 当 assistant 消息中的 tool_use 在紧随的下一条消息中找不到对应 tool_result 时，
   * 注入一个空的 tool_result block 并记录警告，避免 Anthropic API 报 400 错误。
   */
  private patchMissingToolResults(messages: Anthropic.Messages.MessageParam[]): void {
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (msg.role !== "assistant") continue;

      // 提取本消息中所有的 tool_use id
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      const toolUseIds = blocks
        .filter((b: any) => b.type === "tool_use")
        .map((b: any) => b.id)
        .filter(Boolean);

      if (toolUseIds.length === 0) continue;

      // 检查下一条消息是否有 tool_result
      const nextMsg = messages[i + 1];
      const nextBlocks = nextMsg && Array.isArray(nextMsg.content) ? nextMsg.content : [];

      // 收集下一条消息中已有的 tool_result id
      const existingResultIds = new Set(
        nextBlocks
          .filter((b: any) => b.type === "tool_result")
          .map((b: any) => b.tool_use_id)
          .filter(Boolean),
      );

      const missingIds = toolUseIds.filter((id: string) => !existingResultIds.has(id));
      if (missingIds.length === 0) continue;

      this.logger.warn(
        `检测到 ${missingIds.length} 个 tool_use 缺少对应的 tool_result: ${missingIds.join(", ")}，将注入空回复`,
      );

      // 备用方案 A：如果下一条消息存在但缺少部分 tool_result → 补全到该消息中
      if (nextMsg && nextBlocks.length > 0) {
        for (const id of missingIds) {
          nextBlocks.push({
            type: "tool_result",
            tool_use_id: id,
            content: "[工具调用结果缺失：该工具调用被中断或未完成，请根据实际情况继续处理]",
            is_error: true,
          } as any);
        }
        continue;
      }

      // 备用方案 B：下一条消息完全不存在（数组末尾）→ 注入一条仅含 tool_result 的 user 消息
      if (nextMsg) {
        // 下一条消息存在但不是 content 数组格式，无法修补 → 跳过
        continue;
      }

      messages.splice(i + 1, 0, {
        role: "user",
        content: missingIds.map((id: string) => ({
          type: "tool_result",
          tool_use_id: id,
          content: "[工具调用结果缺失：该工具调用被中断或未完成，请根据实际情况继续处理]",
          is_error: true,
        })),
      } as any);
    }
  }

  /**
   * 将内部工具定义转换为 Anthropic 格式
   * OpenAI: {type:"function", function:{name, description, parameters}}
   * Anthropic: {name, description, input_schema}
   */
  private convertTools(tools: ToolDefinition[]): Anthropic.Messages.Tool[] {
    return tools.map((tool) => ({
      name: tool.name,
      description: tool.description || "",
      input_schema: tool.parameters || { type: "object", properties: {} },
    }));
  }

  /**
   * 错误处理
   */
  private handleError(
    error: any,
    isStream: boolean,
  ): never {
    this.logger.error(`Anthropic API error: ${error.message}`);

    const status = error.status;
    const msg = `Anthropic API Error: ${status} - ${error.message}`;

    // 连接阶段失败没有 HTTP status，需单独归一化才能被 AgentEngine 重试
    if (error instanceof APIConnectionTimeoutError) {
      throw new UpstreamTimeoutError(`Anthropic API 连接超时: ${error.message}`, error);
    }
    if (error instanceof APIConnectionError) {
      throw new UpstreamNetworkError(`Anthropic API 连接失败: ${error.message}`, error);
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
}
