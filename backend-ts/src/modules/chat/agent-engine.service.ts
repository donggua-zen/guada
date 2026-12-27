import { Injectable, Logger, Optional } from "@nestjs/common";
import * as path from "path";
import * as fs from "fs";
import { ToolExecutor } from "../tools/tool-executor.service";
import { SettingsService } from "../settings/settings.service";
import {
  SG_SYSTEM,
  SK_SYS_LLM_INCOMPLETE_OUTPUT_ACTION,
  INCOMPLETE_OUTPUT_ACTION_DEFAULT,
  type IncompleteOutputAction,
} from "../../constants/settings.constants";
import type {
  Message,
  ContentBlock,
  FileRef,
} from "../../common/types/conversation.types";
import {
  normalizeMediaType,
  mimeFromExtension,
} from "../../common/utils/media-type.util";
import { logPreview } from "../../common/utils/log-preview.util";
import { normalizeRefType } from "../llm-core/utils/attachment.util";
import { FileNamingService } from "../../common/services/file-naming.service";
import { SessionImageStore } from "../../common/services/session-image.store";
import { getSessionDir } from "../../common/utils/session-path.util";
import {
  getImageTargetBytes,
  getToolImageTargetBytes,
} from "../../common/utils/image-transcode.util";
import type {
  ImageContent,
  ImageRefContent,
} from "../plugins/api/plugin-api";
import { RequestContext } from "../../common/context/request-context";
import { ISessionContext } from "./session-context";
import { SessionStreamEvent } from "./types/event-chunk.types";
import { BlockAssembler } from "./block-assembler";
import {
  isToolCallBlock,
  SYNTHETIC_TOOL_INTERRUPTED_TEXT,
  toolResultCallIdOf,
} from "../../common/utils/tool-pairing.util";
import { SESSION_TITLE_REQUESTED } from "./session-title.util";
import { SessionLlmRequestBuilder } from "./session-llm-request.builder";
import { beginStep, type StepHandle } from "./step-recorder";
import { resolvePreflightMaxTokens } from "../llm-core/utils/output-budget.util";
import { EventBusService } from "../../common/events/event-bus.service";
import { TurnReminderRegistry } from "../plugins/turn-reminders/turn-reminder.registry";
import { PluginManager } from "../plugins/plugin.manager";
import {
  HOOKS,
  type RequestErrorAction,
  type StepHandoffDecision,
  type TurnStoppingDecision,
  type TurnStoppingPayload,
} from "./types/hooks.contract";
import {
  UpstreamRateLimitError,
  UpstreamTimeoutError,
  UpstreamNetworkError,
  UpstreamResponseFailedError,
  UpstreamStreamTruncatedError,
} from "../llm-core/utils/upstream-errors";
import {
  CONTENT_FILTERED_FINISH_REASON,
  isContentSafetyFinishReason,
} from "../llm-core/utils/content-safety.util";
import { LLMService } from "../llm-core/llm.service";
import type {
  LLMCompletionParams,
  LLMRequestMediaStats,
  StreamChunk,
} from "../llm-core/types/llm.types";
import { toRequestMetrics } from "../../common/types/request-metrics.types";
import {
  classifyTransportError,
  computeRetryDelayMs,
  retrySleep,
  buildRetryMessage,
  createAbortError,
  DEFAULT_LLM_MAX_RETRIES,
  type RetryableErrorType,
} from "../llm-core/utils/retry-on-error.util";
import {
  beginStreamRecoveryAttempt,
  buildStreamFailureContinuationMessage,
  buildStreamRecoveryMessage,
  classifyStreamFailureContinuation,
  classifyStreamRecoveryFailure,
  createPreviousMessageAnchorId,
  createStreamContinuationMessage,
  createStreamRecoveryState,
  createToolResultAnchorId,
  extractFailedRequestId,
  hasStreamRecoveryBudget,
  isRetryableStreamRecoveryFailure,
  MAX_STREAM_FAILURE_CONTINUATIONS,
  STREAM_RECOVERY_DISCARDED_ERROR_NAME,
  STREAM_RECOVERY_DISCARDED_FINISH,
  summarizeAssistantPartial,
  type StreamRecoveryState,
} from "./stream-recovery";
import {
  buildOutputContinuationMessage,
  classifyOutputTokenContinuation,
  createOutputContinuationMessage,
  MAX_OUTPUT_TOKEN_CONTINUATIONS,
  OUTPUT_TOKEN_LIMIT_ERROR_MESSAGE,
} from "./output-token-continuation";

/** 请求媒体投影统计 → context_stats 的展示负载（媒体字节为精确值） */

/**
 * 单工具结算事件里携带的正文上限（字符）。它只是“先让行转终态并展示一段结果”的
 * 实时信号；完整正文（含 exemptFromLargeResult 工具的大结果）由随后的批量
 * tool_calls_response 一次性下发，避免同一份大内容在 SSE 上重复传输。
 */
const AGENT_TOOL_RESULT_EVENT_MAX_CHARS = 8 * 1024;

/** 判定绝对路径是否位于会话数据目录内；是则返回目录内相对路径（POSIX 分隔），否则 null */
function relativeToSessionDir(sessionDir: string, absolutePath: string): string | null {
  const rel = path.relative(sessionDir, path.resolve(absolutePath));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join("/");
}

/**
 * Agent 推理引擎
 *
 * 负责协调会话级别的 AI 代理执行流程，包括多轮工具调用循环、流式响应管理。
 * 不管理会话生命周期——配置合并、上下文构建等数据准备工作由 ISessionContext 统一提供。
 *
 * 核心职责：
 * - 管理会话级别的并发锁，防止同一会话的多次请求冲突
 * - 协调 LLM 流式请求、工具执行和消息持久化的完整生命周期
 * - 实现安全的 JSON 解析和工具调用参数累加机制
 * - 支持对话再生模式（overwrite / resume）
 *
 * 设计原则：
 * - 直发模式：流式事件经 sessionContext.publishStream 深层直发，
 *   不经生成器 yield 冒泡——主循环与深层模块（钩子订阅者/审批服务）共用同一发布面
 * - 容错降级：完善的错误捕获和分类处理机制，确保异常不会导致会话崩溃
 * - 防御性编程：多重安全检查（JSON 解析容错、空值保护）
 */
@Injectable()
export class AgentEngine {
  private readonly logger = new Logger(AgentEngine.name);

  constructor(
    private toolExecutor: ToolExecutor,
    private llmService: LLMService,
    private eventBus: EventBusService,
    /**
     * 每轮提醒 provider 注册表（插件自行注册；引擎只收集/落库/临时追加）。
     * Optional：大量测试手工 new AgentEngine(...)，无 registry 时行为等价于空集合。
     */
    @Optional()
    private readonly turnReminders?: TurnReminderRegistry,
    /** 插件启用态过滤（运行时开关；缺省时由 provider 自行门控） */
    @Optional()
    private readonly pluginManager?: PluginManager,
    /**
     * 系统设置（可选：测试手工构造时缺省）。当前只用于读取
     * llmIncompleteOutputAction；读取失败回退默认 retry。
     */
    @Optional()
    private readonly settingsService?: SettingsService,
  ) {}

  /**
   * 文件命名服务（无 DI 依赖的无状态工具）：与上传路径共用「日期目录 + 清洗 + 去重」
   * 命名策略。字段初始化手工实例化——避免为纯工具依赖改动构造签名（多处测试手工 new 本类）。
   */
  private readonly fileNaming = new FileNamingService();

  /**
   * 会话图片落盘（与 browser-script 截图共用同一实现）。
   * 同样手工实例化：构造签名保持不变，测试里的 `new AgentEngine(...)` 无需改动。
   */
  private readonly sessionImages = new SessionImageStore(this.fileNaming);

  /**
   * 主循环 LLM 流式请求：纯传输 + 重试壳（重试策略归 agent 循环局部语义）。
   *
   * 仅主对话循环使用——影子轮次/压缩摘要是失败容忍的辅助调用，单次请求不重试
   * （重试退避会拖慢压缩，辅助调用统一单次）。
   * 不做任何累积——累积由调用方持有的 BlockAssembler 完成；
   * 收到 retry 信号时调用方应 assembler.reset()（重试不保留半截内容）。
   *
   * @param params 已由 SessionLlmRequestBuilder 组装的请求参数
   * @yields StreamChunk | retry 信号
   */
  /**
   * 传输层重试（只负责“可见输出边界之前”的失败）。
   *
   * 分层约束：一旦流里已经产生非空正文/思考、工具参数或 block_end，
   * 传输层不再重试；错误原样抛给 executeAgentLoop 的 Core Stream Recovery。
   * 这样截断/response.failed 不会被 stream wrapper 和恢复层同时认领。
   */
  private async *streamWithTransportRetry(
    params: LLMCompletionParams,
  ): AsyncGenerator<
    | StreamChunk
    | {
        type: "retry";
        retryReason: RetryableErrorType;
        attempt: number;
        maxRetries: number;
        delayMs: number;
        message: string;
      },
    void,
    unknown
  > {
    const maxRetries = DEFAULT_LLM_MAX_RETRIES;
    let attempt = 0;
    const { abortSignal } = params;

    this.logger.debug(
      `[LLM] ${params.model} temperature=${params.temperature} topP=${params.topP} frequencyPenalty=${params.frequencyPenalty}`,
    );

    while (true) {
      // 可见输出边界：block_start / 空 delta / usage 不算；非空文本/思考、工具参数、block_end 算。
      let hasVisibleOutput = false;
      let sawFinish = false;

      try {
        const stream = (await this.llmService.completions({
          ...params,
          stream: true,
          // 同一 messageId 的重试尝试各自落一行，靠 attemptIndex 区分
          usageContext: { ...params.usageContext, attemptIndex: attempt },
        })) as AsyncGenerator<StreamChunk>;

        for await (const chunk of stream) {
          if (chunk.type === "finish") {
            sawFinish = true;
          } else if (
            chunk.type === "text_delta" ||
            chunk.type === "reasoning_delta"
          ) {
            if (chunk.text.length > 0) hasVisibleOutput = true;
          } else if (chunk.type === "tool_call_delta") {
            if (
              chunk.argumentsDelta.length > 0 ||
              Boolean(chunk.toolCallId) ||
              Boolean(chunk.name)
            ) {
              hasVisibleOutput = true;
            }
          } else if (chunk.type === "block_end") {
            hasVisibleOutput = true;
          }
          yield chunk;
        }

        // 流"干净地提前结束"检测：for-await 正常退出但没有 finish chunk。
        if (abortSignal?.aborted) {
          throw createAbortError("LLM stream aborted by user");
        }

        if (!sawFinish) {
          // 已产生可见输出 = 越过传输层边界，交给 Core Stream Recovery。
          if (hasVisibleOutput) {
            this.logger.warn(
              `[LLM] Stream ended prematurely without finish (visible output present); handing off to stream recovery`,
            );
            throw new UpstreamStreamTruncatedError(
              "LLM stream ended prematurely without finish signal",
              { lastEventType: "stream_end" },
            );
          }

          // 无可见输出且无 finish：传输层可安全重试。
          if (attempt < maxRetries) {
            attempt++;
            const delayMs = computeRetryDelayMs(attempt - 1, {
              code: "ECONNRESET",
            });
            const message = buildRetryMessage(
              "network_error",
              attempt,
              maxRetries,
            );

            this.logger.warn(
              `[LLM] Stream ended without finish or visible output (attempt ${attempt}/${maxRetries}), retrying`,
            );

            yield {
              type: "retry",
              retryReason: "network_error",
              attempt,
              maxRetries,
              delayMs,
              message,
            };

            await retrySleep(delayMs, abortSignal);
            continue;
          }

          if (abortSignal?.aborted) {
            throw createAbortError("LLM stream aborted by user");
          }
          throw new UpstreamStreamTruncatedError(
            "LLM stream ended prematurely without finish signal (transport retries exhausted)",
            { lastEventType: "stream_end" },
          );
        }

        // 流正常结束，退出重试循环
        return;
      } catch (error: any) {
        // 用户手动中止：无论 provider 以何种方式结束，优先归一化为 AbortError。
        if (abortSignal?.aborted) {
          throw createAbortError("LLM stream aborted by user");
        }

        const errorType = classifyTransportError(error, hasVisibleOutput);

        // 不可重试 / 已越过可见输出边界 / 预算耗尽 → 直接抛出，交给外层恢复。
        if (!errorType || attempt >= maxRetries) {
          if (attempt > 0) {
            this.logger.warn(
              `[LLM] ${errorType ?? "non-retryable/visible-output"} 重试结束 (${attempt}/${maxRetries})，交给上层: ${error.message?.substring(0, 200)}`,
            );
          }
          throw error;
        }

        attempt++;
        const delayMs = computeRetryDelayMs(attempt - 1, error);
        const message = buildRetryMessage(errorType, attempt, maxRetries);

        this.logger.warn(
          `[LLM] ${errorType} (attempt ${attempt}/${maxRetries}), 等待 ${Math.round(delayMs)}ms 后重试: ${error.message?.substring(0, 200)}`,
        );

        yield {
          type: "retry",
          retryReason: errorType,
          attempt,
          maxRetries,
          delayMs,
          message,
        };

        await retrySleep(delayMs, abortSignal);
      }
    }
  }

