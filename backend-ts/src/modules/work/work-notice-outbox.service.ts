import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { OnEvent } from "@nestjs/event-emitter";
import type { Message } from "../../common/types/conversation.types";
import { EventBusService } from "../../common/events/event-bus.service";
import type { ISessionContext } from "../chat/session-context";
import { ChatRunnerService } from "../chat/chat-runner.service";
import { ASSISTANT_SESSION_ID } from "../personal-assistant/personal-assistant.constants";
import { ASSISTANT_PROACTIVE_INTERCEPT_HOOK } from "../personal-assistant/proactive/assistant-proactive.types";
import { WorkRegistryService } from "./work-registry.service";
import {
  WORK_NOTICE_STORE,
  type WorkNoticeStore,
} from "./work-notice.store";
import type {
  WorkNoticeContentClaim,
  WorkNoticeFlushResult,
  WorkNoticeMode,
  WorkNoticePayload,
  WorkNoticeRow,
} from "./work-notice.types";
import {
  WORK_NOTICE_LEASE_MS,
  WORK_UNREPORTED_MAX_MS,
  type WorkSnapshot,
} from "./work.types";

const FLUSH_BATCH_LIMIT = 20;

interface ReadyRow {
  row: WorkNoticeRow;
  payload: WorkNoticePayload;
  contentClaim?: WorkNoticeContentClaim;
}

/**
 * Work 完成通知的 pending outbox（单通道语义）。
 *
 * - notify=true 的正文由 builder 在 settle 时从 work 读走并推进 cursor；
 * - outbox 只负责把 payload 投递到 ChatRunner / 当前请求；
 * - 入队/append 成功即 delivered，markObserved 并释放内容 claim；
 * - 队列启动失败、会话清理、崩溃导致的通知丢失接受；
 * - 不再使用 ChatRunner 的 isValid/onConsumed/onFailed/onInvalid 回调。
 */
@Injectable()
export class WorkNoticeOutboxService {
  private readonly logger = new Logger(WorkNoticeOutboxService.name);
  /** per-owner 串行链：flush / cancel / cancelOwner 互不交错 */
  private readonly ownerChains = new Map<string, Promise<unknown>>();

  constructor(
    private readonly registry: WorkRegistryService,
    private readonly chatRunner: ChatRunnerService,
    @Inject(WORK_NOTICE_STORE)
    private readonly store: WorkNoticeStore,
    @Optional()
    private readonly eventBus?: EventBusService,
  ) {}

  async enqueue(input: {
    work: WorkSnapshot;
    payload: WorkNoticePayload;
    contentClaim?: WorkNoticeContentClaim;
  }): Promise<void> {
    const { work, payload, contentClaim } = input;
    const current = this.registry.get(work.address, work.ownerSessionId);
    if (!current || current.runId !== work.runId || current.observed) {
      if (contentClaim) this.releaseContentClaim(contentClaim);
      return;
    }

    const inserted = await this.store.insert({
      id: `notice-${work.runId}`,
      ownerSessionId: work.ownerSessionId,
      address: work.address,
      runId: work.runId,
      source: work.source,
      label: work.label,
      createdAt: Date.now(),
      expiresAt: Date.now() + WORK_UNREPORTED_MAX_MS,
      payload,
      contentClaim,
      status: "pending",
      attempts: 0,
    });
    if (!inserted && contentClaim) {
      // 同一 run 已有行：本次 claim 没有归属，释放避免卡住 work_read。
      this.releaseContentClaim(contentClaim);
    }
  }

  async hasPending(ownerSessionId: string): Promise<boolean> {
    const rows = await this.store.list(ownerSessionId);
    return rows.some(
      (row) => row.status === "pending" || row.status === "claimed",
    );
  }

  cancel(
    ownerSessionId: string,
    ref: { address: string; runId: string },
    reason: string,
  ): Promise<void> {
    return this.runOnOwner(ownerSessionId, () =>
      this.doCancel(ownerSessionId, ref, reason),
    );
  }

  cancelOwner(ownerSessionId: string, reason: string): Promise<void> {
    return this.runOnOwner(ownerSessionId, () =>
      this.doCancelOwner(ownerSessionId, reason),
    );
  }

  @OnEvent("work.observed")
  handleWorkObserved(event: {
    ownerSessionId: string;
    address: string;
    runId: string;
  }): Promise<void> {
    return this.cancel(
      event.ownerSessionId,
      { address: event.address, runId: event.runId },
      "observed",
    ).catch((error) =>
      this.logger.error(
        `work notice observed 取消失败 (${event.address}): ${String(error)}`,
      ),
    );
  }

