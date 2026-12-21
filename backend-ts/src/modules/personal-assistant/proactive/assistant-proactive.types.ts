import type {
  AssistantChannelId,
  AssistantProactiveSettings,
} from '../channels/assistant-channel.types';

export type AssistantProactiveTriggerKind = 'schedule' | 'work' | 'manual' | 'event';

export type AssistantProactiveDecision = 'notify' | 'silent';

export type AssistantProactiveTriggerStatus =
  | 'queued'
  | 'running'
  | 'silent'
  | 'notified'
  | 'failed';

export interface AssistantProactiveTriggerInput {
  kind: AssistantProactiveTriggerKind;
  /** 触发源标识（如 scheduler task id / work run id）；配合 dedupeKey 做幂等 */
  sourceId?: string;
  /** 幂等键：同一来源重复投递时只触发一次 */
  dedupeKey?: string;
  title?: string;
  /** 触发内容（原样交给助理，外层再包协议） */
  content: string;
  /** 覆盖默认主动出站渠道；缺省按设置 */
  channels?: AssistantChannelId[];
}

export interface AssistantProactiveTriggerRecord {
  id: string;
  kind: AssistantProactiveTriggerKind;
  sourceId?: string;
  dedupeKey?: string;
  title?: string;
  status: AssistantProactiveTriggerStatus;
  decision?: AssistantProactiveDecision;
  message?: string;
  assistantMessageId?: string;
  channels?: AssistantChannelId[];
  createdAt: number;
  finishedAt?: number;
  notifiedAt?: number;
  readAt?: number | null;
  error?: string;
}

export interface AssistantProactiveDeliveryRow {
  /** `${triggerId}:${channel}` 幂等键 */
  id: string;
  triggerId: string;
  channel: AssistantChannelId;
  message: string;
  status: 'pending' | 'sent' | 'failed';
  attempts: number;
  nextRetryAt?: number;
  lastError?: string;
  createdAt: number;
  sentAt?: number;
}

export interface AssistantProactiveStoreState {
  version: 1;
  triggers: AssistantProactiveTriggerRecord[];
  deliveries: AssistantProactiveDeliveryRow[];
  lastReadAt: number | null;
  lastReadMessageId: string | null;
}

export interface AssistantProactiveStatus {
  unreadCount: number;
  lastReadAt: number | null;
  lastReadMessageId: string | null;
  settings: AssistantProactiveSettings;
}

export interface AssistantProactiveMessagePayload {
  sessionId?: string;
  triggerId: string;
  kind: AssistantProactiveTriggerKind;
  title?: string;
  message: string;
  messageId?: string;
  createdAt: string;
  desktopNotification?: boolean;
  channels?: AssistantChannelId[];
}

export interface AssistantProactiveInterceptPayload {
  sessionId: string;
  trigger: AssistantProactiveTriggerInput;
  callbacks?: {
    onComplete?: (reason: string) => void;
    onError?: (error: unknown) => void;
  };
}

export interface AssistantProactiveTriggerResult {
  accepted: boolean;
  handled: boolean;
  triggerId?: string;
  duplicate?: boolean;
  reason?: string;
}

/** 触发模块与原模块解耦的 EventBus serial 钩子（Scheduler/Work 调用，PA 模块监听接管） */
export const ASSISTANT_PROACTIVE_INTERCEPT_HOOK = 'assistant.proactive.intercept';

/** 主动消息已确认要通知用户时的内部事件名 */
export const ASSISTANT_PROACTIVE_MESSAGE_EVENT = 'assistant.proactive_message';
