/**
 * 会话级 Token 计量服务
 *
 * 统一消息级 token 估算入口：
 * - **无缓存**：每次估算直接委托 TokenizerService 计数，不持有任何会话状态。
 *   历史包袱（v1.4 移除）：曾按 contentId 做块级会话缓存，要求"任何就地改写消息内容的
 *   操作之后必须精确失效对应块"。而 prune / compaction 的改写点分散在多个层级，
 *   该契约被绕过时不会报错，只会静默返回过期估算并直接扭曲压缩判据
 *   （典型后果：一级裁剪后的重测读到裁剪前的数值 → 级联触发本不必要的二级摘要）。
 *   缓存的收益（省 tiktoken 计数）远小于它给架构带来的隐性约束，故整体移除；
 *   待写路径完全收敛到会话层、快照增量更新稳定后，再重新设计缓存层。
 * - 精确真值仍由 provider usage 驱动（JsonlSessionContext.usageAnchor），本服务仅作估算/投影
 * - estimatePerMessage 输出逐消息 token（供上下文占用率/UI 展示扩展）
 *
 * 无状态：本服务为纯计算服务，方法首参 sessionId 仅为兼容既有调用签名而保留，
 * 不参与任何计算，将来重新引入会话级缓存时可零改动恢复。
 */
import { Injectable } from '@nestjs/common';
import { TokenizerService } from '../../common/utils/tokenizer.service';
import { kbRefsToText } from '../../common/utils/kb-ref.util';
import {
  readReplayReasoningItems,
  reasoningSummaryText,
} from '../llm-core/thinking/reasoning-relay';
import type {
  Message,
  Turn,
  ContentBlock,
  ReasoningReplayItem,
} from '../../common/types/conversation.types';

@Injectable()
export class TokenMeterService {
  constructor(private readonly tokenizer: TokenizerService) {}

  /** 估算一组消息的 token 数 */
  async estimateMessages(
    _sessionId: string,
    modelName: string,
    messages: Message[],
  ): Promise<number> {
    let total = 0;
    for (const msg of messages) {
      total += await this.estimateMessage(modelName, msg);
    }
    return total;
  }

  /** 估算一组回合的 token 数（只算可见回合，含 visible/hidden 过滤） */
  async estimateTurns(
    _sessionId: string,
    modelName: string,
    turns: Turn[],
  ): Promise<number> {
    let total = 0;
    for (const turn of turns) {
      if (!turn.visible) continue;
      if (turn.metadata?.hidden === true) continue;
      for (const msg of turn.messages) {
        total += await this.estimateMessage(modelName, msg);
      }
    }
    return total;
  }

  /** 逐消息估算（返回每消息 token，供上下文占用率/UI 展示） */
  async estimatePerMessage(
    _sessionId: string,
    modelName: string,
    messages: Message[],
  ): Promise<Array<{ id: string; tokens: number }>> {
    const out: Array<{ id: string; tokens: number }> = [];
    for (const msg of messages) {
      out.push({
        id: msg.id,
        tokens: await this.estimateMessage(modelName, msg),
      });
    }
    return out;
  }

  /**
   * 纯文本 token 估算（委托 tokenizer）。
   * useCache 默认 false：本服务无缓存，避免一次性文本挤占全局文本缓存名额。
   */
  estimateTextTokens(
    modelName: string,
    text: string,
    useCache = false,
  ): Promise<number> {
    return this.tokenizer.countTextTokens(modelName, text, useCache);
  }

