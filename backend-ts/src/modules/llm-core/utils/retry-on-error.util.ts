/**
 * Unified retry-on-error utilities for LLM calls.
 *
 * Replaces the adapter-level `retryOn429` with a higher-level retry mechanism
 * in AgentEngine that handles timeout, rate-limit, and network errors uniformly.
 * The key difference: this module provides classification + delay computation
 * so that the caller (AgentEngine) can yield SSE `retry` events to the frontend
 * between attempts.
 */

import { Logger } from "@nestjs/common";
import {
  UpstreamError,
  UpstreamTimeoutError,
  UpstreamRateLimitError,
  UpstreamNetworkError,
  UpstreamRequestError,
  UpstreamResponseFailedError,
  UpstreamStreamTruncatedError,
} from "./upstream-errors";
import { getRetryAfterFromError } from "./retry.util";
import { createAbortError } from "./abort-error.util";

// 统一的中止错误工厂（复用，避免各层 new Error("AbortError") 导致 name 判断失效）
export { createAbortError };

// ==================== Types ====================

export type RetryableErrorType = "timeout" | "rate_limited" | "network_error";

export interface RetryInfo {
  attempt: number; // 1-based: this is the Nth retry (not the initial attempt)
  errorType: RetryableErrorType;
  delayMs: number;
  errorMessage: string;
}

export interface RetryConfig {
  maxRetries: number;
  abortSignal?: AbortSignal;
}

// ==================== Constants ====================

/**
 * 主对话循环可重试错误（限流/超时/网络）的统一重试预算。
 * 前端提示「正在重试 N/M 次」中的 M 即来自此值。
 */
export const DEFAULT_LLM_MAX_RETRIES = 10;

const BASE_DELAY_MS = 2000;
const MAX_DELAY_MS = 18000;
const MAX_RETRY_AFTER_MS = 60_000;

// HTTP status codes that should NOT be retried (request is fundamentally broken)
const NON_RETRYABLE_STATUS = new Set([400, 401, 403, 404, 422]);

// 无 HTTP status 的超时错误码（undici）
const TIMEOUT_ERROR_CODES = new Set([
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

// 无 HTTP status 的网络错误码（undici / Node / SDK 都可能使用）
const NETWORK_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "UND_ERR_SOCKET",
]);

// 消息兜底：部分 SDK（如 OpenAI 的 APIConnectionTimeoutError）没有
// code/status，只能从 message 判断；adapter 未包装时也要能重试。
const TIMEOUT_MESSAGE_RE = /timed?\s*out|timeout/i;
const NETWORK_MESSAGE_RE =
  /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|fetch failed|connection (?:error|failed|refused|reset)/i;

// ==================== Shared utilities ====================

/**
 * undici 流中断裸 TypeError：`TypeError: terminated` 在部分断开路径没有
 * cause/cause.code（只剩 undici 栈），仅按错误码会漏判成普通业务错误。
 * 这里兜底识别「TypeError + message=terminated + undici/openai 流栈或有 socket cause」。
 */
export function isUndiciTerminatedError(error: any): boolean {
  if (!error || typeof error !== "object") return false;
  if (error.name !== "TypeError") return false;
  const message = typeof error.message === "string" ? error.message.trim() : "";
  if (message !== "terminated") return false;
  const cause = error.cause;
  if (cause && typeof cause === "object") {
    if (cause.code === "UND_ERR_SOCKET" || cause.name === "SocketError") {
      return true;
    }
  }
  const stack = typeof error.stack === "string" ? error.stack : "";
  return /undici|node:internal\/deps\/undici|openai[\\/]core[\\/]streaming/.test(
    stack,
  );
}

/**
 * 归一化传输层裸错误（adapter 兜底入口）。
 *
 * 流中断时 undici 抛裸 TypeError（如 "terminated"，cause.code=UND_ERR_SOCKET），
 * 不经过 OpenAI SDK 的 APIError 包装，adapter 的 instanceof 分支接不住会原样上抛，
 * 最终以 message="terminated" 透传到前端。这里按 error.code / cause.code 命中
 * 传输错误码集合，包成类型化的 Upstream* 错误；无法识别的错误原样返回。
 */
