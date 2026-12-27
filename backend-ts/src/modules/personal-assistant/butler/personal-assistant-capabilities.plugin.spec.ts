import {
  ASSISTANT_AGENT_ID,
  ASSISTANT_AGENT_KIT_ID,
  ASSISTANT_AGENT_SKILL_ID,
  ASSISTANT_AGENT_TOOL_NAME,
  ASSISTANT_CAPABILITY_DISPATCH_TOOL_NAME,
  ASSISTANT_CAPABILITY_KIT_ID,
  ASSISTANT_CAPABILITY_SKILL_ID,
  ASSISTANT_CAPABILITY_TOOL_NAME,
  ASSISTANT_MCP_KIT_ID,
  ASSISTANT_MCP_SKILL_ID,
  ASSISTANT_MCP_TOOL_NAME,
  ASSISTANT_MEMORY_KIT_ID,
  ASSISTANT_MEMORY_SKILL_ID,
  ASSISTANT_MEMORY_TOOL_NAME,
} from '../personal-assistant.constants';
import { PersonalAssistantCapabilitiesPlugin } from './personal-assistant-capabilities.plugin';
import { ASSISTANT_SYSTEM_PROMPT } from '../personal-assistant.prompt';
import { SessionInsightsService } from './session-insights.service';
import { SessionOrchestrationService } from './session-orchestration.service';
import {
  AssistantMcpAdminService,
  McpAdminError,
} from './mcp-admin.service';
import {
  AssistantAgentAdminService,
  AgentAdminError,
} from './agent-admin.service';
import {
  AssistantMemoryError,
  AssistantMemoryService,
} from './assistant-memory.service';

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
  const agentAdmin = {
    listAgents: jest.fn(),
    getAgent: jest.fn(),
    createAgent: jest.fn(),
    updateAgent: jest.fn(),
    cloneAgent: jest.fn(),
    listCapabilityTargets: jest.fn(),
    updateCapabilities: jest.fn(),
  } as unknown as AssistantAgentAdminService;
  const memoryAdmin = {
    buildMemoryPrompt: jest.fn(),
    listEntries: jest.fn(),
    search: jest.fn(),
    getEntry: jest.fn(),
    remember: jest.fn(),
    forget: jest.fn(),
  } as unknown as AssistantMemoryService;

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
      registerPrompt: jest.fn(),
    };
    const mcpKit = {
      registerSkill: jest.fn(),
      registerTool: jest.fn(),
      registerPrompt: jest.fn(),
    };
    const agentKit = {
      registerSkill: jest.fn(),
      registerTool: jest.fn(),
      registerPrompt: jest.fn(),
    };
    const memoryKit = {
      registerSkill: jest.fn(),
      registerTool: jest.fn(),
      registerPrompt: jest.fn(),
    };
    const kitDef: any = {};
    const mcpKitDef: any = {};
    const agentKitDef: any = {};
    const memoryKitDef: any = {};
    const api = {
      registerToolKit: jest.fn((def: any) => {
        if (def.id === ASSISTANT_CAPABILITY_KIT_ID) {
          Object.assign(kitDef, def);
          return kit;
        }
        if (def.id === ASSISTANT_MCP_KIT_ID) {
          Object.assign(mcpKitDef, def);
          return mcpKit;
        }
        if (def.id === ASSISTANT_AGENT_KIT_ID) {
          Object.assign(agentKitDef, def);
          return agentKit;
        }
        Object.assign(memoryKitDef, def);
        return memoryKit;
      }),
      registerSkill: jest.fn(),
    } as any;
    const plugin = new PersonalAssistantCapabilitiesPlugin(
      insights,
      orchestration,
      mcpAdmin,
      agentAdmin,
      memoryAdmin,
    );
    return {
      plugin,
      api,
      kit,
      kitDef,
      mcpKit,
      mcpKitDef,
      agentKit,
      agentKitDef,
      memoryKit,
      memoryKitDef,
    };
  }

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('归入系统插件分类，使用豆豆机图标且用户不可关闭', () => {
    const { plugin } = setup();
    expect(plugin.manifest.category).toBe('system');
    expect(plugin.manifest.icon).toBe('images/plugins/assistant_capabilities.svg');
  });

  it('注册专属 kit：eager + 只对助理智能体可见', async () => {
    const { plugin, api, kitDef } = setup();
    await plugin.onLoad(api);

    expect(kitDef.id).toBe(ASSISTANT_CAPABILITY_KIT_ID);
    expect(kitDef.loadMode).toBe('eager');
    expect(kitDef.visibleTo).toEqual([ASSISTANT_AGENT_ID]);
  });

  it('助理角色、管家指南与委派工具均允许按需检查，未注册时回到原会话', async () => {
    const { plugin, api, kit } = setup();
    await plugin.onLoad(api);
    const skill = kit.registerSkill.mock.calls[0][0].content;
    const prompt = kit.registerPrompt.mock.calls[0][0].content();
    const dispatch = kit.registerTool.mock.calls
      .map(([tool]) => tool)
      .find(tool => tool.name === ASSISTANT_CAPABILITY_DISPATCH_TOOL_NAME);
    for (const text of [ASSISTANT_SYSTEM_PROMPT, skill, prompt, dispatch.description]) {
      expect(text).not.toMatch(/do not poll|do not wait inline/i);
      expect(text).toMatch(/check progress|progress checks|work_read/i);
    }
    expect(skill).toContain('work=-');
    expect(skill).toContain('before delegating again');
    expect(dispatch.description).toContain('work=-');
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
    expect(mcpKit.registerPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ frequency: 'REGULAR' }),
    );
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

  it('注册智能体管理 kit：eager + 只对助理智能体可见', async () => {
    const { plugin, api, agentKitDef } = setup();
    await plugin.onLoad(api);

    expect(agentKitDef.id).toBe(ASSISTANT_AGENT_KIT_ID);
    expect(agentKitDef.loadMode).toBe('eager');
    expect(agentKitDef.visibleTo).toEqual([ASSISTANT_AGENT_ID]);
  });

  it('注册智能体管理技能与 agent_manage 工具', async () => {
    const { plugin, api, agentKit } = setup();
    await plugin.onLoad(api);

    expect(agentKit.registerSkill).toHaveBeenCalledWith(
      expect.objectContaining({
        name: ASSISTANT_AGENT_SKILL_ID,
        tags: expect.arrayContaining(['assistant', 'agent', 'manage']),
      }),
    );
    expect(agentKit.registerTool).toHaveBeenCalledWith(
      expect.objectContaining({ name: ASSISTANT_AGENT_TOOL_NAME }),
    );
    expect(agentKit.registerTool).toHaveBeenCalledTimes(1);
    expect(agentKit.registerPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ frequency: 'REGULAR' }),
    );
  });

  it('智能体管理 kit handler 只对助理主会话 eager', async () => {
    const { plugin, api, agentKitDef } = setup();
    await plugin.onLoad(api);

    await expect(agentKitDef.handler(assistantCtx)).resolves.toEqual({
      loadMode: 'eager',
    });
    await expect(agentKitDef.handler(assistantSubAgentCtx)).resolves.toEqual({
      loadMode: 'none',
    });
    await expect(
      agentKitDef.handler({
        session: { sessionType: 'web', agentId: ASSISTANT_AGENT_ID },
      }),
    ).resolves.toEqual({ loadMode: 'none' });
    await expect(
      agentKitDef.handler({
        session: { sessionType: 'assistant', agentId: 'other-agent' },
      }),
    ).resolves.toEqual({ loadMode: 'none' });
    await expect(agentKitDef.handler({})).resolves.toEqual({
      loadMode: 'none',
    });
  });

  it('agent_manage 声明非只读、高风险、非 plan mode', async () => {
    const { plugin, api, agentKit } = setup();
    await plugin.onLoad(api);
    const toolDef = (agentKit.registerTool as jest.Mock).mock.calls[0][0];

    expect(toolDef.name).toBe(ASSISTANT_AGENT_TOOL_NAME);
    expect(toolDef.readOnly).toBe(false);
    expect(toolDef.allowedInPlanMode).toBe(false);
    expect(toolDef.dangerLevel).toBe('high');
    expect(toolDef.exemptFromLargeResult).toBe(true);
  });

  it('注册长期记忆 kit：eager + 只对助理智能体可见', async () => {
    const { plugin, api, memoryKitDef } = setup();
    await plugin.onLoad(api);

    expect(memoryKitDef.id).toBe(ASSISTANT_MEMORY_KIT_ID);
    expect(memoryKitDef.loadMode).toBe('eager');
    expect(memoryKitDef.visibleTo).toEqual([ASSISTANT_AGENT_ID]);
  });

  it('注册长期记忆技能、索引 prompt 与 memory_manage 工具', async () => {
    const { plugin, api, memoryKit } = setup();
    await plugin.onLoad(api);

    expect(memoryKit.registerSkill).toHaveBeenCalledWith(
      expect.objectContaining({
        name: ASSISTANT_MEMORY_SKILL_ID,
        tags: expect.arrayContaining(['assistant', 'memory', 'long-term']),
      }),
    );
    expect(memoryKit.registerPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ frequency: 'VOLATILE' }),
    );
    expect(memoryKit.registerTool).toHaveBeenCalledWith(
      expect.objectContaining({ name: ASSISTANT_MEMORY_TOOL_NAME }),
    );
    expect(memoryKit.registerTool).toHaveBeenCalledTimes(1);
  });

  it('长期记忆 kit handler 只对助理主会话 eager', async () => {
    const { plugin, api, memoryKitDef } = setup();
    await plugin.onLoad(api);

    await expect(memoryKitDef.handler(assistantCtx)).resolves.toEqual({
      loadMode: 'eager',
    });
    await expect(
      memoryKitDef.handler(assistantSubAgentCtx),
    ).resolves.toEqual({ loadMode: 'none' });
    await expect(
      memoryKitDef.handler({
        session: { sessionType: 'web', agentId: ASSISTANT_AGENT_ID },
      }),
    ).resolves.toEqual({ loadMode: 'none' });
    await expect(
      memoryKitDef.handler({
        session: { sessionType: 'assistant', agentId: 'other-agent' },
      }),
    ).resolves.toEqual({ loadMode: 'none' });
    await expect(memoryKitDef.handler({})).resolves.toEqual({
      loadMode: 'none',
    });
  });

  it('memory_manage 声明非只读、非 plan mode', async () => {
    const { plugin, api, memoryKit } = setup();
    await plugin.onLoad(api);
    const toolDef = (memoryKit.registerTool as jest.Mock).mock.calls[0][0];

    expect(toolDef.name).toBe(ASSISTANT_MEMORY_TOOL_NAME);
    expect(toolDef.readOnly).toBe(false);
    expect(toolDef.allowedInPlanMode).toBe(false);
    expect(toolDef.dangerLevel).toBe('normal');
    expect(toolDef.exemptFromLargeResult).toBe(true);
  });

  it('注册 skill 与只读工具，工具声明安全标志', async () => {
    const { plugin, api, kit } = setup();
    await plugin.onLoad(api);

    expect(kit.registerSkill).toHaveBeenCalledWith(
      expect.objectContaining({ name: ASSISTANT_CAPABILITY_SKILL_ID }),
    );
    expect(kit.registerPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ frequency: 'REGULAR' }),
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

  function agentTool() {
    const { plugin, api, agentKit } = setup();
    return { plugin, api, agentKit };
  }

  it('agent_manage 分发全部 action', async () => {
    const { plugin, api, agentKit } = agentTool();
    await plugin.onLoad(api);
    const toolDef = (agentKit.registerTool as jest.Mock).mock.calls[0][0];

    (agentAdmin.listAgents as jest.Mock).mockResolvedValue('OK list');
    (agentAdmin.getAgent as jest.Mock).mockResolvedValue('OK get');
    (agentAdmin.createAgent as jest.Mock).mockResolvedValue('OK create');
    (agentAdmin.updateAgent as jest.Mock).mockResolvedValue('OK update');
    (agentAdmin.cloneAgent as jest.Mock).mockResolvedValue('OK clone');
    (agentAdmin.listCapabilityTargets as jest.Mock).mockResolvedValue(
      'OK targets',
    );
    (agentAdmin.updateCapabilities as jest.Mock).mockResolvedValue(
      'OK capabilities',
    );

    await expect(
      toolDef.execute({ action: 'list_agents' }, assistantCtx),
    ).resolves.toBe('OK list');
    await expect(
      toolDef.execute(
        { action: 'get_agent', params: { id: 'code-analyst' } },
        assistantCtx,
      ),
    ).resolves.toBe('OK get');
    await expect(
      toolDef.execute(
        {
          action: 'create_agent',
          params: '{"name":"代码审查","description":"审查代码"}',
        },
        assistantCtx,
      ),
    ).resolves.toBe('OK create');
    await expect(
      toolDef.execute(
        {
          action: 'update_agent',
          params: { id: 'code-analyst', name: '资深审查' },
        },
        assistantCtx,
      ),
    ).resolves.toBe('OK update');
    await expect(
      toolDef.execute(
        {
          action: 'clone_agent',
          params: { sourceId: 'code-analyst', name: '严格审查' },
        },
        assistantCtx,
      ),
    ).resolves.toBe('OK clone');
    await expect(
      toolDef.execute(
        {
          action: 'list_capability_targets',
          params: { id: 'code-analyst' },
        },
        assistantCtx,
      ),
    ).resolves.toBe('OK targets');
    await expect(
      toolDef.execute(
        {
          action: 'update_agent_capabilities',
          params: {
            id: 'code-analyst',
            skills: { mode: 'allow', allow: ['s1'] },
          },
        },
        assistantCtx,
      ),
    ).resolves.toBe('OK capabilities');

    expect(agentAdmin.getAgent).toHaveBeenCalledWith('code-analyst');
    expect(agentAdmin.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({ name: '代码审查', description: '审查代码' }),
    );
    expect(agentAdmin.updateAgent).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'code-analyst', name: '资深审查' }),
    );
    expect(agentAdmin.cloneAgent).toHaveBeenCalledWith(
      expect.objectContaining({ sourceId: 'code-analyst', name: '严格审查' }),
    );
    expect(agentAdmin.listCapabilityTargets).toHaveBeenCalledWith(
      'code-analyst',
    );
    expect(agentAdmin.updateCapabilities).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'code-analyst',
        skills: { mode: 'allow', allow: ['s1'] },
      }),
    );
  });

  it('agent_manage 在子代理中不可用，非助理上下文拒绝', async () => {
    const { plugin, api, agentKit } = agentTool();
    await plugin.onLoad(api);
    const toolDef = (agentKit.registerTool as jest.Mock).mock.calls[0][0];

    await expect(
      toolDef.execute({ action: 'list_agents' }, assistantSubAgentCtx),
    ).rejects.toThrow(/personal assistant main session/);
    await expect(
      toolDef.execute(
        { action: 'list_agents' },
        { session: { sessionType: 'web' } },
      ),
    ).rejects.toThrow(/personal assistant main session/);
  });

  it('agent_manage 非法参数、未知 action 与服务错误', async () => {
    const { plugin, api, agentKit } = agentTool();
    await plugin.onLoad(api);
    const toolDef = (agentKit.registerTool as jest.Mock).mock.calls[0][0];

    const unknown = await toolDef.execute(
      { action: 'delete_agent' },
      assistantCtx,
    );
    expect(unknown).toContain('ERROR INVALID_ARGS:');

    const invalidName = await toolDef.execute(
      { action: 'create_agent', params: { name: 'x' } },
      assistantCtx,
    );
    expect(invalidName).toContain('ERROR INVALID_ARGS:');

    (agentAdmin.getAgent as jest.Mock).mockRejectedValue(
      new AgentAdminError('PROTECTED_AGENT', '个人助理自身不能管理'),
    );
    await expect(
      toolDef.execute(
        { action: 'get_agent', params: { id: 'guada-personal-assistant' } },
        assistantCtx,
      ),
    ).resolves.toBe('ERROR PROTECTED_AGENT: 个人助理自身不能管理');
  });

  function memoryTool() {
    const { plugin, api, memoryKit } = setup();
    return { plugin, api, memoryKit };
  }

  const memoryEntry = {
    id: 'm-001',
    type: 'feedback' as const,
    title: '回复先给结论',
    status: 'active' as const,
    basis: 'user_statement' as const,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    content: '先给结论，再给细节。',
    why: '用户多次要求。',
    howToApply: '第一句给结论。',
    filePath: 'entries/feedback/m-001-feedback.md',
  };

  it('memory_manage 分发全部 action', async () => {
    const { plugin, api, memoryKit } = memoryTool();
    await plugin.onLoad(api);
    const toolDef = (memoryKit.registerTool as jest.Mock).mock.calls[0][0];

    (memoryAdmin.listEntries as jest.Mock).mockResolvedValue([]);
    (memoryAdmin.search as jest.Mock).mockResolvedValue([]);
    (memoryAdmin.getEntry as jest.Mock).mockResolvedValue(memoryEntry);
    (memoryAdmin.remember as jest.Mock).mockResolvedValue({
      action: 'created',
      entry: memoryEntry,
    });
    (memoryAdmin.forget as jest.Mock).mockResolvedValue(memoryEntry);

    await expect(
      toolDef.execute({ action: 'list_entries' }, assistantCtx),
    ).resolves.toContain('total=0');
    await expect(
      toolDef.execute(
        { action: 'search', params: { query: '结论' } },
        assistantCtx,
      ),
    ).resolves.toContain('query=结论');
    await expect(
      toolDef.execute(
        { action: 'get_entry', params: { id: 'm-001' } },
        assistantCtx,
      ),
    ).resolves.toContain('id=m-001');
    await expect(
      toolDef.execute(
        {
          action: 'remember',
          params: {
            type: 'feedback',
            title: '回复先给结论',
            content: '先给结论，再给细节。',
            why: '用户多次要求。',
            howToApply: '第一句给结论。',
          },
        },
        assistantCtx,
      ),
    ).resolves.toBe(
      'OK created id=m-001 type=feedback title=回复先给结论',
    );
    await expect(
      toolDef.execute(
        { action: 'forget', params: { id: 'm-001' } },
        assistantCtx,
      ),
    ).resolves.toBe('OK forgot id=m-001 title=回复先给结论');

    expect(memoryAdmin.search).toHaveBeenCalledWith('结论', undefined);
    expect(memoryAdmin.getEntry).toHaveBeenCalledWith('m-001');
    expect(memoryAdmin.remember).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'feedback',
        content: '先给结论，再给细节。',
      }),
    );
    expect(memoryAdmin.forget).toHaveBeenCalledWith('m-001', undefined);
  });

  it('memory_manage 在子代理中不可用，非助理上下文拒绝', async () => {
    const { plugin, api, memoryKit } = memoryTool();
    await plugin.onLoad(api);
    const toolDef = (memoryKit.registerTool as jest.Mock).mock.calls[0][0];

    await expect(
      toolDef.execute({ action: 'list_entries' }, assistantSubAgentCtx),
    ).rejects.toThrow(/personal assistant main session/);
    await expect(
      toolDef.execute(
        { action: 'list_entries' },
        { session: { sessionType: 'web' } },
      ),
    ).rejects.toThrow(/personal assistant main session/);
  });

  it('memory_manage 未知 action 与服务错误', async () => {
    const { plugin, api, memoryKit } = memoryTool();
    await plugin.onLoad(api);
    const toolDef = (memoryKit.registerTool as jest.Mock).mock.calls[0][0];

    const unknown = await toolDef.execute(
      { action: 'delete_all' },
      assistantCtx,
    );
    expect(unknown).toContain('ERROR INVALID_ARGS:');

    (memoryAdmin.getEntry as jest.Mock).mockRejectedValue(
      new AssistantMemoryError('NOT_FOUND', '长期记忆 m-404 不存在'),
    );
    await expect(
      toolDef.execute(
        { action: 'get_entry', params: { id: 'm-404' } },
        assistantCtx,
      ),
    ).resolves.toBe('ERROR NOT_FOUND: 长期记忆 m-404 不存在');
  });
});