  /**
   * 单消息估算：
   * - 普通消息：逐 ContentBlock 累计（含 reasoning 摘要块）；
   * - 带 reasoning 回放条目（OpenAI Responses 的 reasoningItems）的消息：
   *   reasoning 摘要块属于同一 reasoning item，不单独计数；reasoning 成本按 provider usage 代理
   *   （reasoningTokens → completionTokens − 可见非推理输出 → 仅可见摘要），
   *   **绝不对 encrypted_content 的 base64 密文做 tiktoken 计数**——密文没有本地明文，
   *   provider 的内容计费也不是按 base64 字符分词的。
   */
  private async estimateMessage(
    modelName: string,
    msg: Message,
  ): Promise<number> {
    const replayItems =
      msg.role === 'assistant' ? readReplayReasoningItems(msg) : [];
    const hasReplayReasoning = replayItems.length > 0;

    let visibleNonReasoning = 0;
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (hasReplayReasoning && block.type === 'reasoning') continue;
        visibleNonReasoning += await this.countBlock(modelName, block);
      }
    }
    if (!hasReplayReasoning) return visibleNonReasoning;

    return (
      visibleNonReasoning +
      (await this.estimateReplayReasoningTokens(
        modelName,
        msg,
        replayItems,
        visibleNonReasoning,
      ))
    );
  }

  /**
   * 估算 reasoning 回放条目的输入成本（provider 按原始思考内容计费，本地无明文）：
   * 1. provider 返回的 usage.reasoningTokens（原始 reasoning token 数）；
   * 2. usage.completionTokens − 可见非推理输出（completion 包含隐藏 reasoning + 可见输出）；
   * 3. 无 usage 的旧数据：只计可见摘要文本（reasoning 块 / reasoningItems.summary），绝不数密文。
   */
  private async estimateReplayReasoningTokens(
    modelName: string,
    msg: Message,
    replayItems: ReasoningReplayItem[],
    visibleNonReasoning: number,
  ): Promise<number> {
    const usage = msg.metadata?.usage;
    const reasoningTokens = usage?.reasoningTokens;
    if (
      typeof reasoningTokens === 'number' &&
      Number.isFinite(reasoningTokens) &&
      reasoningTokens >= 0
    ) {
      return reasoningTokens;
    }
    const completionTokens = usage?.completionTokens;
    if (
      typeof completionTokens === 'number' &&
      Number.isFinite(completionTokens) &&
      completionTokens >= 0
    ) {
      return Math.max(0, completionTokens - visibleNonReasoning);
    }
    return this.estimateReplaySummaryTokens(modelName, msg, replayItems);
  }

  /** 无 usage 回退：只计可见 reasoning 摘要文本（不含 encrypted_content） */
  private async estimateReplaySummaryTokens(
    modelName: string,
    msg: Message,
    replayItems: ReasoningReplayItem[],
  ): Promise<number> {
    const contentSummaries = (msg.content ?? [])
      .filter(
        (block): block is Extract<ContentBlock, { type: 'reasoning' }> =>
          block.type === 'reasoning',
      )
      .map((block) => block.summary)
      .filter((text) => typeof text === 'string' && text.length > 0);
    if (contentSummaries.length > 0) {
      let total = 0;
      for (const text of contentSummaries) {
        total += await this.tokenizer.countTextTokens(modelName, text, false);
      }
      return total;
    }

    let total = 0;
    for (const item of replayItems) {
      const full = item.item;
      const texts: string[] = [];
      if (full && typeof full === 'object') {
        const summary = reasoningSummaryText(full.summary);
        const content = reasoningSummaryText(full.content);
        if (summary) texts.push(summary);
        if (content) texts.push(content);
      } else if (typeof item.summary === 'string' && item.summary) {
        texts.push(item.summary);
      }
      for (const text of texts) {
        total += await this.tokenizer.countTextTokens(modelName, text, false);
      }
    }
    return total;
  }

  /** 块级计数（与 TokenizerService.countMessageBlocks 同规则，图像统一 1500） */
  private async countBlock(
    modelName: string,
    block: ContentBlock,
  ): Promise<number> {
    switch (block.type) {
      case 'text':
        return this.tokenizer.countTextTokens(modelName, block.text, false);
      case 'reasoning':
        return this.tokenizer.countTextTokens(modelName, block.summary, false);
      case 'tool-call':
        return this.tokenizer.countTextTokens(
          modelName,
          `${block.name}\n${block.arguments}`,
          false,
        );
      case 'tool-result':
        // 工具结果内嵌媒体与 image 块同口径（统一按 1500 估算）
        return (
          (await this.tokenizer.countTextTokens(
            modelName,
            block.content,
            false,
          )) +
          ((block.images?.length ?? 0) + (block.files?.length ?? 0)) * 1500
        );
      case 'image':
        return 1500;
      case 'kb-ref':
        // 与请求视图投影后的清单文本同口径（kbRefProjectionStep）
        return this.tokenizer.countTextTokens(
          modelName,
          kbRefsToText(block.kbRefs),
          false,
        );
      case 'file':
        return this.tokenizer.countTextTokens(
          modelName,
          block.inline ?? block.attachment.name ?? block.attachment.url ?? '',
          false,
        );
    }
  }
}
