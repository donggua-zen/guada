/** 个人助理通道 id（与设置文件中的键一致） */
export type AssistantChannelId = 'wechat' | 'feishu';

export interface AssistantChannelOwner {
  id: string;
  name?: string;
  boundAt: string;
}

export interface AssistantChannelDeliveryTarget {
  conversationId: string;
  sourceType: 'private';
  updatedAt: string;
}

export interface AssistantProactiveChannelSettings {
  wechat: boolean;
  feishu: boolean;
}

export interface AssistantProactiveSettings {
  enabled: boolean;
  desktopNotifications: boolean;
  channels: AssistantProactiveChannelSettings;
}

export interface AssistantProactiveSettingsPatch {
  enabled?: boolean;
  desktopNotifications?: boolean;
  channels?: Partial<AssistantProactiveChannelSettings>;
}

export interface AssistantChannelBaseConfig {
  enabled: boolean;
  owner?: AssistantChannelOwner;
  /** 最近一次有效 owner 会话的投递目标（主动消息出站使用；飞书必须是 chat_id） */
  deliveryTarget?: AssistantChannelDeliveryTarget;
  /** 未绑定 owner 时的一次性认领码 */
  bindCode?: string;
  /** 认领码过期时间（Unix ms） */
  bindCodeExpiresAt?: number;
  lastError?: string;
  updatedAt?: string;
}

export interface WechatChannelConfig extends AssistantChannelBaseConfig {
  /** 上次登录的 iLink 账号 id（仅展示） */
  accountId?: string;
}

export interface FeishuChannelConfig extends AssistantChannelBaseConfig {
  appId?: string;
  /** AES-256-GCM 密文，见 secret-crypto.util */
  appSecretEnc?: string;
  /** 飞书 / Lark OpenAPI 域名 */
  domain?: string;
}

export interface AssistantSettings {
  conversationMode: 'segment' | 'new_session';
  wechat: WechatChannelConfig;
  feishu: FeishuChannelConfig;
  proactive: AssistantProactiveSettings;
}

export type AssistantChannelRuntimeStatus =
  | 'disabled'
  | 'login_required'
  | 'connecting'
  | 'qr_ready'
  | 'verify_code_required'
  | 'connected'
  | 'error';

export interface AssistantChannelView {
  id: AssistantChannelId;
  status: AssistantChannelRuntimeStatus;
  enabled: boolean;
  owner?: AssistantChannelOwner;
  /** 未绑定 owner 时才下发 */
  bindCode?: string;
  bindCodeExpiresAt?: number;
  qrCodeUrl?: string;
  verifyCodeRequired?: boolean;
  appId?: string;
  domain?: string;
  accountId?: string;
  lastError?: string;
}
