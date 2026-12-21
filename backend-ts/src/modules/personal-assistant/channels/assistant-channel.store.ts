import { Injectable, Logger } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { SettingsStorage } from '../../../common/utils/settings-storage.util';
import { encryptSecret, decryptSecret } from '../../remote-workspace/secret-crypto.util';
import {
  ASSISTANT_BIND_CODE_TTL_MS,
  ASSISTANT_SETTINGS_GROUP,
} from '../personal-assistant.constants';
import type {
  AssistantChannelId,
  AssistantProactiveSettings,
  AssistantProactiveSettingsPatch,
  AssistantSettings,
  FeishuChannelConfig,
  WechatChannelConfig,
} from './assistant-channel.types';

export const DEFAULT_ASSISTANT_PROACTIVE_SETTINGS: AssistantProactiveSettings = {
  enabled: true,
  desktopNotifications: true,
  channels: { wechat: false, feishu: false },
};

const DEFAULT_SETTINGS: AssistantSettings = {
  conversationMode: 'segment',
  wechat: { enabled: false },
  feishu: { enabled: false },
  proactive: DEFAULT_ASSISTANT_PROACTIVE_SETTINGS,
};

function normalizeChannel<T extends WechatChannelConfig | FeishuChannelConfig>(
  value: unknown,
): T {
  return (value && typeof value === 'object' ? value : { enabled: false }) as T;
}

function normalizeProactiveSettings(value: unknown): AssistantProactiveSettings {
  const raw = (value && typeof value === 'object' ? value : {}) as any;
  const channels = (raw.channels && typeof raw.channels === 'object' ? raw.channels : {}) as any;
  return {
    enabled: raw.enabled !== false,
    desktopNotifications: raw.desktopNotifications !== false,
    channels: {
      wechat: channels.wechat === true,
      feishu: channels.feishu === true,
    },
  };
}

/**
 * 个人助理通道配置持久化（<SETTINGS_DIR>/personal-assistant.json）。
 *
 * 与机器人中心（bots/*.yaml）完全分离：这里只保存「助理专用」的通道状态、
 * owner 与绑定码；Feishu App Secret 经 secret-crypto 加密后落盘。
 */
@Injectable()
export class AssistantChannelStore {
  private readonly logger = new Logger(AssistantChannelStore.name);

  constructor(private readonly settings: SettingsStorage) {}

  async getSettings(): Promise<AssistantSettings> {
    const raw = (await this.settings.getSettings(ASSISTANT_SETTINGS_GROUP)) as any;
    return {
      conversationMode:
        raw?.conversationMode === 'new_session' ? 'new_session' : 'segment',
      wechat: { ...DEFAULT_SETTINGS.wechat, ...normalizeChannel(raw?.wechat) },
      feishu: { ...DEFAULT_SETTINGS.feishu, ...normalizeChannel(raw?.feishu) },
      proactive: normalizeProactiveSettings(raw?.proactive),
    };
  }

  async getProactiveSettings(): Promise<AssistantProactiveSettings> {
    return (await this.getSettings()).proactive;
  }

  async updateProactiveSettings(
    patch: AssistantProactiveSettingsPatch,
  ): Promise<AssistantProactiveSettings> {
    const current = await this.getProactiveSettings();
    const next: AssistantProactiveSettings = {
      enabled: patch.enabled ?? current.enabled,
      desktopNotifications:
        patch.desktopNotifications ?? current.desktopNotifications,
      channels: {
        wechat: patch.channels?.wechat ?? current.channels.wechat,
        feishu: patch.channels?.feishu ?? current.channels.feishu,
      },
    };
    await this.settings.updateSettings(ASSISTANT_SETTINGS_GROUP, {
      proactive: next,
    });
    return next;
  }

  async getChannel<T extends AssistantChannelId>(
    channel: T,
  ): Promise<T extends 'wechat' ? WechatChannelConfig : FeishuChannelConfig> {
    const settings = await this.getSettings();
    return settings[channel] as any;
  }

  async updateChannel(
    channel: AssistantChannelId,
    patch: Partial<WechatChannelConfig & FeishuChannelConfig>,
  ): Promise<void> {
    const current = (await this.getSettings())[channel];
    await this.settings.updateSettings(ASSISTANT_SETTINGS_GROUP, {
      [channel]: {
        ...current,
        ...patch,
        updatedAt: new Date().toISOString(),
      },
    });
  }

  async setConversationMode(mode: 'segment' | 'new_session'): Promise<void> {
    await this.settings.updateSettings(ASSISTANT_SETTINGS_GROUP, {
      conversationMode: mode,
    });
  }