  /** 会话删除：pending/claimed 行不再有投递目标。 */
  @OnEvent("session.deleted")
  handleSessionDeleted(event: { sessionId?: string }): Promise<void> {
    if (!event?.sessionId) return Promise.resolve();
    return this.cancelOwner(event.sessionId, "session deleted").catch((error) =>
      this.logger.error(
        `work notice 会话删除取消失败 (${event.sessionId}): ${String(error)}`,
      ),
    );
  }

  flush(
    ownerSessionId: string,
    mode: WorkNoticeMode,
    ctx?: {
      sessionContext: ISessionContext;
      turnId?: string;
      signal?: AbortSignal;
    },
  ): Promise<WorkNoticeFlushResult> {
    return this.runOnOwner(ownerSessionId, () =>
      this.doFlush(ownerSessionId, mode, ctx),
    );
  }

  private runOnOwner<T>(
    ownerSessionId: string,
    run: () => Promise<T>,
  ): Promise<T> {
    const previous = this.ownerChains.get(ownerSessionId);
    const next = (previous ?? Promise.resolve())
      .catch(() => undefined)
      .then(run);
    this.ownerChains.set(ownerSessionId, next);
    return next.finally(() => {
      if (this.ownerChains.get(ownerSessionId) === next) {
        this.ownerChains.delete(ownerSessionId);
      }
    });
  }

  private async doCancel(
    ownerSessionId: string,
    ref: { address: string; runId: string },
    reason: string,
  ): Promise<void> {
    const rows = await this.store.list(ownerSessionId);
    const targets = rows.filter(
      (row) =>
        row.address === ref.address &&
        row.runId === ref.runId &&
        (row.status === "pending" || row.status === "claimed"),
    );
    const ids = targets.map((row) => row.id);
    if (ids.length === 0) return;
    for (const row of targets) this.releaseRowClaim(row);
    await this.store.cancel(ids, reason);
  }

  private async doCancelOwner(
    ownerSessionId: string,
    reason: string,
  ): Promise<void> {
    const rows = await this.store.list(ownerSessionId);
    const targets = rows.filter(
      (row) => row.status === "pending" || row.status === "claimed",
    );
    if (targets.length === 0) return;
    for (const row of targets) this.releaseRowClaim(row);
    await this.store.cancel(
      targets.map((row) => row.id),
      reason,
    );
  }

  private async doFlush(
    ownerSessionId: string,
    mode: WorkNoticeMode,
    ctx?: {
      sessionContext: ISessionContext;
      turnId?: string;
      signal?: AbortSignal;
    },
  ): Promise<WorkNoticeFlushResult> {
    const now = Date.now();
    // 过期 pending 行在 purge 前释放内容 claim。
    const beforePurge = await this.store.list(ownerSessionId);
    for (const row of beforePurge) {
      if (row.expiresAt <= now && row.status === "pending") {
        this.releaseRowClaim(row);
      }
    }
    await this.store.purgeExpired(now);

    const claimed = await this.store.claim(
      ownerSessionId,
      FLUSH_BATCH_LIMIT,
      now + WORK_NOTICE_LEASE_MS,
    );
    let cancelled = 0;
    let failed = 0;
    const ready: ReadyRow[] = [];

    for (const row of claimed) {
      const current = this.registry.get(row.address, ownerSessionId);
      if (!current) {
        this.releaseRowClaim(row);
        await this.store.cancel([row.id], "work record expired");
        cancelled += 1;
        continue;
      }
      if (current.runId !== row.runId) {
        this.releaseRowClaim(row);
        await this.store.cancel([row.id], "superseded");
        cancelled += 1;
        continue;
      }
      if (current.observed) {
        this.releaseRowClaim(row);
        await this.store.cancel([row.id], "observed");
        cancelled += 1;
        continue;
      }
      if (row.expiresAt <= now) {
        this.releaseRowClaim(row);
        await this.store.cancel([row.id], "expired");
        cancelled += 1;
        continue;
      }
      ready.push({
        row,
        payload: row.payload,
        contentClaim: row.contentClaim,
      });
    }

    if (ready.length === 0) {
      return { delivered: 0, cancelled, failed };
    }

    if (mode === "inject") {
      return this.deliverInject(ownerSessionId, ready, ctx, cancelled, failed);
    }
    return this.deliverEnqueue(ownerSessionId, ready, cancelled, failed);
  }

