import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ChatRunnerService } from '../../chat/chat-runner.service';
import { PlatformUtilsService } from '../../bot-gateway/services/platform-utils.service';
import { PersonalAssistantService } from '../personal-assistant.service';
import {
  ASSISTANT_CHANNEL_MERGE_WINDOW_MS,
  ASSISTANT_CHANNEL_TEXT_CHUNK,
  ASSISTANT_SESSION_ID,
} from '../personal-assistant.constants';
import { AssistantChannelStore } from './assistant-channel.store';
import { WechatAssistantChannel } from './wechat.channel';
import { FeishuAssistantChannel } from './feishu.channel';
import { FeishuAppRegistrationService } from './feishu-app-registration.service';
import type {
  AssistantChannelId,
  AssistantChannelView,
  FeishuChannelConfig,
  WechatChannelConfig,
} from './assistant-channel.types';
import type { WireStreamEvent } from '../../chat/types/event-chunk.types';

interface InboundMessage {
  messageId: string;
  senderId: string;
  senderName?: string;
  conversationId: string;
  text: string;
  messageType: string;
  sourceType?: string;
}

interface PendingBatch {
  id: string;
  channel: AssistantChannelId;
  conversationId: string;
  senderId: string;
  senderName?: string;
  texts: string[];
  timer?: NodeJS.Timeout;
}

const BIND_COMMAND_RE = /^(?:绑定|\/bind)\s*(\d{6})$/i;
const DEDUP_TTL_MS = 10 * 60 * 1000;
const REPLY_COOLDOWN_MS = 10 * 1000;

export interface AssistantProactiveSendResult {
  channel: AssistantChannelId;
  ok: boolean;
  skipped?: boolean;
  reason?: string;
  error?: string;
}

/**
 * 个人助理通道编排：
 * - 微信/飞书适配器生命周期与状态视图
 * - owner 认领（绑定码）与 fail-closed 鉴权
 * - 入站消息防抖合并 → ChatRunner 队列 → 回发最终文本
 *
 * 与机器人中心的关键区别：所有通道消息都进入同一个固定会话 `assistant`，
 * 不创建 bot session，也不出现在 Bots 页面。
 */
