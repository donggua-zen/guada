import type { Agent } from './agent';
import type { Session } from './session';

export type AssistantChannelId = 'wechat' | 'feishu';

export interface AssistantChannelOwner {
  id: string;
  name?: string;
  boundAt: string;
}

export type AssistantChannelStatus =
  | 'disabled'
  | 'login_required'
  | 'connecting'
  | 'qr_ready'
  | 'verify_code_required'
  | 'connected'
  | 'error';

export interface AssistantChannelView {
  id: AssistantChannelId;
  status: AssistantChannelStatus;
  enabled: boolean;
  owner?: AssistantChannelOwner;
  bindCode?: string;
  bindCodeExpiresAt?: number;
  qrCodeUrl?: string;
  verifyCodeRequired?: boolean;
  appId?: string;
  domain?: string;
  accountId?: string;
  lastError?: string;
}

export interface AssistantChannels {
  wechat: AssistantChannelView;
  feishu: AssistantChannelView;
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

export interface AssistantProactiveStatus {
  unreadCount: number;
  lastReadAt: number | null;
  lastReadMessageId: string | null;
  settings: AssistantProactiveSettings;
}

export interface AssistantSnapshot {
  session: Session;
  agent: Agent;
  workspacePath: string;
  needsModel: boolean;
  channels: AssistantChannels;
  proactive?: AssistantProactiveStatus;
  sessionId: string;
}

export interface AssistantSegmentResult {
  success: boolean;
  seq: number;
  segmentId: string;
  noop?: boolean;
}

export interface FeishuRegistrationStart {
  id: string;
  verificationUri: string;
  domain: 'feishu' | 'lark';
  intervalMs: number;
  expiresAt: number;
}

export type FeishuRegistrationPoll =
  | { status: 'pending' | 'slow_down'; intervalMs: number; domainSwitched?: boolean }
  | {
      status: 'success';
      appId: string;
      domain: 'feishu' | 'lark';
      ownerOpenId?: string;
      ownerBound?: boolean;
      channel?: AssistantChannelView;
    }
  | { status: 'access_denied' | 'expired_token' | 'error'; error?: string };