  private async deliverInject(
    ownerSessionId: string,
    rows: ReadyRow[],
    ctx:
      | {
          sessionContext: ISessionContext;
          turnId?: string;
          signal?: AbortSignal;
        }
      | undefined,
    cancelled: number,
    failed: number,
  ): Promise<WorkNoticeFlushResult> {
    if (!ctx) {
      await this.store.release(
        rows.map((item) => item.row.id),
        "inject requires session context",
      );
      return { delivered: 0, cancelled, failed: failed + rows.length };
    }

    const blocks = rows.flatMap((item) => item.payload.blocks);
    const noticeSources = rows.flatMap((item) => item.payload.noticeSources);
    const first = rows[0]!;
    const message: Message = {
      id: ctx.sessionContext.generateMessageId(),
      role: "user",
      kind: "user",
      source: first.payload.messageSource,
      metadata: { noticeSources },
      content: blocks,
    };

    try {
      await ctx.sessionContext.appendMessages([message]);
    } catch (error: any) {
      const detail = String(error?.message ?? error);
      // 保留 contentClaim：正文只在本行里，重试成功前 work_read 不能抢走。
      await this.store.release(
        rows.map((item) => item.row.id),
        detail,
      );
      this.logger.error(
        `work notice 注入失败 (${ownerSessionId}): ${detail}`,
      );
      return { delivered: 0, cancelled, failed: failed + rows.length };
    }

    try {
      await ctx.sessionContext.publishStream({
        type: "user_message",
        messageId: message.id,
        turnId: ctx.turnId ?? message.id,
        userMessage: message,
      } as any);
    } catch (error) {
      this.logger.warn(
        `work notice 实时广播失败 (${message.id}): ${String(error)}`,
      );
    }

    const applied = new Set(
      await this.store.markDelivered(rows.map((item) => item.row.id)),
    );
    let delivered = 0;
    for (const item of rows) {
      if (!applied.has(item.row.id)) {
        // 行已被外部改状态：不提交 observed，避免状态/事实分叉。
        this.releaseRowClaim(item.row);
        continue;
      }
      // P1-5 known/TODO: 单通道下正文只在 payload 里。降级通知（builder 读取
      // 失败）投递后仍会在这里 markObserved，内容无法再取；暂不修复。
      this.registry.markObserved({
        address: item.row.address,
        runId: item.row.runId,
      });
      this.releaseRowClaim(item.row);
      delivered += 1;
    }
    return { delivered, cancelled, failed };
  }

  private async deliverEnqueue(
    ownerSessionId: string,
    rows: ReadyRow[],
    cancelled: number,
    failed: number,
  ): Promise<WorkNoticeFlushResult> {
    const blocks = rows.flatMap((item) => item.payload.blocks);
    const noticeSources = rows.flatMap((item) => item.payload.noticeSources);
    const first = rows[0]!;

    try {
      let handledByProactive = false;
      if (ownerSessionId === ASSISTANT_SESSION_ID && this.eventBus) {
        const text = blocks
          .filter(
            (block): block is Extract<typeof block, { type: "text" }> =>
              block.type === "text" && typeof block.text === "string",
          )
          .map((block) => block.text)
          .join("\n")
          .trim();
        if (text) {
          const intercepted = await this.eventBus.serial<
            { handled?: boolean } | undefined
          >(
            ASSISTANT_PROACTIVE_INTERCEPT_HOOK,
            {
              sessionId: ownerSessionId,
              trigger: {
                kind: "work",
                sourceId: first.row.runId,
                dedupeKey: `work:${ownerSessionId}:${first.row.runId}`,
                title: first.row.label,
                content: text,
              },
            },
            () => undefined,
          );
          handledByProactive = intercepted?.handled === true;
        }
      }

      if (!handledByProactive) {
        await this.chatRunner.enqueueMessage({
          sessionId: ownerSessionId,
          blocks,
          source: first.payload.queueSource,
          metadata: { noticeSources },
        });
      }
    } catch (error: any) {
      // 保留 contentClaim，等待下一次 flush 重试。
      await this.store.release(
        rows.map((item) => item.row.id),
        "enqueue failed",
      );
      this.logger.error(
        `work notice 入队失败 (${ownerSessionId}): ${error?.message ?? error}`,
      );
      return { delivered: 0, cancelled, failed: failed + rows.length };
    }

    const applied = new Set(
      await this.store.markDelivered(rows.map((item) => item.row.id)),
    );
    let delivered = 0;
    for (const item of rows) {
      if (!applied.has(item.row.id)) {
        this.releaseRowClaim(item.row);
        continue;
      }
      // 入队已被接受：通知行即 delivered；正文由 ChatRunner 在后续回合交付。
      // P1-5 known/TODO: 降级 payload 同样会在这里 markObserved（内容丢失）。
      this.registry.markObserved({
        address: item.row.address,
        runId: item.row.runId,
      });
      this.releaseRowClaim(item.row);
      delivered += 1;
    }
    return { delivered, cancelled, failed };
  }

  private releaseRowClaim(row: WorkNoticeRow): void {
    if (row.contentClaim) this.releaseContentClaim(row.contentClaim);
  }

  private releaseContentClaim(claim: WorkNoticeContentClaim): void {
    this.registry.releaseReadDelivery({
      address: claim.address,
      runId: claim.runId,
    });
  }
}
