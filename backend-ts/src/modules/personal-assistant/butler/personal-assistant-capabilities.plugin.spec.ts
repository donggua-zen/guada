import {
  ASSISTANT_AGENT_ID,
  ASSISTANT_CAPABILITY_DISPATCH_TOOL_NAME,
  ASSISTANT_CAPABILITY_KIT_ID,
  ASSISTANT_CAPABILITY_SKILL_ID,
  ASSISTANT_CAPABILITY_TOOL_NAME,
  ASSISTANT_MCP_KIT_ID,
  ASSISTANT_MCP_SKILL_ID,
  ASSISTANT_MCP_TOOL_NAME,
} from '../personal-assistant.constants';
import { PersonalAssistantCapabilitiesPlugin } from './personal-assistant-capabilities.plugin';
import { SessionInsightsService } from './session-insights.service';
import { SessionOrchestrationService } from './session-orchestration.service';
import {
  AssistantMcpAdminService,
  McpAdminError,
} from './mcp-admin.service';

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
  const mcpAdmin = {
    listServers: jest.fn(),
    getServer: jest.fn(),
    validateServer: jest.fn(),
    applyConfig: jest.fn(),
    refreshTools: jest.fn(),
    testConnection: jest.fn(),
  } as unknown as AssistantMcpAdminService;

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
    const mcpKit = {
      registerSkill: jest.fn(),
      registerTool: jest.fn(),
    };
    const kitDef: any = {};
    const mcpKitDef: any = {};
    const api = {
      registerToolKit: jest.fn((def: any) => {
        if (!kitDef.id) {
          Object.assign(kitDef, def);
          return kit;
        }
        Object.assign(mcpKitDef, def);
        return mcpKit;
      }),
      registerSkill: jest.fn(),
    } as any;
    const plugin = new PersonalAssistantCapabilitiesPlugin(
      insights,
      orchestration,
      mcpAdmin,
    );
    return {
      plugin,
      api,
      kit,
      kitDef,
      mcpKit,
      mcpKitDef,
    };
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

  it('注册 MCP 管理 kit：eager + 只对助理智能体可见', async () => {
    const { plugin, api, mcpKitDef } = setup();
    await plugin.onLoad(api);

    expect(mcpKitDef.id).toBe(ASSISTANT_MCP_KIT_ID);
    expect(mcpKitDef.loadMode).toBe('eager');
    expect(mcpKitDef.visibleTo).toEqual([ASSISTANT_AGENT_ID]);
  });

  it('注册 MCP 管理技能与 mcp_manage 工具', async () => {
    const { plugin, api, mcpKit } = setup();
    await plugin.onLoad(api);

    expect(mcpKit.registerSkill).toHaveBeenCalledWith(
      expect.objectContaining({
        name: ASSISTANT_MCP_SKILL_ID,
        tags: expect.arrayContaining(['assistant', 'mcp', 'manage']),
      }),
    );
    const skillDef = (mcpKit.registerSkill as jest.Mock).mock.calls[0][0];
    expect(skillDef.content).not.toContain('{{MCP_DIR}}');
    expect(skillDef.content).toContain('mcp_manage');

    expect(mcpKit.registerTool).toHaveBeenCalledWith(
      expect.objectContaining({ name: ASSISTANT_MCP_TOOL_NAME }),
    );
    expect(mcpKit.registerTool).toHaveBeenCalledTimes(1);
    expect(api.registerSkill).not.toHaveBeenCalled();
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

  it('MCP kit handler 对助理及其子代理返回 eager，其余 fail-closed', async () => {
    const { plugin, api, mcpKitDef } = setup();
    await plugin.onLoad(api);

    await expect(mcpKitDef.handler(assistantCtx)).resolves.toEqual({
      loadMode: 'eager',
    });
    await expect(
      mcpKitDef.handler({
        session: { sessionType: 'sub_agent', agentId: ASSISTANT_AGENT_ID },
      }),
    ).resolves.toEqual({ loadMode: 'eager' });
    await expect(
      mcpKitDef.handler({
        session: { sessionType: 'web', agentId: ASSISTANT_AGENT_ID },
      }),
    ).resolves.toEqual({ loadMode: 'none' });
    await expect(
      mcpKitDef.handler({
        session: { sessionType: 'assistant', agentId: 'other-agent' },
      }),
    ).resolves.toEqual({ loadMode: 'none' });
    await expect(mcpKitDef.handler({})).resolves.toEqual({ loadMode: 'none' });
  });

  it('mcp_manage 声明非只读、高风险、非 plan mode', async () => {
    const { plugin, api, mcpKit } = setup();
    await plugin.onLoad(api);
    const toolDef = (mcpKit.registerTool as jest.Mock).mock.calls[0][0];

    expect(toolDef.name).toBe(ASSISTANT_MCP_TOOL_NAME);
    expect(toolDef.readOnly).toBe(false);
    expect(toolDef.allowedInPlanMode).toBe(false);
    expect(toolDef.dangerLevel).toBe('high');
    expect(toolDef.exemptFromLargeResult).toBe(true);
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

  function mcpTool() {
    const { plugin, api, mcpKit } = setup();
    return { plugin, api, mcpKit };
  }

  it('mcp_manage 分发全部 action', async () => {
    const { plugin, api, mcpKit } = mcpTool();
    await plugin.onLoad(api);
    const toolDef = (mcpKit.registerTool as jest.Mock).mock.calls[0][0];

    (mcpAdmin.listServers as jest.Mock).mockResolvedValue('OK list');
    (mcpAdmin.getServer as jest.Mock).mockResolvedValue('OK get');
    (mcpAdmin.validateServer as jest.Mock).mockResolvedValue('OK validate');
    (mcpAdmin.applyConfig as jest.Mock).mockResolvedValue('OK apply');
    (mcpAdmin.refreshTools as jest.Mock).mockResolvedValue('OK refresh');
    (mcpAdmin.testConnection as jest.Mock).mockResolvedValue('OK test');

    await expect(
      toolDef.execute({ action: 'list_servers' }, assistantCtx),
    ).resolves.toBe('OK list');
    await expect(
      toolDef.execute(
        { action: 'get_server', params: { id: 'mcp-a' } },
        assistantCtx,
      ),
    ).resolves.toBe('OK get');
    await expect(
      toolDef.execute(
        { action: 'validate_server', params: '{"id":"mcp-a"}' },
        assistantCtx,
      ),
    ).resolves.toBe('OK validate');
    await expect(
      toolDef.execute(
        { action: 'validate_server', params: {} },
        assistantCtx,
      ),
    ).resolves.toBe('OK validate');
    await expect(
      toolDef.execute({ action: 'apply_config' }, assistantCtx),
    ).resolves.toBe('OK apply');
    await expect(
      toolDef.execute(
        { action: 'refresh_tools', params: { id: 'mcp-a' } },
        assistantCtx,
      ),
    ).resolves.toBe('OK refresh');
    await expect(
      toolDef.execute(
        { action: 'test_connection', params: { id: 'mcp-a' } },
        assistantCtx,
      ),
    ).resolves.toBe('OK test');

    expect(mcpAdmin.getServer).toHaveBeenCalledWith('mcp-a');
    expect(mcpAdmin.validateServer).toHaveBeenNthCalledWith(1, 'mcp-a');
    expect(mcpAdmin.validateServer).toHaveBeenNthCalledWith(2, undefined);
    expect(mcpAdmin.refreshTools).toHaveBeenCalledWith('mcp-a');
    expect(mcpAdmin.testConnection).toHaveBeenCalledWith('mcp-a');
  });

  it('mcp_manage 在助理子代理中可用', async () => {
    const { plugin, api, mcpKit } = mcpTool();
    await plugin.onLoad(api);
    const toolDef = (mcpKit.registerTool as jest.Mock).mock.calls[0][0];
    (mcpAdmin.listServers as jest.Mock).mockResolvedValue('OK list');

    await expect(
      toolDef.execute({ action: 'list_servers' }, assistantSubAgentCtx),
    ).resolves.toBe('OK list');
  });

  it('mcp_manage 未知 action / 非助理上下文 / 服务错误', async () => {
    const { plugin, api, mcpKit } = mcpTool();
    await plugin.onLoad(api);
    const toolDef = (mcpKit.registerTool as jest.Mock).mock.calls[0][0];

    const unknown = await toolDef.execute(
      { action: 'delete_server' },
      assistantCtx,
    );
    expect(unknown).toContain('ERROR INVALID_ARGS:');

    await expect(
      toolDef.execute(
        { action: 'list_servers' },
        { session: { sessionType: 'web' } },
      ),
    ).rejects.toThrow(/only available inside the personal assistant session/);

    (mcpAdmin.getServer as jest.Mock).mockRejectedValue(
      new McpAdminError('NOT_FOUND', 'MCP 服务器 "mcp-a" 不存在'),
    );
    await expect(
      toolDef.execute(
        { action: 'get_server', params: { id: 'mcp-a' } },
        assistantCtx,
      ),
    ).resolves.toBe('ERROR NOT_FOUND: MCP 服务器 "mcp-a" 不存在');
  });
});
