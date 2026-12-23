import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { AgentFileStore, VIRTUAL_AVATAR_DIR } from './agent-file.store';
import { PluginAgentRegistry } from '../plugins/registry/plugin-agent.registry';

describe('AgentFileStore 虚拟固定 ID（默认助手）', () => {
  let tempRoot: string;
  let usersDir: string;
  let settingsData: Record<string, any>;
  let previousAgentsDir: string | undefined;

  const createStore = () =>
    new AgentFileStore({
      getSettings: async (group: string) => settingsData[group] ?? {},
      updateSettings: async (group: string, patch: Record<string, any>) => {
        settingsData[group] = { ...(settingsData[group] ?? {}), ...patch };
      },
    } as any);

  const registerDefaultAssistant = () =>
    PluginAgentRegistry.commit(
      'default-assistant',
      'assistant-agent',
      {
        id: 'assistant-agent',
        name: '智能助手',
        description: '默认助手',
        systemPrompt: '固定提示词',
        settings: {
          memory: { summaryMode: 'memory_sync' },
          plugins: { sub_agent: { toolkits_filter: 'allow' } },
          agents: { __default: false, generic: true },
        },
      },
      { system: true },
    );

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'guada-virtual-agents-'));
    usersDir = path.join(tempRoot, 'agents');
    settingsData = {};
    previousAgentsDir = process.env.AGENTS_DATA_DIR;
    process.env.AGENTS_DATA_DIR = usersDir;
    PluginAgentRegistry.setAvailabilityChecker(null);
    PluginAgentRegistry.clear();
    registerDefaultAssistant();
  });

  afterEach(() => {
    PluginAgentRegistry.clear();
    PluginAgentRegistry.setAvailabilityChecker(null);
    if (previousAgentsDir === undefined) delete process.env.AGENTS_DATA_DIR;
    else process.env.AGENTS_DATA_DIR = previousAgentsDir;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  function writeDiskAgent(id: string, name: string, body = 'disk prompt') {
    const dir = path.join(usersDir, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'AGENT.md'),
      `---\nname: ${name}\n---\n${body}\n`,
    );
  }

  it('列表包含固定 ID 虚拟助手且恒排第一；旧磁盘同 ID 不重复展示', async () => {
    writeDiskAgent('assistant-agent', '旧磁盘助手', 'old prompt');
    writeDiskAgent('custom', '自定义助手');
    const store = createStore();

    const agents = await store.listAgents();

    expect(agents.map((a) => a.id)).toEqual(['assistant-agent', 'custom']);
    const assistant = agents[0];
    expect(assistant.pluginId).toBe('default-assistant');
    expect(assistant.settings?.systemPrompt).toBe('固定提示词');
    expect(assistant.pluginPromptLocked).toBe(true);
    expect(assistant.pluginCapabilitiesLocked).toBe(false);
    expect(assistant.pluginAvatarEditable).toBe(true);
    expect(assistant.lockedToolkits).toEqual([]);
    expect(assistant.lockedSkills).toEqual([]);
  });

  it('findById / findManyByIds 直接解析固定 ID 虚拟助手', async () => {
    const store = createStore();

    const found = await store.findById('assistant-agent');
    expect(found).toMatchObject({
      id: 'assistant-agent',
      name: '智能助手',
      pluginId: 'default-assistant',
      pluginPromptLocked: true,
      pluginCapabilitiesLocked: false,
    });

    const many = await store.findManyByIds(['assistant-agent', 'missing']);
    expect(many.get('assistant-agent')?.id).toBe('assistant-agent');
    expect(many.has('missing')).toBe(false);
  });

  it('override 字段级合并，提示词仍由插件固定，能力配置自由保存', async () => {
    const store = createStore();
    await store.initialize();

    await store.updateOverride('assistant-agent', {
      name: '我的默认助手',
      modelId: 'p:m',
      settings: { memory: { summaryMode: 'custom' } },
    });
    await store.updateOverride('assistant-agent', {
      settings: {
        systemPrompt: 'hacked',
        skills: { __default: false, s1: true },
      },
    });

    const agent = await store.findById('assistant-agent');
    expect(agent?.name).toBe('我的默认助手');
    expect(agent?.modelId).toBe('p:m');
    expect(agent?.settings?.systemPrompt).toBe('固定提示词');
    expect(agent?.settings?.memory).toEqual({ summaryMode: 'custom' });
    expect(agent?.settings?.skills).toEqual({ __default: false, s1: true });
    const stored = settingsData['agent-overrides']['assistant-agent'];
    expect(stored.name).toBe('我的默认助手');
    expect(stored.settings.systemPrompt).toBeUndefined();
  });

  it('固定 ID 不可删除、不可通过文件更新、不可被用户创建', async () => {
    const store = createStore();
    await expect(store.delete('assistant-agent')).rejects.toThrow(/不可删除/);
    await expect(
      store.update('assistant-agent', { name: 'x' }),
    ).rejects.toThrow(/虚拟智能体/);
    await expect(
      store.create({ id: 'assistant-agent', name: '冒名' }),
    ).rejects.toThrow(/系统保留/);
  });

  it('系统虚拟助手可上传头像并覆盖插件默认头像', async () => {
    const store = createStore();
    const storagePath = await store.saveAvatar(
      'assistant-agent',
      Buffer.from('avatar-bytes'),
      'png',
    );
    expect(storagePath).toBe(
      `agents/${VIRTUAL_AVATAR_DIR}/assistant-agent/avatar.png`,
    );
    const agent = await store.findById('assistant-agent');
    expect(agent?.avatarUrl).toBe(storagePath);
    expect(
      fs.readFileSync(
        path.join(
          usersDir,
          VIRTUAL_AVATAR_DIR,
          'assistant-agent',
          'avatar.png',
        ),
      ),
    ).toEqual(Buffer.from('avatar-bytes'));
  });

  it('普通插件智能体仍锁定能力、不允许上传头像', async () => {
    const reg = PluginAgentRegistry.commit('demo', 'helper', {
      id: 'helper',
      name: 'Helper',
      toolkits: ['demo_kit'],
      skills: ['demo_skill'],
    });
    const store = createStore();
    const agent = await store.findById(reg.agentId);
    expect(agent).toMatchObject({
      pluginId: 'demo',
      pluginPromptLocked: true,
      pluginCapabilitiesLocked: true,
      pluginAvatarEditable: false,
    });
    expect(agent?.lockedToolkits).toEqual(['demo:demo_kit']);
    expect(agent?.lockedSkills).toEqual(['demo_skill']);
    expect(await store.saveAvatar(reg.agentId, Buffer.from('x'), 'png')).toBeNull();
  });
});
