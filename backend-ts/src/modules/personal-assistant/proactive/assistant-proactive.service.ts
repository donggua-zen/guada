import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { randomUUID } from 'node:crypto';
import { ChatRunnerService } from '../../chat/chat-runner.service';
import type { StreamCallbacks } from '../../chat/chat-runner.service';
import { AssistantChannelStore } from '../channels/assistant-channel.store';
import type {
  AssistantChannelId,
  AssistantProactiveSettings,
  AssistantProactiveSettingsPatch,
} from '../channels/assistant-channel.types';
import { ASSISTANT_SESSION_ID } from '../personal-assistant.constants';
import { AssistantDeliveryService } from './assistant-delivery.service';
import {
  buildAssistantProactivePrompt,
  parseAssistantProactiveDecision,
} from './assistant-proactive.prompt';
import { AssistantProactiveStore } from './assistant-proactive.store';
import {
  ASSISTANT_PROACTIVE_INTERCEPT_HOOK,
  type AssistantProactiveInterceptPayload,
  type AssistantProactiveStatus,
  type AssistantProactiveTriggerInput,
  type AssistantProactiveTriggerRecord,
  type AssistantProactiveTriggerResult,
} from './assistant-proactive.types';

/**
 * 个人助理主动消息核心服务：
 * - 统一触发入口：隐藏 user 消息入 assistant 会话，回调捕获最终回复；
 * - 默认安静：解析 `<assistant_proactive decision="silent" />`；
 * - 确认通知：持久化触发记录并交给投递层（桌面事件 + IM outbox）。
 */
@Injectable()
export class AssistantProactiveService implements OnModuleInit {
  private readonly logger = new Logger(AssistantProactiveService.name);

  constructor(
    private readonly chatRunner: ChatRunnerService,
    private readonly channelStore: AssistantChannelStore,
    private readonly store: AssistantProactiveStore,
    private readonly delivery: AssistantDeliveryService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.store.init();
  }

  async getSettings(): Promise<AssistantProactiveSettings> {
    return this.channelStore.getProactiveSettings();
  }

  async updateSettings(
    patch: AssistantProactiveSettingsPatch,
  ): Promise<AssistantProactiveSettings> {
    return this.channelStore.updateProactiveSettings(patch);
  }

  async getStatus(): Promise<AssistantProactiveStatus> {
    const [unreadCount, read, settings] = await Promise.all([
      this.store.getUnreadCount(),
      this.store.getReadState(),
      this.channelStore.getProactiveSettings(),
    ]);
    return {
      unreadCount,
      lastReadAt: read.lastReadAt,
      lastReadMessageId: read.lastReadMessageId,
      settings,
    };
  }

  async markRead(messageId?: string | null): Promise<{ marked: number }> {
    return this.store.markAllRead(Date.now(), messageId);
  }

  async listTriggers(limit?: number): Promise<AssistantProactiveTriggerRecord[]> {
    return this.store.listTriggers(limit);
  }

  /**
   * 统一触发入口。Scheduler/Work 通过 EventBus serial 钩子进入；手动触发走 controller。
   */
  async trigger(
    input: AssistantProactiveTriggerInput,
    callbacks?: {
      onComplete?: (reason: string) => void;
      onError?: (error: unknown) => void;
    },
  ): Promise<AssistantProactiveTriggerResult> {
    const content = String(input?.content ?? '').trim();
    if (!content) {
      return { accepted: false, handled: false, reason: 'empty-content' };
    }
    const settings = await this.channelStore.getProactiveSettings();
    if (!settings.enabled) {
      return { accepted: false, handled: false, reason: 'disabled' };
    }

    const triggerId = `apt_${randomUUID()}`;
    const record: AssistantProactiveTriggerRecord = {
      id: triggerId,
      kind: input.kind,
      sourceId: input.sourceId,
      dedupeKey: input.dedupeKey,
      title: input.title?.trim() || undefined,
      status: 'running',
      channels: input.channels,
      createdAt: Date.now(),
    };
    const inserted = await this.store.insertTrigger(record);
    if (!inserted.created) {
      const existing = inserted.existing;
      return {
        accepted: true,
        handled: true,
        duplicate: true,
        triggerId: existing?.id,
        reason: 'duplicate',
      };
    }

    const promptText = buildAssistantProactivePrompt({
      triggerId,
      kind: record.kind,
      title: record.title,
      content,
    });

    const callbackState = { finalized: false };
    let collected = '';
    const streamCallbacks: StreamCallbacks = {
      onEvent: (event: any) => {
        if (
          event?.type === 'text_delta' &&
          typeof event.text === 'string'
        ) {
          collected += event.text;
        }
      },
      onComplete: (reason: string) => {
        try {
          callbacks?.onComplete?.(reason);
        } catch (error) {
          this.logger.warn(
            `主动触发回调 onComplete 异常 (${triggerId}): ${String(error)}`,
          );
        }
        if (callbackState.finalized) return;
        callbackState.finalized = true;
        void this.finishTrigger(triggerId, reason, collected).catch((error) =>
          this.logger.error(
            `主动触发收口失败 (${triggerId}): ${
              error?.message ?? String(error)
            }`,
          ),
        );
      },
      onError: (error: unknown) => {
        try {
          callbacks?.onError?.(error);
        } catch (callbackError) {
          this.logger.warn(
            `主动触发回调 onError 异常 (${triggerId}): ${String(callbackError)}`,
          );
        }
        if (callbackState.finalized) return;
        callbackState.finalized = true;
        const detail = (error as any)?.message ?? String(error);
        void this.markFailed(triggerId, detail).catch(() => undefined);
      },
    };

    try {
      await this.chatRunner.enqueueMessage({
        sessionId: ASSISTANT_SESSION_ID,
        blocks: [{ type: 'text', text: promptText }],
        source: {
          kind: `assistant_proactive:${triggerId}`,
          triggerId,
          triggerKind: input.kind,
          hidden: true,
        },
        metadata: {
          hidden: true,
          assistantProactive: {
            triggerId,
            kind: input.kind,
            title: record.title,
          },
        },
        callbacks: streamCallbacks,
      });
    } catch (error) {
      const detail = (error as any)?.message ?? String(error);
      await this.markFailed(triggerId, detail);
      try {
        callbacks?.onError?.(error);
      } catch {
        // ignore callback error
      }
      return {
        accepted: false,
        handled: false,
        triggerId,
        reason: 'enqueue-failed',
      };
    }

    return { accepted: true, handled: true, triggerId };
  }

