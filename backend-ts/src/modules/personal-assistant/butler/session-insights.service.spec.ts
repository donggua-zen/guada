import type { SessionRow } from '../../../common/store/ports/types';
import { getSessionDir } from '../../../common/utils/session-path.util';
import { SessionInsightsService, ButlerError } from './session-insights.service';

function row(overrides: Partial<SessionRow> = {}): SessionRow {
  return {
    id: 's1',
    title: 'Session 1',
    avatarUrl: null,
    description: null,
    modelId: 'model-a',
    agentId: 'a1',
    groupId: null,
    settings: { secret: true },
    data: { absolutePath: '/secret' },
    sessionType: 'web',
    archived: false,
    pinned: false,
    botId: null,
    platform: null,
    externalId: null,
    workspacePath: '/work',
    workspaceKey: '/work',
    parentId: null,
    rootId: null,
    closedAt: null,
    closeReason: null,
    createdAt: '2026-01-04T08:00:00.000Z',
    updatedAt: '2026-01-04T09:00:00.000Z',
    lastActiveAt: '2026-01-04T09:00:00.000Z',
    ...overrides,
  };
}

function event(seq: number, type: string, data: Record<string, unknown>) {
  return { seq, type, time: 1_700_000_000_000 + seq, data } as any;
}

function turnEvents(
  turnId: string,
  startSeq: number,
  userText: string,
  assistantText: string,
) {
  return [
    event(startSeq, 'turn/start', { turnId, kind: 'turn' }),
    event(startSeq + 1, 'user/message', {
      messageId: `${turnId}-u`,
      kind: 'user',
      blocks: [{ type: 'text', text: userText }],
    }),
    event(startSeq + 2, 'assistant/message', {
      messageId: `${turnId}-a`,
      content: [{ type: 'text', text: assistantText }],
    }),
    event(startSeq + 3, 'turn/finish', { turnId, finishReason: 'stop' }),
  ];
}