  /**
   * Core Stream Recovery：已越过可见输出边界后的唯一恢复实现。
   *
   * 返回：
   * - retry：无完整工具，丢弃半截消息并从上一消息 anchor 重开（step 已收口）
   * - continue：无任何工具且正文已超阈值，保留正文 + 隐藏续写提示，下一轮接着写
   * - continuation_exhausted：续写预算耗尽，保留正文并以当前错误结束（step 未收口）
   * - committed：有完整工具，只提交/执行完整工具，丢弃正文与残缺工具（step 已收口）
   * - terminal：不恢复（不可重试/预算为 0/耗尽），审计消息已落库，调用方按错误结束
   * - none：没有可恢复内容（零可见输出且无残缺工具），走原有空消息路径
   */
  private async recoverFromStreamFailure(input: {
    assistantMessage: Message;
    streamError: Error;
    messageId: string;
    turnId: string;
    sessionContext: ISessionContext;
    stepHandle: StepHandle | null;
    abortSignal?: AbortSignal;
    lastRequestMedia?: LLMRequestMediaStats;
    state: StreamRecoveryState;
    /** 断流续写已用次数（回合级，仅连续失败累计） */
    streamFailureContinuationCount: number;
    preserveRawArguments: boolean;
  }): Promise<{
    outcome:
      | "retry"
      | "continue"
      | "continuation_exhausted"
      | "committed"
      | "terminal"
      | "none";
    stepHandle: StepHandle | null;
  }> {
    const {
      assistantMessage,
      streamError,
      messageId,
      turnId,
      sessionContext,
      abortSignal,
      lastRequestMedia,
      state,
    } = input;

    const summary = summarizeAssistantPartial(assistantMessage);
    const failureKind = classifyStreamRecoveryFailure(streamError);
    const failedRequestId = extractFailedRequestId(streamError);
    const previousAnchor = createPreviousMessageAnchorId(messageId);
    const discardedToolCallChars = summary.incompleteToolCalls.reduce(
      (n, block) => n + block.arguments.length,
      0,
    );
    const discardedChars = summary.visibleChars + discardedToolCallChars;

    const markDiscarded = (
      reason: string,
      errorName: string,
      attempt: number,
    ) => {
      assistantMessage.metadata.excludedFromContext = true;
      assistantMessage.metadata.discardReason = reason;
      assistantMessage.metadata.finishReason = STREAM_RECOVERY_DISCARDED_FINISH;
      assistantMessage.metadata.error = {
        name: errorName,
        message: streamError.message,
        retryNumber: attempt,
        discardedChars,
      };
      assistantMessage.metadata.streamRecovery = {
        discarded: true,
        branch: "no_tool_committed",
        attempt,
        maxAttempts: state.maxRetries,
        failureKind,
        failedRequestId,
        anchorId: previousAnchor,
        discardedTextChars: summary.textChars,
        discardedReasoningChars: summary.reasoningChars,
        discardedToolCallChars,
      };
    };

    const persistDiscarded = async (
      reason: string,
      errorName: string,
      attempt: number,
    ) => {
      markDiscarded(reason, errorName, attempt);
      await sessionContext.appendMessages([assistantMessage]);
      await this.publishContextStats(sessionContext, turnId, lastRequestMedia);
      // 复位 UI 流式态：该 messageId 不会再有后续事件
      await sessionContext.publishStream({
        type: "finish",
        messageId,
        turnId,
        finishReason: STREAM_RECOVERY_DISCARDED_FINISH,
      } as SessionStreamEvent);
    };

    // 预算为 0（llmIncompleteOutputAction=error）：不恢复、不执行任何工具，
    // 半截消息只做审计（excludedFromContext）。
    if (!hasStreamRecoveryBudget(state)) {
      this.logger.error(
        `[LLM] stream failure recovery disabled (message=${messageId}, ` +
          `discarded=${discardedChars}, failure=${failureKind})`,
      );
      await persistDiscarded(
        "stream_recovery_disabled",
        streamError.name,
        state.retryCount,
      );
      return { outcome: "terminal", stepHandle: input.stepHandle };
    }

    // 分支 A：存在完整工具 → 只提交/执行完整工具，正文与残缺工具丢弃。
    if (summary.completeToolCalls.length > 0) {
      const attempt = beginStreamRecoveryAttempt(state);
      const lastTool =
        summary.completeToolCalls[summary.completeToolCalls.length - 1];
      // 工具结算是一条新的 assistant 消息：旧 messageId 的正文/残缺工具在
      // 前端标记丢弃；新消息只含完整工具，保证 live 与持久化一致。
      const committedId = sessionContext.generateMessageId();
      const anchorId = createToolResultAnchorId(
        committedId,
        lastTool.toolCallId || lastTool.name || "tool",
      );
      const committed: Message = {
        id: committedId,
        role: "assistant",
        kind: "model",
        source: assistantMessage.source,
        metadata: {
          ...assistantMessage.metadata,
          finishReason: "tool-calls",
          streamRecovery: {
            discarded: false,
            branch: "tool_settlement",
            attempt: attempt.retryNumber,
            maxAttempts: attempt.maxRetries,
            failureKind,
            failedRequestId,
            anchorId,
            discardedTextChars: summary.textChars,
            discardedReasoningChars: summary.reasoningChars,
            discardedToolCallChars,
          },
        },
        content: summary.completeToolCalls,
      };

      const synthesizedIds = this.ensureToolCallIds(committed);
      if (synthesizedIds > 0) {
        this.logger.warn(
          `[TOOLCALL-SYNTH-ID] session=${sessionContext.sessionId} ` +
            `stream recovery 合成 ${synthesizedIds} 个空 toolCallId`,
        );
      }

      // 1) 关闭旧消息的流式态并标记丢弃（前端 TurnItem 会过滤掉它）
      await sessionContext.publishStream({
        type: "finish",
        messageId,
        turnId,
        finishReason: STREAM_RECOVERY_DISCARDED_FINISH,
      } as SessionStreamEvent);
      // 2) 用新 messageId 重放完整工具块，让前端有一个干净的 tool-call 消息束，
      //    tool_calls_response 才能按 toolCallId 挂到这份新块上。
      for (let index = 0; index < summary.completeToolCalls.length; index += 1) {
        await sessionContext.publishStream({
          type: "block_end",
          messageId: committedId,
          turnId,
          index,
          block: summary.completeToolCalls[index],
        } as SessionStreamEvent);
      }
      await sessionContext.publishStream({
        type: "finish",
        messageId: committedId,
        turnId,
        finishReason: "tool-calls",
      } as SessionStreamEvent);

      await sessionContext.appendMessages([committed]);
      await this.publishContextStats(
        sessionContext,
        turnId,
        lastRequestMedia,
      );

      this.logger.warn(
        `[LLM] stream failed with ${summary.completeToolCalls.length} complete / ` +
          `${summary.incompleteToolCalls.length} incomplete tool call(s); ` +
          `committing complete tools, discarding text and incomplete tools ` +
          `(message=${messageId}, attempt=${attempt.retryNumber}/${attempt.maxRetries})`,
      );

      let appendedResults: Message[] = [];
      try {
        const result = await this.executeToolsAndBuildParts(
          committed,
          turnId,
          sessionContext,
          abortSignal,
        );
        if (result.toolParts.length > 0) {
          await sessionContext.appendMessages(result.toolParts);
          appendedResults = result.toolParts;
          if (result.toolEvent) {
            await sessionContext.publishStream(result.toolEvent);
          }
          await this.publishContextStats(
            sessionContext,
            turnId,
            lastRequestMedia,
          );
        }
      } catch (error) {
        const execError =
          error instanceof Error ? error : new Error(String(error));
        this.logger.error(
          `Tool execution failed during stream recovery: ${execError.message}`,
          execError.stack,
        );
      }

      await this.closeToolPairing(
        committed,
        appendedResults,
        turnId,
        sessionContext,
        abortSignal?.aborted === true,
      );

      await sessionContext.publishStream({
        type: "retry",
        turnId,
        messageId,
        retrySource: "stream_recovery",
        retryReason: "network_error",
        retryAttempt: attempt.retryNumber,
        retryMaxAttempts: attempt.maxRetries,
        retryDelayMs: 0,
        anchorId,
        ...(failedRequestId ? { failedRequestId } : {}),
        message: buildStreamRecoveryMessage(
          attempt.retryNumber,
          attempt.maxRetries,
        ),
      } as SessionStreamEvent);

      await input.stepHandle?.end({
        finishReason: "tool-calls",
        assistantMessageId: committedId,
        error: { name: streamError.name, message: streamError.message },
        streamRecovery: {
          branch: "tool_settlement",
          attempt: attempt.retryNumber,
          maxAttempts: attempt.maxRetries,
          failureKind,
          anchorId,
          ...(failedRequestId ? { failedRequestId } : {}),
          discardedTextChars: summary.textChars,
          discardedReasoningChars: summary.reasoningChars,
          discardedToolCallChars,
        },
      });
      return { outcome: "committed", stepHandle: null };
    }

    // 分支 B：没有任何完整工具。
    // 零可见输出且没有残缺工具：没有可丢弃的 assistant 产出，按原错误结束。
    if (
      summary.visibleChars === 0 &&
      summary.incompleteToolCalls.length === 0
    ) {
      return { outcome: "none", stepHandle: input.stepHandle };
    }

    const retryable = isRetryableStreamRecoveryFailure(streamError);
    if (!retryable) {
      this.logger.error(
        `[LLM] stream failure not retryable (message=${messageId}, ` +
          `failure=${failureKind}, discarded=${discardedChars}); stopping`,
      );
      await persistDiscarded(
        "stream_failed",
        streamError.name,
        state.retryCount,
      );
      return { outcome: "terminal", stepHandle: input.stepHandle };
    }

    // 断流续写：纯文本（无任何工具）且正文已超阈值时，保留正文接着写，
    // 而不是丢掉几千字重开。预算与输出长度续写分开计（各 3 次）。
    const continuation = classifyStreamFailureContinuation({
      completeToolCallCount: summary.completeToolCalls.length,
      incompleteToolCallCount: summary.incompleteToolCalls.length,
      textChars: summary.textChars,
      retryable,
      continuationCount: input.streamFailureContinuationCount,
    });

    if (continuation === "continue") {
      const continuationAttempt = input.streamFailureContinuationCount + 1;
      this.logger.warn(
        `[LLM] stream failure continuation (message=${messageId}, ` +
          `attempt=${continuationAttempt}/${MAX_STREAM_FAILURE_CONTINUATIONS}, ` +
          `textChars=${summary.textChars}, failure=${failureKind})`,
      );
      // 正文保留为正常消息（进上下文）；只记审计元数据，方便前端/轨迹识别拼接段。
      assistantMessage.metadata.finishReason = "stream_interrupted";
      assistantMessage.metadata.streamContinuation = {
        attempt: continuationAttempt,
        maxAttempts: MAX_STREAM_FAILURE_CONTINUATIONS,
        failureKind,
        ...(failedRequestId ? { failedRequestId } : {}),
      };
      await sessionContext.appendMessages([assistantMessage]);
      await this.publishContextStats(sessionContext, turnId, lastRequestMedia);
      // 关闭该 messageId 的流式态（上游没有 finish 事件）
      await sessionContext.publishStream({
        type: "finish",
        messageId,
        turnId,
        finishReason: "stream_interrupted",
      } as SessionStreamEvent);
      // 隐藏 user 消息隔开前后 assistant，提示模型接着写（断流专用提示词）
      const continuationMessage = createStreamContinuationMessage(
        sessionContext.generateMessageId(),
      );
      await sessionContext.appendMessages([continuationMessage]);
      await sessionContext.publishStream({
        type: "retry",
        turnId,
        messageId,
        retrySource: "stream_recovery",
        retryReason: "network_error",
        retryAttempt: continuationAttempt,
        retryMaxAttempts: MAX_STREAM_FAILURE_CONTINUATIONS,
        retryDelayMs: 0,
        ...(failedRequestId ? { failedRequestId } : {}),
        message: buildStreamFailureContinuationMessage(
          continuationAttempt,
          MAX_STREAM_FAILURE_CONTINUATIONS,
        ),
      } as SessionStreamEvent);

      await input.stepHandle?.end({
        finishReason: "stream_interrupted",
        error: { name: streamError.name, message: streamError.message },
        streamRecovery: {
          branch: "continuation",
          attempt: continuationAttempt,
          maxAttempts: MAX_STREAM_FAILURE_CONTINUATIONS,
          failureKind,
          ...(failedRequestId ? { failedRequestId } : {}),
        },
      });
      return { outcome: "continue", stepHandle: null };
    }

    if (continuation === "exhausted") {
      // 续写预算耗尽：保留最后一段正文，按当前错误结束（不再回头丢弃）。
      this.logger.error(
        `[LLM] stream failure continuation exhausted ` +
          `(message=${messageId}, attempts=${input.streamFailureContinuationCount}, ` +
          `textChars=${summary.textChars}, failure=${failureKind}); stopping`,
      );
      assistantMessage.metadata.finishReason = "stream_interrupted";
      assistantMessage.metadata.streamContinuation = {
        attempt: input.streamFailureContinuationCount,
        maxAttempts: MAX_STREAM_FAILURE_CONTINUATIONS,
        exhausted: true,
        failureKind,
        ...(failedRequestId ? { failedRequestId } : {}),
      };
      return {
        outcome: "continuation_exhausted",
        stepHandle: input.stepHandle,
      };
    }

    const attempt = beginStreamRecoveryAttempt(state);
    this.logger.warn(
      `[LLM] discarding partial assistant output and retrying ` +
        `(message=${messageId}, attempt=${attempt.retryNumber}/${attempt.maxRetries}, ` +
        `discarded=${discardedChars}, failure=${failureKind})`,
    );
    await persistDiscarded(
      "stream_recovery",
      STREAM_RECOVERY_DISCARDED_ERROR_NAME,
      attempt.retryNumber,
    );

    const delayMs = computeRetryDelayMs(attempt.retryNumber - 1, {
      code: "ECONNRESET",
    });
    await sessionContext.publishStream({
      type: "retry",
      turnId,
      messageId,
      retrySource: "stream_recovery",
      retryReason: "network_error",
      retryAttempt: attempt.retryNumber,
      retryMaxAttempts: attempt.maxRetries,
      retryDelayMs: delayMs,
      anchorId: previousAnchor,
      ...(failedRequestId ? { failedRequestId } : {}),
      message: buildStreamRecoveryMessage(
        attempt.retryNumber,
        attempt.maxRetries,
      ),
    } as SessionStreamEvent);
    await retrySleep(delayMs, abortSignal);

    await input.stepHandle?.end({
      error: { name: streamError.name, message: streamError.message },
      streamRecovery: {
        branch: "no_tool_committed",
        attempt: attempt.retryNumber,
        maxAttempts: attempt.maxRetries,
        failureKind,
        anchorId: previousAnchor,
        ...(failedRequestId ? { failedRequestId } : {}),
        discardedTextChars: summary.textChars,
        discardedReasoningChars: summary.reasoningChars,
        discardedToolCallChars,
      },
    });
    return { outcome: "retry", stepHandle: null };
  }

