import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { EventBusService } from '../../../common/events/event-bus.service';
import { AssistantChannelService } from '../channels/assistant-channel.service';
import { AssistantChannelStore } from '../channels/assistant-channel.store';
import type {
  AssistantChannelId,
  AssistantProactiveSettings,
} from '../channels/assistant-channel.types';
import { ASSISTANT_SESSION_ID } from '../personal-assistant.constants';
import { AssistantProactiveStore } from './assistant-proactive.store';
import {
  ASSISTANT_PROACTIVE_MESSAGE_EVENT,
  type AssistantProactiveDeliveryRow,
  type AssistantProactiveMessagePayload,
  type AssistantProactiveTriggerRecord,
} from './assistant-proactive.types';

const RETRY_INTERVAL_MS = 15_000;
const MAX_ATTEMPTS = 5;
const DELIVERY_TTL_MS = 24 * 60 * 60 * 1000;
const RETRY_BACKOFF_MS = [30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000];

export interface AssistantProactiveDeliverySummary {
  channels: AssistantChannelId[];
  desktopEvent: boolean;
}

/**
 * 主动消息投递层：
 * - desktop：立即广播内部事件（会话未读/桌面通知由前端消费）；
 * - IM（微信/飞书）：持久化 outbox，仅投递用户开启且已绑定/连接的渠道；
 * - 失败按退避重试；仅在应用/后端进程运行期间工作。
 */
@Injectable()
export class AssistantDeliveryService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AssistantDeliveryService.name);
  private readonly inFlight = new Set<string>();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly store: AssistantProactiveStore,
    private readonly channelStore: AssistantChannelStore,
    private readonly channelService: AssistantChannelService,
    private readonly eventBus: EventBusService,
  ) {}

  async onModuleInit(): Promise<void> {
    // 启动时尝试补投遗留 pending outbox（不等待，不阻塞初始化）
    void this.flushPendingDeliveries();
    this.timer = setInterval(() => {
      void this.flushPendingDeliveries();
    }, RETRY_INTERVAL_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async deliverProactive(
    trigger: AssistantProactiveTriggerRecord,
    message: string,
    settings: AssistantProactiveSettings,
    channelsOverride?: AssistantChannelId[],
  ): Promise<AssistantProactiveDeliverySummary> {
    const targetChannels = (
      channelsOverride ??
      (['wechat', 'feishu'] as AssistantChannelId[]).filter(
        (channel) => settings.channels[channel],
      )
    ).filter((channel, index, list) => list.indexOf(channel) === index);

    const payload: AssistantProactiveMessagePayload = {
      sessionId: ASSISTANT_SESSION_ID,
      triggerId: trigger.id,
      kind: trigger.kind,
      title: trigger.title,
      message,
      messageId: trigger.assistantMessageId,
      createdAt: new Date(
        trigger.notifiedAt ?? Date.now(),
      ).toISOString(),
      desktopNotification: settings.desktopNotifications,
      channels: targetChannels,
    };

    // 桌面侧始终广播：即使用户关闭系统通知，侧栏未读仍需工作。
    this.eventBus.emit(ASSISTANT_PROACTIVE_MESSAGE_EVENT, payload);

    for (const channel of targetChannels) {
      const row: AssistantProactiveDeliveryRow = {
        id: `${trigger.id}:${channel}`,
        triggerId: trigger.id,
        channel,
        message,
        status: 'pending',
        attempts: 0,
        createdAt: Date.now(),
      };
      const inserted = await this.store.enqueueDelivery(row);
      if (inserted) {
        await this.deliverRow(row);
      }
    }

    return { channels: targetChannels, desktopEvent: true };
  }

  async flushPendingDeliveries(): Promise<void> {
    let rows: AssistantProactiveDeliveryRow[];
    try {
      rows = await this.store.listDueDeliveries();
    } catch (error: any) {
      this.logger.warn(
        `读取主动消息 outbox 失败: ${error?.message ?? error}`,
      );
      return;
    }
    for (const row of rows) {
      await this.deliverRow(row);
    }
  }

  private async deliverRow(row: AssistantProactiveDeliveryRow): Promise<void> {
    if (this.inFlight.has(row.id)) return;
    this.inFlight.add(row.id);
    try {
      const results = await this.channelService.sendProactive(row.message, [
        row.channel,
      ]);
      const result = results[0];
      const now = Date.now();
      const attempts = row.attempts + 1;

      if (result?.ok) {
        await this.store.updateDelivery(row.id, {
          status: 'sent',
          attempts,
          sentAt: now,
          nextRetryAt: undefined,
          lastError: undefined,
        });
        return;
      }

      const reason = result?.error ?? result?.reason ?? 'send failed';
      const skipped = result?.skipped === true;
      // 用户未绑定/渠道关闭属于确定性跳过，不无限重试；缺少 target 可等待用户下一条入站补齐。
      const retryable = !skipped || result?.reason === 'no-delivery-target';
      const expired = now - row.createdAt > DELIVERY_TTL_MS;
      if (!retryable || attempts >= MAX_ATTEMPTS || expired) {
        await this.store.updateDelivery(row.id, {
          status: 'failed',
          attempts,
          lastError: reason,
          nextRetryAt: undefined,
        });
        return;
      }

      const delay =
        RETRY_BACKOFF_MS[Math.min(attempts - 1, RETRY_BACKOFF_MS.length - 1)];
      await this.store.updateDelivery(row.id, {
        status: 'pending',
        attempts,
        lastError: reason,
        nextRetryAt: now + delay,
      });
    } catch (error: any) {
      const now = Date.now();
      const attempts = row.attempts + 1;
      const detail = error?.message ?? String(error);
      this.logger.warn(
        `主动消息投递异常 (${row.id}): ${detail}`,
      );
      if (attempts >= MAX_ATTEMPTS || now - row.createdAt > DELIVERY_TTL_MS) {
        await this.store.updateDelivery(row.id, {
          status: 'failed',
          attempts,
          lastError: detail,
          nextRetryAt: undefined,
        });
      } else {
        const delay =
          RETRY_BACKOFF_MS[Math.min(attempts - 1, RETRY_BACKOFF_MS.length - 1)];
        await this.store.updateDelivery(row.id, {
          status: 'pending',
          attempts,
          lastError: detail,
          nextRetryAt: now + delay,
        });
      }
    } finally {
      this.inFlight.delete(row.id);
    }
  }

  /** 供 controller/诊断读取当前渠道配置（不直接发消息） */
  async getChannelSettings(): Promise<AssistantProactiveSettings> {
    return this.channelStore.getProactiveSettings();
  }
}
