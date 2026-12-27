import { Inject, Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';

import { EventBusService } from '../../../common/events/event-bus.service';
import {
  MESSAGE_STORE_TOKEN,
  type IMessageStore,
} from '../../../common/persistence/message-store.interface';
import type { Message } from '../../../common/types/conversation.types';
import { DEFAULT_AGENT_ID } from '../../agents/agent-file.mapper';
import { AgentFileStore } from '../../agents/agent-file.store';
import { ChatRunnerService } from '../../chat/chat-runner.service';
import { SESSION_STORE_TOKEN } from '../../chat/session-store.facade';
import type { SessionStoreFacade } from '../../chat/session-store.facade';
import { SessionService } from '../../chat/session.service';
import { UserInputQueueService } from '../../chat/user-input-queue.service';
import { WorkRegistryService } from '../../work/work-registry.service';
import { sliceJobText } from '../../work/work-output.util';
import {
  shouldSpillWorkOutput,
  writeWorkOutputLogFile,
} from '../../work/work-output-file.util';
import { createAbortError } from '../../llm-core/utils/abort-error.util';
import {
  WORK_NOTICE_MAX_BYTES,
  type WorkAddress,
  type WorkOutcome,
  type WorkOutputRead,
  type WorkReadOptions,
  type WorkSendResult,
} from '../../work/work.types';
import type { SessionRow } from '../../../common/store/ports/types';
import {
  ASSISTANT_AGENT_ID,
  ASSISTANT_SESSION_ID,
} from '../personal-assistant.constants';
import { ButlerError } from './session-insights.service';
import {
  BUTLER_DELEGATE_TASK_MAX_CHARS,
  BUTLER_DELEGATE_TITLE_MAX_CHARS,
  BUTLER_FIELD_MAX_CHARS,
  BUTLER_TAKEOVER_MESSAGE_MAX_CHARS,
  BUTLER_TAKEOVER_WAIT_MAX_MS,
} from './butler.constants';
import type {
  ButlerDelegateParams,
  ButlerDelegateResult,
  ButlerTakeoverParams,
  ButlerTakeoverResult,
} from './butler.types';

interface TurnFinishedEvent {
  sessionId: string;
  sessionType?: string;
  reason?: string;
  normalFinish: boolean;
}

interface DelegationEntry {
  jobId: WorkAddress;
  resolve: (outcome: WorkOutcome) => void;
  cancelled: boolean;
  settled: boolean;
}

interface TurnWaiter {
  promise: Promise<TurnFinishedEvent | null>;
  cancel: () => void;
}

/**
 * 会话写操作：任务委派（新建 Web 会话）与会话接管（续聊）。
 *
 * 委派用 Work link 桥接：每次投递（首轮或 work_send 续聊）都是一个独立 run，
 * 工具调用只负责“消息被接受”即返回；回合结果由 WorkNotifier 通知助理，
 * 正文通过 work_read 读取。接管不套 Work：直接走 ChatRunner / 用户队列，
 * 忙碌时默认排队。
 */
@Injectable()
export class SessionOrchestrationService {
  private readonly logger = new Logger(SessionOrchestrationService.name);
  private readonly delegations = new Map<string, DelegationEntry>();
  /**
   * 会话级取消代际：work_stop 后递增，使已入队但尚未消费的投递失效。
   * 只靠 entry.cancelled 不够——忙时入队的消息在真正开回合前还没有 entry。
   */
  private readonly sendGenerations = new Map<string, number>();
  private readonly turnWaiters = new Map<
    string,
    Set<(event: TurnFinishedEvent | null) => void>
  >();

  constructor(
    private readonly sessionService: SessionService,
    private readonly chatRunner: ChatRunnerService,
    private readonly userInputQueue: UserInputQueueService,
    private readonly agentStore: AgentFileStore,
    private readonly workRegistry: WorkRegistryService,
    private readonly eventBus: EventBusService,
    @Inject(SESSION_STORE_TOKEN)
    private readonly sessionStore: SessionStoreFacade,
    @Inject(MESSAGE_STORE_TOKEN)
    private readonly messageStore: IMessageStore,
  ) {}

  // ============ 委派 ============

  async delegateTask(
    params: ButlerDelegateParams,
    signal?: AbortSignal,
  ): Promise<ButlerDelegateResult> {
    if (signal?.aborted) throw createAbortError('delegate aborted by user');
    const task = String(params.task ?? '').trim();
    if (!task) {
      throw new ButlerError('INVALID_ARGS', 'delegate_task requires a non-empty task');
    }
    if (task.length > BUTLER_DELEGATE_TASK_MAX_CHARS) {
      throw new ButlerError(
        'INVALID_ARGS',
        `task is too long (${task.length} chars; max ${BUTLER_DELEGATE_TASK_MAX_CHARS})`,
      );
    }

    const requestedAgentId = String(params.agentId ?? '').trim();
    const agentId = requestedAgentId || DEFAULT_AGENT_ID;
    if (agentId === ASSISTANT_AGENT_ID) {
      throw new ButlerError(
        'INVALID_ARGS',
        'The personal assistant agent is reserved for the fixed assistant session and cannot be delegated.',
      );
    }
    // 豆豆固定能力边界：委派只允许内置默认智能体，不能用它拉起用户自定义智能体。
    if (requestedAgentId && requestedAgentId !== DEFAULT_AGENT_ID) {
      throw new ButlerError(
        'INVALID_ARGS',
        'Personal assistant delegation only supports the built-in default agent.',
      );
    }
    const agent = await this.agentStore.findById(agentId);
    if (!agent) {
      throw new ButlerError('INVALID_ARGS', `Agent not found: ${agentId}`);
    }
    if (agent.settings?.hidden === true) {
      throw new ButlerError(
        'INVALID_ARGS',
        `Agent "${agentId}" is hidden and cannot be used for delegation.`,
      );
    }

    const assistant = await this.sessionService.getSessionById(ASSISTANT_SESSION_ID);
    const modelId =
      String(params.modelId ?? '').trim() ||
      assistant?.modelId ||
      assistant?.agent?.modelId ||
      agent.modelId ||
      '';
    if (!modelId) {
      throw new ButlerError(
        'MODEL_REQUIRED',
        'No model available for delegation; pass modelId or configure the assistant model.',
      );
    }

    const firstLine = task.split(/\r?\n/)[0]?.trim() || '委派任务';
    const title = (
      String(params.title ?? '').trim() || firstLine
    ).slice(0, BUTLER_DELEGATE_TITLE_MAX_CHARS);

    let session: any;
    try {
      session = await this.sessionService.createSession({
        agentId,
        modelId,
        title,
        workspacePath: params.workspacePath?.trim() || undefined,
        settings: { sandboxMode: 'workspace-write' },
        data: {
          assistantDelegation: {
            assistantSessionId: ASSISTANT_SESSION_ID,
            createdAt: new Date().toISOString(),
          },
        },
      });
    } catch (error: any) {
      const message = error?.response?.error || error?.message || String(error);
      throw new ButlerError('DELEGATE_FAILED', `Failed to create session: ${message}`);
    }

    this.eventBus.emit('session.created', {
      sessionId: session.id,
      timestamp: new Date().toISOString(),
      payload: { session },
    });

    const registration = this.registerDelegationJob(
      session.id,
      String(session.title ?? title),
    );

    // 会话创建期间用户可能已停止：不再启动首轮。
    if (signal?.aborted) {
      this.failDelegation(session.id, createAbortError('delegate aborted by user'));
      throw createAbortError('delegate aborted by user');
    }

    try {
      // 首轮也走回调结算：turn_finished 事件在队列续跑之后才发出，不能用来区分
      // “哪个 run 的哪一回合”结束；流回调在 stopStream 时触发，天然绑定本回合。
      await this.chatRunner.startStream(
        {
          sessionId: session.id,
          userMessage: {
            blocks: [{ type: 'text', text: task }],
          },
          source: {
            delegatedBy: ASSISTANT_AGENT_ID,
            assistantSessionId: ASSISTANT_SESSION_ID,
          },
        },
        registration
          ? {
              onEvent: () => {},
              onComplete: (reason) =>
                this.settleDelegationRun(
                  session.id,
                  registration.entry,
                  reason,
                ),
              onError: (error) =>
                this.settleDelegationRun(
                  session.id,
                  registration.entry,
                  'error',
                  error,
                ),
            }
          : undefined,
      );
    } catch (error: any) {
      this.failDelegation(session.id, error);
      const message = error?.response?.error || error?.message || String(error);
      throw new ButlerError(
        'DELEGATE_START_FAILED',
        `Session ${session.id} was created but the first turn failed to start: ${message}`,
      );
    }

    return {
      sessionId: session.id,
      title: String(session.title ?? title),
      agentId,
      modelId,
      workspacePath: String(session.workspacePath ?? ''),
      jobId: registration?.jobId ?? null,
      status: 'started',
      ...(registration
        ? {}
        : {
            note:
              'No completion notice is available. Use assistant_session inspect_session for status or read_transcript for details. Space out checks.',
          }),
    };
  }

  private registerDelegationJob(
    targetSessionId: string,
    label: string,
  ): { jobId: WorkAddress; entry: DelegationEntry } | null {
    // 防御：同一会话不应同时存在两个未结算的委派 entry。正常路径上上一回合
    // 的流回调已把它结算掉；若仍残留，先按完成结算，避免旧 done 永久悬挂。
    const previous = this.delegations.get(targetSessionId);
    if (previous && !previous.settled) {
      this.logger.warn(
        `委派 run 未结算即开始新回合，按完成补结算: ${targetSessionId}`,
      );
      previous.settled = true;
      previous.resolve({
        status: 'completed',
        detail: 'superseded by a new turn',
        exitCode: 0,
      });
    }

    let resolve!: (outcome: WorkOutcome) => void;
    const done = new Promise<WorkOutcome>((r) => {
      resolve = r;
    });
    const entry: DelegationEntry = {
      jobId: targetSessionId,
      resolve,
      cancelled: false,
      settled: false,
    };

    try {
      this.workRegistry.start({
        source: 'session',
        address: targetSessionId,
        addressKind: 'session',
        ownerSessionId: ASSISTANT_SESSION_ID,
        subjectSessionId: targetSessionId,
        label,
        notify: true,
        read: (opts) => this.readJobOutput(targetSessionId, opts),
        send: (input, opts) =>
          this.sendToSession(targetSessionId, input, opts?.signal),
        cancel: (reason) => this.cancelDelegation(targetSessionId, reason),
        // 只清理自己：旧 run 的 TTL 回收不能删掉同会话更新一轮的 entry。
        onDisposed: () => {
          if (this.delegations.get(targetSessionId) === entry) {
            this.delegations.delete(targetSessionId);
          }
        },
        done,
      });
      this.delegations.set(targetSessionId, entry);
      return { jobId: targetSessionId, entry };
    } catch (error: any) {
      this.logger.warn(
        `委派 Work 注册失败 (${targetSessionId}): ${error?.message ?? error}`,
      );
      resolve({ status: 'failed', detail: String(error?.message ?? error) });
      return null;
    }
  }

  private failDelegation(targetSessionId: string, error: unknown): void {
    const entry = this.delegations.get(targetSessionId);
    if (!entry) return;
    if (this.delegations.get(targetSessionId) === entry) {
      this.delegations.delete(targetSessionId);
    }
    if (!entry.settled) {
      entry.settled = true;
      entry.resolve({
        status: 'failed',
        detail: String((error as any)?.message ?? error),
      });
    }
  }

  private settleDelegationRun(
    targetSessionId: string,
    entry: DelegationEntry | null,
    reason: string,
    error?: unknown,
  ): void {
    if (!entry || entry.settled) return;
    entry.settled = true;
    // 只移除自己：同一会话可能已开始更新的一轮，不能被迟到的旧回调误删。
    if (this.delegations.get(targetSessionId) === entry) {
      this.delegations.delete(targetSessionId);
    }
    const status =
      reason === 'user_cancel'
        ? 'killed'
        : reason === 'completed'
          ? 'completed'
          : 'failed';
    entry.resolve({
      status,
      detail:
        error !== undefined
          ? String((error as any)?.message ?? error)
          : reason,
      exitCode: status === 'completed' ? 0 : 1,
    });
  }

  private cancelDelegation(targetSessionId: string, reason?: string): void {
    // 递增代际：忙时已入队、尚未开回合的投递全部失效（它们还没有 entry）。
    this.sendGenerations.set(
      targetSessionId,
      (this.sendGenerations.get(targetSessionId) ?? 0) + 1,
    );

    const entry = this.delegations.get(targetSessionId);
    if (entry) {
      this.delegations.delete(targetSessionId);
      entry.cancelled = true;
      if (!entry.settled) {
        entry.settled = true;
        entry.resolve({ status: 'killed', detail: reason });
      }
    }
    this.chatRunner.cancelStream(targetSessionId);

    // 丢弃该助理投递到目标会话、尚未消费的 coordinator 队列项。
    // 只清 senderSessionId=assistant 的项：子代理的 coordinator 投递不受影响。
    try {
      this.chatRunner.peekQueuedMessage(
        targetSessionId,
        (item) =>
          item.source.kind === 'coordinator' &&
          item.source.senderSessionId === ASSISTANT_SESSION_ID,
      );
    } catch {
      // 队列可能已被并发消费清空
    }
  }

  @OnEvent('chat.turn_finished')
  handleTurnFinished(event: TurnFinishedEvent): void {
    if (!event?.sessionId) return;

    // 委派 run 的结算走流回调（onComplete/onError），不在这里按 sessionId 结算：
    // turn_finished 在 processQueue 之后发出，此时队列里的下一条消息可能已经开了
    // 新回合，按 sessionId 找 entry 会把新 run 误结算。
    const waiters = this.turnWaiters.get(event.sessionId);
    if (waiters) {
      this.turnWaiters.delete(event.sessionId);
      for (const waiter of [...waiters]) waiter(event);
    }
  }

  // ============ 接管 ============

  async takeoverSession(
    params: ButlerTakeoverParams,
    signal?: AbortSignal,
  ): Promise<ButlerTakeoverResult> {
    if (signal?.aborted) throw createAbortError('takeover aborted by user');
    const target = await this.requireWebSession(params.sessionId);
    if (signal?.aborted) throw createAbortError('takeover aborted by user');
    const message = String(params.message ?? '').trim();
    if (!message) {
      throw new ButlerError('INVALID_ARGS', 'takeover_session requires a non-empty message');
    }
    if (message.length > BUTLER_TAKEOVER_MESSAGE_MAX_CHARS) {
      throw new ButlerError(
        'INVALID_ARGS',
        `message is too long (${message.length} chars; max ${BUTLER_TAKEOVER_MESSAGE_MAX_CHARS})`,
      );
    }

    const delivery = params.delivery ?? 'queue';
    const waitMs = Math.min(
      Math.max(0, Math.trunc(params.waitMs ?? 0)),
      BUTLER_TAKEOVER_WAIT_MAX_MS,
    );
    const busy = this.chatRunner.hasActiveStream(target.id);

    if (busy) {
      const { item } = this.userInputQueue.enqueue({
        sessionId: target.id,
        content: message,
        delivery,
        messageMetadata: {
          delegatedBy: ASSISTANT_AGENT_ID,
          assistantSessionId: ASSISTANT_SESSION_ID,
        },
      });
      if (delivery === 'interrupt') {
        await this.chatRunner.sendQueuedNow(target.id, item.id);
        return {
          sessionId: target.id,
          title: target.title ?? null,
          status: 'interrupted',
          itemId: item.id,
        };
      }
      return {
        sessionId: target.id,
        title: target.title ?? null,
        status: 'queued',
        itemId: item.id,
        ...(delivery === 'inject'
          ? { note: 'Queued for the next tool-batch boundary.' }
          : {}),
      };
    }

    const waiter =
      waitMs > 0 ? this.createTurnWaiter(target.id, waitMs, signal) : null;
    try {
      await this.startTurn(target.id, message);
    } catch (error: any) {
      waiter?.cancel();
      const detail = error?.response?.error || error?.message || String(error);
      throw new ButlerError(
        'TAKEOVER_FAILED',
        `Failed to start a turn in session ${target.id}: ${detail}`,
      );
    }

    if (!waiter) {
      return {
        sessionId: target.id,
        title: target.title ?? null,
        status: 'started',
      };
    }

    // 用户停止回合：等待立即结束，目标会话的回合继续在后台跑。
    if (signal?.aborted) {
      waiter.cancel();
      throw createAbortError('takeover wait aborted by user');
    }

    const event = await waiter.promise;
    if (signal?.aborted) {
      throw createAbortError('takeover wait aborted by user');
    }
    if (!event) {
      return {
        sessionId: target.id,
        title: target.title ?? null,
        status: 'timed_out',
        note: `No turn completion within ${waitMs}ms; the turn is still running.`,
      };
    }

    const reply = await this.lastAssistantText(target.id);
    if (!event.normalFinish) {
      return {
        sessionId: target.id,
        title: target.title ?? null,
        status: 'failed',
        note: `turn finished: ${event.reason ?? 'unknown'}`,
        ...(reply ? { reply: reply.slice(0, BUTLER_FIELD_MAX_CHARS) } : {}),
      };
    }
    return {
      sessionId: target.id,
      title: target.title ?? null,
      status: 'completed',
      reply: reply.slice(0, BUTLER_FIELD_MAX_CHARS),
    };
  }

  private async startTurn(sessionId: string, message: string): Promise<void> {
    await this.chatRunner.startStream({
      sessionId,
      userMessage: {
        blocks: [{ type: 'text', text: message }],
      },
      source: {
        delegatedBy: ASSISTANT_AGENT_ID,
        assistantSessionId: ASSISTANT_SESSION_ID,
      },
    });
  }

  private async requireWebSession(sessionId: string): Promise<SessionRow> {
    const id = String(sessionId ?? '').trim();
    if (!id) {
      throw new ButlerError('INVALID_ARGS', 'sessionId is required');
    }
    if (id === ASSISTANT_SESSION_ID) {
      throw new ButlerError(
        'SESSION_TYPE_NOT_ALLOWED',
        'The assistant cannot take over its own session.',
      );
    }
    const row = await this.sessionStore.get(id);
    if (!row) {
      throw new ButlerError('SESSION_NOT_FOUND', `Session not found: ${id}`);
    }
    if (row.sessionType !== 'web') {
      throw new ButlerError(
        'SESSION_TYPE_NOT_ALLOWED',
        `Only web sessions can be taken over; got ${row.sessionType}.`,
      );
    }
    return row;
  }

  // ============ Job 读取 / 追加 ============

  private async readJobOutput(
    sessionId: string,
    opts: WorkReadOptions = {},
  ): Promise<WorkOutputRead> {
    if (opts.signal?.aborted) throw createAbortError('work read aborted');
    const messages = await this.loadMessages(sessionId, opts.signal);
    if (opts.signal?.aborted) throw createAbortError('work read aborted');
    const maxBytes = opts.maxBytes ?? WORK_NOTICE_MAX_BYTES;
    if (opts.incremental) {
      const output = this.readUnreadAssistant(messages, opts);
      const fullText = this.assistantSegments(messages)
        .map((segment) => segment.text)
        .join('\n\n---\n\n');
      const logFilePath = await this.maybeSpillSessionOutput(
        sessionId,
        output.text,
        fullText,
        maxBytes,
        output.truncated,
      );
      if (logFilePath) {
        return {
          ...output,
          size: Buffer.byteLength(fullText, 'utf8'),
          logFilePath,
        };
      }
      return output;
    }
    const text = this.lastAssistantTextFromMessages(messages);
    const sliced = sliceJobText(text, { maxBytes });
    const fullText = this.assistantSegments(messages)
      .map((segment) => segment.text)
      .join('\n\n---\n\n');
    const logFilePath = await this.maybeSpillSessionOutput(
      sessionId,
      text,
      fullText,
      maxBytes,
      sliced.truncated,
    );
    if (logFilePath) {
      return {
        ...sliced,
        size: Buffer.byteLength(fullText, 'utf8'),
        logFilePath,
      };
    }
    return sliced;
  }

  /**
   * 输出超过读取上限或通知内联阈值时，把完整 assistant 正文临时落盘，
   * 让 work_read / 完成通知可以通过 logFilePath 交给 read 工具读取剩余内容。
   */
  private async maybeSpillSessionOutput(
    sessionId: string,
    currentText: string,
    fullText: string,
    maxBytes: number,
    truncated = false,
  ): Promise<string | undefined> {
    if (!shouldSpillWorkOutput(currentText, maxBytes, truncated)) {
      return undefined;
    }
    const content = fullText || currentText;
    if (!content) return undefined;
    try {
      return await writeWorkOutputLogFile('session', sessionId, content);
    } catch (error: any) {
      this.logger.warn(
        `委派会话输出落盘失败 (${sessionId}): ${error?.message ?? error}`,
      );
      return undefined;
    }
  }

  private async sendToSession(
    sessionId: string,
    input: string,
    signal?: AbortSignal,
  ): Promise<WorkSendResult> {
    if (signal?.aborted) throw createAbortError('work send aborted');
    const busy = this.chatRunner.hasActiveStream(sessionId);
    const generation = this.sendGenerations.get(sessionId) ?? 0;

    // 每次投递对应一个新的 Work run，但 run 的注册时机取决于队列：
    // - 空闲：立刻注册，随后 enqueue 会直接开回合；
    // - 忙：消息先入队，等它真正被消费（上一回合结束）时再注册。
    //   WorkRegistry 不允许同一地址并存两个 running run，提前注册必然失败。
    let entry: DelegationEntry | null = null;
    const register = (): void => {
      if (entry) return;
      // 复用 link 上已有的标题（delegateTask 写入的会话标题）；别用地址回退值覆盖它。
      const label =
        this.workRegistry.get(sessionId)?.label ??
        `Delegated session ${sessionId}`;
      entry =
        this.registerDelegationJob(sessionId, label)?.entry ?? null;
    };
    if (!busy) register();

    try {
      await this.chatRunner.enqueueMessage({
        sessionId,
        blocks: [{ type: 'text', text: input }],
        source: {
          kind: 'coordinator',
          senderSessionId: ASSISTANT_SESSION_ID,
        },
        isValid: () => {
          const valid =
            !signal?.aborted &&
            (this.sendGenerations.get(sessionId) ?? 0) === generation &&
            !entry?.cancelled;
          // 队列项未消费就被判定失效（用户中止/取消）：把已注册的 run 结算掉，
          // 否则它会一直停在 running，直到长时间 TTL 回收。
          if (!valid) {
            this.settleDelegationRun(
              sessionId,
              entry,
              'user_cancel',
              'work send dropped before the turn started',
            );
          }
          return valid;
        },
        onConsumed: () => {
          try {
            register();
          } catch (error) {
            this.logger.warn(
              `续聊 run 注册失败 (${sessionId}): ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        },
        callbacks: {
          onEvent: () => {},
          onComplete: (reason) =>
            this.settleDelegationRun(sessionId, entry, reason),
          onError: (error) =>
            this.settleDelegationRun(sessionId, entry, 'error', error),
        },
      });
    } catch (error) {
      this.settleDelegationRun(sessionId, entry, 'error', error);
      throw error;
    }

    return busy
      ? {
          delivery: 'queued',
          detail: 'queued; a new turn will start after the current one',
        }
      : {
          delivery: 'started',
          detail:
            'new turn accepted; the reply will arrive in the completion notice',
        };
  }

  private createTurnWaiter(
    sessionId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): TurnWaiter {
    let resolvePromise!: (event: TurnFinishedEvent | null) => void;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const promise = new Promise<TurnFinishedEvent | null>((resolve) => {
      resolvePromise = resolve;
    });
    const done = (event: TurnFinishedEvent | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      const set = this.turnWaiters.get(sessionId);
      if (set) {
        set.delete(done);
        if (set.size === 0) this.turnWaiters.delete(sessionId);
      }
      resolvePromise(event);
    };
    const set = this.turnWaiters.get(sessionId) ?? new Set();
    set.add(done);
    this.turnWaiters.set(sessionId, set);
    timer = setTimeout(() => done(null), Math.max(1, timeoutMs));
    if (signal?.aborted) {
      done(null);
    } else if (signal) {
      onAbort = () => done(null);
      signal.addEventListener('abort', onAbort, { once: true });
    }
    return {
      promise,
      cancel: () => {
        if (onAbort) signal?.removeEventListener('abort', onAbort);
        done(null);
      },
    };
  }

  private async loadMessages(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<Message[]> {
    if (signal?.aborted) throw createAbortError('work read aborted');
    try {
      const messages = await this.messageStore.loadContext({
        sessionId,
        keepReasoningContent: false,
      });
      if (signal?.aborted) throw createAbortError('work read aborted');
      return messages;
    } catch (error: any) {
      if (error?.name === 'AbortError') throw error;
      this.logger.warn(
        `读取会话结果失败 (${sessionId}): ${error?.message ?? error}`,
      );
      return [];
    }
  }

  private assistantSegments(
    messages: Message[],
  ): Array<{ index: number; id: string; text: string }> {
    const segments: Array<{ index: number; id: string; text: string }> = [];
    messages.forEach((message, index) => {
      if (message.role !== 'assistant') return;
      const text = message.content
        .filter(
          (block) =>
            block.type === 'text' &&
            block.origin !== 'system' &&
            block.text.trim().length > 0,
        )
        .map((block) => (block as { text: string }).text)
        .join('');
      if (text.trim()) segments.push({ index, id: message.id, text });
    });
    return segments;
  }

  private lastAssistantTextFromMessages(messages: Message[]): string {
    const segments = this.assistantSegments(messages);
    return segments.length > 0 ? segments[segments.length - 1]!.text : '';
  }

  private async lastAssistantText(sessionId: string): Promise<string> {
    return this.lastAssistantTextFromMessages(await this.loadMessages(sessionId));
  }

  private readUnreadAssistant(
    messages: Message[],
    opts: WorkReadOptions,
  ): WorkOutputRead {
    const segments = this.assistantSegments(messages);
    let startIndex = -1;
    if (opts.cursor) {
      const found = messages.findIndex((message) => message.id === opts.cursor);
      if (found >= 0) startIndex = found;
    }
    const unread = segments.filter((segment) => segment.index > startIndex);
    const maxBytes = opts.maxBytes ?? WORK_NOTICE_MAX_BYTES;
    if (unread.length === 0) {
      return {
        text: '',
        offset: 0,
        nextOffset: 0,
        size: 0,
        truncated: false,
      };
    }

    let kept = unread;
    let omitted = 0;
    const join = (list: typeof unread) =>
      list.map((segment) => segment.text).join('\n\n---\n\n');
    while (kept.length > 1 && Buffer.byteLength(join(kept), 'utf8') > maxBytes) {
      kept = kept.slice(1);
      omitted += 1;
    }

    let text = join(kept);
    let truncated = false;
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      const sliced = sliceJobText(text, { maxBytes });
      text = sliced.text;
      truncated = true;
    }
    if (omitted > 0) {
      text = `[${omitted} earlier segment${omitted > 1 ? 's' : ''} omitted: exceeds the single-read limit]\n\n${text}`;
      truncated = true;
    }

    const size = Buffer.byteLength(join(unread), 'utf8');
    return {
      text,
      offset: 0,
      nextOffset: size,
      size,
      truncated,
      nextCursor: kept[kept.length - 1]?.id,
    };
  }
}