  /**
   * 执行会话补全请求（主入口）
   *
   * 该方法采用异步生成器模式，实时向前端推送 LLM 的流式响应。
   * 整个流程受会话锁保护，确保同一时刻只有一个请求在处理该会话。
   *
   * 执行流程：
   * - 加载会话并更新最后活跃时间
   * - 委托 ISessionContext 提供所有运行配置
   * - 进入多轮工具调用循环，逐轮生成响应
   *
   * @param sessionContext 类型安全的会话上下文
   * @param userMessage 本次用户消息(含 id/content/files;非新建回合模式带 turnId=复用回合外壳 id)
   * @param regenerationMode 再生模式（"overwrite" 覆盖旧回复 / "resume" 断点续传）
   * @param abortSignal 中断信号，用于客户端断开连接时中止 LLM 请求
   * @param resumeData 断点续传数据（如审批决策、表单数据等）
   * @returns 回合结束原因（finishReason，供调用方做队列消费等收尾决策）
   */
  async run(
    sessionContext: ISessionContext,
    userMessage: {
      id?: string;
      content?: string;
      files?: FileRef[];
      replaceTurnId?: string;
      knowledgeBaseIds?: string[];
      metadata?: Record<string, any>;
      /** 非新建回合模式(resume/regenerate)复用既有回合时,由前端传入回合外壳 id */
      turnId?: string;
    },
    regenerationMode: string = "overwrite",
    abortSignal?: AbortSignal,
    resumeData?: any,
  ): Promise<{ finishReason: string; followUpUserInput?: string }> {
    const sessionId = sessionContext.sessionId;

    // overwrite 模式:开回合(turn/start)与用户消息(user/message)的入库 + 发布移入
    // executeAgentLoop 开头(turn_start 与 turn_end 配对在同一方法);run() 只负责
    // 重答删除(turn/delete 入库 + 发布)与历史加载(两者无配对闭合事件,留在此处)。
    // 非 overwrite(resume/regenerate)复用既有回合,不新建 turn/start,不追加用户消息;
    // 回合外壳 id 由前端传入 userMessage.turnId(与消息 id 解耦,不新建回合因此无新 turnId)。
    const preGenAssistantId = sessionContext.generateMessageId();
    let turnId = "";
    if (regenerationMode === "overwrite") {
      // ── 1. 重答:先删除(turn/delete 入库 + 发布),再加载 ──
      // 删除先于加载:turn/delete 事件落库后,replayer 重放时 splice 移除该回合,
      // 后续 loadHistory 从 JSONL 重建(LLM 上下文自然不含被删回合,无需失效缓存 hack)。
      if (userMessage?.replaceTurnId) {
        await sessionContext.deleteTurn(userMessage.replaceTurnId);
        // turn 事件纯净:只携带回合外壳 id(turnId),不携带任何 Message 字段
        await sessionContext.publishStream({
          type: "turn_delete",
          turnId: userMessage.replaceTurnId,
        });
      }
    }

    const { finishReason, followUpUserInput } = await RequestContext.run(
      {
        abortSignal,
        sessionId,
        requestId: crypto.randomUUID(),
      },
      () =>
        this.executeAgentLoop(
          sessionContext,
          turnId,
          regenerationMode,
          abortSignal,
          resumeData,
          preGenAssistantId,
          userMessage,
        ),
    );
    return {
      finishReason,
      ...(followUpUserInput ? { followUpUserInput } : {}),
    };
  }

  /**
   * 执行 Agent 多轮工具调用循环
   *
   * 该方法实现了一个完整的 ReAct（Reasoning + Acting）循环：
   * - 初始化会话上下文并加载历史消息
   * - 根据模型特性决定是否启用思维链和工具调用
   * - 在循环中交替执行 LLM 推理和工具调用，直到不再需要继续
   * - 每轮迭代都会持久化助手回复和工具响应
   *
   * 安全机制：
   * - 无迭代次数上限：长任务不被上限截断，唯一出口是模型不再请求工具或用户中止
   * - SessionStreamManager 确保同一会话不会同时启动多个流
   *
   * @param sessionContext 类型安全的会话上下文（包含对话状态）
   * @param turnId 回合外壳 id（overwrite 由 beginTurn 新建;resume 复用既有回合,由 run() 从 userMessage.turnId 取）
   * @param regenerationMode 再生模式标识（'overwrite' | 'resume'）
   * @param abortSignal 中断信号（可选）
   * @param resumeData 断点续传数据（如审批决策、表单数据等）
   * @returns 回合结束原因（businessReason 或 "stop"）；工具转交用户输入（计划审批反馈）时
   *          另带 followUpUserInput，由调用方（chat-runner）作为真实用户消息开启新轮次
   */
  /**
   * 读取「不完整输出」处理方式：
   * - retry（默认）：丢弃半截内容并自动重试
   * - error：不重试，直接结束回合并报错
   *
   * 读设置失败不影响主链路，按默认 retry 处理。
   */
  private async getIncompleteOutputAction(): Promise<IncompleteOutputAction> {
    try {
      const value = await this.settingsService?.getSettingValue(
        SG_SYSTEM,
        SK_SYS_LLM_INCOMPLETE_OUTPUT_ACTION,
        INCOMPLETE_OUTPUT_ACTION_DEFAULT,
      );
      return value === "error" ? "error" : "retry";
    } catch {
      return INCOMPLETE_OUTPUT_ACTION_DEFAULT;
    }
  }

