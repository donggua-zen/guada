import type { ApiContext } from './api-context';
import type {
  AssistantChannelId,
  AssistantChannelView,
  AssistantChannels,
  AssistantSegmentResult,
  AssistantSnapshot,
  FeishuRegistrationPoll,
  FeishuRegistrationStart,
} from '@/types/assistant';
import type { Agent } from '@/types/agent';

export interface AssistantApi {
  fetchAssistant(): Promise<AssistantSnapshot>;
  fetchAssistantAgent(): Promise<Agent>;
  startNewAssistantSegment(): Promise<AssistantSegmentResult>;
  fetchAssistantChannels(): Promise<AssistantChannels>;
  startWechatAssistantLogin(): Promise<AssistantChannelView>;
  fetchWechatAssistantQr(): Promise<AssistantChannelView>;
  submitWechatAssistantVerification(code: string): Promise<AssistantChannelView>;
  logoutWechatAssistant(): Promise<{ success: boolean; channel: AssistantChannelView }>;
  startFeishuAssistantRegistration(domain?: 'feishu' | 'lark'): Promise<FeishuRegistrationStart>;
  pollFeishuAssistantRegistration(sessionId: string): Promise<FeishuRegistrationPoll>;
  saveFeishuAssistantManual(input: {
    appId: string;
    appSecret: string;
    domain?: string;
  }): Promise<AssistantChannelView>;
  logoutFeishuAssistant(): Promise<{ success: boolean; channel: AssistantChannelView }>;
  regenerateAssistantBindCode(
    channel: AssistantChannelId,
  ): Promise<{ success: boolean; bindCode: string; channel: AssistantChannelView }>;
  clearAssistantOwner(
    channel: AssistantChannelId,
  ): Promise<{ success: boolean; bindCode: string; channel: AssistantChannelView }>;
}

export const assistantApi: AssistantApi = {
  async fetchAssistant(this: ApiContext) {
    return await this._request<AssistantSnapshot>('/assistant');
  },

  async fetchAssistantAgent(this: ApiContext) {
    return await this._request<Agent>('/assistant/agent');
  },

  async startNewAssistantSegment(this: ApiContext) {
    return await this._request<AssistantSegmentResult>('/assistant/segments', {
      method: 'POST',
    });
  },

  async fetchAssistantChannels(this: ApiContext) {
    return await this._request<AssistantChannels>('/assistant/channels');
  },

  async startWechatAssistantLogin(this: ApiContext) {
    return await this._request<AssistantChannelView>('/assistant/channels/wechat/login', {
      method: 'POST',
    });
  },

  async fetchWechatAssistantQr(this: ApiContext) {
    return await this._request<AssistantChannelView>('/assistant/channels/wechat/qr');
  },

  async submitWechatAssistantVerification(this: ApiContext, code: string) {
    return await this._request<AssistantChannelView>(
      '/assistant/channels/wechat/verification',
      { method: 'POST', data: { code } },
    );
  },

  async logoutWechatAssistant(this: ApiContext) {
    return await this._request<{ success: boolean; channel: AssistantChannelView }>(
      '/assistant/channels/wechat',
      { method: 'DELETE' },
    );
  },

  async startFeishuAssistantRegistration(this: ApiContext, domain?: 'feishu' | 'lark') {
    return await this._request<FeishuRegistrationStart>(
      '/assistant/channels/feishu/register/start',
      { method: 'POST', data: domain ? { domain } : {} },
    );
  },

  async pollFeishuAssistantRegistration(this: ApiContext, sessionId: string) {
    return await this._request<FeishuRegistrationPoll>(
      `/assistant/channels/feishu/register/status?sessionId=${encodeURIComponent(sessionId)}`,
    );
  },

  async saveFeishuAssistantManual(
    this: ApiContext,
    input: { appId: string; appSecret: string; domain?: string },
  ) {
    return await this._request<AssistantChannelView>('/assistant/channels/feishu/manual', {
      method: 'POST',
      data: input,
    });
  },

  async logoutFeishuAssistant(this: ApiContext) {
    return await this._request<{ success: boolean; channel: AssistantChannelView }>(
      '/assistant/channels/feishu',
      { method: 'DELETE' },
    );
  },

  async regenerateAssistantBindCode(this: ApiContext, channel: AssistantChannelId) {
    return await this._request<{
      success: boolean;
      bindCode: string;
      channel: AssistantChannelView;
    }>(`/assistant/channels/${encodeURIComponent(channel)}/bind-code`, {
      method: 'POST',
    });
  },

  async clearAssistantOwner(this: ApiContext, channel: AssistantChannelId) {
    return await this._request<{
      success: boolean;
      bindCode: string;
      channel: AssistantChannelView;
    }>(`/assistant/channels/${encodeURIComponent(channel)}/owner`, {
      method: 'DELETE',
    });
  },
};
