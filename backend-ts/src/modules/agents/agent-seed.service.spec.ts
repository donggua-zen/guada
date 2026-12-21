import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { AgentSeedService } from './agent-seed.service';
import { AgentFileStore } from './agent-file.store';
import { PluginAgentRegistry } from '../plugins/registry/plugin-agent.registry';

const AVATAR_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

describe('AgentSeedService', () => {
  let tempRoot: string;
  let usersDir: string;
  let bundledDir: string;
  let previousAgentsDir: string | undefined;
  let previousBundledDir: string | undefined;

  const createStore = () =>
    new AgentFileStore({ getSettings: async () => ({}) } as any);
  const createService = (store: AgentFileStore) => new AgentSeedService(store);

  const writeBundledTemplate = () => {
    const templateDir = path.join(bundledDir, 'assistant-agent');
    fs.mkdirSync(templateDir, { recursive: true });
    fs.writeFileSync(path.join(templateDir, 'AGENT.md'), '---\nname: 智能助手\n---\n');
    fs.writeFileSync(path.join(templateDir, 'avatar.png'), AVATAR_BYTES);
  };

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'guada-agent-seed-'));
    usersDir = path.join(tempRoot, 'agents');
    bundledDir = path.join(tempRoot, 'bundled-agents');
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

  it('首次启动补种默认助手（含模板头像）', async () => {
    const store = createStore();
    await createService(store).onModuleInit();

    const userDir = path.join(usersDir, 'assistant-agent');
    expect(fs.existsSync(path.join(userDir, 'AGENT.md'))).toBe(true);
    expect(fs.readFileSync(path.join(userDir, 'avatar.png'))).toEqual(AVATAR_BYTES);

    const agent = await store.findById('assistant-agent');
    expect(agent?.avatarUrl).toBe('agents/assistant-agent/avatar.png');
  });

  it('已存在的默认助手缺头像时只补头像，不改动 AGENT.md', async () => {
    const userDir = path.join(usersDir, 'assistant-agent');
    fs.mkdirSync(userDir, { recursive: true });
    const customDef = '---\nname: 我的助手\n---\ncustom prompt\n';
    fs.writeFileSync(path.join(userDir, 'AGENT.md'), customDef);

    const store = createStore();
    await createService(store).onModuleInit();

    expect(fs.readFileSync(path.join(userDir, 'AGENT.md'), 'utf8')).toBe(customDef);
    expect(fs.readFileSync(path.join(userDir, 'avatar.png'))).toEqual(AVATAR_BYTES);
    const agent = await store.findById('assistant-agent');
    expect(agent?.avatarUrl).toBe('agents/assistant-agent/avatar.png');
  });

  it('已存在自定义头像时不覆盖', async () => {
    const userDir = path.join(usersDir, 'assistant-agent');
    fs.mkdirSync(userDir, { recursive: true });
    fs.writeFileSync(path.join(userDir, 'AGENT.md'), '---\nname: 智能助手\n---\n');
    const customAvatar = Buffer.from('custom-avatar');
    fs.writeFileSync(path.join(userDir, 'avatar.jpg'), customAvatar);

    const store = createStore();
    await createService(store).onModuleInit();

    expect(fs.readFileSync(path.join(userDir, 'avatar.jpg'))).toEqual(customAvatar);
    expect(fs.existsSync(path.join(userDir, 'avatar.png'))).toBe(false);
    const agent = await store.findById('assistant-agent');
    expect(agent?.avatarUrl).toBe('agents/assistant-agent/avatar.jpg');
  });

  it('有墓碑的默认助手不复活', async () => {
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