  private async executeAgentLoop(
    sessionContext: ISessionContext,
    turnId: string,
    regenerationMode: string,
    abortSignal?: AbortSignal,
    resumeData?: any,
    preGenAssistantId?: string,
    userMessage?: any,
  ): Promise<{ finishReason: string; followUpUserInput?: string }> {
    const resolved = sessionContext.getResolvedPlugins();
    const tools =
      resolved.length > 0
        ? ToolExecutor.toFlatToolDefs(resolved)
        : undefined;

    // 回合级状态（try/catch/finally 共享）：
    // 落盘/运行时异常不能跳过收口——否则回合永远没有 turn/finish，前端也收不到 turn_end。
    let needToContinue = false;
    // 记录 ReAct 循环开始时间，用于计算总耗时（用户消息落库后重置，保持原语义）
    let loopStartTime = Date.now();
    // 工具调用轮次计数器
    let iterationCount = 0;
    /**
     * 上一迭代是否真的执行过工具批次。
     * 只有为 true 时才处于「工具跑完、本该发起下一次请求」的边界，
     * 这是 inject 投递（结束本回合、开新回合）的唯一合法时机。
     */
    let completedToolBatch = false;
    // 回合拦截器触发次数（防止无限循环）
    let interceptorCount = 0;
    const MAX_INTERCEPTOR_ITERATIONS = 3;
    /**
     * 流中断恢复设置（默认 retry）：
     * retry = 每回合最多 10 次 Core Stream Recovery；
     * error = 0 次，传输层重试后直接报错。
     */
    const incompleteOutputAction = await this.getIncompleteOutputAction();
    const streamRecoveryState: StreamRecoveryState =
      createStreamRecoveryState(incompleteOutputAction);
    /** 输出长度续写次数（与流恢复分开计数；正常完成/工具边界时重置） */
    let outputTokenContinuationCount = 0;
    /** 断流续写次数（正文已超阈值时保留并续写；仅连续失败累计，流正常即复位） */
    let streamFailureContinuationCount = 0;
    let finalError: string | undefined;
    let finalUsage: any;
    /** 最近一次 LLM 请求的媒体投影统计（每轮重置；用于 context_stats 展示） */
    let lastRequestMedia: LLMRequestMediaStats | undefined;
    // 业务层结束原因：完全独立于上游适配器的 finishReason
    // 上游 finishReason 留在 MessageContent.metadata 供审计，不参与业务判断；
    // 唯一例外是内容安全终止（content_filter / refusal / safety…）：
    // 经 content-safety.util 归一后收口为 content_filtered，进 turn_end 让前端提示。
    let businessReason: string | undefined;
    /** 工具转交的用户输入（计划审批反馈）：终止回合时随返回值交回 chat-runner 开新轮 */
    let pendingFollowUpInput: string | undefined;
    let finalFinishReason = "stop";
    let loopError: unknown;
    /**
     * 当前迭代未收口的轨迹 step 括号（step/start~step/end；跨迭代存活，
     * 外层 finally 兜底收口——工具执行抛出等未预期异常路径也不能留孤儿括号）。
     */
    let stepHandle: StepHandle | null = null;

    try {
      // 回合开括号 turn_start / 用户消息 user_message 与入库(beginTurn / addUserMessage)
      // 在本方法开头同位置发布,与末尾 turn_end 配对成对(同一方法内成对闭合)。
      // v1.8：resume 分支已删除（审批等统一交互均为回合内原地阻塞），仅 overwrite 有效。
      if (regenerationMode !== "overwrite") {
        this.logger.warn(
          `未知的 regenerationMode "${regenerationMode}"，回退为 overwrite`,
        );
      }
      {
        // ── 3. 开回合:turn/start 入库 + 发布 turn_start ──
        turnId = await sessionContext.beginTurn({
          preGenTurnId: preGenAssistantId,
        });
        // turn 事件纯净:只携带回合级信息(turnId/modelName),不携带任何 Message 字段。
        // assistant 消息由后续 message 级事件(think/text,带 messageId)惰性创建。
        await sessionContext.publishStream({
          type: "turn_start",
          turnId,
          modelName: sessionContext.getModelConfig().modelName,
        });

        // ── 4. 用户消息:user/message 入库 + 发布 user_message(与入库同位置) ──
        // 前端按 FileRef 契约内嵌完整附件元数据（self-contained），此处仅防御性归一：
        // mediaType 非法时由扩展名兜底；refType 缺省按 'store'（历史客户端）；
        // 字符串元素为旧客户端残留，按相对路径占位并告警。
        const userFileRefs: FileRef[] = (userMessage?.files || []).map(
          (f: any): FileRef =>
            typeof f === "string"
              ? { mediaType: "application/octet-stream", bytes: 0, url: f, refType: "store" }
              : {
                  mediaType: normalizeMediaType(f.mediaType ?? f.fileType, f.fileExtension),
                  bytes: f.bytes ?? f.fileSize ?? 0,
                  name: f.name ?? f.displayName ?? f.fileName,
                  // 不拿 previewUrl 冒充实体锚点：缩略图只是展示用的小图，
                  // 当 url 用会让模型读到一张 256px 的图而不是原图。
                  url: f.url,
                  ...(f.previewUrl ? { previewUrl: f.previewUrl } : {}),
                  ...(f.fileExtension ? { fileExtension: f.fileExtension } : {}),
                  // 模型可见的路径提示（Electron 原图绝对路径）：只透传绝对路径形态，
                  // 相对路径拼到哪个基准都不可靠，宁可不给（下游回落到 url 解析）。
                  ...(typeof f.originalPath === "string" &&
                  f.originalPath.trim() &&
                  path.isAbsolute(f.originalPath.trim())
                    ? { originalPath: path.normalize(f.originalPath.trim()) }
                    : {}),
                  refType: normalizeRefType(f.refType),
                },
        );
        if (userMessage?.files?.some((f: any) => typeof f === "string")) {
          this.logger.warn(
            `会话 ${sessionContext.sessionId} 收到旧格式 files（string[]），请升级客户端到 FileRef 契约`,
          );
        }
        const userMsgResult = await sessionContext.addUserMessage(
          userMessage?.content,
          userFileRefs,
          {
            replaceTurnId: userMessage?.replaceTurnId,
            knowledgeBaseIds: userMessage?.knowledgeBaseIds,
            metadata: userMessage?.metadata,
            ...(userMessage?.blocks ? { blocks: userMessage.blocks } : {}),
            ...(userMessage?.injectedBlocks
              ? { injectedBlocks: userMessage.injectedBlocks }
              : {}),
            ...(userMessage?.source ? { source: userMessage.source } : {}),
          },
        );
        if (userMsgResult?.autoTitleInput) {
          // 服务端已落库；不依赖前端是否仍在看该会话，也不等待标题模型返回。
          this.eventBus.emit(SESSION_TITLE_REQUESTED, {
            sessionId: sessionContext.sessionId,
            input: userMsgResult.autoTitleInput,
          });
        }
        if (userMsgResult?.userMessage) {
          await sessionContext.publishStream({
            type: "user_message",
            messageId: userMsgResult.messageId,
            turnId,
            userMessage: userMsgResult.userMessage,
          });
        }
      }

      // 用户消息落库之后再开始计时（与原语义一致）
      loopStartTime = Date.now();
    do {
      iterationCount++;
      needToContinue = false;
      let skipLLMCall = false;
      lastRequestMedia = undefined;
      // 本迭代读取后立即复位：工具批次标记只对"紧接着的这一次请求前"有效。
      const atToolBoundary = completedToolBatch;
      completedToolBatch = false;
      // 每轮重置本轮错误：上游断流等错误只属于当轮。若不清空，某一轮失败后
      // 后续轮次即便成功，finalError 仍带着旧消息 → turn/finish 被误标 network_error。
      // 真正需要上报的错误在下方 catch 里重新赋值。
      finalError = undefined;
      businessReason = undefined;

      // 通过 agent 钩子（PRE_STEP，副作用管线）让能力订阅者（压缩等）检查/执行——
      // 订阅者原地改写会话存储（store 写即更新）后放行；agent-engine 不感知压缩细节，
      // 并在钩子后重读消息（请求消息派生自会话 surface）。
      // 钩子产生的流内事件（compression_start/error）由订阅者经 sessionContext.publishStream 直发。
      {
        await this.eventBus.serial<void>(
          HOOKS.PRE_STEP,
          { sessionContext, abortSignal },
          () => undefined,
        );
      }

      // 边界交接：工具批次已执行完、即将发起下一次请求。
      // 若队列里有 inject 投递的消息，在这里结束本回合（正常收口），
      // 由 chat-runner 在 turn_finished 后以新回合发送——不注入当前请求。
      if (atToolBoundary && !abortSignal?.aborted) {
        const decisions = await this.eventBus.parallel<StepHandoffDecision>(
          HOOKS.STEP_HANDOFF,
          {
            sessionContext,
            iterationCount,
            completedToolBatch: true,
            turnId,
            abortSignal,
          },
        );
        if (decisions.some((d) => d?.kind === "handoff")) {
          businessReason = "handoff";
          needToContinue = false;
          this.logger.log(
            `[handoff] 回合在工具边界交接: session=${sessionContext.sessionId} iteration=${iterationCount}`,
          );
          break;
        }
      }

      // 副作用后重读完整请求消息列表（含 system prompt、摘要和历史）——压缩等已生效
      let historyMessages = await sessionContext.getHistory();

      // 每轮提醒 provider（计划模式等）：插件自己决定 persist / transient，
      // 引擎只负责把 persist 写入历史后重读、把 transient 追加到请求尾部。
      // 保持尾部注入 → system + tools 的 KV 前缀逐字节稳定。
      const reminderInjection = this.turnReminders
        ? await this.turnReminders.collect(
            { sessionContext, iterationCount, history: historyMessages },
            this.pluginManager
              ? (pluginId) => this.pluginManager!.isPluginEnabled(pluginId)
              : undefined,
          )
        : { persist: [], transient: [] };

      if (reminderInjection.persist.length > 0) {
        try {
          await sessionContext.appendMessages(reminderInjection.persist);
          historyMessages = await sessionContext.getHistory();
        } catch (error: any) {
          // 落库失败不能让模型失去约束：回退为本次请求的临时注入
          this.logger.warn(
            `Failed to persist turn reminders: ${error?.message ?? error}`,
          );
          reminderInjection.transient.unshift(
            ...reminderInjection.persist.map((message) => ({
              ...message,
              metadata: { ...(message.metadata || {}), transient: true },
            })),
          );
        }
      }

      const requestMessages =
        reminderInjection.transient.length > 0
          ? [...historyMessages, ...reminderInjection.transient]
          : historyMessages;

      // 生成本轮助手回复的内容 ID（= 落库消息 id，与 SSE 消息级事件一致）
      // 累积统一走 BlockAssembler（全链路唯一 StreamChunk→ContentBlock 组装实现），
      // 不再存在 MessageRecord 平铺累积对象与双向转换。
      // 有序消息 id：流式前预分配（SSE 全程携带），落库沿用 → 遮蔽区间按 id 比较可用
      let messageId = sessionContext.generateMessageId();
      const modelConfig = sessionContext.getModelConfig();
      const assembler = new BlockAssembler();

      // 本轮组装产物（流结束后填充；同一 Message 对象入 parts，便于后续回写元数据）
      let assistantMessage: Message | null = null;
      /** 本轮被上游内容安全策略终止（content_filter / refusal / safety…） */
      let contentSafetyTerminated = false;
      /** 本次 step 的输出长度续写摘要（step/end 在流块外收口） */
      let stepOutputContinuation:
        | { attempt: number; maxAttempts: number }
        | undefined;

      // 主请求输出预算 preflight：
      // 上游把请求的 max_tokens 计入共享总窗口（实测 input 669,530 + max_tokens 384,000 > 1,048,576）。
      // 输入接近窗口时把 max_tokens 收缩到"总窗口 − 估算输入 − 安全余量"；
      // 压缩决策仍用 effectiveContextWindow（只扣 21K 封顶预留），不按最大输出浪费输入预算。
      let preflightMaxTokens: number | undefined;
      const configuredMaxOutput = modelConfig.config.maxOutputTokens;
      if (
        typeof configuredMaxOutput === "number" &&
        Number.isFinite(configuredMaxOutput) &&
        configuredMaxOutput > 0
      ) {
        try {
          const estimatedInputTokens = await sessionContext.getTokenCount();
          const totalContextWindow = sessionContext.getTotalContextWindow();
          preflightMaxTokens = resolvePreflightMaxTokens({
            configuredMaxOutputTokens: configuredMaxOutput,
            totalContextWindow,
            estimatedInputTokens,
          });
          if (preflightMaxTokens !== configuredMaxOutput) {
            this.logger.log(
              `[llm.request] max_tokens clamped configured=${configuredMaxOutput}` +
                ` effective=${preflightMaxTokens} input=${estimatedInputTokens}` +
                ` window=${totalContextWindow}`,
            );
          }
        } catch (error: any) {
          this.logger.warn(
            `[llm.request] max_tokens preflight failed: ${error?.message ?? error}`,
          );
        }
      }

      // LLM 流式请求（参数组装经 builder；重试为 agent 循环局部语义）
      {
        let streamAborted = false;
        /** 用户主动中止：跳过 Core Stream Recovery，保留半截内容供审计/继续 */
        let userAborted = false;
        /** 本次尝试的流失败（截断/response.failed/传输错误），由 Core Stream Recovery 接管 */
        let streamFailure: Error | undefined;
        /** 审计路径：工具参数保留模型原始输出（用户中止/流中断都可能留下半截 JSON） */
        let preserveRawArguments = false;

        try {
          // LLM 流式请求（参数组装经 builder；重试为 agent 循环局部语义）
          const completionParams = SessionLlmRequestBuilder.buildCompletionParams(
            sessionContext,
            {
              messages: requestMessages,
              abortSignal,
              maxTokens: preflightMaxTokens,
              usageContext: {
                turnId,
                requestId: messageId,
                assistantMessageId: messageId,
                source:
                  sessionContext.sessionType === "sub_agent"
                    ? "subagent"
                    : "main_turn",
              },
            },
          );
          lastRequestMedia = completionParams.requestMedia;

          // 轨迹 step 开括号：
          // 括号 = 本迭代（一次模型调用 + 其工具执行）；IN 区 = 日志 surface（既有）+
          // transient verbatim（不落 surface 的请求尾部注入）；OUT 区 = 括号 seq 区间内
          // 的 assistant/message + tool/result（零新增，按区间归属）。
          // beginStep 内先经 appendEnvelopeIfNeeded（request/header 语义，变更才写）。
          stepHandle = await beginStep(sessionContext, {
            turnId,
            step: iterationCount,
            source:
              sessionContext.sessionType === "sub_agent"
                ? "subagent"
                : "main_turn",
            model: modelConfig.modelName,
            provider: modelConfig.provider?.id,
            requestId: messageId,
            ...(reminderInjection.transient.length > 0
              ? { transient: reminderInjection.transient }
              : {}),
          });

          const streamResult = this.streamWithTransportRetry(completionParams);
          for await (const result of streamResult) {
            // 重试信号：清空本次尝试的半截累积（保留续传 seed 前缀），转发给前端
            // 轮次级瞬态：带 turnId，前端挂 turn.state.retry（与 isWorking 同层，不落库）
            if (result.type === "retry") {
              assembler.reset();
              stepHandle?.noteAttempt(result.attempt);
              await sessionContext.publishStream({
                type: "retry",
                turnId,
                messageId,
                retrySource: "transport",
                retryReason: result.retryReason,
                retryAttempt: result.attempt,
                retryMaxAttempts: result.maxRetries,
                retryDelayMs: result.delayMs,
                message: result.message,
              });
              continue;
            }

            // 规范 StreamChunk：先喂组装器（唯一累积实现），再直通广播（消息级事件）
            let chunk = result;

            assembler.push(chunk);

            // block_end 权威块回填 assembler 打点的 timing，保证广播与持久化一致
            if (chunk.type === "block_end") {
              chunk = {
                ...chunk,
                block: assembler.getTimedBlock(chunk.index) ?? chunk.block,
              };
            }

            // 消息级事件直通：messageId 关联所属 assistant 消息，turnId 关联回合外壳。
            // finish.reasoningItems 是回放密文/完整 item，仅组装器与持久化需要；
            // 不广播给前端（客户端不消费，且会把大体积密文塞进 SSE）。
            const broadcastChunk =
              chunk.type === "finish" && chunk.reasoningItems?.length
                ? { ...chunk, reasoningItems: undefined }
                : chunk;
            await sessionContext.publishStream({
              ...broadcastChunk,
              messageId,
              turnId,
            } as SessionStreamEvent);
          }
        } catch (error) {
          streamAborted = true;
          const streamError =
            error instanceof Error ? error : new Error(String(error));

          // 用户主动中止：必须早于任何重试/截断判定。
          // SDK 被 abort 时流会"干净"结束（不抛错），适配器已把它归一化为 AbortError；
          // 这里再做一次兜底，保证中止永远走 user_cancel，不会被当成上游截断而重试。
          userAborted =
            abortSignal?.aborted === true ||
            streamError.name === "AbortError" ||
            streamError.message.toLowerCase().includes("abort");
          // 用户中止时模型可能写到一半：保留参数原文供审计/展示，
          // 但该工具 argumentsComplete=false，不会被执行。
          if (userAborted) preserveRawArguments = true;

          // 上下文溢出恢复（overflow recovery，经 agent/request-error 钩子）：
          // 能力订阅者（压缩插件）识别溢出错误并强制压缩，返回 { kind: 'retry' } 时重试该请求
          const action = userAborted
            ? undefined
            : await this.eventBus.serial<RequestErrorAction>(
                HOOKS.REQUEST_ERROR,
                { sessionContext, error: streamError, abortSignal },
                () => undefined,
              );
          if (action?.kind === "retry") {
            // 压缩改变存储：重载历史并重试本步（messageId/assembler 在循环头部重建，
            // 半截累积不落库，不会产生连续 assistant 消息）
            historyMessages = await sessionContext.getHistory();
            needToContinue = true;
            // 轨迹收口：溢出重试的失败尝试留痕（error 语义），下轮迭代开新 step
            await stepHandle?.end({
              error: { name: "ContextOverflow", message: streamError.message },
            });
            stepHandle = null;
            continue;
          }

          // 非中止失败统一交给 Core Stream Recovery；这里先记录，等消息组装后
          // 由 recovery 决定丢弃/结算/终止。
          if (!userAborted) {
            streamFailure = streamError;
          }

          this.logger.error(
            `Stream error in agent loop:${streamError.message}`,
            streamError.stack,
          );
          // 业务层兜底：recovery 未接管时按错误类型结束回合。
          if (userAborted) {
            businessReason = "user_cancel";
          } else if (streamError instanceof UpstreamStreamTruncatedError) {
            businessReason = "network_error";
            finalError = streamError.message;
          } else if (streamError instanceof UpstreamResponseFailedError) {
            businessReason = streamError.retryable
              ? "network_error"
              : "error";
            finalError = streamError.message;
          } else if (streamError instanceof UpstreamTimeoutError) {
            businessReason = "timeout";
            finalError = streamError.message;
          } else if (streamError instanceof UpstreamRateLimitError) {
            businessReason = "rate_limited";
            finalError = streamError.message;
          } else if (streamError instanceof UpstreamNetworkError) {
            businessReason = "network_error";
            finalError = streamError.message;
          } else {
            businessReason = "error";
            finalError = streamError.message;
          }
        }

        // LLM SDK 收到 abort 信号后可能直接关闭流（不抛异常），需手动检测
        if (!streamAborted && abortSignal?.aborted) {
          streamAborted = true;
          userAborted = true;
          businessReason = "user_cancel";
        }

        // 组装三层 assistant Message（消息 id = messageId）。
        // 工具参数 JSON 修复在 assembler 内统一完成（中止截断与正常完成同规则），
        // 不再需要流后单独修复。块级计时由 assembler 打点，随块持久化/广播。
        // assembler 自判内容：toMessage 在累加任何有效 chunk
        // 时返回 null（立即报错/中止无任何产出）→ 表示本轮无有效消息，跳过落库与一切消息后处理；
        // 业务错误归拢 turn 级（finalizeTurn → turn.metadata）。
        //
        // 断流丢弃分支（B）：本次尝试的整条消息都不进上下文，参数保留原文供审计，
        // 因此用 preserveRawArguments（不把半截 JSON 修成 {}）。
        assistantMessage = assembler.toMessage({
          id: messageId,
          provider: modelConfig.provider?.id,
          model: modelConfig.modelName,
          extraMetadata: {
            modelName: modelConfig.modelName,
            // 逐消息产出身份：跨模型/跨供应商回放判定依赖这三个字段，
            // 缺任一项都按「来源未知」处理（出站省略思考）。
            ...(modelConfig.provider?.id
              ? { providerId: modelConfig.provider.id }
              : {}),
            ...(modelConfig.provider?.protocol
              ? { providerProtocol: modelConfig.provider.protocol }
              : {}),
          },
          preserveRawArguments:
            preserveRawArguments || streamFailure !== undefined,
        });

        // 内容安全终止（content_filter / refusal / safety…）：
        // 上游拦下的是整条回复，属于显式业务终止，不是断流——
        // 不重试、不进 Core Stream Recovery、不执行这条响应里的工具调用。
        // 空正文时 toMessage 返回 null（无消息落库），原因从 assembler 快照取。
        const rawFinishReason =
          (assistantMessage?.metadata.finishReason as string | undefined) ??
          assembler.snapshot().finishReason;
        contentSafetyTerminated =
          !streamFailure &&
          !userAborted &&
          isContentSafetyFinishReason(rawFinishReason);
        if (contentSafetyTerminated) {
          businessReason = CONTENT_FILTERED_FINISH_REASON;
          finalError = `finish_reason=${rawFinishReason}`;
          this.logger.warn(
            `回合被上游内容安全策略终止: session=${sessionContext.sessionId} turn=${turnId} finish_reason=${rawFinishReason}`,
          );
        }

        // 成功流但仍有显式残缺工具（argumentsComplete=false）：按截断处理，
        // 交给同一套恢复逻辑，避免半截参数执行。undefined 视为历史/兼容形态，
        // 正常完成时仍可执行（所有 adapter 的正常路径都会显式写 true）。
        // 安全终止不走截断恢复：被拦的是整条回复，不是传输断流。
        if (!streamFailure && assistantMessage && !contentSafetyTerminated) {
          const explicitIncomplete = assistantMessage.content.filter(
            (
              b,
            ): b is Extract<ContentBlock, { type: "tool-call" }> =>
              b.type === "tool-call" && b.argumentsComplete === false,
          );
          if (explicitIncomplete.length > 0) {
            streamFailure = new UpstreamStreamTruncatedError(
              "Stream finished with incomplete tool arguments",
              {
                lastEventType: "stream_end",
                incompleteToolCallIds: explicitIncomplete.map(
                  (b) => b.toolCallId,
                ),
              },
            );
            businessReason = "network_error";
            finalError = streamFailure.message;
          }
        }

        // Core Stream Recovery —— 已越过可见输出边界后的唯一恢复 owner。
        // 成功流 / 用户中止不进入；恢复层负责丢弃审计、工具结算、retry 事件与 step 收口。
        if (streamFailure && assistantMessage && !userAborted) {
          const recovery = await this.recoverFromStreamFailure({
            assistantMessage,
            streamError: streamFailure,
            messageId,
            turnId,
            sessionContext,
            stepHandle,
            abortSignal,
            lastRequestMedia,
            state: streamRecoveryState,
            streamFailureContinuationCount,
            preserveRawArguments,
          });
          stepHandle = recovery.stepHandle;
          if (
            recovery.outcome === "retry" ||
            recovery.outcome === "committed" ||
            recovery.outcome === "continue"
          ) {
            if (recovery.outcome === "committed") {
              // 工具已结算/执行：两条续写链都重新起算，
              // 且下一次迭代处于真实的工具批次边界（inject 交接唯一合法时机）。
              outputTokenContinuationCount = 0;
              streamFailureContinuationCount = 0;
              completedToolBatch = true;
            }
            if (recovery.outcome === "continue") {
              streamFailureContinuationCount += 1;
            }
            needToContinue = true;
            continue;
          }
          if (recovery.outcome === "continuation_exhausted") {
            // 续写预算耗尽：正文保留并落库，businessReason/finalError 沿用 catch 里的
            // 上游错误分类；这里只负责把该 messageId 的流式态收口。
            await sessionContext.publishStream({
              type: "finish",
              messageId,
              turnId,
              finishReason: "stream_interrupted",
            } as SessionStreamEvent);
            businessReason = businessReason ?? "error";
            finalError = finalError ?? streamFailure.message;
          }
          if (
            recovery.outcome === "terminal" ||
            (recovery.outcome === "none" && streamFailure)
          ) {
            // terminal：审计消息已由恢复层落库；none：零可见输出无需落空消息。
            // 两种情况都跳过普通落库/工具执行。
            assistantMessage = null;
          }
        } else if (!streamFailure) {
          // 流正常结束（含长度截断）：断流续写链复位——它只统计「连续」流失败。
          streamFailureContinuationCount = 0;
        }

        // 空消息（toMessage 返回 null）已在上方跳过；此处无需 token 统计

        // 有内容 → 落库 assistant 消息 + 中止注入合成工具响应；
        // 空（立即报错/中止无任何产出）→ 不落地、不注入——业务错误由 finalizeTurn 归拢 turn 级。
        // 注：429 限流通常发生在请求阶段（模型尚无输出）→ 空消息路径自然覆盖；罕见的流中段
        // 429（已有部分内容）按普通有内容消息处理，部分内容照常落库，不做额外拦截。
        /** 输出长度续写/耗尽：跳过工具执行与配对收口（两者互斥）。 */
        let skipToolExecution = false;
        if (assistantMessage !== null) {
          // 上游可能漏发/缓发 toolCallId：落库前合成稳定 id 并写回块。
          // 必须在 appendMessages 之前——落库后再合成，assistant 事件里的 tool_calls 就是空 id，
          // 而工具结果带的是合成 id，磁盘上即成为「tool_calls 无结果回应」（重启后上游 400）。
          const synthesizedIds = this.ensureToolCallIds(assistantMessage);
          if (synthesizedIds > 0) {
            this.logger.warn(
              `[TOOLCALL-SYNTH-ID] session=${sessionContext.sessionId} 合成 ${synthesizedIds} 个空 toolCallId（上游未颁发调用 id）`,
            );
          }

          await sessionContext.appendMessages([assistantMessage]);

          // 小轮次占用快照：每次 LLM 请求落库后立即推送，环形指示器无需等到 turn_end。
          // 统计为 O(1)（快照增量 + 前缀和），失败只告警，不影响对话主链路。
          await this.publishContextStats(sessionContext, turnId, lastRequestMedia);

          const toolCallCount = assistantMessage.content.filter(
            (b) => b.type === "tool-call",
          ).length;
          // 输出长度续写：与流失败恢复严格分开。长度截断保留正文续写；
          // 流失败才丢弃/重开（见上方 recoverFromStreamFailure）。
          const continuation = classifyOutputTokenContinuation({
            finishReason: assistantMessage.metadata.finishReason as
              | string
              | undefined,
            toolCallCount,
            continuationCount: outputTokenContinuationCount,
          });
          if (continuation === "none") {
            // 正常完成 / 进入工具边界：续写预算复位
            outputTokenContinuationCount = 0;
          } else if (continuation === "continue") {
            // 隐藏 user 消息隔开前后 assistant，避免部分 provider 拒绝连续 assistant；
            // 前端按 metadata.hidden / queryScope 隐藏。
            const continuationMessage = createOutputContinuationMessage(
              sessionContext.generateMessageId(),
            );
            await sessionContext.appendMessages([continuationMessage]);
            outputTokenContinuationCount += 1;
            stepOutputContinuation = {
              attempt: outputTokenContinuationCount,
              maxAttempts: MAX_OUTPUT_TOKEN_CONTINUATIONS,
            };
            await sessionContext.publishStream({
              type: "retry",
              turnId,
              messageId,
              retrySource: "output_continuation",
              retryReason: "output_limit",
              retryAttempt: outputTokenContinuationCount,
              retryMaxAttempts: MAX_OUTPUT_TOKEN_CONTINUATIONS,
              retryDelayMs: 0,
              message: buildOutputContinuationMessage(
                outputTokenContinuationCount,
                MAX_OUTPUT_TOKEN_CONTINUATIONS,
              ),
            } as SessionStreamEvent);
            needToContinue = true;
            skipToolExecution = true;
          } else {
            // 第 4 次仍被长度截断：保留已输出正文，回合以错误结束
            businessReason = "error";
            finalError = OUTPUT_TOKEN_LIMIT_ERROR_MESSAGE;
            skipToolExecution = true;
          }

          const hasToolCalls = toolCallCount > 0;

          // 工具执行：仅在流正常结束且未中止时执行。流异常中止（断网/超时/限流）与用户中止
          // 都不执行——调用参数可能是半截产物（assembler 的 partialParse 会补出"可解析但残缺"
          // 的 JSON），执行风险高于收益；未执行带来的配对缺口由下方收口统一补桩。
          let execResult:
            | {
                toolParts: Message[];
                toolEvent?: SessionStreamEvent;
                followUpUserInput?: string;
              }
            | undefined;
          /** 已落库的结果消息（落库成功才登记：落库失败时配对缺口由收口补桩） */
          let appendedResults: Message[] = [];
          // 工具执行：仅成功流且未中止时执行。流失败已由 Core Stream Recovery
          // 结算（完整工具）或丢弃（无完整工具），不会走到这里。
          // 内容安全终止的响应不执行工具：被拦的是整条回复，半截参数不该产生副作用；
          // 未执行的缺口由下方 closeToolPairing 补「未派发」桩，保证 wire 配对完整。
          if (
            hasToolCalls &&
            tools &&
            !streamAborted &&
            !skipToolExecution &&
            !contentSafetyTerminated &&
            !abortSignal?.aborted
          ) {
            try {
              // 执行全部工具（审批由工具 execute 内主动发起——沙盒提权/通用审批服务，
              // 引擎不再预分类挂起；拒绝/超时以 isError tool-result 反馈模型）
              const result = await this.executeToolsAndBuildParts(
                assistantMessage,
                turnId,
                sessionContext,
                abortSignal,
              );
              if (result.toolParts.length > 0) {
                await sessionContext.appendMessages(result.toolParts);
                appendedResults = result.toolParts;
                await sessionContext.publishStream(result.toolEvent!);
                // 工具结果同样计入上下文：落库后补发一次占用快照，
                // 避免长工具执行期间圆环停留在上一次请求的数值。
                await this.publishContextStats(sessionContext, turnId, lastRequestMedia);
              }
              execResult = result;
            } catch (error) {
              // 执行阶段异常（含结果批内空洞等）：就地抛出会穿透本循环 → finalizeTurn 被跳过
              // （回合永不闭合、turn_end 不发），且工具结果一条不落。收敛为业务错误，
              // 配对完整性与回合闭合交给下方收口与循环后的收尾保证。
              const execError =
                error instanceof Error ? error : new Error(String(error));
              this.logger.error(
                `Tool execution failed in agent loop: ${execError.message}`,
                execError.stack,
              );
              businessReason = businessReason ?? "error";
              finalError = finalError ?? execError.message;
            }
          }

          // 收口不变量：已落库的 assistant 声明的每条 tool-call 都必须有结果。
          // 覆盖「未执行」（中止 / 流异常 / 无可用工具）与「执行后仍缺结果」（批内中断、
          // 执行阶段异常）两类残留；未配对的按补桩写入，避免历史在此后每次请求都被上游拒绝。
          if (!skipToolExecution) {
            await this.closeToolPairing(
              assistantMessage,
              appendedResults,
              turnId,
              sessionContext,
              abortSignal?.aborted === true,
            );
          }

          if (execResult && appendedResults.length > 0) {
            if (execResult.followUpUserInput) {
              // 工具转交了用户的话（计划审批反馈）：用户开了口 → 本轮到此结束。
              // 输入随 run() 返回值交回 chat-runner，作为真实用户消息开启新轮次；
              // 不设 needToContinue → 循环自然退出（isNormalFinish 为 false，
              // TURN_STOPPING 拦截器不会在用户拒绝后再注入续跑消息）。
              businessReason = "plan_rejected";
              pendingFollowUpInput = execResult.followUpUserInput;
            } else {
              needToContinue = true;
              // 本迭代真的执行过工具 → 下一次迭代开头就是「工具跑完、该发下一次请求」的边界，
              // 也是 inject 投递唯一合法的交接点。
              if (appendedResults.length > 0) completedToolBatch = true;
            }
          }
        }
      }

      // 轨迹 step 收口（finally 纪律）：
      // 正常完成 / 空消息 / 流异常三条路径在此汇聚统一收口（abort 与溢出重试已各自提前收口）。
      // Token 收敛：主循环 step/end 不写 usage——usage 由 assistant/message.metadata.usage
      // 事实单载体在 assistant/message 上，轨迹投影端从 OUT 区合成。
      // error 只在业务错误（finalError 已设置）时携带——user_cancel 不算 error，
      // 由 turn/finish 的 finishReason 承载。
      if (stepHandle) {
        const snapshot = assembler.snapshot();
        await stepHandle.end({
          finishReason:
            (assistantMessage?.metadata.finishReason as string) ??
            snapshot.finishReason,
          ...(assistantMessage ? { assistantMessageId: messageId } : {}),
          ...(finalError
            ? { error: { name: businessReason ?? "error", message: finalError } }
            : {}),
          ...(lastRequestMedia?.mediaOverlay
            ? { mediaOverlay: lastRequestMedia.mediaOverlay }
            : {}),
          ...(stepOutputContinuation
            ? { outputContinuation: stepOutputContinuation }
            : {}),
        });
        stepHandle = null;
      }

      this.logger.debug(
        `Iteration ${iterationCount} completed. reason: ${assistantMessage?.metadata.finishReason} continue=${needToContinue}`,
      );

      // 【回合拦截器】仅在正常结束时检查
      // 正常结束 = 无业务原因（businessReason 未设置）+ 无 needToContinue + 无 abort
      // 【abort 及时性】每轮结束时立即检查用户停止：
      // 若已 abort（例如工具执行期间被 kill），直接以 user_cancel 结束循环，
      // 不再发起下一轮 LLM 调用，避免等待一次完整 LLM 响应造成的数秒延迟
      if (abortSignal?.aborted) {
        businessReason = "user_cancel";
        needToContinue = false;
      }

      const isNormalFinish =
        !needToContinue && !abortSignal?.aborted && !businessReason;

      if (
        isNormalFinish &&
        interceptorCount < MAX_INTERCEPTOR_ITERATIONS &&
        (await this.runTurnStoppingHook(sessionContext))
      ) {
        interceptorCount++;
        this.logger.log(
          `Turn stopping hook injected hidden message (count=${interceptorCount})`,
        );
        needToContinue = true;
      }

      finalUsage = assistantMessage?.metadata.usage;
    } while (needToContinue);
    } catch (error) {
      loopError = error;
      const loopErrorMessage =
        error instanceof Error ? error.message : String(error);
      const isAbort =
        abortSignal?.aborted === true ||
        (error instanceof Error &&
          (error.name === "AbortError" ||
            error.message.toLowerCase().includes("abort")));

      if (isAbort) {
        businessReason = businessReason ?? "user_cancel";
      } else {
        businessReason = businessReason ?? "error";
        finalError = finalError ?? loopErrorMessage;
      }
      this.logger.error(
        `Agent loop aborted (${businessReason}): ${loopErrorMessage}`,
        error instanceof Error ? error.stack : undefined,
      );
    } finally {
      // 业务层结束原因：完全独立于上游适配器
      // businessReason 在各业务决策点设置（用户中止/计划审批拒绝/超时/限流/异常）
      // 未设置且无异常 → 模型正常结束 → "stop"
      finalFinishReason = businessReason || (loopError ? "error" : "stop");

      // 轨迹兜底收口（finally 纪律）：正常路径已在迭代内收口（幂等 no-op），
      // 这里只覆盖「工具执行抛出等未预期异常直接跳出循环」的孤儿括号。
      if (stepHandle) {
        await stepHandle.end(
          loopError
            ? { error: { name: businessReason ?? "error", message: finalError ?? String(loopError).slice(0, 2000) } }
            : undefined,
        );
        stepHandle = null;
      }

      if (turnId) {
        // 保存结束信息到 Turn 级别 metadata。
        // Token 收敛：usage 聚合不再随 turn/finish 落盘（读侧从 assistant 消息 metadata.usage
        // 累加——前端 TurnItem 已是此实现）；finalUsage 仍随 turn_end SSE 直发（运行时通道）。
        const loopDuration = Date.now() - loopStartTime;
        const finishMeta: Record<string, any> = {
          finishReason: finalFinishReason,
          ...(finalError ? { errorDetail: finalError } : {}),
          ...(sessionContext.getModelConfig().modelName
            ? { modelName: sessionContext.getModelConfig().modelName }
            : {}),
        };

        // 落盘失败不能阻止回合收口：存储层对 EMFILE/ENFILE 已有退避重试，
        // 这里再兜底——finalize 失败只告警，turn_end 仍然发给前端复位工作态。
        try {
          await sessionContext.finalizeTurn(
            turnId,
            loopDuration,
            finishMeta as any,
          );
        } catch (finalizeError: any) {
          this.logger.error(
            `finalizeTurn failed for ${turnId}: ${finalizeError?.message ?? finalizeError}`,
            finalizeError?.stack,
          );
        }

        try {
          await sessionContext.persist();
        } catch (persistError: any) {
          this.logger.warn(
            `persist failed after turn ${turnId}: ${persistError?.message ?? persistError}`,
          );
        }

        // 上下文统计失败不能吞掉 turn_end：前端靠它复位 isWorking。
        let contextStats:
          | Awaited<ReturnType<ISessionContext["getContextStats"]>>
          | undefined;
        try {
          contextStats = await sessionContext.getContextStats();
        } catch (statsError: any) {
          this.logger.warn(
            `getContextStats failed for turn ${turnId}: ${statsError?.message ?? statsError}`,
          );
        }

        // 发送 turn_end 事件:回合级收尾信号,只携带回合级信息(turnId/finishReason/usage/耗时/contextStats),
        // 不携带 Message 内容(content/reasoningContent/messageId 已由 message 级事件承载)。
        // totalDurationMs 与落库的 turn/finish 事件同值（finalizeTurn 的 loopDuration），
        // 前端据此写 turn.metadata，使实时与刷新两条路径的耗时展示同源。
        try {
          await sessionContext.publishStream({
            type: "turn_end",
            turnId,
            finishReason: finalFinishReason,
            error: finalError,
            usage: finalUsage,
            totalDurationMs: loopDuration,
            contextStats: contextStats
              ? {
                  ...contextStats,
                  ...(lastRequestMedia
                    ? { request: toRequestMetrics(lastRequestMedia) }
                    : {}),
                }
              : undefined,
          });
        } catch (publishError: any) {
          this.logger.warn(
            `publish turn_end failed for ${turnId}: ${publishError?.message ?? publishError}`,
          );
        }
      }
    }

    // 原始异常在收口完成后重新抛出：保留 chat-runner 的 error 事件与
    // stopStream("error")；turn_end 已先于 error 到达前端，回合不会静默停住。
    if (loopError) throw loopError;

    return {
      finishReason: finalFinishReason,
      ...(pendingFollowUpInput ? { followUpUserInput: pendingFollowUpInput } : {}),
    };
  }

