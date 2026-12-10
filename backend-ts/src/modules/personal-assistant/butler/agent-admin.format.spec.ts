import {
  AGENT_ADMIN_PROMPT_MAX_CHARS,
  formatAgentDetail,
  formatAgentList,
  formatAgentMutation,
} from './agent-admin.format';

describe('agent-admin.format', () => {
  it('列表标记默认、插件与锁定能力', () => {
    const output = formatAgentList(
      [
        {
          id: 'assistant-agent',
          name: '默认助手',
          modelId: 'p:m',
          description: '默认',
        },
        {
          id: 'plugin-x',
          name: '插件角色',
          pluginId: 'demo',
          lockedSkills: ['s1'],
        },
      ],
      2,
    );

    expect(output).toContain('total=2 shown=2');
    expect(output).toContain('assistant-agent | 默认助手 | p:m | default');
    expect(output).toContain('plugin=demo');
    expect(output).toContain('locked-skills');
  });

  it('详情输出提示词与能力摘要，并截断超长提示词', () => {
    const prompt = 'x'.repeat(AGENT_ADMIN_PROMPT_MAX_CHARS + 10);
    const output = formatAgentDetail({
      id: 'code-analyst',
      name: '代码分析',
      modelId: 'p:m',
      settings: {
        systemPrompt: prompt,
        plugins: {
          __default: false,
          demo: { toolkits_filter: 'allow', toolkits_allow: ['kit'] },
        },
        skills: { __default: false, s1: true },
        agents: { __default: false, generic: true },
        memory: { compressionTier: 'aggressive' },
      },
    });

    expect(output).toContain('skills=allowlist(1)');
    expect(output).toContain('subAgents=allowlist(1)');
    expect(output).toContain('toolkits=allowlist(1)');
    expect(output).toContain('memory=aggressive');
    expect(output).toContain('[truncated:');
  });

  it('变更结果包含字段与克隆说明', () => {
    expect(
      formatAgentMutation(
        'updated',
        { id: 'a', name: 'A', modelId: 'p:m' },
        { fields: ['name', 'modelId'] },
      ),
    ).toContain('fields=name,modelId');

    const cloned = formatAgentMutation(
      'cloned',
      { id: 'b', name: 'B', modelId: null },
      { sourceId: 'a' },
    );
    expect(cloned).toContain('OK cloned source=a id=b name=B');
    expect(cloned).toContain('avatar not copied');
  });
});
