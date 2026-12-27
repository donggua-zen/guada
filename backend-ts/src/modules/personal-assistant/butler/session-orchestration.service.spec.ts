import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SessionOrchestrationService } from './session-orchestration.service';
import type { WorkStartSpec } from '../../work/work.types';

describe('SessionOrchestrationService', () => {
  let sessionService: any;
  let chatRunner: any;
  let userInputQueue: any;
  let agentStore: any;
  let jobRegistry: any;
  let eventBus: any;
  let sessionStore: any;
  let messageStore: any;
  let service: SessionOrchestrationService;
  let jobSpec: WorkStartSpec;
  let startCalls: Array<{ spec: WorkStartSpec; jobId: string }>;
  let enqueued: any[];
  let streamCallbacks: any;

  const lastEnqueued = () => enqueued[enqueued.length - 1];

  const assistantMessage = (id: string, text: string) => ({
    id,
    role: 'assistant',
    content: [{ type: 'text', text }],
  });

  beforeEach(() => {
    startCalls = [];
    enqueued = [];
    streamCallbacks = undefined;
    sessionService = {
      createSession: jest.fn().mockResolvedValue({
        id: 'session-new',
        title: '新会话',
        workspacePath: 'D:/workspace/new',
        modelId: 'model-1',
      }),
      getSessionById: jest.fn().mockResolvedValue({
        modelId: 'assistant-model',
        agent: { modelId: 'agent-model' },
      }),
    };
    chatRunner = {
      startStream: jest.fn(
        async (_params: any, callbacks?: any) => {
          streamCallbacks = callbacks;
          return () => {};
        },
      ),
      enqueueMessage: jest.fn(async (params: any) => {
        enqueued.push(params);
      }),
      hasActiveStream: jest.fn().mockReturnValue(false),
      cancelStream: jest.fn(),
      sendQueuedNow: jest.fn().mockResolvedValue(undefined),
      peekQueuedMessage: jest.fn().mockReturnValue([]),
    };
    userInputQueue = {
      enqueue: jest.fn(() => ({ item: { id: 'queue-1' } })),
      remove: jest.fn(),
    };
    agentStore = {
      findById: jest.fn().mockResolvedValue({
        id: 'assistant-agent',
        name: '默认助手',
        modelId: 'agent-model',
        settings: { hidden: false },
      }),
    };
    jobRegistry = {
      start: jest.fn((spec: WorkStartSpec) => {
        jobSpec = spec;
        const jobId = `run-${startCalls.length + 1}`;
        startCalls.push({ spec, jobId });
        return jobId;
      }),
      get: jest.fn(() => ({ label: '新会话' })),
    };
    eventBus = { emit: jest.fn() };
    sessionStore = { get: jest.fn() };
    messageStore = { loadContext: jest.fn().mockResolvedValue([]) };
    service = new SessionOrchestrationService(
      sessionService,
      chatRunner,
      userInputQueue,
      agentStore,
      jobRegistry,
      eventBus,
      sessionStore,
      messageStore,
    );
  });

  describe('delegateTask', () => {
    it('创建 Web 会话、广播、启动首轮并注册 session job', async () => {
      const result = await service.delegateTask({ task: '检查项目' });

      expect(sessionService.createSession).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: 'assistant-agent',
          modelId: 'assistant-model',
          title: '检查项目',
          settings: { sandboxMode: 'workspace-write' },
          data: expect.objectContaining({
            assistantDelegation: expect.any(Object),
          }),
        }),
      );
      expect(eventBus.emit).toHaveBeenCalledWith(
        'session.created',
        expect.objectContaining({ sessionId: 'session-new' }),
      );
      expect(jobSpec).toMatchObject({
        source: 'session',
        address: 'session-new',
        addressKind: 'session',
        ownerSessionId: 'assistant',
        subjectSessionId: 'session-new',
        notify: true,
      });
      expect(chatRunner.startStream).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'session-new',
          userMessage: {
            blocks: [{ type: 'text', text: '检查项目' }],
          },
        }),
        expect.objectContaining({
          onComplete: expect.any(Function),
          onError: expect.any(Function),
        }),
      );
      expect(result).toMatchObject({
        sessionId: 'session-new',
        jobId: 'session-new',
        status: 'started',
      });
    });

    it('回合结束结算 job', async () => {
      await service.delegateTask({ task: '检查项目' });
      streamCallbacks.onComplete('completed');

      await expect(jobSpec.done).resolves.toMatchObject({
        status: 'completed',
      });
    });

    it('注册失败后提示检查原会话，不依赖通知或重复委派', async () => {
      jobRegistry.start.mockImplementationOnce(() => {
        throw new Error('registry unavailable');
      });
      const result = await service.delegateTask({ task: '检查项目' });
      expect(result.jobId).toBeNull();
      expect(result.note).toContain('No completion notice');
      expect(result.note).toContain('inspect_session');
      expect(result.note).toContain('read_transcript');
      expect(chatRunner.startStream).toHaveBeenCalledTimes(1);
    });

    it('回合异常结算 failed', async () => {
      await service.delegateTask({ task: '检查项目' });
      streamCallbacks.onError(new Error('network_error'));

      await expect(jobSpec.done).resolves.toMatchObject({
        status: 'failed',
        detail: 'network_error',
      });
    });

    it('拒绝隐藏智能体、助理自身与空任务', async () => {
      await expect(service.delegateTask({ task: '  ' })).rejects.toMatchObject({
        code: 'INVALID_ARGS',
      });

      await expect(
        service.delegateTask({
          task: 'x',
          agentId: 'guada-personal-assistant',
        }),
      ).rejects.toMatchObject({ code: 'INVALID_ARGS' });

      agentStore.findById.mockResolvedValue({
        id: 'hidden',
        settings: { hidden: true },
      });
      await expect(
        service.delegateTask({ task: 'x', agentId: 'hidden' }),
      ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    });

    it('创建成功但首轮启动失败时返回明确错误', async () => {
      chatRunner.startStream.mockRejectedValue(new Error('MODEL_NOT_RESOLVED'));

      await expect(service.delegateTask({ task: 'x' })).rejects.toMatchObject({
        code: 'DELEGATE_START_FAILED',
      });
      await expect(jobSpec.done).resolves.toMatchObject({ status: 'failed' });
    });
  });

  describe('takeoverSession', () => {
    beforeEach(() => {
      sessionStore.get.mockResolvedValue({
        id: 'session-1',
        title: '已有会话',
        sessionType: 'web',
      });
    });

    it('空闲会话直接启动新回合', async () => {
      const result = await service.takeoverSession({
        sessionId: 'session-1',
        message: '继续',
      });

      expect(chatRunner.startStream).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'session-1' }),
      );
      expect(result.status).toBe('started');
    });

    it('waitMs 时等待回合完成并返回回复', async () => {
      messageStore.loadContext.mockResolvedValue([
        assistantMessage('m1', '最终回复'),
      ]);
      const pending = service.takeoverSession({
        sessionId: 'session-1',
        message: '继续',
        waitMs: 5000,
      });
      await new Promise((resolve) => setImmediate(resolve));
      service.handleTurnFinished({
        sessionId: 'session-1',
        normalFinish: true,
        reason: 'stop',
      });

      await expect(pending).resolves.toMatchObject({
        status: 'completed',
        reply: '最终回复',
      });
    });

    it('waitMs 等待中被中止：立即结束等待，目标回合不被取消', async () => {
      const controller = new AbortController();
      const pending = service.takeoverSession(
        {
          sessionId: 'session-1',
          message: '继续',
          waitMs: 5000,
        },
        controller.signal,
      );
      await new Promise((resolve) => setImmediate(resolve));
      controller.abort();

      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(chatRunner.cancelStream).not.toHaveBeenCalled();
    });

    it('忙碌会话默认排队', async () => {
      chatRunner.hasActiveStream.mockReturnValue(true);

      const result = await service.takeoverSession({
        sessionId: 'session-1',
        message: '继续',
      });

      expect(userInputQueue.enqueue).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'session-1',
          content: '继续',
          delivery: 'queue',
        }),
      );
      expect(result).toMatchObject({ status: 'queued', itemId: 'queue-1' });
    });

    it('显式 interrupt 会立即抢断', async () => {
      chatRunner.hasActiveStream.mockReturnValue(true);

      const result = await service.takeoverSession({
        sessionId: 'session-1',
        message: '打断',
        delivery: 'interrupt',
      });

      expect(chatRunner.sendQueuedNow).toHaveBeenCalledWith(
        'session-1',
        'queue-1',
      );
      expect(result.status).toBe('interrupted');
    });

    it('拒绝助理自身与非 web 会话', async () => {
      await expect(
        service.takeoverSession({ sessionId: 'assistant', message: 'x' }),
      ).rejects.toMatchObject({ code: 'SESSION_TYPE_NOT_ALLOWED' });

      sessionStore.get.mockResolvedValue({
        id: 'child',
        title: 'child',
        sessionType: 'sub_agent',
      });
      await expect(
        service.takeoverSession({ sessionId: 'child', message: 'x' }),
      ).rejects.toMatchObject({ code: 'SESSION_TYPE_NOT_ALLOWED' });
    });
  });

  describe('session job', () => {
    beforeEach(async () => {
      await service.delegateTask({ task: '检查项目' });
    });

    it('read 返回最后一条 assistant 消息；增量按游标读取', async () => {
      messageStore.loadContext.mockResolvedValue([
        assistantMessage('m1', '第一段'),
        { id: 'u1', role: 'user', content: [{ type: 'text', text: '继续' }] },
        assistantMessage('m2', '第二段'),
      ]);

      const latest = await jobSpec.read({});
      expect(latest.text).toBe('第二段');

      const incremental = await jobSpec.read({
        incremental: true,
        cursor: 'm1',
      });
      expect(incremental.text).toBe('第二段');
      expect(incremental.nextCursor).toBe('m2');
    });

    it('超过内联阈值时把完整正文落盘并返回 logFilePath', async () => {
      const big = `HEAD-${'y'.repeat(20 * 1024)}-TAIL`;
      messageStore.loadContext.mockResolvedValue([
        assistantMessage('m1', big),
      ]);

      const output = await jobSpec.read({
        incremental: true,
        maxBytes: 128 * 1024,
      });

      expect(output.logFilePath).toBeDefined();
      expect(path.dirname(output.logFilePath!)).toBe(
        path.join(os.tmpdir(), 'guada-logs'),
      );
      expect(path.basename(output.logFilePath!)).toMatch(/^guada-session-.*\.log$/);
      expect(output.size).toBe(Buffer.byteLength(big, 'utf8'));
      await expect(fs.readFile(output.logFilePath!, 'utf8')).resolves.toBe(big);
      await fs
        .rm(output.logFilePath!, { force: true })
        .catch(() => undefined);
    });

    it('send 忙碌时排队，空闲时只回执并注册新 run', async () => {
      // 先结束首轮，让地址回到可续聊状态
      streamCallbacks.onComplete('completed');
      await jobSpec.done;

      chatRunner.hasActiveStream.mockReturnValue(true);
      const busy = await jobSpec.send!('补充');
      expect(busy).toMatchObject({ delivery: 'queued' });
      expect(lastEnqueued()).toMatchObject({
        sessionId: 'session-new',
        blocks: [{ type: 'text', text: '补充' }],
        source: { kind: 'coordinator', senderSessionId: 'assistant' },
      });
      // 忙时不提前注册（Registry 不允许同地址并存两个 running run）
      expect(startCalls).toHaveLength(1);

      // 队列项真正被消费时注册本次投递的 run
      lastEnqueued().onConsumed();
      expect(startCalls).toHaveLength(2);
      lastEnqueued().callbacks.onComplete('completed');
      await expect(startCalls[1]!.spec.done).resolves.toMatchObject({
        status: 'completed',
      });

      // 空闲：立即注册新 run，但只返回 accepted，不等待回合、不返回回复
      chatRunner.hasActiveStream.mockReturnValue(false);
      messageStore.loadContext.mockResolvedValue([
        assistantMessage('m1', '回复'),
      ]);
      const started = await jobSpec.send!('空闲');
      expect(started).toMatchObject({ delivery: 'started' });
      expect((started as any).output).toBeUndefined();
      expect(startCalls).toHaveLength(3);
      expect(lastEnqueued().blocks).toEqual([
        { type: 'text', text: '空闲' },
      ]);

      lastEnqueued().callbacks.onComplete('completed');
      await expect(jobSpec.done).resolves.toMatchObject({
        status: 'completed',
      });
    });

    it('投递被中止后队列项失效，已注册的 run 结算为 killed', async () => {
      streamCallbacks.onComplete('completed');
      await jobSpec.done;

      const controller = new AbortController();
      chatRunner.hasActiveStream.mockReturnValue(false);
      await jobSpec.send!('空闲', { signal: controller.signal });
      expect(startCalls).toHaveLength(2);

      controller.abort();
      expect(lastEnqueued().isValid()).toBe(false);
      await expect(startCalls[1]!.spec.done).resolves.toMatchObject({
        status: 'killed',
      });
    });

    it('cancel 取消目标会话流、丢弃排队投递并结算 killed', async () => {
      chatRunner.hasActiveStream.mockReturnValue(true);
      await jobSpec.send!('补充');
      const queued = lastEnqueued();

      await jobSpec.cancel('stop');

      expect(chatRunner.cancelStream).toHaveBeenCalledWith('session-new');
      expect(chatRunner.peekQueuedMessage).toHaveBeenCalledWith(
        'session-new',
        expect.any(Function),
      );
      expect(queued.isValid()).toBe(false);
      await expect(jobSpec.done).resolves.toMatchObject({
        status: 'killed',
        detail: 'stop',
      });
    });
  });
});
