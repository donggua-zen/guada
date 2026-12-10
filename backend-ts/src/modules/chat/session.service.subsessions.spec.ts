import { SessionService } from './session.service';

describe('SessionService.getSessionById subSessions', () => {
  it('hydrate 子会话 agent 与绝对头像，并过滤 side_chat', async () => {
    const sessionStore = {
      get: jest.fn().mockResolvedValue({
        id: 'parent',
        sessionType: 'web',
        agentId: 'parent-agent',
        settings: {},
      }),
      childrenOf: jest.fn().mockResolvedValue([
        {
          id: 'child',
          sessionType: 'sub_agent',
          agentId: 'child-agent',
          avatarUrl: 'agents/child/avatar.png',
          settings: {},
        },
        {
          id: 'side',
          sessionType: 'side_chat',
          agentId: null,
          settings: {},
        },
      ]),
    };
    const agentStore = {
      findById: jest.fn(async (id: string) =>
        id === 'parent-agent'
          ? { id, name: 'Parent', avatarUrl: 'agents/parent/avatar.png' }
          : null,
      ),
      findManyByIds: jest.fn(
        async () =>
          new Map([
            [
              'child-agent',
              {
                id: 'child-agent',
                name: 'Child Agent',
                avatarUrl: 'agents/child-agent/avatar.png',
              },
            ],
          ]),
      ),
    };
    const urlService = {
      toResourceAbsoluteUrl: jest.fn((value: string) => `abs:${value}`),
    };
    const streamManager = {
      hasActiveStream: jest.fn((id: string) => id === 'child'),
    };
    const service = new SessionService(
      sessionStore as any,
      agentStore as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      urlService as any,
      {} as any,
      {} as any,
      {} as any,
      streamManager as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    const result = await service.getSessionById('parent');

    expect(result.subSessions).toHaveLength(1);
    expect(result.subSessions[0]).toMatchObject({
      id: 'child',
      agentId: 'child-agent',
      avatarUrl: 'abs:agents/child/avatar.png',
      isStreaming: true,
      agent: {
        id: 'child-agent',
        name: 'Child Agent',
        avatarUrl: 'abs:agents/child-agent/avatar.png',
      },
    });
    expect(result.subSessions.some((s: any) => s.id === 'side')).toBe(false);
  });
});
