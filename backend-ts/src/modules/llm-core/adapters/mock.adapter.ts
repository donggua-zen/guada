import { Injectable, Logger } from "@nestjs/common";
import { IProtocolAdapter } from "./base.adapter";
import {
  ProviderConfig,
  ConnectionTestResult,
  RemoteModel,
} from "../types/provider.types";
import {
  LLMCompletionParams,
  StreamChunk,
  StreamUsage,
} from "../types/llm.types";

import {
  UpstreamRateLimitError,
  UpstreamNetworkError,
  UpstreamRequestError,
} from "../utils/upstream-errors";

/**
 * Mock 适配器 — 用于测试超时、429、网络错误等异常场景
 *
 * 根据模型名控制行为：
 * - mock-normal: 正常流式输出文本
 * - mock-timeout: 接受连接但不发送任何数据（触发 idle timeout）
 * - mock-429: 返回 429 限流错误
 * - mock-network-error: 模拟网络连接失败
 * - mock-error-500: 返回 500 服务器内部错误
 *
 * 模型名可带后缀控制行为变体，如 mock-normal-slow 表示慢速流式输出
 */
// @Injectable() 不可省：emitDecoratorMetadata 只在类上有装饰器时才产出
// design:paramtypes。当前无构造参数故暂无实害，但缺装饰器会让"将来加依赖"
// 变成静默失败（Nest 零参构造），故一并补上。
@Injectable()
export class MockAdapter implements IProtocolAdapter {
  readonly protocol = "mock";
  readonly displayName = "Mock";
  readonly capabilities = {
    streaming: true,
    nativeToolResultMedia: [] as const,
  };
  private readonly logger = new Logger(MockAdapter.name);

  /** 记录每个模型名当前的尝试次数，用于 mock-429-N 行为 */
  private attemptCounters = new Map<string, number>();

  async testConnection(_config: ProviderConfig): Promise<ConnectionTestResult> {
    return { success: true, message: "Mock provider — always connected" };
  }

  async syncRemoteModels(_config: ProviderConfig): Promise<RemoteModel[]> {
    return [];
  }

  async *chatCompletion(
    params: LLMCompletionParams,
  ): AsyncGenerator<StreamChunk> {
    const model = params.model;
    const behavior = this.parseBehavior(model);

    this.logger.log(`Mock adapter called: model=${model}, behavior=${behavior.type}`);

    try {
      switch (behavior.type) {
        case "normal":
          yield* this.simulateNormalStream(behavior.slow);
          break;

        case "timeout":
          // 模拟服务器接受连接但永不响应
          // 超时由 LLMService 统一处理，通过 abortSignal 触发
          await this.hangForever(params.abortSignal);
          break;

        case "429": {
          // mock-429-N: 前 N 次返回 429，第 N+1 次正常输出（测试重试后恢复）
          const failCount = behavior.attempt ?? 1;
          const current = this.attemptCounters.get(model) ?? 0;
          this.attemptCounters.set(model, current + 1);

          if (current < failCount) {
            this.logger.log(`Mock 429: attempt ${current + 1}/${failCount} (will fail)`);
            throw this.createRateLimitError(current + 1);
          }

          // 达到失败次数后，正常输出并重置计数器
          this.logger.log(`Mock 429: attempt ${current + 1} — recovering with normal response`);
          this.attemptCounters.delete(model);
          yield* this.simulateNormalStream(false);
          break;
        }

        case "network_error":
          throw this.createNetworkError();

        case "error_500":
          throw this.createServerError();

        default:
          yield* this.simulateNormalStream(false);
      }
    } finally {
      // cleanup handled by LLMService
    }
  }

  /**
   * 解析模型名，提取行为类型和参数
   *
   * 支持的模型名格式：
   * - mock-normal / mock-normal-slow
   * - mock-timeout
   * - mock-429 / mock-429-3 (第3次才成功，前2次429)
   * - mock-network-error
   * - mock-error-500
   */
  private parseBehavior(
    model: string,
  ): {
    type: "normal" | "timeout" | "429" | "network_error" | "error_500";
    slow?: boolean;
    attempt?: number;
  } {
    const lower = model.toLowerCase();

    if (lower.startsWith("mock-timeout")) {
      return { type: "timeout" };
    }

    if (lower.startsWith("mock-429")) {
      // mock-429-3 = 返回429（测试重试，不会成功）
      const match = lower.match(/mock-429-(\d+)/);
      return { type: "429", attempt: match ? parseInt(match[1], 10) : 1 };
    }

    if (lower.startsWith("mock-network-error")) {
      return { type: "network_error" };
    }

    if (lower.startsWith("mock-error-500")) {
      return { type: "error_500" };
    }

    // 默认正常，支持 -slow 后缀
    return { type: "normal", slow: lower.includes("slow") };
  }

  /**
   * 模拟正常流式输出（规范词表：block_start → text_delta* → block_end → usage → finish）
   */
  private async *simulateNormalStream(
    slow: boolean,
  ): AsyncGenerator<StreamChunk> {
    const text = "这是一条来自 Mock 供应商的测试消息。用于验证流式输出、超时重试等机制是否正常工作。";
    const chunks = text.split("");
    const usage: StreamUsage = {
      promptTokens: 10,
      completionTokens: 30,
      totalTokens: 40,
    };

    yield { type: "block_start", index: 0, blockType: "text" };
    for (const char of chunks) {
      yield { type: "text_delta", index: 0, text: char };

      if (slow) {
        await new Promise((r) => setTimeout(r, 100));
      } else {
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    yield {
      type: "block_end",
      index: 0,
      block: { type: "text", text },
    };
    yield { type: "usage", usage };
    yield { type: "finish", finishReason: "stop" };
  }

  /**
   * 模拟服务器挂起 — 永不返回数据
   * 超时由 LLMService 统一处理，通过 abortSignal 触发 abort
   */
  private async hangForever(abortSignal?: AbortSignal): Promise<void> {
    return new Promise((_, reject) => {
      if (abortSignal) {
        abortSignal.addEventListener("abort", () => {
          reject(new Error("LLM stream idle timeout"));
        }, { once: true });
      }
      // 不 resolve，不 reject（除非被 abort）
      // idle timeout controller 会触发 abort
    });
  }

  /**
   * 创建 429 限流错误
   */
  private createRateLimitError(_attempt: number): UpstreamRateLimitError {
    return new UpstreamRateLimitError(
      "429 Too Many Requests (mock rate limit)",
      undefined,
      2000, // retryAfterMs
    );
  }

  /**
   * 创建网络错误
   */
  private createNetworkError(): UpstreamNetworkError {
    return new UpstreamNetworkError(
      "fetch failed: connect ECONNREFUSED 127.0.0.1:443",
    );
  }

  /**
   * 创建 500 服务器内部错误
   */
  private createServerError(): UpstreamNetworkError {
    return new UpstreamNetworkError(
      "Internal Server Error (mock 500)",
      undefined,
      500,
    );
  }
}