  /**
   * 记录单次 LLM 请求后的上下文占用快照（小轮次）。
   *
   * 调用时机必须在 assistant 消息 appendMessages 之后：最新 usage 锚点即本次请求，
   * 结果与回合结束的 turn_end.contextStats 同口径。
   * 先落盘 context/stats（意外退出后冷启动可恢复），再实时广播；
   * 任一步失败只影响环形指示器，不能中断 agent loop（否则会跳过 finalizeTurn）。
   */
  private async publishContextStats(
    sessionContext: ISessionContext,
    turnId: string,
    requestMedia?: LLMRequestMediaStats,
  ): Promise<void> {
    try {
      const contextStats = {
        ...(await sessionContext.getContextStats()),
        ...(requestMedia ? { request: toRequestMetrics(requestMedia) } : {}),
      };
      // 持久化锚点：流式中意外退出后，冷启动扫描事件页仍能恢复到本小轮次
      await sessionContext.appendContextStats(turnId, contextStats);
      // 实时广播：前端环形指示器立即更新
      await sessionContext.publishStream({
        type: "context_stats",
        turnId,
        contextStats,
      });
    } catch (error) {
      this.logger.warn(
        `Failed to persist/publish per-request context stats: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * 回合关闭前续跑钩子（HOOKS.TURN_STOPPING，parallel 调度）
   *
   * 在 do...while 循环正常退出后（AI 认为对话可以结束）、回合关闭前执行。
   * 订阅者（如 shell 插件检测后台进程）返回 { kind: 'continue', messages } 时，
   * 合并为一条 hidden user 消息追加，触发新一轮 LLM 调用（turn 停止后 steering）。
   *
   * @param sessionContext 会话上下文
   * @returns 是否注入了续跑消息（true → 触发新一轮 LLM 调用）
   */
  private async runTurnStoppingHook(
    sessionContext: ISessionContext,
  ): Promise<boolean> {
    const decisions = await this.eventBus.parallel<TurnStoppingDecision>(
      HOOKS.TURN_STOPPING,
      { sessionContext } satisfies TurnStoppingPayload,
    );
    const messages = decisions
      .filter((d): d is NonNullable<TurnStoppingDecision> => d != null)
      .flatMap((d) => (d.kind === "continue" ? d.messages : []));

    if (messages.length === 0) return false;

    const interceptorMessageId = sessionContext.generateMessageId();
    await sessionContext.appendMessages([
      {
        id: interceptorMessageId,
        role: "user",
        kind: "model",
        source: { kind: "plugin", plugin: "interceptor" },
        metadata: { hidden: true },
        content: [
          {
            type: "text",
            text: messages.join("\n\n"),
          },
        ],
      },
    ]);
    return true;
  }

  /**
   * 落库前补齐空 toolCallId：上游漏发/缓发时合成稳定 id 并写回块。
   *
   * 时机是契约的一部分——必须在 assistant 消息 appendMessages **之前**：
   * 落库后再合成，事件里的 tool_calls 是空 id，而工具结果携带合成 id，
   * 磁盘上即成为「无 tool 消息回应声明的 tool_call_id」的非法形状（重启后每次请求 400）。
   *
   * @returns 合成的条数（>0 时由调用方告警）
   */
  private ensureToolCallIds(message: Message): number {
    let synthesized = 0;
    for (const block of message.content) {
      if (block.type !== "tool-call" || block.toolCallId) continue;
      block.toolCallId = `call_${crypto.randomUUID()}`;
      synthesized += 1;
    }
    return synthesized;
  }

  /**
   * 收口不变量：已落库的 assistant 声明的每条 tool-call 都必须有工具结果。
   *
   * 未被真实结果覆盖的调用补一条合成结果（isError），覆盖「未执行」（中止 / 流异常 /
   * 无可用工具）与「执行后仍缺结果」（批内中断、执行阶段异常）两类残留：
   * 上游对 wire 形状有硬要求（assistant 的 tool_calls 之后必须有回应它的 tool 消息），
   * 缺口留在历史里会让此后每次请求都 400，且只有冷加载修复（还要有坏行）能救。
   *
   * 永不抛错：补桩失败只告警——本方法在回合收尾前的关键路径上，抛错会跳过
   * finalizeTurn（回合不闭合），代价高于一次补桩失败。
   *
   * @param assistantMessage 本轮已落库的 assistant 消息
   * @param appendedResults 本轮已落库的真实结果消息（未落库的不算）
   * @param aborted 用户中止（文案区分为"请求被中止"而非"中断未派发"）
   */
  private async closeToolPairing(
    assistantMessage: Message,
    appendedResults: Message[],
    turnId: string,
    sessionContext: ISessionContext,
    aborted: boolean,
  ): Promise<void> {
    try {
      const toolCalls = assistantMessage.content.filter(isToolCallBlock);
      if (toolCalls.length === 0) return;

      const paired = new Set<string>();
      for (const message of appendedResults) {
        const callId = toolResultCallIdOf(message);
        if (callId) paired.add(callId);
      }
      const missing = toolCalls.filter((call) => !paired.has(call.toolCallId));
      if (missing.length === 0) return;

      const abortText =
        "<system_reminder>Request aborted by user</system_reminder>";
      const parts: Message[] = missing.map((call) => ({
        id: sessionContext.generateMessageId(),
        role: "tool",
        kind: "model",
        source: { kind: "tool", toolCallId: call.toolCallId },
        metadata: {},
        content: [
          {
            type: "tool-result",
            toolCallId: call.toolCallId,
            name: call.name,
            content: aborted ? abortText : SYNTHETIC_TOOL_INTERRUPTED_TEXT,
            isError: true,
          },
        ],
      }));
      await sessionContext.appendMessages(parts);
      await sessionContext.publishStream({
        type: "tool_calls_response",
        turnId,
        toolCallsResponse: parts.map((message, index) => ({
          messageId: message.id,
          name: missing[index].name,
          content: String(
            (message.content[0] as Extract<ContentBlock, { type: "tool-result" }>)
              .content,
          ),
          toolCallId: missing[index].toolCallId,
          outcome: "error" as const,
        })),
      });
      this.logger.warn(
        `[tool-pairing] session=${sessionContext.sessionId} 回合 ${turnId}: ` +
          `为 ${missing.length} 条无结果的 tool-call 补合成结果 (aborted=${aborted}, ` +
          `calls=${missing.map((c) => c.toolCallId).join(",")})`,
      );
    } catch (error: any) {
      this.logger.error(
        `[tool-pairing] 补合成工具结果失败 session=${sessionContext.sessionId} turn=${turnId}: ${error?.message ?? error}`,
      );
    }
  }

  /**
   * 发布单工具结算事件（live-only）。
   *
   * 与批量 tool_calls_response 分工：本事件只负责「这次调用已返回」的终态信号；
   * 批量事件仍是内容最终权威（messageId / images 物化 / 完整 meta）。前端按
   * toolCallId 幂等合并，先到的单条不会阻止后续批量补全。
   *
   * 发布失败只告警：实时信号缺失不能影响工具批次本身（批量事件仍会补上结果）。
   */
  private async publishToolCallResult(
    sessionContext: ISessionContext,
    turnId: string,
    response: {
      toolCallId?: string;
      name: string;
      content?: string;
      isError?: boolean;
      outcome?: "success" | "error" | "rejected" | "aborted" | "skipped";
      meta?: Record<string, any>;
    },
  ): Promise<void> {
    if (!response.toolCallId) return;
    const outcome = response.outcome ?? (response.isError ? "error" : "success");
    // 单工具事件只做“先让行转终态 + 展示一段正文”的实时信号：大结果（read/job_read
    // 等 exemptFromLargeResult 工具）不在这里全量重发一遍，批量事件仍是完整内容来源。
    const raw = response.content ?? "";
    const content =
      raw.length > AGENT_TOOL_RESULT_EVENT_MAX_CHARS
        ? `${raw.slice(0, AGENT_TOOL_RESULT_EVENT_MAX_CHARS)}\n…`
        : raw;
    try {
      await sessionContext.publishStream({
        type: "tool_call_result",
        turnId,
        toolCallId: response.toolCallId,
        name: response.name,
        content,
        outcome,
        ...(response.meta ? { meta: response.meta } : {}),
      });
    } catch (error: unknown) {
      this.logger.warn(
        `发布 tool_call_result 失败 (${response.toolCallId}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * 执行工具并构建入库数据和事件（不发布，不入库）
   *
   * 由 executeAgentLoop 调用，返回执行结果后由调用方负责发布和 persist。
   * 审批由工具 execute 内主动发起（沙盒提权/通用审批服务原地等待），引擎不再预分类挂起。
   *
   * @param assistantMessage 本轮组装的 assistant 消息（工具调用从 tool-call 内容块读取）
   * @param messageId 本轮消息 id（事件关联字段）
   * @param turnId 本轮回合外壳 id（事件关联字段）
   */
  private async executeToolsAndBuildParts(
    assistantMessage: Message,
    turnId: string,
    sessionContext: ISessionContext,
    abortSignal?: AbortSignal,
  ): Promise<{
    toolParts: Message[];
    toolEvent?: SessionStreamEvent;
    /** 工具转交的用户输入（计划审批反馈）：非空表示本轮应终止 */
    followUpUserInput?: string;
  }> {
    const toolCalls = assistantMessage.content.filter(
      (b): b is Extract<ContentBlock, { type: "tool-call" }> =>
        b.type === "tool-call",
    );
    if (toolCalls.length === 0) return { toolParts: [] };

    // toolCallId 由调用方在落库前保证（ensureToolCallIds）：此处只做不变量断言，
    // 空 id 会产出无法配对的 tool 结果，属调用契约破坏，不静默兜底。
    for (const tc of toolCalls) {
      if (!tc.toolCallId) {
        this.logger.error(
          `[TOOLCALL-ID-MISSING] tool call 进入执行时仍无 toolCallId (name=${tc.name || "(no-name)"})，配对将不完整`,
        );
      }
    }

    // 1. 过滤畸形调用：
    //    - 缺 name → invalidTools 生成错误响应
    //    - 参数不完整（上游流被截断，没收到终态载体）→ skippedTools，绝不执行
    //      （半截 JSON 经 partialParse 可能"可解析但残缺"，拿去跑 write 这类
    //       有副作用的工具等于用错参数落盘，2026-11-17 事故即此）
    const validToolCalls: any[] = [];
    const invalidTools: any[] = [];
    const skippedTools: any[] = [];
    for (const tc of toolCalls) {
      if (!tc || !tc.name) {
        invalidTools.push(tc);
        continue;
      }
      if (tc.argumentsComplete === false) {
        skippedTools.push(tc);
        continue;
      }
      validToolCalls.push(tc);
    }

    // 执行结果收集
    const toolResponses: any[] = [];

    // 参数不完整的工具：配一条明确的"已跳过"结果，让模型知道该操作没执行，
    // 而不是让它以为成功、也不再重试同一份坏参数。
    for (const skipped of skippedTools) {
      const rawLen =
        typeof skipped.arguments === "string" ? skipped.arguments.length : 0;
      this.logger.warn(
        `[tool-args] skipped incomplete tool=${skipped.name} id=${skipped.toolCallId || "(no-id)"} rawLen=${rawLen}（上游流被截断，参数未收齐）`,
      );
      const response = {
        toolCallId: skipped.toolCallId,
        name: skipped.name,
        content: `工具参数在流式传输中被截断（收到 ${rawLen} 字符，JSON 未闭合），本次未执行。请重新调用该工具。`,
        isError: true,
        outcome: "skipped" as const,
      };
      toolResponses.push(response);
      await this.publishToolCallResult(sessionContext, turnId, response);
    }

    // 2. 直接执行全部合法工具调用（同一消息内多工具按 executeBatch 并发）
    if (validToolCalls.length > 0) {
      // 这是进入 JSON.parse 前的原始字符串：块组装/适配器之后、任何降级之前。
      // 与 BlockAssembler 的 [tool-args] 日志对照，可判断参数是在哪一层丢的。
      for (const tc of validToolCalls) {
        this.logger.log(
          `[tool-args] before JSON.parse tool=${tc.name || "(no-name)"} id=${tc.toolCallId || "(no-id)"} rawType=${typeof tc.arguments} raw=${logPreview(tc.arguments)}`,
        );
      }
      const results = await this.toolExecutor.executeBatch(
        validToolCalls.map((tc: any) => ({
          id: tc.toolCallId,
          name: tc.name,
          argumentsComplete: tc.argumentsComplete !== false,
          arguments: (() => {
            try {
              return typeof tc.arguments === "string"
                ? JSON.parse(tc.arguments)
                : tc.arguments;
            } catch (error) {
              this.logger.warn(
                `[tool-args] JSON.parse failed -> {} tool=${tc.name || "(no-name)"} id=${tc.toolCallId || "(no-id)"} raw=${logPreview(tc.arguments)} error=${error instanceof Error ? error.message : String(error)}`,
              );
              return {};
            }
          })(),
        })),
        sessionContext,
        abortSignal,
        (response) => {
          // outcome 在单条结算时就落定，批量构建直接复用同一结论
          response.outcome =
            response.outcome ?? (response.isError ? "error" : "success");
          return this.publishToolCallResult(
            sessionContext,
            turnId,
            response,
          );
        },
      );
      // 结果数组与请求同序（executeBatch 已把空洞补成显式中断结果）；这里再滤一次空槽，
      // 保证下面按 res.toolCallId 建消息的循环不会因 undefined 抛 TypeError（那会丢掉整批结果）
      toolResponses.push(...results.filter((result) => !!result));

      // 结果 outcome 回填到响应事件（瞬态；不写回内容块——块只承载模型产出）。
      // 已有 outcome 必须保留：aborted（用户中止）、skipped（参数残缺/未派发）
      // 不能被粗化成 error，否则批量事件会覆盖掉实时事件已落定的终态。
      for (let i = 0; i < validToolCalls.length; i++) {
        const result = results[i];
        if (result) {
          result.outcome =
            result.outcome ?? (result.isError ? "error" : "success");
        }
      }
    }

    // 缺少 name 的畸形工具调用：生成错误响应反馈给模型，
    // 而不是静默丢弃导致 toolParts 为空、工具循环被直接终止
    for (const invalid of invalidTools) {
      const response = {
        toolCallId: invalid.toolCallId,
        name: "(unknown)",
        content: JSON.stringify({
          success: false,
          message:
            "Invalid tool call: missing tool name. Please call a valid registered tool.",
        }),
        isError: true,
        outcome: "error" as const,
      };
      toolResponses.push(response);
      await this.publishToolCallResult(sessionContext, turnId, response);
    }

    if (toolResponses.length === 0) {
      return { toolParts: [] };
    }

    // 构建 parts（tool 结果消息，三层 Message[]）——
    // 每个工具结果是独立消息（独立 id），与含调用的 assistant 消息 id 无关（独立节点 + callId 关联）。
    // 工具产出图片不拆消息：物化后的 FileRef 内嵌在 tool-result.images，与 name/toolCallId 同块，
    // 图片归属可直接追溯；请求组装边界再派生为隐藏 user 消息（多模态模型）。
    const toolParts: Message[] = [];
    /** 本批工具结果里转交的用户输入（followUpUserInput，取第一个非空） */
    let followUpUserInput: string | undefined;
    // SSE 事件条目：携带独立 tool 结果消息 id（= 入库 tool/result.messageId），与持久化路径一致
    const responseEntries: Array<{
      messageId: string;
      name: string;
      content: string;
      toolCallId: string;
      outcome?: 'success' | 'error' | 'rejected' | 'aborted' | 'skipped';
      images?: FileRef[];
    }> = [];

    for (const res of toolResponses) {
      const toolResultId = sessionContext.generateMessageId();

      // 图片物化：统一进会话 images 目录，FileRef 只落路径指针——
      // 持久化契约：快照/事件日志不存 base64（jsonl-persistence-design §3.3 明确禁止）。
      // 物化结果直接内嵌到 tool-result，不再单独生成隐藏 user 消息。
      let content = res.content ?? "";
      let images: FileRef[] | undefined;
      let files: FileRef[] | undefined;
      if (res.files?.length) {
        const fileRefs: FileRef[] = [];
        const fileFailures: string[] = [];
        for (const file of res.files) {
          // 持久化契约只接受磁盘引用；data: URL（内联 base64）不再支持，避免整段
          // base64 写入 JSONL 并随每轮请求重发。
          if (!file.url || file.url.startsWith("data:")) {
            fileFailures.push(
              `${file.name ?? "file"} (${file.url?.startsWith("data:") ? "inline data URL is not supported" : "missing url"})`,
            );
            continue;
          }
          fileRefs.push({
            mediaType: file.mediaType,
            bytes: typeof file.bytes === "number" ? file.bytes : 0,
            name: file.name,
            url: file.url,
            ...(file.refType ? { refType: file.refType } : {}),
            ...(file.fileExtension ? { fileExtension: file.fileExtension } : {}),
            ...(file.originalPath ? { originalPath: file.originalPath } : {}),
          });
        }
        if (fileRefs.length > 0) files = fileRefs;
        if (fileFailures.length > 0) {
          content = `${content}${content ? "\n" : ""}[file unavailable: ${fileFailures.join("; ")}]`;
        }
      }
      if ((res.images?.length ?? 0) > 0 || (res.imageRefs?.length ?? 0) > 0) {
        const materialized = await this.materializeToolImages(
          sessionContext.sessionId,
          res.images,
          res.imageRefs,
        );
        if (materialized.refs.length > 0) images = materialized.refs;
        if (materialized.failures.length > 0) {
          // 物化彻底失败（如引用路径已失效）：以文本告知模型，避免它以为图已注入
          content = `${content}${content ? "\n" : ""}[image unavailable: ${materialized.failures.join("; ")}]`;
        }
      }

      toolParts.push({
        id: toolResultId,
        role: "tool",
        kind: "model",
        source: { kind: "tool", toolCallId: res.toolCallId },
        metadata: {},
        content: [
          {
            type: "tool-result",
            toolCallId: res.toolCallId,
            name: res.name,
            content,
            isError: !!res.isError,
            ...(images ? { images } : {}),
            ...(files ? { files } : {}),
            ...(res.meta ? { meta: res.meta } : {}),
          },
        ],
      });
      responseEntries.push({
        messageId: toolResultId,
        name: res.name,
        content,
        toolCallId: res.toolCallId,
        outcome: res.outcome,
        ...(images ? { images } : {}),
        ...(res.meta ? { meta: res.meta } : {}),
      });

      // 工具转交的用户输入（计划审批反馈）：只收集不注入——它不属于本轮，
      // 由调用方终止回合后交回 chat-runner，作为**真实用户消息开启新轮次**
      // （在本轮塞隐藏消息会让用户的话在界面上消失、且错误归属到助手轮次）。
      if (!followUpUserInput && res.followUpUserInput?.trim()) {
        followUpUserInput = res.followUpUserInput.trim();
      }
    }

    // 构建 SSE 事件：结果按 toolCallId 关联（对齐回放 tool/result 聚类语义），
    // 不使用 assistant 消息 id 作关联；每个条目携带独立 tool 结果消息 id。
    const toolEvent: SessionStreamEvent = {
      type: "tool_calls_response",
      turnId,
      toolCallsResponse: responseEntries,
    };

    return {
      toolParts,
      toolEvent,
      ...(followUpUserInput ? { followUpUserInput } : {}),
    };
  }

  /**
   * 工具产出图片统一物化进会话 images 目录，产出 FileRef 路径指针。两条入口：
   * - imageRefs：字节已在磁盘（image_view / browser_screenshot）——路径已在本会话
   *   数据目录内（如查看用户上传图）→ 直接转正为自包含引用，零复制；否则转码落副本。
   * - images（base64）：MCP 等线上字节来源的兜底——解码后走同一落盘路径。
   *
   * 持久化契约：快照/事件日志只存路径指针、不存 base64。任何物化失败都不再降级
   * data: URL（含整图 base64 会落 JSONL 并随每轮重发），而是记入 failures 由调用方
   * 追加文本告知模型「图不可用」；任何情况下不抛错、不终止回合。
   */
  private async materializeToolImages(
    sessionId: string,
    images?: ImageContent[],
    imageRefs?: ImageRefContent[],
  ): Promise<{ refs: FileRef[]; failures: string[] }> {
    const refs: FileRef[] = [];
    const failures: string[] = [];

    for (const ref of imageRefs ?? []) {
      try {
        refs.push(await this.materializeImageRef(sessionId, ref));
      } catch (error: any) {
        failures.push(`${ref.url} (${error.message})`);
        this.logger.warn(
          `工具图片不可用，已跳过：${ref.url}：${error.message}`,
        );
      }
    }

    for (const img of images ?? []) {
      try {
        const buf = Buffer.from(img.data, "base64");
        refs.push(await this.materializeImageBuffer(sessionId, buf, "tool-image"));
      } catch (error: any) {
        failures.push(`tool-image (${error.message})`);
        this.logger.warn(`工具图片落盘失败，已跳过：${error.message}`);
      }
    }

    return { refs, failures };
  }

  /** 磁盘引用 → 会话图片：会话目录内直接转正，会话目录外转码落副本 */
  private async materializeImageRef(
    sessionId: string,
    ref: ImageRefContent,
  ): Promise<FileRef> {
    const sessionDir = getSessionDir(sessionId);

    if (ref.refType === "session") {
      // 插件直接引用会话目录内文件（自包含 url：sessions/<id>/...）→ 校验存在后原样转正
      const rel = ref.url.replace(/^sessions\/[^/]+\//, "");
      const physical = path.join(sessionDir, rel);
      const stat = await fs.promises.stat(physical);
      return {
        mediaType: ref.media_type ?? mimeFromExtension(path.extname(physical)),
        bytes: ref.bytes ?? stat.size,
        ...(ref.name ? { name: ref.name } : {}),
        url: ref.url,
        ...(ref.previewUrl ? { previewUrl: ref.previewUrl } : {}),
        refType: "session",
      };
    }

    const insideRel = relativeToSessionDir(sessionDir, ref.url);
    if (insideRel) {
      const stat = await fs.promises.stat(ref.url);
      // 零复制转正的条件：位于 images|previews（上传/物化产物，都已过体积阶梯）且体积
      // 已合身。既有会话图可能来自上传（384KB 预算）或工具物化（150KB 预算）——
      // 取两者较大者作为合身判据，避免查看用户上传图时被再次压缩。
      // 其余情况（其他子目录 / 超体积文件）仍走转码落副本，保证直发模型的引用可控。
      const acceptBytes = Math.max(
        getImageTargetBytes(),
        getToolImageTargetBytes(),
      );
      const isCanonicalImage =
        /^(images|previews)\//.test(insideRel) && stat.size <= acceptBytes;
      if (isCanonicalImage) {
        return {
          mediaType: ref.media_type ?? mimeFromExtension(path.extname(ref.url)),
          bytes: ref.bytes ?? stat.size,
          ...(ref.name ? { name: ref.name } : {}),
          url: `sessions/${sessionId}/${insideRel}`,
          refType: "session",
        };
      }
    }

    const buf = await fs.promises.readFile(ref.url);
    return this.materializeImageBuffer(
      sessionId,
      buf,
      ref.name || path.basename(ref.url),
    );
  }

  /**
   * 字节 → 转码（工具图预算 150KB）→ 落会话 images|previews → session 引用
   * （转码/命名/落盘统一在 SessionImageStore，browser-script 截图复用同一实现）
   */
  private async materializeImageBuffer(
    sessionId: string,
    buf: Buffer,
    baseName: string,
  ): Promise<FileRef> {
    const { ref } = await this.sessionImages.save(sessionId, buf, { baseName });
    return ref;
  }
}