export function normalizeTransportError(error: any): any {
  if (!error || typeof error !== "object") return error;

  // 用户中止（含 SDK 的 APIUserAbortError）不是传输故障，不能标成网络错误。
  // 必须早于 `instanceof UpstreamError` 的早退：上游错误可能把 AbortError 包在
  // cause 里（adapter 把 SDK 错误二次包装），若先返回 Upstream* 就会丢掉中止语义，
  // 后续 classifyError 会把它当可重试网络错误。
  if (isUserAbort(error)) {
    return error;
  }

  if (error instanceof UpstreamError) return error;

  const code = error.code ?? error.cause?.code;
  if (typeof code === "string" && TIMEOUT_ERROR_CODES.has(code)) {
    return new UpstreamTimeoutError(
      `LLM API 连接超时: ${error.cause?.message || error.message}`,
      error,
    );
  }
  if (typeof code === "string" && NETWORK_ERROR_CODES.has(code)) {
    return new UpstreamNetworkError(
      `LLM API 连接中断: ${error.cause?.message || error.message}`,
      error,
    );
  }
  if (isUndiciTerminatedError(error)) {
    return new UpstreamNetworkError(
      `LLM API 连接中断: ${error.cause?.message || error.message}`,
      error,
    );
  }
  return error;
}

/**
 * 识别用户主动中止（含被包装进 cause 的情况）。
 *
 * 中止的判定必须在任何"可重试上游错误"判定之前：SDK 被 abort 时流会"干净"结束，
 * 若不先认出中止，就会被当成上游断流/网络错误而自动重试，违背用户意图。
 */
export function isUserAbort(error: any): boolean {
  if (!error || typeof error !== "object") return false;

  // 顶层已是明确的超时结论 → 不是用户中止，不再沿 cause 找 AbortError。
  // 空闲超时（stream-timeout.util）是通过 abort 内部 controller 打断 SDK 的，
  // SDK 抛出的 AbortError 会作为 cause 挂在 UpstreamTimeoutError 上；若继续沿
  // cause 走，会把「上游 180s 没数据」误判成「用户点了停止」，恢复层直接终止
  // 而不重试。用户中止不会被包装成 UpstreamTimeoutError——所有构造点都是
  // 空闲超时 / SDK 连接超时（见 stream-timeout.util.ts、llm.service.ts、
  // 各 adapter 的 APIConnectionTimeoutError 分支）。
  if (error instanceof UpstreamTimeoutError) return false;

  let cur: any = error;
  for (let depth = 0; cur && depth < 4; depth += 1) {
    if (cur.name === "AbortError" || cur.name === "APIUserAbortError") {
      return true;
    }
    cur = cur.cause;
  }
  return false;
}

/**
 * Exponential backoff delay with ±20% jitter.
 */
export function computeBackoffDelay(attempt: number): number {
  const delay = Math.min(BASE_DELAY_MS * Math.pow(2, attempt), MAX_DELAY_MS);
  const jitter = delay * 0.2 * (Math.random() * 2 - 1);
  return Math.round(delay + jitter);
}

/**
 * Compute retry delay: prefer Retry-After header, fall back to exponential backoff.
 * Capped at MAX_RETRY_AFTER_MS.
 */
export function computeRetryDelayMs(attempt: number, error: any): number {
  const headerDelay = getRetryAfterFromError(error);
  const computedDelay = computeBackoffDelay(attempt);
  return Math.min(headerDelay ?? computedDelay, MAX_RETRY_AFTER_MS);
}

/**
 * Cancelable sleep — rejects immediately if abortSignal fires during wait.
 */
export function retrySleep(ms: number, abortSignal?: AbortSignal): Promise<void> {
  if (abortSignal?.aborted) {
    return Promise.reject(createAbortError("LLM request aborted"));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError("LLM request aborted"));
    };
    abortSignal?.addEventListener("abort", onAbort, { once: true });
  });
}

// ==================== Error classification ====================

/**
 * Classify an error into a retryable category, or return null if not retryable.
 *
 * - `timeout`: stream idle timeout, SDK timeout, or message contains "timeout"/"timed out"
 * - `rate_limited`: RateLimitError instance or HTTP 429
 * - `network_error`: fetch/connection failures, ECONNRESET, ECONNREFUSED, ETIMEDOUT, 5xx, etc.
 * - null: not retryable (user abort, 4xx client errors)
 *
 * @param error The error from adapter/SDK
 * @param streamTc Optional stream timeout controller to check for idle timeout
 */
