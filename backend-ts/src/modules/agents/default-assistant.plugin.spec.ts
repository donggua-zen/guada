import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { DefaultAssistantPlugin } from './default-assistant.plugin';

describe('DefaultAssistantPlugin', () => {
  let tempRoot: string;
  let bundledDir: string;
  let previousBundledDir: string | undefined;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'guada-default-assistant-'));
    bundledDir = path.join(tempRoot, 'bundled-agents');
    const templateDir = path.join(bundledDir, 'assistant-agent');
    fs.mkdirSync(templateDir, { recursive: true });
    fs.writeFileSync(
      path.join(templateDir, 'AGENT.md'),
      [
        '---',
        'name: 智能助手',
        'description: 默认描述',
        'settings:',
        '  memory:',
        '    summaryMode: memory_sync',
        '---',
        '固定提示词正文',
        '',
      ].join('\n'),
    );
    previousBundledDir = process.env.BUNDLED_AGENTS_DIR;
    process.env.BUNDLED_AGENTS_DIR = bundledDir;
  });

  afterEach(() => {
    if (previousBundledDir === undefined) delete process.env.BUNDLED_AGENTS_DIR;
    else process.env.BUNDLED_AGENTS_DIR = previousBundledDir;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('从 bundled AGENT.md 读取固定提示词与默认设置并注册 fixed id', async () => {
    const plugin = new DefaultAssistantPlugin();
    expect(plugin.manifest.category).toBe('system');
    let registered: any;
    const api = {
      registerAgent: (def: any) => {
        registered = def;
      },
    } as any;

    await plugin.onLoad(api);

    expect(registered).toMatchObject({
      id: 'assistant-agent',
      name: '智能助手',
      description: '默认描述',
      systemPrompt: '固定提示词正文',
      settings: { memory: { summaryMode: 'memory_sync' } },
    });
    expect(registered.settings.systemPrompt).toBeUndefined();
  });
});