  /** EventBus serial 钩子：Scheduler/Work 目标为 assistant 时交由主动管线接管 */
  @OnEvent(ASSISTANT_PROACTIVE_INTERCEPT_HOOK)
  async handleIntercept(
    payload: AssistantProactiveInterceptPayload,
  ): Promise<{ handled: true } | undefined> {
    if (!payload || payload.sessionId !== ASSISTANT_SESSION_ID) {
      return undefined;
    }
    const settings = await this.channelStore.getProactiveSettings();
    if (!settings.enabled) return undefined;

    const result = await this.trigger(payload.trigger, payload.callbacks);
    if (!result.accepted) return undefined;
    if (result.duplicate) {
      try {
        payload.callbacks?.onComplete?.('completed');
      } catch {
        // ignore
      }
    }
    return { handled: true };
  }

  private async finishTrigger(
    triggerId: string,
    reason: string,
    collected: string,
  ): Promise<void> {
    const record = await this.store.getTrigger(triggerId);
    if (!record) return;

    if (reason !== 'completed') {
      await this.markFailed(triggerId, `turn ended: ${reason}`);
      return;
    }

    const parsed = parseAssistantProactiveDecision(collected);
    if (parsed.decision === 'silent' || !parsed.message?.trim()) {
      await this.store.updateTrigger(triggerId, {
        status: 'silent',
        decision: 'silent',
        finishedAt: Date.now(),
      });
      return;
    }

    const message = parsed.message.trim();
    const now = Date.now();
    const updated = await this.store.updateTrigger(triggerId, {
      status: 'notified',
      decision: 'notify',
      message,
      finishedAt: now,
      notifiedAt: now,
      readAt: null,
      error: undefined,
    });
    if (!updated) return;

    const settings = await this.channelStore.getProactiveSettings();
    try {
      const summary = await this.delivery.deliverProactive(
        updated,
        message,
        settings,
        updated.channels,
      );
      if (summary.channels.length > 0) {
        const existing = updated.channels ?? [];
        const merged = Array.from(new Set([...existing, ...summary.channels]));
        await this.store.updateTrigger(triggerId, { channels: merged });
      }
    } catch (error: any) {
      this.logger.error(
        `主动消息投递失败 (${triggerId}): ${error?.message ?? error}`,
      );
    }
  }

  private async markFailed(triggerId: string, error: string): Promise<void> {
    await this.store.updateTrigger(triggerId, {
      status: 'failed',
      error,
      finishedAt: Date.now(),
    });
  }

  /**
   * 手动诊断/测试辅助：允许 controller 直接以自定义 prompt 触发一次主动回合。
   */
  async triggerManual(input: {
    content: string;
    title?: string;
    channels?: AssistantChannelId[];
  }): Promise<AssistantProactiveTriggerResult> {
    return this.trigger({
      kind: 'manual',
      sourceId: `manual:${Date.now()}`,
      title: input.title || 'Manual proactive check',
      content: input.content,
      channels: input.channels,
    });
  }
}