export function classifyError(
  error: any,
  isIdleTimeout?: () => boolean,
): RetryableErrorType | null {
  if (!error) return null;

  // 0. 用户中止永远不重试，且必须早于任何 Upstream* 判定：
  //    adapter 可能把 AbortError 包进 Upstream* 的 cause，若先判父类会把中止
  //    当成可重试网络错误（用户点停止后反而自动重试）。
  if (isUserAbort(error)) {
    return null;
  }

  // 1. Upstream typed exceptions — thrown by adapters
  if (error instanceof UpstreamResponseFailedError) {
    // 协议级 failed 事件：是否重试由 adapter 的结构化结论决定。
    return error.retryable ? "network_error" : null;
  }
  if (error instanceof UpstreamStreamTruncatedError) {
    // 上游流在无终止事件的情况下结束：可丢弃半截内容后重试。
    return error.discardable ? "network_error" : null;
  }
  if (error instanceof UpstreamTimeoutError) {
    return "timeout";
  }
  if (error instanceof UpstreamRateLimitError) {
    return "rate_limited";
  }
  if (error instanceof UpstreamNetworkError) {
    return "network_error";
  }
  if (error instanceof UpstreamRequestError) {
    return null; // Non-retryable client error
  }

  // 2. Idle timeout (when adapter didn't wrap it — safety net)
  if (isIdleTimeout?.()) {
    return "timeout";
  }

  // 3. User abort — never retry（name 兜底，覆盖非对象/字符串错误）
  if (error.name === "AbortError") {
    return null;
  }

  // 4. Connection errors — by error.code (including the underlying cause)
  const code = error.code ?? error.cause?.code;
  if (typeof code === "string" && TIMEOUT_ERROR_CODES.has(code)) {
    return "timeout";
  }
  if (typeof code === "string" && NETWORK_ERROR_CODES.has(code)) {
    return "network_error";
  }

  // 5. HTTP status codes — 429 已在 step 2 处理，这里处理 5xx 和 4xx
  const status = error.status ?? error.statusCode;
  if (status === 429) {
    return "rate_limited";
  }
  if (status && NON_RETRYABLE_STATUS.has(status)) {
    return null; // 4xx client errors — not retryable
  }
  if (status && status >= 500 && status < 600) {
    return "network_error"; // 5xx server errors — retryable
  }

  // 6. Message fallback — SDKs without typed connection errors, or adapters
  //    that rethrow the raw fetch error (e.g. "Request timed out.",
  //    "Connect Timeout Error", "fetch failed").
  const message = `${error.message ?? ""} ${error.cause?.message ?? ""}`;
  if (TIMEOUT_MESSAGE_RE.test(message)) {
    return "timeout";
  }
  if (NETWORK_MESSAGE_RE.test(message)) {
    return "network_error";
  }

  return null;
}

/**
 * 传输层重试分类：一旦已经产生了可见输出，传输层不再重试，全部交给
 * Core Stream Recovery。`hasVisibleOutput` 由 agent-engine 的流消费器计算。
 */
export function classifyTransportError(
  error: any,
  hasVisibleOutput: boolean,
): RetryableErrorType | null {
  if (hasVisibleOutput) return null;
  return classifyError(error);
}

// ==================== Retry info formatting ====================

/**
 * Build a human-readable retry message for SSE event.
 */
export function buildRetryMessage(errorType: RetryableErrorType, attempt: number, maxRetries: number): string {
  const reasonText: Record<RetryableErrorType, string> = {
    timeout: "连接超时",
    rate_limited: "请求被限流",
    network_error: "网络错误",
  };
  return `${reasonText[errorType]}，正在重试 ${attempt}/${maxRetries} 次...`;
}

/**
 * 检测"上下文窗口溢出"错误。
 *
 * 这类错误不可通过退避重试解决，正确动作是强制压缩上下文后重试请求
 * （见 agent-engine 溢出恢复路径）。各 provider 的错误形态不同，这里按
 * error.code / 错误消息关键词做启发式识别。
 */
