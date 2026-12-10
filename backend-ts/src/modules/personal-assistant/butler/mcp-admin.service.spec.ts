import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { McpFileStore, McpServerRow } from '../../mcp-servers/mcp-file.store';
import type { McpServerService } from '../../mcp-servers/mcp-server.service';
import {
  AssistantMcpAdminService,
  McpAdminError,
} from './mcp-admin.service';

function row(overrides: Partial<McpServerRow> = {}): McpServerRow {
  return {
    id: 'mcp-a',
    name: 'A',
    url: 'https://example.com/mcp',
    type: 'streamableHttp',
    description: null,
    headers: null,
    command: null,
    args: null,
    env: null,
    cwd: null,
    timeoutMs: null,
    enabled: true,
    origin: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    tools: { search: {} },
    ...overrides,
  };
}

describe('AssistantMcpAdminService', () => {
  let dir: string;
  let store: McpFileStore;
  let mcp: McpServerService;
  let service: AssistantMcpAdminService;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-admin-'));
    store = {
      getDirectory: () => dir,
      initialize: jest.fn(async () => undefined),
      reload: jest.fn(async () => undefined),
      list: jest.fn(() => []),
      listLoadErrors: jest.fn(() => []),
      getRow: jest.fn(() => undefined),
    } as unknown as McpFileStore;
    mcp = {
      reloadFromDisk: jest.fn(),
      refreshTools: jest.fn(),
      testConnection: jest.fn(),
    } as unknown as McpServerService;
    service = new AssistantMcpAdminService(mcp, store);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('listServers 返回脱敏列表，并刷新磁盘缓存', async () => {
    (store.list as jest.Mock).mockReturnValue([row()]);

    const output = await service.listServers();

    expect(store.initialize).toHaveBeenCalled();
    expect(store.reload).toHaveBeenCalled();
    expect(output).toContain('mcp-a');
    expect(output).toContain('total=1');
  });

  it('getServer 校验 id 与存在性', async () => {
    await expect(service.getServer('../evil')).rejects.toMatchObject({
      code: 'INVALID_ARGS',
    });

    await expect(service.getServer('mcp-missing')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });

    (store.getRow as jest.Mock).mockReturnValue(row());
    await expect(service.getServer('mcp-a')).resolves.toContain('id=mcp-a');
  });

  it('validateServer 校验单个文件与全部文件', async () => {
    fs.writeFileSync(
      path.join(dir, 'mcp-a.yaml'),
      ['name: A', 'command: node'].join('\n'),
      'utf8',
    );

    await expect(service.validateServer('mcp-a')).resolves.toContain(
      'OK id=mcp-a',
    );

    fs.writeFileSync(
      path.join(dir, 'mcp-b.yml'),
      ['name: B', 'type: stdio'].join('\n'),
      'utf8',
    );
    const all = await service.validateServer();
    expect(all).toContain('files=2');
    expect(all).toContain('mcp-b.yml');
    expect(all).toContain('ERROR INVALID_CONFIG');
  });

  it('validateServer 对不存在的文件返回 NOT_FOUND，对非法 id 返回 INVALID_ARGS', async () => {
    await expect(service.validateServer('mcp-missing')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(service.validateServer('a/b')).rejects.toMatchObject({
      code: 'INVALID_ARGS',
    });
  });

  it('applyConfig 调用 reloadFromDisk 并格式化结果', async () => {
    (mcp.reloadFromDisk as jest.Mock).mockResolvedValue({
      servers: 1,
      enabled: 1,
      invalidated: [],
      needsRefresh: [],
      errors: [],
    });

    await expect(service.applyConfig()).resolves.toContain(
      'OK applied servers=1 enabled=1',
    );
  });

  it('refreshTools 包装服务异常', async () => {
    (store.getRow as jest.Mock).mockReturnValue(row());
    (mcp.refreshTools as jest.Mock).mockResolvedValue(row());

    await expect(service.refreshTools('mcp-a')).resolves.toBe(
      'OK id=mcp-a tools=1 enabled=true',
    );

    (mcp.refreshTools as jest.Mock).mockRejectedValue(new Error('boom'));
    await expect(service.refreshTools('mcp-a')).rejects.toMatchObject({
      code: 'REFRESH_FAILED',
    });
  });

  it('testConnection 返回成功/失败文本', async () => {
    (store.getRow as jest.Mock).mockReturnValue(row());
    (mcp.testConnection as jest.Mock).mockResolvedValue({ ok: true });

    await expect(service.testConnection('mcp-a')).resolves.toBe(
      'OK id=mcp-a connected',
    );

    (mcp.testConnection as jest.Mock).mockResolvedValue({
      ok: false,
      error: 'spawn node ENOENT',
      reason: 'node_missing',
    });
    await expect(service.testConnection('mcp-a')).resolves.toContain(
      'ERROR CONNECTION_FAILED id=mcp-a reason=node_missing',
    );
  });

  it('McpAdminError 带 code 与 message', () => {
    const error = new McpAdminError('NOT_FOUND', 'missing');
    expect(error.code).toBe('NOT_FOUND');
    expect(error.message).toBe('missing');
  });
});