describe('SessionInsightsService', () => {
  let sessionStore: any;
  let sessionService: any;
  let replay: any;
  let contentSearch: any;
  let tokenizer: any;
  let agentStore: any;
  let service: SessionInsightsService;

  beforeEach(() => {
    sessionStore = {
      queryPaged: jest.fn(),
      get: jest.fn(),
    };
    sessionService = { getSessionById: jest.fn() };
    replay = { getEventPage: jest.fn() };
    contentSearch = { scanBatch: jest.fn() };
    tokenizer = {
      countTextTokens: jest.fn(async (_profile: string, text: string) => text.length),
    };
    agentStore = {
      findManyByIds: jest.fn(
        async () => new Map([['a1', { id: 'a1', name: 'Agent One' }]]),
      ),
    };
    service = new SessionInsightsService(
      sessionStore,
      sessionService,
      replay,
      contentSearch,
      tokenizer,
      agentStore,
    );
  });

  describe('listSessions', () => {
    it('默认只列 web、排除归档、按安全字段投影', async () => {
      sessionStore.queryPaged.mockResolvedValue({
        rows: [row()],
        total: 3,
      });

      const result = await service.listSessions({});

      expect(sessionStore.queryPaged).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionType: 'web',
          archived: false,
        }),
        'lastActiveDesc',
        { skip: 0, limit: 20 },
      );
      expect(result.items).toHaveLength(1);
      expect(result.items[0]).toMatchObject({
        id: 's1',
        title: 'Session 1',
        sessionType: 'web',
      });
      expect(result.items[0]).not.toHaveProperty('settings');
      expect(result.items[0]).not.toHaveProperty('data');
      // 列表投影不返回发现阶段无关字段
      expect(result.items[0]).not.toHaveProperty('agent');
      expect(result.items[0]).not.toHaveProperty('modelId');
      expect(result.items[0]).not.toHaveProperty('parentId');
      expect(agentStore.findManyByIds).not.toHaveBeenCalled();
      expect(result.hasMore).toBe(true);
    });

    it('日期范围按本地日边界左闭右开，多类型走 excludeSessionTypes', async () => {
      sessionStore.queryPaged.mockResolvedValue({ rows: [], total: 0 });

      await service.listSessions({
        since: '2026-01-04',
        until: '2026-01-05',
        sessionTypes: ['web', 'bot'],
      });

      const filter = sessionStore.queryPaged.mock.calls[0][0];
      expect(filter.activeFrom).toBe(new Date(2026, 0, 4).toISOString());
      // until 是右开边界：'2026-01-05' = 本地 2026-01-05 00:00（不含）
      expect(filter.activeTo).toBe(new Date(2026, 0, 5).toISOString());
      expect(filter.excludeSessionTypes).toEqual(
        expect.arrayContaining(['sub_agent', 'side_chat', 'assistant', 'team']),
      );
      expect(filter.excludeSessionTypes).not.toContain('web');
      expect(filter.excludeSessionTypes).not.toContain('bot');
    });

    it('非法类型与倒置日期返回 INVALID_ARGS', async () => {
      await expect(
        service.listSessions({ sessionTypes: ['sub_agent' as any] }),
      ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
      await expect(
        service.listSessions({ since: '2026-01-05', until: '2026-01-04' }),
      ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
      await expect(
        service.listSessions({ since: '2026-02-30' }),
      ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    });
  });

  describe('searchSessions', () => {
    it('合并标题命中与正文命中，标题优先', async () => {
      const titleRow = row({ id: 'title-1', title: 'Docker deploy' });
      const contentRow = row({ id: 'content-1', title: 'Notes' });
      sessionStore.queryPaged
        .mockResolvedValueOnce({ rows: [titleRow], total: 1 })
        .mockResolvedValueOnce({ rows: [contentRow], total: 1 });
      contentSearch.scanBatch.mockResolvedValue({
        scanned: 1,
        matches: new Map([['content-1', '...docker compose up...']]),
      });

      const result = await service.searchSessions({ query: 'docker' });

      expect(result.items.map((item) => item.id)).toEqual([
        'title-1',
        'content-1',
      ]);
      expect(result.items[0].matchType).toBe('title');
      expect(result.items[0]).not.toHaveProperty('agent');
      expect(result.items[0]).not.toHaveProperty('modelId');
      expect(result.items[0]).not.toHaveProperty('parentId');
      expect(result.items[1]).toMatchObject({
        matchType: 'content',
        matchSnippet: '...docker compose up...',
      });
      expect(result.scannedCandidates).toBe(1);
    });

    it('scope=title 时不扫描正文', async () => {
      sessionStore.queryPaged.mockResolvedValue({ rows: [], total: 0 });

      await service.searchSessions({ query: 'x', scope: 'title' });

      expect(sessionStore.queryPaged).toHaveBeenCalledTimes(1);
      expect(contentSearch.scanBatch).not.toHaveBeenCalled();
    });
  });

  describe('inspectSession', () => {
    it('拒绝助理自身与子代理会话', async () => {
      await expect(
        service.inspectSession({ sessionId: 'assistant' }),
      ).rejects.toMatchObject({ code: 'SESSION_TYPE_NOT_ALLOWED' });

      sessionStore.get.mockResolvedValue(row({ sessionType: 'sub_agent' }));
      await expect(
        service.inspectSession({ sessionId: 'child' }),
      ).rejects.toMatchObject({ code: 'SESSION_TYPE_NOT_ALLOWED' });
    });

    it('不存在返回 SESSION_NOT_FOUND', async () => {
      sessionStore.get.mockResolvedValue(null);
      await expect(
        service.inspectSession({ sessionId: 'missing' }),
      ).rejects.toBeInstanceOf(ButlerError);
      await expect(
        service.inspectSession({ sessionId: 'missing' }),
      ).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
    });

    it('只返回安全元信息、子代理与日志目录，不读事件也不返回最近消息', async () => {
      sessionStore.get.mockResolvedValue(row());
      sessionService.getSessionById.mockResolvedValue({
        id: 's1',
        isStreaming: true,
        subSessions: [{ id: 'child-1', title: 'Child', isStreaming: true }],
      });

      const result = await service.inspectSession({ sessionId: 's1' });

      expect(result.session).toMatchObject({
        id: 's1',
        isStreaming: true,
        subAgents: [{ id: 'child-1', status: 'running' }],
      });
      expect(result.session).not.toHaveProperty('settings');
      expect(result.sessionDir).toBe(getSessionDir('s1'));
      expect(result).not.toHaveProperty('recent');
      expect(result).not.toHaveProperty('page');
      expect(replay.getEventPage).not.toHaveBeenCalled();
    });
  });

  describe('readTranscript', () => {
    it('按回合输出文本并携带游标', async () => {
      sessionStore.get.mockResolvedValue(row());
      replay.getEventPage.mockResolvedValue({
        events: turnEvents('t1', 1, 'hello', 'hi'),
        hasMore: true,
        nextBeforeSeq: 0,
      });

      const result = await service.readTranscript({ sessionId: 's1', turns: 1 });

      expect(result.text).toContain('hello');
      expect(result.text).toContain('hi');
      expect(result.stats.turns).toBe(1);
      expect(result.hasMore).toBe(true);
      expect(result.nextBeforeSeq).toBe(0);
    });

    it('超出 token 预算时丢弃最旧回合并回退游标', async () => {
      sessionStore.get.mockResolvedValue(row());
      const big = 'a'.repeat(600);
      replay.getEventPage.mockResolvedValue({
        events: [
          ...turnEvents('t1', 1, big, big),
          ...turnEvents('t2', 10, big, big),
        ],
        hasMore: false,
        nextBeforeSeq: 0,
      });

      const result = await service.readTranscript({
        sessionId: 's1',
        turns: 2,
        maxTokens: 1000,
      });

      expect(result.truncated).toBe(true);
      expect(result.stats.turns).toBe(1);
      expect(result.hasMore).toBe(true);
      expect(result.nextBeforeSeq).toBe(9);
    });

    it('单回合超长（中文场景）也会按实际 token 裁到预算内', async () => {
      sessionStore.get.mockResolvedValue(row());
      const long = '中文内容'.repeat(1200);
      replay.getEventPage.mockResolvedValue({
        events: turnEvents('t1', 1, long, long),
        hasMore: false,
        nextBeforeSeq: null,
      });

      const result = await service.readTranscript({
        sessionId: 's1',
        turns: 1,
        maxTokens: 1000,
      });

      expect(result.truncated).toBe(true);
      expect(result.stats.tokens).toBeLessThanOrEqual(1000);
      expect(result.text).toContain('[...truncated...]');
    });

    it('过滤系统注入文案（origin=system）', async () => {
      sessionStore.get.mockResolvedValue(row());
      replay.getEventPage.mockResolvedValue({
        events: [
          event(1, 'turn/start', { turnId: 't1', kind: 'turn' }),
          event(2, 'user/message', {
            messageId: 'u1',
            kind: 'user',
            blocks: [
              { type: 'text', text: '真实用户问题' },
              {
                type: 'text',
                text: '<system_reminder>plan mode</system_reminder>',
                origin: 'system',
              },
            ],
          }),
          event(3, 'assistant/message', {
            messageId: 'a1',
            content: [{ type: 'text', text: '回答' }],
          }),
          event(4, 'turn/finish', { turnId: 't1', finishReason: 'stop' }),
        ],
        hasMore: false,
        nextBeforeSeq: null,
      });

      const result = await service.readTranscript({ sessionId: 's1' });

      expect(result.text).toContain('真实用户问题');
      expect(result.text).not.toContain('system_reminder');
      expect(result.text).not.toContain('plan mode');
    });

    it('单个工具调用参数超限时截断并显式标注', async () => {
      sessionStore.get.mockResolvedValue(row());
      const args = 'x'.repeat(1200);
      replay.getEventPage.mockResolvedValue({
        events: [
          event(1, 'turn/start', { turnId: 't1', kind: 'turn' }),
          event(2, 'user/message', {
            messageId: 'u1',
            kind: 'user',
            blocks: [{ type: 'text', text: '跑一下' }],
          }),
          event(3, 'assistant/message', {
            messageId: 'a1',
            content: [
              { type: 'tool-call', toolCallId: 'c1', name: 'shell', arguments: args },
            ],
          }),
          event(4, 'tool/result', {
            messageId: 'r1',
            toolCallId: 'c1',
            name: 'shell',
            content: 'ok',
          }),
          event(5, 'turn/finish', { turnId: 't1', finishReason: 'stop' }),
        ],
        hasMore: false,
        nextBeforeSeq: null,
      });

      const result = await service.readTranscript({ sessionId: 's1' });

      expect(result.text).toContain('[truncated 700 chars]');
      expect(result.text).toContain('x'.repeat(500));
      expect(result.text).not.toContain('x'.repeat(501));
    });

    it('连续大量工具步骤折叠中间部分，只保留头尾', async () => {
      sessionStore.get.mockResolvedValue(row());
      const events: any[] = [
        event(1, 'turn/start', { turnId: 't1', kind: 'turn' }),
        event(2, 'user/message', {
          messageId: 'u1',
          kind: 'user',
          blocks: [{ type: 'text', text: '批量跑' }],
        }),
      ];
      let seq = 3;
      for (let i = 0; i < 15; i += 1) {
        events.push(
          event(seq++, 'assistant/message', {
            messageId: `a${i}`,
            content: [
              {
                type: 'tool-call',
                toolCallId: `c${i}`,
                name: 'shell',
                arguments: `{"i":${i}}`,
              },
            ],
          }),
          event(seq++, 'tool/result', {
            messageId: `r${i}`,
            toolCallId: `c${i}`,
            name: 'shell',
            content: `result-${i}`,
          }),
        );
      }
      events.push(event(seq++, 'turn/finish', { turnId: 't1', finishReason: 'stop' }));
      replay.getEventPage.mockResolvedValue({
        events,
        hasMore: false,
        nextBeforeSeq: null,
      });

      const result = await service.readTranscript({
        sessionId: 's1',
        maxTokens: 12000,
      });

      expect(result.text).toContain('tool steps omitted');
      expect(result.text).toContain('result-0');
      expect(result.text).toContain('result-14');
      expect(result.text).not.toContain('result-7');
    });

    it('单条消息内并行调用过多时折叠中间调用', async () => {
      sessionStore.get.mockResolvedValue(row());
      const calls = Array.from({ length: 8 }, (_, i) => ({
        type: 'tool-call',
        toolCallId: `c${i}`,
        name: 'shell',
        arguments: `{"i":${i}}`,
      }));
      replay.getEventPage.mockResolvedValue({
        events: [
          event(1, 'turn/start', { turnId: 't1', kind: 'turn' }),
          event(2, 'user/message', {
            messageId: 'u1',
            kind: 'user',
            blocks: [{ type: 'text', text: '并行跑' }],
          }),
          event(3, 'assistant/message', {
            messageId: 'a1',
            content: calls,
          }),
          event(4, 'turn/finish', { turnId: 't1', finishReason: 'stop' }),
        ],
        hasMore: false,
        nextBeforeSeq: null,
      });

      const result = await service.readTranscript({ sessionId: 's1' });

      expect(result.text).toContain('2 parallel tool calls omitted');
      expect(result.text).toContain('shell({"i":0})');
      expect(result.text).toContain('shell({"i":7})');
      expect(result.text).not.toContain('"i":4');
    });

    it('includeTools=false 时过滤工具消息', async () => {
      sessionStore.get.mockResolvedValue(row());
      const events = turnEvents('t1', 1, 'run it', 'done');
      events.splice(
        3,
        0,
        event(3, 'tool/result', {
          messageId: 'tool-1',
          toolCallId: 'call-1',
          name: 'shell',
          content: 'TOOL_OUTPUT',
        }),
      );
      // 上面的插入会打乱 seq 顺序，重新编号
      events.forEach((e, index) => {
        e.seq = index + 1;
      });
      replay.getEventPage.mockResolvedValue({
        events,
        hasMore: false,
        nextBeforeSeq: null,
      });

      const result = await service.readTranscript({
        sessionId: 's1',
        includeTools: false,
      });

      expect(result.text).not.toContain('TOOL_OUTPUT');
      expect(result.text).toContain('run it');
    });
  });
});