export function isContextWindowExceeded(error: any): boolean {
  if (!error) return false;

  const code = error?.code ?? error?.error?.code ?? error?.error?.error?.code;
  if (typeof code === "string") {
    const c = code.toLowerCase();
    if (
      c.includes("context_length") ||
      c.includes("contextlength") ||
      c.includes("context_window") ||
      c.includes("contextwindow") ||
      c.includes("max_context")
    ) {
      return true;
    }
  }

  const rawMessages = [
    error?.message,
    error?.error?.message,
    error?.error?.error?.message,
    typeof error === "string" ? error : undefined,
  ].filter(Boolean);
  const msg = rawMessages.join(" ").toLowerCase();
  return (
    msg.includes("maximum context length") ||
    msg.includes("context length exceeded") ||
    msg.includes("context window") ||
    // 第三方网关文案（如 easyapi）："Input exceeds the context limit (1048568 tokens).
    // Please shorten the input."——不含上述任何关键词，必须单独覆盖，否则溢出恢复不会触发。
    msg.includes("context limit") ||
    msg.includes("prompt is too long") ||
    msg.includes("too many tokens") ||
    msg.includes("token limit") ||
    msg.includes("max context")
  );
}

/**
 * 检测「请求体过大」错误（HTTP 413 / payload too large）。
 *
 * 与上下文窗口溢出不同：token 数可能远未达窗口，但 base64 图片等媒体把 HTTP body
 * 撑过了 provider 或中间网关的限制。退避重试无用、压缩历史也未必有效（图片张数在
 * 保留尾内），正确动作是收紧请求级媒体预算后重试一次
 * （见 compaction-coordinator 的 request_error 恢复路径）。
 */
export function isPayloadTooLarge(error: any): boolean {
  if (!error) return false;

  const status =
    error?.status ?? error?.statusCode ?? error?.response?.status ?? error?.error?.status;
  if (status === 413) return true;

  const code = error?.code ?? error?.error?.code ?? error?.error?.error?.code;
  if (typeof code === "string") {
    const c = code.toLowerCase();
    if (
      c.includes("payload_too_large") ||
      c.includes("payloadtoolarge") ||
      c.includes("request_too_large") ||
      c.includes("requestentitytoolarge") ||
      c.includes("entity_too_large") ||
      c === "413"
    ) {
      return true;
    }
  }

  const rawMessages = [
    error?.message,
    error?.error?.message,
    error?.error?.error?.message,
    typeof error === "string" ? error : undefined,
  ].filter(Boolean);
  const msg = rawMessages.join(" ").toLowerCase();
  return (
    msg.includes("payload too large") ||
    msg.includes("request entity too large") ||
    msg.includes("request body too large") ||
    msg.includes("request body is too large") ||
    msg.includes("entity too large") ||
    msg.includes("content too large") ||
    msg.includes("body size limit") ||
    msg.includes("body exceeded") ||
    msg.includes("exceeds the maximum allowed size") ||
    // Anthropic 侧：「request_too_large」
    msg.includes("request_too_large")
  );
}

/**
 * 检测「工具调用配对非法」错误（上游对 wire 形状的硬校验）。
 *
 * 触发条件：assistant 消息声明了 tool_calls，但后面没有回应其 tool_call_id 的
 * tool 消息（或数量不足）。成因是历史被写脏——assistant 与其工具结果分两批落盘，
 * 中间中断即留下悬空调用（见 agent-engine 的 closeToolPairing 收口）。
 *
 * 这类错误退避重试无用（重试发的是同一份历史），正确动作是修复历史里的悬空调用后
 * 重试一次（见 compaction-coordinator 的配对恢复路径）；请求侧还有 tool-pairing.guard
 * 兜底，正常情况下此错误不该再出现，命中即为诊断信号。
 */
export function isToolPairingInvalid(error: any): boolean {
  if (!error) return false;

  const rawMessages = [
    error?.message,
    error?.error?.message,
    error?.error?.error?.message,
    typeof error === "string" ? error : undefined,
  ].filter(Boolean);
  const msg = rawMessages.join(" ").toLowerCase();

  return (
    // OpenAI / DeepSeek / 三方网关（Console Go）实测文案
    msg.includes("insufficient tool messages") ||
    msg.includes("must be followed by tool messages") ||
    // 变体：tool 消息本身缺失或无法关联（Anthropic / Gemini 侧措辞）
    msg.includes("tool_calls") &&
      (msg.includes("tool_call_id") || msg.includes("tool_use")) &&
      (msg.includes("must be") || msg.includes("missing") || msg.includes("insufficient"))
  );
}

