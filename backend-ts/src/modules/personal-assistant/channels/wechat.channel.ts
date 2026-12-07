import { Logger } from '@nestjs/common';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { WechatPersonalBotAdapter } from '../../bot-gateway/adapters/wechat-personal-bot.adapter';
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

export interface WechatInboundMessage {
  messageId: string;
  senderId: string;
  senderName?: string;
  conversationId: string;
  text: string;
  messageType: BotMessage['messageType'];
  sourceType: BotMessage['sourceType'];
}

/**
 * 微信个人号通道。
 *
 * 直接复用机器人中心的 `WechatPersonalBotAdapter`（扫码登录 / 长轮询 / 发送），
 * 但生命周期、凭据目录、消息去向都由个人助理模块掌管，不注册到 BotInstanceManager。
 */
export class WechatAssistantChannel {
  private readonly logger = new Logger(WechatAssistantChannel.name);
  private adapter: WechatPersonalBotAdapter | null = null;
  private subscriptions: Array<{ unsubscribe(): void }> = [];
  private started = false;
  private lastError: string | null = null;
  private lastQrCodeUrl: string | null = null;

  onInbound?: (message: WechatInboundMessage) => void;

  constructor(
    private readonly platformUtils: PlatformUtilsService,
    private readonly store: AssistantChannelStore,
  ) {}

  /** 启动时尝试恢复：只有本地已有登录凭据才自动连接，否则等待用户点「开始绑定」 */
  async restoreIfBound(): Promise<void> {
    const config = await this.store.getChannel('wechat');
    if (!config.enabled) return;
    if (!fs.existsSync(this.sessionPath())) return;
    await this.startLogin();
  }

  get isRunning(): boolean {
    return this.started;
  }

  async startLogin(): Promise<void> {
    if (this.started && this.adapter) return;
    await this.stopAdapter();
    this.lastError = null;
    this.started = true;

    const adapter = new WechatPersonalBotAdapter(this.platformUtils);
    this.adapter = adapter;
    const config = this.buildBotConfig();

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
        void this.store.updateChannel('wechat', {
          enabled: true,
          lastError: undefined,
        });
      }),
      adapter.onDisconnect().subscribe((event) => {
        this.lastError = event.reason ? `连接断开: ${event.reason}` : '连接断开';
        this.logger.warn(`[assistant-wechat] ${this.lastError}`);
        void this.store.updateChannel('wechat', {
          lastError: this.lastError ?? undefined,
        });
      }),
    ];

    try {
      await adapter.connect(config);
      await this.store.updateChannel('wechat', {
        enabled: true,
        lastError: undefined,
      });
    } catch (err: any) {
      this.started = false;
      this.lastError = err?.message ?? String(err);
      this.logger.error(`[assistant-wechat] 启动失败: ${this.lastError}`);
      await this.store.updateChannel('wechat', {
        enabled: false,
        lastError: this.lastError,
      });
      throw err;
    }
  }

  async submitVerificationCode(code: string): Promise<void> {
    if (!this.adapter) {
      throw new Error('微信通道未启动');
    }
    this.adapter.submitVerificationCode(code);
  }

  async logout(): Promise<void> {
    const adapter = this.adapter;
    this.adapter = null;
    this.started = false;
    this.lastQrCodeUrl = null;
    this.lastError = null;
    if (adapter) {
      try {
        await adapter.logout();
      } catch (err: any) {
        this.logger.warn(`[assistant-wechat] 清除会话失败: ${err?.message ?? err}`);
      }
      try {
        await adapter.shutdown();
      } catch {
        // ignore
      }
    }
    await this.stopAdapter();
    await this.store.disableChannel('wechat');
  }

  async shutdown(): Promise<void> {
    this.started = false;
    await this.stopAdapter();
  }

  async sendText(
    conversationId: string,
    content: string,
    sourceType: 'private' | 'group' = 'private',
  ): Promise<void> {
    if (!this.adapter || this.adapter.getStatus() !== BotStatus.CONNECTED) {
      throw new Error('微信通道未连接');
    }
    await this.adapter.sendMessage({
      conversationId,
      content,
      sourceType,
    });
  }

  async getView(): Promise<AssistantChannelView> {
    const config = await this.store.getChannel('wechat');
    const status = this.resolveStatus(config.enabled);
    const loginState =
      status === 'qr_ready' ||
      status === 'connecting' ||
      status === 'verify_code_required';
    const qrCodeUrl = loginState
      ? this.adapter?.getQrCodeUrl() ?? this.lastQrCodeUrl ?? undefined
      : undefined;
    if (qrCodeUrl) this.lastQrCodeUrl = qrCodeUrl;
    const verifyCodeRequired =
      this.adapter?.getVerificationState() === 'pair_code';
    const bindCode = config.owner ? undefined : await this.store.ensureBindCode('wechat');
    return {
      id: 'wechat',
      status,
      enabled: config.enabled,
      owner: config.owner,
      bindCode,
      bindCodeExpiresAt: config.bindCodeExpiresAt,
      qrCodeUrl,
      verifyCodeRequired,
      lastError: this.lastError ?? config.lastError,
      ...(config.accountId ? { accountId: config.accountId } : {}),
    };
  }

  private resolveStatus(enabled: boolean): AssistantChannelRuntimeStatus {
    if (!this.adapter) return enabled ? 'login_required' : 'disabled';
    const status = this.adapter.getStatus();
    if (status === BotStatus.CONNECTED) return 'connected';
    if (status === BotStatus.ERROR) return 'error';
    if (status === BotStatus.DISCONNECTED) return enabled ? 'error' : 'disabled';
    if (status === BotStatus.CONNECTING) {
      if (this.adapter.getVerificationState() === 'pair_code') {
        return 'verify_code_required';
      }
      return this.adapter.getQrCodeUrl() ? 'qr_ready' : 'connecting';
    }
    return enabled ? 'login_required' : 'disabled';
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

  private buildBotConfig(): BotConfig {
    return {
      id: 'assistant-wechat',
      platform: 'wechat-personal',
      name: '个人助理（微信）',
      enabled: true,
      platformConfig: {
        baseUrl: 'https://ilinkai.weixin.qq.com',
        cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c',
        sessionPath: this.sessionPath(),
      },
      defaultAgentId: '',
      adminUserIds: [],
    };
  }

  private sessionPath(): string {
    const dataDir =
      process.env.USERDATA_DIR ||
      process.env.DATA_DIR ||
      path.join(process.cwd(), 'data');
    return path.join(
      dataDir,
      'personal-assistant',
      'channels',
      'wechat',
      'session.json',
    );
  }
}
