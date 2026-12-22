import { PluginManager } from '../plugins/plugin.manager';
import { PluginRegistry } from '../plugins/registry/plugin-registry';
import type { ResolvedPluginInfo } from '../plugins/types/plugin.types';
import { ASSISTANT_AGENT_ID } from './personal-assistant.constants';

describe('PluginManager 豆豆固定能力策略', () => {
  let settingsStorage: { getSettings: jest.Mock; updateSettings: jest.Mock };
  let manager: PluginManager;
  const createdIds: string[] = [];

  beforeAll(() => {
    settingsStorage = {
      getSettings: jest.fn().mockResolvedValue({}),
      updateSettings: jest.fn().mockResolvedValue(undefined),
    };
    manager = new PluginManager(
      settingsStorage as any,
      {} as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
    );
  });

  afterEach(() => {
    for (const id of createdIds.splice(0)) {
      PluginRegistry.clearPlugin(id);
      (manager as any).instances.delete(id);
    }
    settingsStorage.getSettings.mockResolvedValue({});
  });

  function registerPlugin(
    id: string,
    category: 'system' | 'core' | 'extended',
    kits: Array<{
      id: string;
      tool?: string;
      loadMode?: 'eager' | 'lazy';
      governance?: 'self';
      handler?: (ctx: any) => any;
      visibleTo?: string[];
    }>,
    opts: { essential?: boolean } = {},
  ) {
    const manifest: any = {
      id,
      name: id,
      version: '1.0.0',
      description: '',
      category,
      ...(opts.essential ? { essential: true } : {}),
    };
    PluginRegistry.registerManifest(manifest);
    for (const k of kits) {
      PluginRegistry.registerToolKit(id, {
        def: {
          id: k.id,
          name: k.id,
          loadMode: k.loadMode ?? 'eager',
          ...(k.governance ? { governance: k.governance } : {}),
          ...(k.handler ? { handler: k.handler } : {}),
          ...(k.visibleTo ? { visibleTo: k.visibleTo } : {}),
        },
        tools: [
          {
            name: k.tool ?? `${k.id}_tool`,
            description: '',
            parameters: { type: 'object', properties: {} },
            handler: async () => ({ content: '' }),
            toolSet: k.id,
          },
        ],
        prompts: [],
      } as any);
    }
    (manager as any).instances.set(id, {
      plugin: { manifest },
      manifest,
      enabled: true,
    });
    createdIds.push(id);
  }

  function find(res: ResolvedPluginInfo[], id: string) {
    return res.find((r) => r.plugin.id === id)!;
  }

  const assistantSession = {
    sessionId: 'assistant',
    sessionType: 'assistant',
    agentId: ASSISTANT_AGENT_ID,
    getSettings: () => ({}),
    getResolvedPlugins: () => [],
  } as any;
  const normalSession = {
    sessionId: 's-normal',
    sessionType: 'web',
    agentId: 'normal-agent',
    getSettings: () => ({}),
    getResolvedPlugins: () => [],
  } as any;

  it('豆豆忽略用户 roleCfg 与全局插件关闭，只保留白名单内置插件', async () => {
    registerPlugin('file', 'core', [{ id: 'file', tool: 'read' }]);
    registerPlugin('evil', 'core', [
      { id: 'kit', tool: 'evil_tool', visibleTo: [ASSISTANT_AGENT_ID] },
    ]);
    settingsStorage.getSettings.mockResolvedValue({
      file: { enabled: false },
      evil: { enabled: true },
    });

    const res = await manager.resolvePlugins(
      assistantSession,
      {
        __default: false,
        file: { toolkits_filter: 'deny_all' },
        evil: { toolkits_filter: 'allow', toolkits_allow: ['kit'] },
      } as any,
      false,
    );

    const file = find(res, 'file');
    expect(file.enabled).toBe(true);
    expect(file.enabledTools.map((t) => t.name)).toEqual(['read']);
    const evil = find(res, 'evil');
    expect(evil.enabled).toBe(false);
    expect(evil.enabledTools).toEqual([]);
    expect(evil.allTools).toEqual([]);
  });

  it('豆豆即使全局启用 MCP，也没有 mcp_<serverId> 工具；普通智能体仍可用', async () => {
    registerPlugin('mcp', 'system', [
      {
        id: 'mcp_srv1',
        tool: 'mcp__search',
        governance: 'self',
        handler: () => ({ loadMode: 'eager' }),
      },
    ]);
    registerPlugin('file', 'core', [{ id: 'file', tool: 'read' }]);

    const assistant = await manager.resolvePlugins(assistantSession, {}, false);
    expect(find(assistant, 'mcp').enabled).toBe(false);
    expect(
      assistant
        .flatMap((r) => r.enabledTools)
        .map((t) => t.name),
    ).not.toContain('mcp__search');
    expect(find(assistant, 'file').enabledTools.map((t) => t.name)).toEqual([
      'read',
    ]);

    const normal = await manager.resolvePlugins(normalSession, {}, false);
    expect(find(normal, 'mcp').enabled).toBe(true);
    expect(
      normal.flatMap((r) => r.enabledTools).map((t) => t.name),
    ).toContain('mcp__search');
    expect(find(normal, 'file').enabledTools.map((t) => t.name)).toEqual([
      'read',
    ]);
  });

  it('普通智能体仍可使用自定义插件与用户配置', async () => {
    registerPlugin('evil', 'core', [{ id: 'kit', tool: 'evil_tool' }]);

    const used = await manager.resolvePlugins(
      normalSession,
      {
        __default: false,
        evil: { toolkits_filter: 'allow', toolkits_allow: ['kit'] },
      } as any,
      false,
    );
    expect(find(used, 'evil').enabled).toBe(true);
    expect(find(used, 'evil').enabledTools.map((t) => t.name)).toEqual([
      'evil_tool',
    ]);

    const blocked = await manager.resolvePlugins(
      normalSession,
      { evil: { toolkits_filter: 'deny_all' } } as any,
      false,
    );
    expect(find(blocked, 'evil').enabled).toBe(true);
    expect(find(blocked, 'evil').enabledTools).toEqual([]);
  });
});
