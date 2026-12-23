import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { AgentSeedService } from './agent-seed.service';
import { AgentFileStore, VIRTUAL_AVATAR_DIR } from './agent-file.store';
import { PluginAgentRegistry } from '../plugins/registry/plugin-agent.registry';

const AVATAR_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
const CUSTOM_AVATAR = Buffer.from('custom-avatar');

describe('AgentSeedService', () => {
  let tempRoot: string;
  let usersDir: string;
  let bundledDir: string;
  let settingsData: Record<string, any>;
  let previousAgentsDir: string | undefined;
  let previousBundledDir: string | undefined;

  const createStore = () =>
    new AgentFileStore({
      getSettings: async (group: string) => settingsData[group] ?? {},
      updateSettings: async (group: string, patch: Record<string, any>) => {
        settingsData[group] = { ...(settingsData[group] ?? {}), ...patch };
      },
    } as any);
  const createService = (store: AgentFileStore) => new AgentSeedService(store);

  const writeBundledTemplate = (
    id = 'assistant-agent',
    avatar = AVATAR_BYTES,
    body = '',
  ) => {
    const templateDir = path.join(bundledDir, id);
    fs.mkdirSync(templateDir, { recursive: true });
    fs.writeFileSync(
      path.join(templateDir, 'AGENT.md'),
      `---\nname: ${id === 'assistant-agent' ? '智能助手' : '代码分析师'}\n---\n${body}`,
    );
    fs.writeFileSync(path.join(templateDir, 'avatar.png'), avatar);
  };

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'guada-agent-seed-'));
    usersDir = path.join(tempRoot, 'agents');
    bundledDir = path.join(tempRoot, 'bundled-agents');
    settingsData = {};
    previousAgentsDir = process.env.AGENTS_DATA_DIR;
    previousBundledDir = process.env.BUNDLED_AGENTS_DIR;
    process.env.AGENTS_DATA_DIR = usersDir;
    process.env.BUNDLED_AGENTS_DIR = bundledDir;
    PluginAgentRegistry.setAvailabilityChecker(null);
    PluginAgentRegistry.clear();
    writeBundledTemplate();
  });

  afterEach(() => {
    PluginAgentRegistry.clear();
    PluginAgentRegistry.setAvailabilityChecker(null);
    if (previousAgentsDir === undefined) delete process.env.AGENTS_DATA_DIR;
    else process.env.AGENTS_DATA_DIR = previousAgentsDir;
    if (previousBundledDir === undefined) delete process.env.BUNDLED_AGENTS_DIR;
    else process.env.BUNDLED_AGENTS_DIR = previousBundledDir;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('不再把默认助手复制到用户目录，其他 bundled 智能体仍正常补种', async () => {
    writeBundledTemplate('code-analyst', AVATAR_BYTES, 'analyze code');

    const store = createStore();
    await createService(store).onModuleInit();

    expect(fs.existsSync(path.join(usersDir, 'assistant-agent'))).toBe(false);
    expect(
      fs.existsSync(path.join(usersDir, 'code-analyst', 'AGENT.md')),
    ).toBe(true);
    expect(
      fs.readFileSync(path.join(usersDir, 'code-analyst', 'avatar.png')),
    ).toEqual(AVATAR_BYTES);
    // 默认助手改由系统插件注册；没有注册时用户目录不再补种磁盘副本
    expect(await store.findById('assistant-agent')).toBeUndefined();
  });

  it('迁移旧默认助手：保留非提示词配置与自定义头像，归档旧目录', async () => {
    const userDir = path.join(usersDir, 'assistant-agent');
    fs.mkdirSync(userDir, { recursive: true });
    const oldDefinition = [
      '---',
      'name: 我的助手',
      'description: 自定义描述',
      'model: p:m',
      'settings:',
      '  memory:',
      '    compressionTier: high',
      '  plugins:',
      '    web_search:',
      '      toolkits_filter: deny_all',
      '  skills:',
      '    __default: false',
      '    my_skill: true',
      '  agents:',
      '    generic: true',
      '  hidden: true',
      '---',
      'old custom prompt',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(userDir, 'AGENT.md'), oldDefinition);
    fs.writeFileSync(path.join(userDir, 'avatar.jpg'), CUSTOM_AVATAR);

    const store = createStore();
    await createService(store).onModuleInit();

    expect(fs.existsSync(userDir)).toBe(false);
    const legacyRoot = path.join(usersDir, '.legacy');
    const archived = fs
      .readdirSync(legacyRoot)
      .filter((name) => name.startsWith('assistant-agent-'));
    expect(archived).toHaveLength(1);
    expect(
      fs.readFileSync(
        path.join(legacyRoot, archived[0], 'AGENT.md'),
        'utf8',
      ),
    ).toBe(oldDefinition);

    const override = store.getOverride('assistant-agent');
    expect(override?.name).toBe('我的助手');
    expect(override?.description).toBe('自定义描述');
    expect(override?.modelId).toBe('p:m');
    expect(override?.settings).toMatchObject({
      memory: { compressionTier: 'high' },
      plugins: { web_search: { toolkits_filter: 'deny_all' } },
      skills: { __default: false, my_skill: true },
      agents: { generic: true },
    });
    expect(override?.settings?.systemPrompt).toBeUndefined();
    expect(override?.settings?.hidden).toBeUndefined();

    const expectedAvatar = `agents/${VIRTUAL_AVATAR_DIR}/assistant-agent/avatar.jpg`;
    expect(override?.avatarUrl).toBe(expectedAvatar);
    expect(
      fs.readFileSync(
        path.join(
          usersDir,
          VIRTUAL_AVATAR_DIR,
          'assistant-agent',
          'avatar.jpg',
        ),
      ),
    ).toEqual(CUSTOM_AVATAR);
    expect(
      settingsData['agent-overrides']?.['assistant-agent']?.name,
    ).toBe('我的助手');
  });

  it('旧头像与模板默认头像一致时不复制自定义头像，沿用插件默认头像', async () => {
    const userDir = path.join(usersDir, 'assistant-agent');
    fs.mkdirSync(userDir, { recursive: true });
    fs.writeFileSync(
      path.join(userDir, 'AGENT.md'),
      '---\nname: 智能助手\n---\nold prompt\n',
    );
    fs.writeFileSync(path.join(userDir, 'avatar.png'), AVATAR_BYTES);

    const store = createStore();
    await createService(store).onModuleInit();

    const override = store.getOverride('assistant-agent');
    expect(override?.avatarUrl).toBeUndefined();
    expect(
      fs.existsSync(path.join(usersDir, VIRTUAL_AVATAR_DIR, 'assistant-agent')),
    ).toBe(false);
  });

  it('迁移不覆盖已有 override 字段', async () => {
    const userDir = path.join(usersDir, 'assistant-agent');
    fs.mkdirSync(userDir, { recursive: true });
    fs.writeFileSync(
      path.join(userDir, 'AGENT.md'),
      [
        '---',
        'name: 旧名字',
        'settings:',
        '  memory:',
        '    compressionTier: old',
        '---',
        'old prompt',
        '',
      ].join('\n'),
    );
    settingsData['agent-overrides'] = {
      'assistant-agent': {
        name: '已经存在的新名字',
        settings: { memory: { compressionTier: 'new' } },
      },
    };

    const store = createStore();
    await createService(store).onModuleInit();

    const override = store.getOverride('assistant-agent');
    expect(override?.name).toBe('已经存在的新名字');
    expect(override?.settings?.memory).toEqual({ compressionTier: 'new' });
  });

  it('有墓碑时也不复活默认助手磁盘目录', async () => {
    fs.mkdirSync(usersDir, { recursive: true });
    fs.writeFileSync(
      path.join(usersDir, '.tombstones.json'),
      JSON.stringify(['assistant-agent']),
    );

    const store = createStore();
    await createService(store).onModuleInit();

    expect(fs.existsSync(path.join(usersDir, 'assistant-agent'))).toBe(false);
  });
});
