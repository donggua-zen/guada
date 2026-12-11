import { Injectable, Logger } from "@nestjs/common";
import { OnEvent } from "@nestjs/event-emitter";
import { ChatRunnerService } from "../chat/chat-runner.service";
import { HOOKS, type StepHandoffPayload } from "../chat/types/hooks.contract";
import { WorkNoticeBuilder } from "./work-notice.builder";
import { WorkNoticeOutboxService } from "./work-notice-outbox.service";
import { WorkRegistryService } from "./work-registry.service";
import type { WorkSettledEvent } from "./work.types";

interface TurnFinishedEvent {
  sessionId: string;
  sessionType?: string;
  reason?: string;
  normalFinish: boolean;
}

/**
 * Work 完成通知的三个触发点：
 * - settle 且 owner 空闲 → 构建正文 + enqueue + flush(enqueue)
 * - STEP_HANDOFF → flush(inject)
 * - turn_finished(normal) → flush(enqueue)
 *
 * settle 时若已有 read consumer 在等待/读取，不产生通知；正文由 read 交付。
 */
@Injectable()
export class WorkNotifierService {
  private readonly logger = new Logger(WorkNotifierService.name);

  constructor(
    private readonly chatRunner: ChatRunnerService,
    private readonly registry: WorkRegistryService,
    private readonly builder: WorkNoticeBuilder,
    private readonly outbox: WorkNoticeOutboxService,
  ) {}

  @OnEvent("work.settled")
  async handleWorkSettled(event: WorkSettledEvent): Promise<void> {
    if (this.registry.isShuttingDown()) return;
    if (!event.notify) return;
    if (event.work.observed) return;

    const ref = { address: event.work.address, runId: event.work.runId };
    if (this.registry.hasActiveReadConsumer(ref, event.ownerSessionId)) {
      // 有人在 work_read/wait，正文由拉取路径交付；不产生通知。
      return;
    }

    let built;
    try {
      built = await this.builder.build(event.work);
    } catch (error: any) {
      this.logger.error(
        `work 通知构建失败 (${event.work.address}): ${error?.message ?? error}`,
      );
      return;
    }
    if (built.skip || !built.payload) return;

    try {
      await this.outbox.enqueue({
        work: event.work,
        payload: built.payload,
        contentClaim: built.contentClaim,
      });
    } catch (error: any) {
      if (built.contentClaim) {
        this.registry.releaseReadDelivery(ref);
      }
      this.logger.error(
        `work 通知入队失败 (${event.work.address}): ${error?.message ?? error}`,
      );
      return;
    }

    if (this.chatRunner.hasActiveStream(event.ownerSessionId)) return;
    try {
      await this.outbox.flush(event.ownerSessionId, "enqueue");
    } catch (error: any) {
      this.logger.error(
        `work 通知投递失败 (${event.ownerSessionId}): ${error?.message ?? error}`,
      );
    }
  }

  /** 工具边界：注入当前回合的下一次请求。 */
  @OnEvent(HOOKS.STEP_HANDOFF)
  async handleStepHandoffBoundary(payload: StepHandoffPayload): Promise<void> {
    if (payload.abortSignal?.aborted) return;
    if (this.registry.isShuttingDown()) return;
    try {
      await this.outbox.flush(payload.sessionContext.sessionId, "inject", {
        sessionContext: payload.sessionContext,
        turnId: payload.turnId,
        signal: payload.abortSignal,
      });
    } catch (error: any) {
      this.logger.error(
        `work 通知注入失败 (${payload.sessionContext.sessionId}): ${error?.message ?? error}`,
      );
    }
  }

  /** 回合正常收尾：把仍 pending 的通知作为新回合消息投出。 */
  @OnEvent("chat.turn_finished")
  async handleTurnFinished(event: TurnFinishedEvent): Promise<void> {
    if (!event.normalFinish) return;
    if (this.registry.isShuttingDown()) return;
    try {
      await this.outbox.flush(event.sessionId, "enqueue");
    } catch (error: any) {
      this.logger.error(
        `work 通知收尾投递失败 (${event.sessionId}): ${error?.message ?? error}`,
      );
    }
  }
}