@Injectable()
export class AssistantChannelService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(AssistantChannelService.name);
  private readonly dedup = new Map<string, number>();
  private readonly lastReplyAt = new Map<string, number>();
  private readonly bindFailures = new Map<string, { count: number; resetAt: number }>();
  private readonly batches = new Map<string, PendingBatch>();

  private readonly wechat: WechatAssistantChannel;
  private readonly feishu: FeishuAssistantChannel;

  constructor(
    private readonly assistant: PersonalAssistantService,
    private readonly store: AssistantChannelStore,
    private readonly registration: FeishuAppRegistrationService,
    private readonly chatRunner: ChatRunnerService,
    platformUtils: PlatformUtilsService,
  ) {
    this.wechat = new WechatAssistantChannel(platformUtils, store);
    this.feishu = new FeishuAssistantChannel(platformUtils, store);
    this.wechat.onInbound = (message) => {
      void this.handleInbound('wechat', message);
    };
    this.feishu.onInbound = (message) => {
      void this.handleInbound('feishu', message);
    };
  }

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.assistant.ensureAssistant();
    } catch (err: any) {
      this.logger.error(`个人助理初始化失败: ${err?.message ?? err}`);
    }
    // 通道恢复失败不阻塞应用启动；用户可在设置里重新绑定
    await Promise.allSettled([
      this.wechat.restoreIfBound(),
      this.feishu.restoreIfBound(),
    ]);
  }

  async onApplicationShutdown(): Promise<void> {
    for (const batch of this.batches.values()) {
      if (batch.timer) clearTimeout(batch.timer);
    }
    this.batches.clear();
    await Promise.allSettled([this.wechat.shutdown(), this.feishu.shutdown()]);
  }

  // ============ 状态 / 视图 ============

  async getChannels(): Promise<{
    wechat: AssistantChannelView;
    feishu: AssistantChannelView;
  }> {
    const [wechat, feishu] = await Promise.all([
      this.wechat.getView(),
      this.feishu.getView(),
    ]);
    return { wechat, feishu };
  }

  async getChannel(channel: AssistantChannelId): Promise<AssistantChannelView> {
    const views = await this.getChannels();
    return views[channel];
  }

  // ============ 微信 ============

  async startWechatLogin(): Promise<AssistantChannelView> {
    await this.wechat.startLogin();
    return this.wechat.getView();
  }

  async submitWechatVerification(code: string): Promise<void> {
    await this.wechat.submitVerificationCode(code);
  }

  async logoutWechat(): Promise<void> {
    await this.wechat.logout();
  }

  // ============ 飞书 ============

  async startFeishuRegistration(domain: 'feishu' | 'lark' = 'feishu') {
    const session = await this.registration.begin(domain);
    // device_code 是服务端轮询凭据，不下发前端；前端只用 session id 轮询
    return {
      id: session.id,
      verificationUri: session.verificationUri,
      domain: session.domain,
      intervalMs: session.intervalMs,
      expiresAt: session.expiresAt,
    };
  }

  async pollFeishuRegistration(sessionId: string) {
    const result = await this.registration.poll(sessionId);
    if (result.status !== 'success') return result;

    const openApiDomain =
      result.domain === 'lark'
        ? 'https://open.larksuite.com'
        : 'https://open.feishu.cn';
    await this.store.saveFeishuCredentials({
      appId: result.appId,
      appSecret: result.appSecret,
      domain: openApiDomain,
    });
    if (result.ownerOpenId) {
      // 扫码人就是应用创建者，直接预填 owner；绑定码仍可用于后续重新绑定
      await this.store.setOwner('feishu', {
        id: result.ownerOpenId,
        name: '飞书用户',
      });
    }
    await this.feishu.start(result.appId, result.appSecret, openApiDomain);
    return {
      status: 'success' as const,
      appId: result.appId,
      domain: result.domain,
      ownerOpenId: result.ownerOpenId,
      ownerBound: !!result.ownerOpenId,
      channel: await this.feishu.getView(),
    };
  }

  async saveFeishuManual(input: {
    appId: string;
    appSecret: string;
    domain?: string;
  }): Promise<AssistantChannelView> {
    await this.store.saveFeishuCredentials({
      appId: input.appId.trim(),
      appSecret: input.appSecret.trim(),
      domain: input.domain?.trim() || 'https://open.feishu.cn',
    });
    const config = await this.store.getChannel('feishu');
    await this.feishu.start(
      config.appId || input.appId.trim(),
      await this.store.getFeishuSecret(),
      config.domain,
    );
    return this.feishu.getView();
  }

  async logoutFeishu(): Promise<void> {
    await this.feishu.logout();
  }

  // ============ owner / 绑定码 ============

  /** 重新生成绑定码（同时解除当前 owner） */
  async regenerateBindCode(channel: AssistantChannelId): Promise<string> {
    return this.store.clearOwnerAndIssueBindCode(channel);
  }

  async clearOwner(channel: AssistantChannelId): Promise<string> {
    return this.store.clearOwnerAndIssueBindCode(channel);
  }

  // ============ 入站 ============

  private async handleInbound(
    channel: AssistantChannelId,
    message: InboundMessage,
  ): Promise<void> {
    if (this.isDuplicate(channel, message)) return;
    if (!message.text?.trim()) {
      await this.replyThrottled(
        channel,
        message,
        '目前只支持文本消息，请直接输入文字。',
      );
      return;
    }
    // 个人助理只处理私聊：群聊里任何成员都可能触发工具，风险不可控
    if (message.sourceType && message.sourceType !== 'private') return;

    const text = message.text.trim();
    const config = await this.store.getChannel(channel);

    // 未绑定 owner：只接受绑定码，其它消息回提示（限流）
    if (!config.owner) {
      const failureKey = `${channel}:${message.conversationId}`;
      const failure = this.bindFailures.get(failureKey);
      if (failure && failure.resetAt > Date.now() && failure.count >= 10) {
        // 连续猜错 10 次后静默 10 分钟，防止 6 位码被暴力枚举
        return;
      }
      const match = text.match(BIND_COMMAND_RE);
      if (match && (await this.store.verifyBindCode(channel, match[1]))) {
        this.bindFailures.delete(failureKey);
        await this.store.setOwner(channel, {
          id: message.senderId,
          name: message.senderName,
          conversationId: message.conversationId,
          sourceType: 'private',
        });
        await this.sendText(
          channel,
          message,
          '绑定成功。现在可以直接和我对话了。',
        );
        return;
      }
      if (match) {
        const prev =
          failure && failure.resetAt > Date.now()
            ? failure
            : { count: 0, resetAt: Date.now() + DEDUP_TTL_MS };
        prev.count += 1;
        this.bindFailures.set(failureKey, prev);
        await this.replyThrottled(
          channel,
          message,
          '绑定码无效或已过期，请在桌面端重新获取。',
        );
        return;
      }
      await this.replyThrottled(
        channel,
        message,
        '这个助理还没有绑定使用者。请先在 GuaDa 桌面端的「个人助理 → 通道」里获取绑定码，然后发送：绑定 <6位数字>。',
      );
      return;
    }

    // owner 之外的人一律忽略（不回复，避免陌生人试探）
    if (message.senderId !== config.owner.id) {
      this.logger.warn(
        `[assistant-${channel}] 忽略非 owner 消息: ${message.senderId}`,
      );
      return;
    }

    // 刷新最近一次有效 owner 会话的主动出站目标（飞书 chat_id 只能从入站消息获得）
    if (config.deliveryTarget?.conversationId !== message.conversationId) {
      await this.store.setDeliveryTarget(channel, message.conversationId);
    }

    const snapshot = await this.assistant.ensureAssistant().catch(() => null);
    if (!snapshot) {
      await this.replyThrottled(
        channel,
        message,
        '个人助理初始化失败，请打开 GuaDa 桌面端检查助理设置。',
      );
      return;
    }
    if (snapshot.needsModel) {
      await this.replyThrottled(
        channel,
        message,
        '请先在 GuaDa 桌面端的个人助理设置里选择一个模型，我才能回复你。',
      );
      return;
    }

    this.enqueueBatch(channel, message, text);
  }

  private enqueueBatch(
    channel: AssistantChannelId,
    message: InboundMessage,
    text: string,
  ): void {
    const key = `${channel}:${message.conversationId}`;
    let batch = this.batches.get(key);
    if (!batch) {
      batch = {
        id: randomUUID(),
        channel,
        conversationId: message.conversationId,
        senderId: message.senderId,
        senderName: message.senderName,
        texts: [],
      };
      this.batches.set(key, batch);
    }
    batch.senderId = message.senderId;
    batch.senderName = message.senderName;
    batch.texts.push(text);
    if (batch.timer) clearTimeout(batch.timer);
    batch.timer = setTimeout(() => {
      this.batches.delete(key);
      void this.flushBatch(batch!);
    }, ASSISTANT_CHANNEL_MERGE_WINDOW_MS);
  }

  private async flushBatch(batch: PendingBatch): Promise<void> {
    const text = batch.texts.join('\n');
    if (!text.trim()) return;

    let collected = '';
    let replied = false;
    let askNotified = false;
    const sendOnce = async (content: string) => {
      if (replied) return;
      replied = true;
      await this.sendReply(batch.channel, batch.conversationId, content);
    };

    try {
      await this.chatRunner.enqueueMessage({
        sessionId: ASSISTANT_SESSION_ID,
        blocks: [{ type: 'text', text }],
        source: {
          // 批次 id 进入 kind：队列只按 kind 合并，若不同批次同 kind 会在
          // 忙碌时被合并成一个回合，两个 callback 各回一次 → 重复回复。
          kind: `assistant_channel:${batch.channel}:${batch.conversationId}:${batch.id}`,
          channel: batch.channel,
          conversationId: batch.conversationId,
          senderId: batch.senderId,
          senderName: batch.senderName,
        },
        callbacks: {
          onEvent: (event: WireStreamEvent) => {
            if (event.type === 'text_delta' && typeof event.text === 'string') {
              collected += event.text;
            }
            if (event.type === 'ask_requested' && !askNotified) {
              askNotified = true;
              // 审批/询问卡只在桌面端可见：提前告知 IM 用户去桌面处理，
              // 避免对方以为机器人卡死。
              void this.sendReply(
                batch.channel,
                batch.conversationId,
                '这个操作需要在 GuaDa 桌面端确认，请查看桌面端的审批卡。',
              );
            }
          },
          onComplete: () => {
            const content = collected.trim()
              ? collected.trim()
              : '已完成。';
            void sendOnce(content);
          },
          onError: (err: any) => {
            const detail = err?.message ?? String(err);
            void sendOnce(`处理失败：${detail.slice(0, 500)}`);
          },
        },
      });
    } catch (err: any) {
      const detail = err?.message ?? String(err);
      await sendOnce(`处理失败：${detail.slice(0, 500)}`);
    }
  }

  /**
   * 主动消息出站：只发给已启用、已绑定 owner 且记录过私聊 deliveryTarget 的渠道。
   * 与入站回复路径独立，不会重复发送；调用方按渠道结果做持久化重试。
   */
  async sendProactive(
    content: string,
    channels: AssistantChannelId[] = ['wechat', 'feishu'],
  ): Promise<AssistantProactiveSendResult[]> {
    const text = String(content ?? '').trim();
    const results: AssistantProactiveSendResult[] = [];
    if (!text) return results;

    for (const channel of channels) {
      const config = await this.store.getChannel(channel);
      if (!config.enabled) {
        results.push({ channel, ok: false, skipped: true, reason: 'disabled' });
        continue;
      }
      if (!config.owner) {
        results.push({ channel, ok: false, skipped: true, reason: 'unbound' });
        continue;
      }
      const target = config.deliveryTarget?.conversationId;
      if (!target) {
        results.push({
          channel,
          ok: false,
          skipped: true,
          reason: 'no-delivery-target',
        });
        continue;
      }
      const result = await this.sendReplyStrict(channel, target, text);
      results.push({
        channel,
        ok: result.ok,
        ...(result.ok ? {} : { error: result.error }),
      });
    }
    return results;
  }

  private async sendReply(
    channel: AssistantChannelId,
    conversationId: string,
    content: string,
  ): Promise<void> {
    await this.sendReplyStrict(channel, conversationId, content);
  }

  private async sendReplyStrict(
    channel: AssistantChannelId,
    conversationId: string,
    content: string,
  ): Promise<{ ok: boolean; error?: string }> {
    const chunks = splitText(content);
    for (let i = 0; i < chunks.length; i += 1) {
      try {
        if (channel === 'wechat') {
          await this.wechat.sendText(conversationId, chunks[i], 'private');
        } else {
          await this.feishu.sendText(conversationId, chunks[i], 'private');
        }
      } catch (err: any) {
        const detail = err?.message ?? String(err);
        this.logger.error(`[assistant-${channel}] 回复发送失败: ${detail}`);
        return { ok: false, error: detail };
      }
      if (i < chunks.length - 1) {
        await delay(350);
      }
    }
    return { ok: true };
  }

  private async sendText(
    channel: AssistantChannelId,
    message: InboundMessage,
    content: string,
  ): Promise<void> {
    await this.sendReply(channel, message.conversationId, content);
  }

  private async replyThrottled(
    channel: AssistantChannelId,
    message: InboundMessage,
    content: string,
  ): Promise<void> {
    const key = `${channel}:${message.conversationId}`;
    const now = Date.now();
    const last = this.lastReplyAt.get(key) ?? 0;
    if (now - last < REPLY_COOLDOWN_MS) return;
    this.lastReplyAt.set(key, now);
    await this.sendText(channel, message, content);
  }

  private isDuplicate(
    channel: AssistantChannelId,
    message: InboundMessage,
  ): boolean {
    const key = `${channel}:${message.messageId}`;
    const now = Date.now();
    const seen = this.dedup.get(key);
    if (seen && seen > now) return true;
    this.dedup.set(key, now + DEDUP_TTL_MS);
    // 惰性清理：消息量不大，顺手清掉过期项
    if (this.dedup.size > 4096) {
      for (const [id, expiry] of this.dedup) {
        if (expiry <= now) this.dedup.delete(id);
      }
    }
    return false;
  }
}

function splitText(content: string): string[] {
  const max = ASSISTANT_CHANNEL_TEXT_CHUNK;
  if (content.length <= max) return [content];
  const chunks: string[] = [];
  let rest = content;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max * 0.6) cut = max;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest) chunks.push(rest);
  return chunks;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
