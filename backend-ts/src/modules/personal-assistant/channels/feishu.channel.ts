import { Logger } from '@nestjs/common';
import { LarkBotAdapter } from '../../bot-gateway/adapters/lark-bot.adapter';
import { PlatformUtilsService } from '../../bot-gateway/services/platform-utils.service';
import {
  BotStatus,
  type BotConfig,
  type BotMessage,
} from '../../bot-gateway/interfaces/bot-platform.interface';
import type {
  AssistantChannelRuntimeStatus,
  AssistantChannelView,
} from './assistant-channel.types';
import { AssistantChannelStore } from './assistant-channel.store';

export interface FeishuInboundMessage {
  messageId: string;
  senderId: string;
  senderName?: string;
  conversationId: string;
  text: string;
  messageType: BotMessage['messageType'];
  sourceType: BotMessage['sourceType'];
}

/**
 * 飞书通道：复用机器人中心的 LarkBotAdapter（WSClient 长连接 + 发送），
 * 但只服务于个人助理固定会话，不注册到机器人中心。
 */
export class FeishuAssistantChannel {
  private readonly logger = new Logger(FeishuAssistantChannel.name);
  private adapter: LarkBotAdapter | null = null;
  private subscriptions: Array<{ unsubscribe(): void }> = [];
  private started = false;
  private lastError: string | null = null;

  onInbound?: (message: FeishuInboundMessage) => void;

  constructor(
    private readonly platformUtils: PlatformUtilsService,
    private readonly store: AssistantChannelStore,
  ) {}

  async restoreIfBound(): Promise<void> {
    const config = await this.store.getChannel('feishu');
    if (!config.enabled || !config.appId) return;
    const secret = await this.store.getFeishuSecret();
    if (!secret) return;
    try {
      await this.start(config.appId, secret, config.domain);
    } catch (err: any) {
      this.logger.warn(`[assistant-feishu] 恢复连接失败: ${err?.message ?? err}`);
    }
  }

  get isRunning(): boolean {
    return this.started;
  }

  async start(appId: string, appSecret: string, domain?: string): Promise<void> {
    await this.stopAdapter();
    this.lastError = null;

    const adapter = new LarkBotAdapter(this.platformUtils);
    this.adapter = adapter;
    this.started = true;
    this.subscriptions = [
      adapter.onMessage().subscribe((message) => {
        if (!message) return;
        this.onInbound?.({
          messageId: message.messageId,
          senderId: message.senderId,
          senderName: message.senderName,
          conversationId: message.conversationId,
          text: message.content,
          messageType: message.messageType,
          sourceType: message.sourceType,
        });
      }),
      adapter.onConnect().subscribe(() => {
        this.lastError = null;
        void this.store.updateChannel('feishu', {
          enabled: true,
          lastError: undefined,
        });
      }),
      adapter.onDisconnect().subscribe((event) => {
        this.lastError = event.reason ? `连接断开: ${event.reason}` : '连接断开';
        this.logger.warn(`[assistant-feishu] ${this.lastError}`);
        void this.store.updateChannel('feishu', {
          lastError: this.lastError ?? undefined,
        });
      }),
    ];

    try {
      await adapter.connect(this.buildBotConfig(appId, appSecret, domain));
      await this.store.updateChannel('feishu', {
        enabled: true,
        lastError: undefined,
      });
    } catch (err: any) {
      this.started = false;
      this.lastError = err?.message ?? String(err);
      this.logger.error(`[assistant-feishu] 启动失败: ${this.lastError}`);
      await this.store.updateChannel('feishu', {
        lastError: this.lastError,
      });
      throw err;
    }
  }

  async shutdown(): Promise<void> {
    this.started = false;
    await this.stopAdapter();
  }

  async logout(): Promise<void> {
    this.started = false;
    await this.stopAdapter();
    await this.store.clearFeishuCredentials();
  }

  async sendText(
    conversationId: string,
    content: string,
    sourceType: 'private' | 'group' = 'private',
  ): Promise<void> {
    if (!this.adapter || this.adapter.getStatus() !== BotStatus.CONNECTED) {
      throw new Error('飞书通道未连接');
    }
    await this.adapter.sendMessage({
      conversationId,
      content,
      sourceType,
    });
  }

  async getView(): Promise<AssistantChannelView> {
    const config = await this.store.getChannel('feishu');
    const status = this.resolveStatus(config.enabled, !!config.appId);
    const bindCode = config.owner ? undefined : await this.store.ensureBindCode('feishu');
    return {
      id: 'feishu',
      status,
      enabled: config.enabled,
      owner: config.owner,
      bindCode,
      bindCodeExpiresAt: config.bindCodeExpiresAt,
      appId: config.appId,
      domain: config.domain,
      lastError: this.lastError ?? config.lastError,
    };
  }

  private resolveStatus(
    enabled: boolean,
    hasCredentials: boolean,
  ): AssistantChannelRuntimeStatus {
    if (!enabled) return 'disabled';
    if (!hasCredentials) return 'login_required';
    if (!this.adapter) return 'login_required';
    const status = this.adapter.getStatus();
    if (status === BotStatus.CONNECTED) return 'connected';
    if (status === BotStatus.CONNECTING) return 'connecting';
    if (status === BotStatus.ERROR) return 'error';
    return 'login_required';
  }

  private async stopAdapter(): Promise<void> {
    const adapter = this.adapter;
    this.adapter = null;
    for (const sub of this.subscriptions) {
      try {
        sub.unsubscribe();
      } catch {
        // ignore
      }
    }
    this.subscriptions = [];
    if (adapter) {
      try {
        await adapter.shutdown();
      } catch {
        // ignore
      }
    }
  }

  private buildBotConfig(
    appId: string,
    appSecret: string,
    domain?: string,
  ): BotConfig {
    return {
      id: 'assistant-feishu',
      platform: 'lark',
      name: '个人助理（飞书）',
      enabled: true,
      platformConfig: {
        appId,
        appSecret,
        domain: domain || 'https://open.feishu.cn',
      },
      defaultAgentId: '',
    };
  }
}
