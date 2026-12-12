import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { AgentFileStore } from './agent-file.store';
import { PluginAgentRegistry } from '../plugins/registry/plugin-agent.registry';

describe('AgentFileStore.findManyByIds', () => {
  let tempDir: string;
  let previousAgentsDir: string | undefined;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guada-agents-'));
    previousAgentsDir = process.env.AGENTS_DATA_DIR;
    process.env.AGENTS_DATA_DIR = tempDir;
    PluginAgentRegistry.setAvailabilityChecker(null);
    PluginAgentRegistry.clear();
  });

  afterAll(() => {
    PluginAgentRegistry.clear();
    PluginAgentRegistry.setAvailabilityChecker(null);
    if (previousAgentsDir === undefined) {
      delete process.env.AGENTS_DATA_DIR;
    } else {
      process.env.AGENTS_DATA_DIR = previousAgentsDir;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('批量查找包含插件虚拟智能体，而不是只查磁盘目录', async () => {
    const reg = PluginAgentRegistry.commit('demo-plugin', 'helper', {
      id: 'helper',
      name: 'Plugin Helper',
      avatar: 'assets/helper.svg',
    } as any);
    const store = new AgentFileStore({
      getSettings: async () => ({}),
    } as any);

    const result = await store.findManyByIds([reg.agentId]);

    expect(result.get(reg.agentId)).toMatchObject({
      id: reg.agentId,
      name: 'Plugin Helper',
      pluginId: 'demo-plugin',
    });
  });
});
