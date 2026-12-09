import {
  ASSISTANT_AGENT_ID,
  ASSISTANT_CAPABILITY_DISPATCH_TOOL_NAME,
  ASSISTANT_CAPABILITY_KIT_ID,
  ASSISTANT_CAPABILITY_SKILL_ID,
  ASSISTANT_CAPABILITY_TOOL_NAME,
  ASSISTANT_MCP_CONFIG_SKILL_ID,
} from '../personal-assistant.constants';
import { PersonalAssistantCapabilitiesPlugin } from './personal-assistant-capabilities.plugin';
import { SessionInsightsService } from './session-insights.service';
import { SessionOrchestrationService } from './session-orchestration.service';

describe('PersonalAssistantCapabilitiesPlugin', () => {
  const insights = {
    listSessions: jest.fn(),
    searchSessions: jest.fn(),
    inspectSession: jest.fn(),
    readTranscript: jest.fn(),
  } as unknown as SessionInsightsService;
  const orchestration = {
    delegateTask: jest.fn(),
    takeoverSession: jest.fn(),
  } as unknown as SessionOrchestrationService;

  const assistantCtx = {
    session: {
      sessionType: 'assistant',
      agentId: ASSISTANT_AGENT_ID,
    },
  } as any;
  const assistantSubAgentCtx = {
    session: {
      sessionType: 'sub_agent',
      agentId: ASSISTANT_AGENT_ID,
    },
  } as any;

  function setup() {
    const kit = {
      registerSkill: jest.fn(),
      registerTool: jest.fn(),
    };
    const kitDef: any = {};
    const api = {
      registerToolKit: jest.fn((def: any) => {
        Object.assign(kitDef, def);
        return kit;
      }),
      registerSkill: jest.fn(),
    } as any;
    const plugin = new PersonalAssistantCapabilitiesPlugin(
      insights,
      orchestration,
    );
    return { plugin, api, kit, kitDef };
  }

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('注册专属 kit：eager + 只对助理智能体可见', async () => {
    const { plugin, api, kitDef } = setup();
    await plugin.onLoad(api);

    expect(kitDef.id).toBe(ASSISTANT_CAPABILITY_KIT_ID);
    expect(kitDef.loadMode).toBe('eager');
    expect(kitDef.visibleTo).toEqual([ASSISTANT_AGENT_ID]);
  });

  it('注册 MCP 配置专属技能，且不新增工具', async () => {
    const { plugin, api, kit } = setup();
    await plugin.onLoad(api);

    expect(api.registerSkill).toHaveBeenCalledWith(
      expect.objectContaining({
        name: ASSISTANT_MCP_CONFIG_SKILL_ID,
        visibleTo: [ASSISTANT_AGENT_ID],
        tags: expect.arrayContaining(['assistant', 'mcp', 'config']),
      }),
    );
    const skillDef = (api.registerSkill as jest.Mock).mock.calls[0][0];
    expect(skillDef.content).not.toContain('{{MCP_DIR}}');
    expect(skillDef.content).toContain('mcp-servers');
    expect(kit.registerTool).toHaveBeenCalledTimes(2);
  });

  it('handler 对助理及其子代理返回 eager，其余 fail-closed', async () => {
    const { plugin, api, kitDef } = setup();
    await plugin.onLoad(api);

    await expect(kitDef.handler(assistantCtx)).resolves.toEqual({
      loadMode: 'eager',
    });
    await expect(
      kitDef.handler({
        session: { sessionType: 'sub_agent', agentId: ASSISTANT_AGENT_ID },
      }),
    ).resolves.toEqual({ loadMode: 'eager' });
    await expect(
      kitDef.handler({
        session: { sessionType: 'web', agentId: ASSISTANT_AGENT_ID },
      }),
    ).resolves.toEqual({ loadMode: 'none' });
    await expect(
      kitDef.handler({
        session: { sessionType: 'assistant', agentId: 'other-agent' },
      }),
    ).resolves.toEqual({ loadMode: 'none' });
    await expect(kitDef.handler({})).resolves.toEqual({ loadMode: 'none' });
  });

  it('注册 skill 与只读工具，工具声明安全标志', async () => {
    const { plugin, api, kit } = setup();
    await plugin.onLoad(api);

    expect(kit.registerSkill).toHaveBeenCalledWith(
      expect.objectContaining({ name: ASSISTANT_CAPABILITY_SKILL_ID }),
    );
    expect(kit.registerTool).toHaveBeenCalledWith(
      expect.objectContaining({
        name: ASSISTANT_CAPABILITY_TOOL_NAME,
        readOnly: true,
        allowedInPlanMode: true,
        dangerLevel: 'safe',
        exemptFromLargeResult: true,
      }),
    );
  });

  it('execute 分发到 list_sessions 并返回紧凑文本', async () => {
    const { plugin, api, kit } = setup();
    await plugin.onLoad(api);
    const toolDef = (kit.registerTool as jest.Mock).mock.calls[0][0];
    (insights.listSessions as jest.Mock).mockResolvedValue({
      items: [],
      total: 0,
      skip: 0,
      limit: 5,
      hasMore: false,
    });

    const result = await toolDef.execute(
      { action: 'list_sessions', params: { limit: 5 } },
      assistantCtx,
    );

    expect(insights.listSessions).toHaveBeenCalledWith({ limit: 5 });
    expect(result).toContain('total=0 shown=0 offset=0 limit=5 hasMore=false');
    expect(result).toContain('(no sessions)');
    expect(result.trim().startsWith('{')).toBe(false);
  });

  it('execute 在助理子代理中也可用', async () => {
    const { plugin, api, kit } = setup();
    await plugin.onLoad(api);
    const toolDef = (kit.registerTool as jest.Mock).mock.calls[0][0];
    (insights.listSessions as jest.Mock).mockResolvedValue({
      items: [],
      total: 0,
      skip: 0,
      limit: 5,
      hasMore: false,
    });

    const result = await toolDef.execute(
      { action: 'list_sessions', params: { limit: 5 } },
      assistantSubAgentCtx,
    );

    expect(result).toContain('(no sessions)');
  });

  it('execute 在非助理会话中直接拒绝', async () => {
    const { plugin, api, kit } = setup();
    await plugin.onLoad(api);
    const toolDef = (kit.registerTool as jest.Mock).mock.calls[0][0];

    await expect(
      toolDef.execute({ action: 'list_sessions' }, { session: { sessionType: 'web' } }),
    ).rejects.toThrow(/only available inside the personal assistant session/);
  });

  it('未知 action 返回文本 INVALID_ARGS', async () => {
    const { plugin, api, kit } = setup();
    await plugin.onLoad(api);
    const toolDef = (kit.registerTool as jest.Mock).mock.calls[0][0];

    const result = await toolDef.execute({ action: 'delete_session' }, assistantCtx);

    expect(result).toContain('ERROR INVALID_ARGS:');
  });

  it('params 支持 JSON 字符串', async () => {
    const { plugin, api, kit } = setup();
    await plugin.onLoad(api);
    const toolDef = (kit.registerTool as jest.Mock).mock.calls[0][0];
    (insights.searchSessions as jest.Mock).mockResolvedValue({
      query: 'docker',
      scope: 'both',
      items: [],
      scannedCandidates: 0,
      totalCandidates: 0,
      truncated: false,
    });

    const result = await toolDef.execute(
      { action: 'search_sessions', params: '{"query":"docker"}' },
      assistantCtx,
    );

    expect(insights.searchSessions).toHaveBeenCalledWith({ query: 'docker' });
    expect(result).toContain('query=docker');
    expect(result).toContain('(no matches)');
  });

  it('注册写操作工具：非只读、高风险、非 plan mode', async () => {
    const { plugin, api, kit } = setup();
    await plugin.onLoad(api);
    const toolDef = (kit.registerTool as jest.Mock).mock.calls
      .map((call) => call[0])
      .find((def) => def.name === ASSISTANT_CAPABILITY_DISPATCH_TOOL_NAME);

    expect(toolDef).toBeDefined();
    expect(toolDef.readOnly).toBe(false);
    expect(toolDef.allowedInPlanMode).toBe(false);
    expect(toolDef.dangerLevel).toBe('high');
  });

  it('assistant_dispatch 分发 delegate_task / takeover_session', async () => {
    const { plugin, api, kit } = setup();
    await plugin.onLoad(api);
    const toolDef = (kit.registerTool as jest.Mock).mock.calls
      .map((call) => call[0])
      .find((def) => def.name === ASSISTANT_CAPABILITY_DISPATCH_TOOL_NAME);
    (orchestration.delegateTask as jest.Mock).mockResolvedValue({
      sessionId: 'session-new',
      title: '新会话',
      agentId: 'assistant-agent',
      modelId: 'model-1',
      workspacePath: 'D:/work',
      jobId: 'job-1',
      status: 'started',
    });
    (orchestration.takeoverSession as jest.Mock).mockResolvedValue({
      sessionId: 'session-1',
      title: '已有会话',
      status: 'queued',
    });

    const delegated = await toolDef.execute(
      {
        action: 'delegate_task',
        params: { task: '检查项目' },
      },
      assistantCtx,
    );
    const taken = await toolDef.execute(
      {
        action: 'takeover_session',
        params: { sessionId: 'session-1', message: '继续' },
      },
      assistantCtx,
    );

    expect(orchestration.delegateTask).toHaveBeenCalledWith(
      { task: '检查项目' },
      undefined,
    );
    expect(orchestration.takeoverSession).toHaveBeenCalledWith(
      {
        sessionId: 'session-1',
        message: '继续',
      },
      undefined,
    );
    expect(delegated).toContain('delegated session=session-new');
    expect(delegated).toContain('work=job-1');
    expect(taken).toContain('takeover session=session-1');
    expect(taken).toContain('status=queued');
  });

  it('assistant_dispatch 在助理子代理中可用', async () => {
    const { plugin, api, kit } = setup();
    await plugin.onLoad(api);
    const toolDef = (kit.registerTool as jest.Mock).mock.calls
      .map((call) => call[0])
      .find((def) => def.name === ASSISTANT_CAPABILITY_DISPATCH_TOOL_NAME);
    (orchestration.takeoverSession as jest.Mock).mockResolvedValue({
      sessionId: 'session-1',
      title: '已有会话',
      status: 'queued',
    });

    const result = await toolDef.execute(
      {
        action: 'takeover_session',
        params: { sessionId: 'session-1', message: '继续' },
      },
      assistantSubAgentCtx,
    );

    expect(orchestration.takeoverSession).toHaveBeenCalled();
    expect(result).toContain('status=queued');
  });

  it('assistant_dispatch 在非助理会话中拒绝', async () => {
    const { plugin, api, kit } = setup();
    await plugin.onLoad(api);
    const toolDef = (kit.registerTool as jest.Mock).mock.calls
      .map((call) => call[0])
      .find((def) => def.name === ASSISTANT_CAPABILITY_DISPATCH_TOOL_NAME);

    await expect(
      toolDef.execute(
        { action: 'delegate_task', params: { task: 'x' } },
        { session: { sessionType: 'web' } },
      ),
    ).rejects.toThrow(/only available inside the personal assistant session/);
  });
});