// ==================== Core retry loop ====================
/**
 * Execute an async function with retry on timeout/rate_limited/network_error.
 *
 * The caller provides `onRetry` callback to yield SSE events between attempts.
 * Unlike `retryOn429`, this function does NOT swallow the final error — it
 * throws after all retries are exhausted, letting the caller handle it.
 *
 * @param fn The function to execute (returns the value or throws)
 * @param options.logger Logger instance
 * @param options.maxRetries Max retry attempts (default 3)
 * @param options.abortSignal Cancel signal
 * @param options.onRetry Called before each retry with RetryInfo (for SSE event)
 * @param options.onBeforeAttempt Called before each attempt (for idle timer reset)
 */
export async function executeWithRetry<T>(
  fn: () => Promise<T>,
  options: {
    logger: Logger;
    context: string;
    maxRetries?: number;
    abortSignal?: AbortSignal;
    onRetry?: (info: RetryInfo) => void;
    onBeforeAttempt?: () => void;
  },
): Promise<T> {
  const { logger, context, maxRetries = 3, abortSignal, onRetry, onBeforeAttempt } = options;
  let lastError: any;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    onBeforeAttempt?.();
    try {
      return await fn();
    } catch (error: any) {
      lastError = error;

      // User abort — never retry, rethrow immediately
      if (error.name === "AbortError" && !options.onBeforeAttempt) {
        throw error;
      }

      const errorType = classifyError(error);

      if (!errorType) {
        throw error; // Not retryable
      }

      if (attempt >= maxRetries) {
        logger.warn(
          `[${context}] ${errorType} 重试已达上限 (${maxRetries}次)，放弃重试`,
        );
        throw error; // Rethrow — caller handles final error
      }

      const delayMs = computeRetryDelayMs(attempt, error);
      const retryInfo: RetryInfo = {
        attempt: attempt + 1,
        errorType,
        delayMs,
        errorMessage: error.message,
      };

      logger.warn(
        `[${context}] ${errorType} (attempt ${attempt + 1}/${maxRetries}), ` +
        `等待 ${Math.round(delayMs)}ms 后重试: ${error.message?.substring(0, 200)}`,
      );

      onRetry?.(retryInfo);

      await retrySleep(delayMs, abortSignal);
    }
  }

  // Should not reach here, but just in case
  throw lastError;
}

/**
 * 检测 Anthropic thinking signature 被上游拒绝的错误。
 *
 * 触发条件：HTTP 400 + 窄化的文案匹配。典型文案：
 * - "Invalid `signature` in `thinking` block. The block is bound to a different conversation."
 * - "This thinking block was not created in this conversation."
 * - "thinking block cannot be modified" / "redacted_thinking ... invalid signature"
 *
 * 这类错误退避重试无用：必须去掉历史签名后重建请求（adapter 内一次性修复）。
 * 刻意不把任意 400 / thinking budget 错误当作可修复，避免误删历史。
 */
export function isInvalidThinkingSignatureError(error: any): boolean {
  if (!error) return false;
  if (readErrorHttpStatus(error) !== 400) return false;

  const text = collectErrorText(error).toLowerCase();
  if (!text) return false;
  const plain = text.replaceAll("`", "");

  if (plain.includes("signature in thinking block")) return true;
  if (text.includes("bound to a different conversation")) return true;
  if (text.includes("not created in this conversation")) return true;

  const namesThinking =
    plain.includes("thinking block") ||
    text.includes("`thinking`") ||
    text.includes("redacted_thinking");
  const namesSignature =
    plain.includes("cannot be modified") || plain.includes("invalid signature");
  return namesThinking && namesSignature;
}

function readErrorHttpStatus(error: any): number | undefined {
  let cursor: any = error;
  for (let depth = 0; cursor && depth < 4; depth++) {
    const status =
      cursor.status ?? cursor.statusCode ?? cursor.response?.status;
    if (typeof status === "number") return status;
    cursor = cursor.cause;
  }
  return undefined;
}

function collectErrorText(error: any): string {
  const parts: string[] = [];
  let cursor: any = error;
  for (let depth = 0; cursor && depth < 4; depth++) {
    if (typeof cursor === "string") {
      parts.push(cursor);
      break;
    }
    if (typeof cursor.message === "string") parts.push(cursor.message);
    if (typeof cursor.error?.message === "string") {
      parts.push(cursor.error.message);
    }
    const responseMessage = cursor.response?.data?.error?.message;
    if (typeof responseMessage === "string") parts.push(responseMessage);
    cursor = cursor.cause;
  }
  return parts.join(" ");
}
