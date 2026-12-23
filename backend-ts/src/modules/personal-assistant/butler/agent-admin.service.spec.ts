import { BadRequestException } from '@nestjs/common';
import { AgentService } from '../../agents/agent.service';
import { PluginRegistry } from '../../plugins/registry/plugin-registry';
import { ASSISTANT_AGENT_ID } from '../personal-assistant.constants';
import {
  AgentAdminError,
  AssistantAgentAdminService,
} from './agent-admin.service';

function agent(overrides: Record<string, any> = {}) {
  return {
    id: 'code-analyst',
    name: '代码分析',
    description: '分析代码',
    modelId: 'provider:model',
    settings: {
      systemPrompt: '你是代码分析员',
      plugins: {
        __strategy: 'custom',
        __default: false,
        assistant_capabilities: {
          toolkits_filter: 'allow',
          toolkits_allow: ['assistant_sessions'],
        },
      },
      skills: { __default: false, 'assistant-butler': true },
      agents: { __default: false, generic: true },
      memory: { compressionTier: 'aggressive' },
    },
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-02T00:00:00.000Z'),
    ...overrides,
  };
}

describe('AssistantAgentAdminService', () => {
  let agents: {
    getAgents: jest.Mock;
    getAgentById: jest.Mock;
    createAgent: jest.Mock;
    updateAgent: jest.Mock;
  };
  let mcpStore: { initialize: jest.Mock; list: jest.Mock };
  let skills: { listSkillsForAgent: jest.Mock };
  let service: AssistantAgentAdminService;

  afterEach(() => {
    jest.restoreAllMocks();
  });

  beforeEach(() => {
    agents = {
      getAgents: jest.fn(),
      getAgentById: jest.fn(),
      createAgent: jest.fn(),
      updateAgent: jest.fn(),
    };
    mcpStore = {
      initialize: jest.fn(async () => undefined),
      list: jest.fn(() => []),
    };
    skills = {
      listSkillsForAgent: jest.fn(() => []),
    };
    service = new AssistantAgentAdminService(
      agents as unknown as AgentService,
      mcpStore as any,
      skills as any,
    );
  });

  it('listAgents 使用较大的上限并输出紧凑列表', async () => {
    agents.getAgents.mockResolvedValue({
      items: [agent(), agent({ id: 'plugin-x', name: '插件角色', pluginId: 'p' })],
      total: 2,
    });

    const output = await service.listAgents();

    expect(agents.getAgents).toHaveBeenCalledWith(0, 200);
    expect(output).toContain('total=2 shown=2');
    expect(output).toContain('code-analyst');
    expect(output).toContain('plugin=p');
  });

  it('getAgent 保护个人助理、隐藏智能体，并允许插件智能体只读', async () => {
    agents.getAgentById.mockResolvedValueOnce(
      agent({ id: ASSISTANT_AGENT_ID, settings: { hidden: true } }),
    );
    await expect(service.getAgent(ASSISTANT_AGENT_ID)).rejects.toMatchObject({
      code: 'PROTECTED_AGENT',
    });

    agents.getAgentById.mockResolvedValueOnce(
      agent({ id: 'hidden', settings: { hidden: true } }),
    );
    await expect(service.getAgent('hidden')).rejects.toMatchObject({
      code: 'HIDDEN_AGENT',
    });

    agents.getAgentById.mockResolvedValueOnce(
      agent({ id: 'plugin-x', name: '插件角色', pluginId: 'p' }),
    );
    await expect(service.getAgent('plugin-x')).resolves.toContain(
      'pluginId=p',
    );

    agents.getAgentById.mockRejectedValueOnce(new Error('Agent not found'));
    await expect(service.getAgent('missing')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('createAgent 规范化字段并写入提示词', async () => {
    agents.createAgent.mockResolvedValue(
      agent({ id: 'new-agent', name: '新角色' }),
    );

    const output = await service.createAgent({
      name: '  新角色  ',
      id: 'new-agent',
      description: '描述',
      modelId: '',
      systemPrompt: '提示词',
    });

    expect(agents.createAgent).toHaveBeenCalledWith({
      name: '新角色',
      id: 'new-agent',
      description: '描述',
      modelId: null,
      settings: { systemPrompt: '提示词' },
    });
    expect(output).toContain('OK created id=new-agent');
  });

  it('createAgent 拒绝保留 id、已占用 id、过短名称与非法模型', async () => {
    await expect(
      service.createAgent({ name: '新角色', id: 'assistant-agent' }),
    ).rejects.toMatchObject({ code: 'PROTECTED_AGENT' });
    await expect(
      service.createAgent({ name: '新角色', id: 'plugin-x' }),
    ).rejects.toMatchObject({ code: 'PROTECTED_AGENT' });
    await expect(
      service.createAgent({ name: '新角色', id: ASSISTANT_AGENT_ID }),
    ).rejects.toMatchObject({ code: 'PROTECTED_AGENT' });

    agents.getAgentById.mockResolvedValueOnce(agent({ id: 'taken' }));
    await expect(
      service.createAgent({ name: '新角色', id: 'taken' }),
    ).rejects.toMatchObject({ code: 'ID_TAKEN' });

    await expect(service.createAgent({ name: 'x' })).rejects.toMatchObject({
      code: 'INVALID_ARGS',
    });

    agents.createAgent.mockRejectedValueOnce(
      new BadRequestException('modelId does not exist'),
    );
    await expect(service.createAgent({ name: '新角色' })).rejects.toMatchObject(
      { code: 'INVALID_ARGS' },
    );
  });

  it('updateAgent 合并 settings，保留工具/技能/子代理配置', async () => {
    agents.getAgentById.mockResolvedValue(agent());
    agents.updateAgent.mockResolvedValue(agent());

    await service.updateAgent({
      id: 'code-analyst',
      systemPrompt: '新提示词',
    });

    expect(agents.updateAgent).toHaveBeenCalledWith('code-analyst', {
      settings: expect.objectContaining({
        systemPrompt: '新提示词',
        plugins: expect.any(Object),
        skills: expect.any(Object),
        agents: expect.any(Object),
        memory: { compressionTier: 'aggressive' },
      }),
    });
  });

  it('默认助手（系统插件智能体）可改非提示词配置，提示词更新被明确拒绝', async () => {
    const defaultAgent = agent({
      id: 'assistant-agent',
      name: '智能助手',
      pluginId: 'default-assistant',
      pluginPromptLocked: true,
      pluginCapabilitiesLocked: false,
    });
    agents.getAgentById.mockResolvedValueOnce(defaultAgent);
    agents.updateAgent.mockResolvedValue(defaultAgent);

    await expect(
      service.updateAgent({ id: 'assistant-agent', name: '新名字' }),
    ).resolves.toContain('OK updated id=assistant-agent');
    expect(agents.updateAgent).toHaveBeenCalledWith('assistant-agent', {
      name: '新名字',
    });

    agents.getAgentById.mockResolvedValueOnce(defaultAgent);
    await expect(
      service.updateAgent({
        id: 'assistant-agent',
        systemPrompt: '想改提示词',
      }),
    ).rejects.toMatchObject({ code: 'PROMPT_LOCKED' });

    agents.getAgentById.mockResolvedValueOnce(defaultAgent);
    const detail = await service.getAgent('assistant-agent');
    expect(detail).toContain('default=true');
    expect(detail).toContain('pluginId=-');
  });

  it('updateAgent 只改名称时不传 settings', async () => {
    agents.getAgentById.mockResolvedValue(agent());
    agents.updateAgent.mockResolvedValue(agent({ name: '新名字' }));

    await service.updateAgent({ id: 'code-analyst', name: '新名字' });

    expect(agents.updateAgent).toHaveBeenCalledWith('code-analyst', {
      name: '新名字',
    });
  });

  it('updateAgent 拒绝插件/隐藏/个人助理，且要求至少一个字段', async () => {
    agents.getAgentById.mockResolvedValueOnce(
      agent({ id: 'plugin-x', pluginId: 'p' }),
    );
    await expect(
      service.updateAgent({ id: 'plugin-x', name: '新名字' }),
    ).rejects.toMatchObject({ code: 'PLUGIN_AGENT_READONLY' });

    agents.getAgentById.mockResolvedValueOnce(
      agent({ id: 'hidden', settings: { hidden: true } }),
    );
    await expect(
      service.updateAgent({ id: 'hidden', name: '新名字' }),
    ).rejects.toMatchObject({ code: 'HIDDEN_AGENT' });

    agents.getAgentById.mockResolvedValueOnce(
      agent({ id: ASSISTANT_AGENT_ID, settings: { hidden: true } }),
    );
    await expect(
      service.updateAgent({ id: ASSISTANT_AGENT_ID, name: '新名字' }),
    ).rejects.toMatchObject({ code: 'PROTECTED_AGENT' });

    agents.getAgentById.mockResolvedValueOnce(agent());
    await expect(
      service.updateAgent({ id: 'code-analyst' }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  });

  it('cloneAgent 复制配置并清理内部 settings 键', async () => {
    agents.getAgentById.mockResolvedValue(
      agent({
        settings: {
          ...agent().settings,
          __personalAssistant: true,
          assistantPromptVersion: 6,
          assistantCapabilityVersion: 2,
          __pluginAgent: 'plugin-x',
          assistantName: '助理',
          assistantIdentity: '身份',
        },
      }),
    );
    agents.createAgent.mockResolvedValue(
      agent({ id: 'copy', name: '代码分析 副本' }),
    );

    const output = await service.cloneAgent({ sourceId: 'code-analyst' });

    const payload = agents.createAgent.mock.calls[0][0];
    expect(payload.name).toBe('代码分析 副本');
    expect(payload.description).toBe('分析代码');
    expect(payload.modelId).toBe('provider:model');
    expect(payload.settings).toEqual(
      expect.objectContaining({
        systemPrompt: '你是代码分析员',
        plugins: expect.any(Object),
        skills: expect.any(Object),
        agents: expect.any(Object),
      }),
    );
    for (const key of [
      'hidden',
      '__personalAssistant',
      'assistantPromptVersion',
      'assistantCapabilityVersion',
      '__pluginAgent',
      'assistantName',
      'assistantIdentity',
    ]) {
      expect(payload.settings).not.toHaveProperty(key);
    }
    expect(output).toContain('OK cloned source=code-analyst');
    expect(output).toContain('avatar not copied');
  });

  it('cloneAgent 拒绝插件/隐藏/个人助理源，并检查新 id', async () => {
    agents.getAgentById.mockResolvedValueOnce(
      agent({ id: 'plugin-x', pluginId: 'p' }),
    );
    await expect(
      service.cloneAgent({ sourceId: 'plugin-x' }),
    ).rejects.toMatchObject({ code: 'PLUGIN_AGENT_READONLY' });

    agents.getAgentById.mockResolvedValueOnce(
      agent({ id: 'hidden', settings: { hidden: true } }),
    );
    await expect(
      service.cloneAgent({ sourceId: 'hidden' }),
    ).rejects.toMatchObject({ code: 'HIDDEN_AGENT' });

    agents.getAgentById.mockResolvedValueOnce(
      agent({ id: ASSISTANT_AGENT_ID, settings: { hidden: true } }),
    );
    await expect(
      service.cloneAgent({ sourceId: ASSISTANT_AGENT_ID }),
    ).rejects.toMatchObject({ code: 'PROTECTED_AGENT' });

    agents.getAgentById.mockResolvedValueOnce(agent());
    agents.getAgentById.mockResolvedValueOnce(agent({ id: 'taken' }));
    await expect(
      service.cloneAgent({ sourceId: 'code-analyst', id: 'taken' }),
    ).rejects.toMatchObject({ code: 'ID_TAKEN' });
  });

  function toolkit(pluginId: string, kitId: string, name = kitId) {
    return {
      pluginId,
      kit: {
        def: {
          id: kitId,
          name,
          governance: undefined,
          visibleTo: undefined,
        },
      },
    };
  }

  it('listCapabilityTargets 输出可用项与当前开关', async () => {
    agents.getAgentById.mockResolvedValue(
      agent({
        settings: {
          systemPrompt: '',
          plugins: {
            mcp: { toolkits_filter: 'allow', toolkits_allow: ['mcp_mcp-a'] },
            skill: { toolkits_filter: 'allow', toolkits_allow: ['skill'] },
            sub_agent: {
              toolkits_filter: 'allow',
              toolkits_allow: ['subagent'],
            },
          },
          skills: { s1: true },
          agents: { sub1: true },
        },
      }),
    );
    mcpStore.list.mockReturnValue([{ id: 'mcp-a', name: 'A' }]);
    skills.listSkillsForAgent.mockReturnValue([
      { id: 's1', manifest: { name: 'S1' } },
    ]);
    agents.getAgents.mockResolvedValue({
      items: [{ id: 'sub1', name: 'Sub' }],
      total: 1,
    });
    jest
      .spyOn(PluginRegistry, 'getAllToolKits')
      .mockReturnValue([toolkit('demo', 'kit1', 'Kit1')] as any);

    const output = await service.listCapabilityTargets('code-analyst');

    expect(output).toContain('agent=code-analyst');
    expect(output).toContain('mcp-a | A | on');
    expect(output).toContain('s1 | S1 | on');
    expect(output).toContain('sub1 | Sub | on');
    expect(output).toContain('demo:kit1 | Kit1 | on');
  });

  it('updateCapabilities 配置技能并启用 skill 工具包', async () => {
    agents.getAgentById.mockResolvedValue(
      agent({
        settings: {
          systemPrompt: 'p',
          plugins: { mcp: { toolkits_deny: [] } },
          skills: { __default: false },
        },
      }),
    );
    agents.updateAgent.mockResolvedValue(agent());
    skills.listSkillsForAgent.mockReturnValue([{ id: 's1' }]);

    const output = await service.updateCapabilities({
      id: 'code-analyst',
      skills: { mode: 'allow', allow: ['S1'] },
    });

    expect(agents.updateAgent).toHaveBeenCalledWith('code-analyst', {
      settings: expect.objectContaining({
        skills: { __default: false, s1: true },
        plugins: expect.objectContaining({
          mcp: { toolkits_deny: [] },
          skill: { toolkits_filter: 'allow', toolkits_allow: ['skill'] },
        }),
      }),
    });
    expect(output).toContain('OK updated capabilities id=code-analyst fields=skills');
  });

  it('updateCapabilities 配置 MCP 与子代理', async () => {
    agents.getAgentById.mockResolvedValue(agent({ settings: {} }));
    agents.updateAgent.mockResolvedValue(agent());
    mcpStore.list.mockReturnValue([{ id: 'mcp-a' }]);
    agents.getAgents.mockResolvedValue({
      items: [{ id: 'sub1' }],
      total: 1,
    });

    await service.updateCapabilities({
      id: 'code-analyst',
      mcp: { mode: 'allow', allow: ['mcp-a'] },
      subAgents: { mode: 'allow', allow: ['generic', 'sub1'] },
    });

    expect(agents.updateAgent).toHaveBeenCalledWith('code-analyst', {
      settings: expect.objectContaining({
        agents: { __default: false, generic: true, sub1: true },
        plugins: expect.objectContaining({
          mcp: { toolkits_filter: 'allow', toolkits_allow: ['mcp_mcp-a'] },
          sub_agent: {
            toolkits_filter: 'allow',
            toolkits_allow: ['subagent'],
          },
        }),
      }),
    });
  });

  it('updateCapabilities 配置通用工具包 allow/deny/all/none', async () => {
    const base = agent({
      settings: {
        plugins: {
          __strategy: 'custom',
          mcp: { toolkits_filter: 'allow', toolkits_allow: ['mcp_mcp-a'] },
          skill: { toolkits_filter: 'allow', toolkits_allow: ['skill'] },
          sub_agent: {
            toolkits_filter: 'allow',
            toolkits_allow: ['subagent'],
          },
          demo: { toolkits_deny: ['kit2'] },
        },
      },
    });
    agents.getAgentById.mockResolvedValue(base);
    agents.updateAgent.mockResolvedValue(agent());
    jest
      .spyOn(PluginRegistry, 'getAllToolKits')
      .mockReturnValue([
        toolkit('demo', 'kit1', 'Kit1'),
        toolkit('demo', 'kit2', 'Kit2'),
      ] as any);

    await service.updateCapabilities({
      id: 'code-analyst',
      toolkits: { mode: 'allow', allow: ['demo:kit1'] },
    });

    let settings = agents.updateAgent.mock.calls[0][1].settings;
    expect(settings.plugins.__strategy).toBe('custom');
    expect(settings.plugins.__default).toBe(false);
    expect(settings.plugins.demo).toEqual({
      toolkits_filter: 'allow',
      toolkits_allow: ['kit1'],
    });
    expect(settings.plugins.mcp).toEqual({
      toolkits_filter: 'allow',
      toolkits_allow: ['mcp_mcp-a'],
    });

    await service.updateCapabilities({
      id: 'code-analyst',
      toolkits: { mode: 'deny', deny: ['demo:kit2'] },
    });
    settings = agents.updateAgent.mock.calls[1][1].settings;
    expect(settings.plugins.__default).toBeUndefined();
    expect(settings.plugins.demo).toEqual({ toolkits_deny: ['kit2'] });

    await service.updateCapabilities({
      id: 'code-analyst',
      toolkits: { mode: 'all' },
    });
    settings = agents.updateAgent.mock.calls[2][1].settings;
    expect(settings.plugins.demo).toBeUndefined();
    expect(settings.plugins.mcp).toBeDefined();

    await service.updateCapabilities({
      id: 'code-analyst',
      toolkits: { mode: 'none' },
    });
    settings = agents.updateAgent.mock.calls[3][1].settings;
    expect(settings.plugins.__strategy).toBe('deny_nonsystem');
  });

  it('updateCapabilities 拒绝未知 id、空 allow 列表与空能力组', async () => {
    agents.getAgentById.mockResolvedValue(agent({ settings: {} }));
    skills.listSkillsForAgent.mockReturnValue([{ id: 's1' }]);
    mcpStore.list.mockReturnValue([{ id: 'mcp-a' }]);
    agents.getAgents.mockResolvedValue({ items: [], total: 0 });
    jest
      .spyOn(PluginRegistry, 'getAllToolKits')
      .mockReturnValue([toolkit('demo', 'kit1')] as any);

    await expect(
      service.updateCapabilities({
        id: 'code-analyst',
        skills: { mode: 'allow', allow: ['missing'] },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });

    await expect(
      service.updateCapabilities({
        id: 'code-analyst',
        mcp: { mode: 'allow', allow: ['missing'] },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });

    await expect(
      service.updateCapabilities({
        id: 'code-analyst',
        subAgents: { mode: 'allow', allow: ['missing'] },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });

    await expect(
      service.updateCapabilities({
        id: 'code-analyst',
        toolkits: { mode: 'allow', allow: ['missing:kit'] },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });

    await expect(
      service.updateCapabilities({
        id: 'code-analyst',
        skills: { mode: 'allow' },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });

    await expect(
      service.updateCapabilities({ id: 'code-analyst' }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  });

  it('AgentAdminError 带 code 与 message', () => {
    const error = new AgentAdminError('NOT_FOUND', 'missing');
    expect(error.code).toBe('NOT_FOUND');
    expect(error.message).toBe('missing');
  });
});