  /** 保存飞书凭据（App Secret 加密） */
  async saveFeishuCredentials(input: {
    appId: string;
    appSecret: string;
    domain?: string;
  }): Promise<void> {
    await this.updateChannel('feishu', {
      appId: input.appId,
      appSecretEnc: encryptSecret(input.appSecret),
      domain: input.domain || 'https://open.feishu.cn',
      enabled: true,
      lastError: undefined,
    });
  }

  async getFeishuSecret(): Promise<string> {
    const config = await this.getChannel('feishu');
    return config.appSecretEnc ? decryptSecret(config.appSecretEnc) : '';
  }

  async setOwner(
    channel: AssistantChannelId,
    owner: {
      id: string;
      name?: string;
      conversationId?: string;
      sourceType?: 'private';
    },
  ): Promise<void> {
    const now = new Date().toISOString();
    const patch: Partial<WechatChannelConfig & FeishuChannelConfig> = {
      owner: {
        id: owner.id,
        ...(owner.name ? { name: owner.name } : {}),
        boundAt: now,
      },
      // 绑定成功后清除认领码，避免继续暴露可认领入口
      bindCode: undefined,
      bindCodeExpiresAt: undefined,
      lastError: undefined,
    };
    if (owner.conversationId) {
      patch.deliveryTarget = {
        conversationId: owner.conversationId,
        sourceType: owner.sourceType ?? 'private',
        updatedAt: now,
      };
    }
    await this.updateChannel(channel, patch);
  }

  /** 记录最近一次有效 owner 会话目标（主动出站）。 */
  async setDeliveryTarget(
    channel: AssistantChannelId,
    conversationId: string,
    sourceType: 'private' = 'private',
  ): Promise<void> {
    if (!conversationId.trim()) return;
    await this.updateChannel(channel, {
      deliveryTarget: {
        conversationId,
        sourceType,
        updatedAt: new Date().toISOString(),
      },
    });
  }

  /** 解除 owner 并立即生成新的认领码（重新绑定场景） */
  async clearOwnerAndIssueBindCode(
    channel: AssistantChannelId,
  ): Promise<string> {
    const code = this.mintBindCode();
    await this.updateChannel(channel, {
      owner: undefined,
      deliveryTarget: undefined,
      bindCode: code,
      bindCodeExpiresAt: Date.now() + ASSISTANT_BIND_CODE_TTL_MS,
    });
    return code;
  }

  /** 获取有效认领码；缺失/过期则生成并持久化 */
  async ensureBindCode(channel: AssistantChannelId): Promise<string> {
    const config = await this.getChannel(channel);
    if (config.owner) return '';
    if (
      config.bindCode &&
      typeof config.bindCodeExpiresAt === 'number' &&
      config.bindCodeExpiresAt > Date.now()
    ) {
      return config.bindCode;
    }
    const code = this.mintBindCode();
    await this.updateChannel(channel, {
      bindCode: code,
      bindCodeExpiresAt: Date.now() + ASSISTANT_BIND_CODE_TTL_MS,
    });
    return code;
  }

  /** 校验认领码（不消耗；绑定成功后由 setOwner 清除） */
  async verifyBindCode(
    channel: AssistantChannelId,
    input: string,
  ): Promise<boolean> {
    const code = input.trim();
    if (!/^\d{6}$/.test(code)) return false;
    const config = await this.getChannel(channel);
    if (config.owner) return false;
    if (!config.bindCode || config.bindCode !== code) return false;
    if (
      typeof config.bindCodeExpiresAt === 'number' &&
      config.bindCodeExpiresAt <= Date.now()
    ) {
      return false;
    }
    return true;
  }

  async disableChannel(channel: AssistantChannelId): Promise<void> {
    await this.updateChannel(channel, {
      enabled: false,
      owner: undefined,
      deliveryTarget: undefined,
      bindCode: undefined,
      bindCodeExpiresAt: undefined,
      lastError: undefined,
      ...(channel === 'wechat' ? { accountId: undefined } : {}),
    });
  }

  async clearFeishuCredentials(): Promise<void> {
    await this.updateChannel('feishu', {
      enabled: false,
      appId: undefined,
      appSecretEnc: undefined,
      domain: undefined,
      owner: undefined,
      deliveryTarget: undefined,
      bindCode: undefined,
      bindCodeExpiresAt: undefined,
      lastError: undefined,
    });
  }

  private mintBindCode(): string {
    return String(crypto.randomInt(100000, 1000000));
  }
}
