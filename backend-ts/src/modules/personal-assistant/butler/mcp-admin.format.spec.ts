import type { McpServerRow } from '../../mcp-servers/mcp-file.store';
import type { McpReloadResult } from '../../mcp-servers/mcp-server.service';
import {
  formatMcpApplyResult,
  formatMcpRefreshResult,
  formatMcpServerDetail,
  formatMcpServerList,
  formatMcpTestResult,
  formatMcpValidation,
  redactMcpUrl,
} from './mcp-admin.format';

function row(overrides: Partial<McpServerRow> = {}): McpServerRow {
  return {
    id: 'mcp-a',
    name: '测试服务器',
    url: 'https://user:pass@example.com/mcp/secret-token?key=top-secret',
    type: 'streamableHttp',
    description: 'desc',
    headers: { Authorization: 'Bearer super-secret' },
    command: null,
    args: ['--api-key', 'super-secret'],
    env: { API_KEY: 'super-secret' },
    cwd: null,
    timeoutMs: 60000,
    enabled: true,
    origin: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    tools: { search: { description: 'search' } },
    ...overrides,
  };
}

describe('mcp-admin.format', () => {
  it('redactMcpUrl 隐藏 userinfo、path 与 query', () => {
    const result = redactMcpUrl(row().url);
    expect(result).toBe('https://example.com/<path>?<query>');
    expect(result).not.toContain('user');
    expect(result).not.toContain('secret');
  });

  it('列表输出不包含 headers/env/args 的值', () => {
    const output = formatMcpServerList(
      [row()],
      'D:/data/mcp-servers',
      [{ file: 'broken.yaml', message: 'bad yaml' }],
    );

    expect(output).toContain('dir=D:/data/mcp-servers');
    expect(output).toContain('total=1 enabled=1 shown=1');
    expect(output).toContain('mcp-a | 测试服务器 | streamableHttp | true | 1');
    expect(output).toContain('loadErrors=1');
    expect(output).toContain('broken.yaml: bad yaml');
    expect(output).not.toContain('super-secret');
    expect(output).not.toContain('Bearer');
    expect(output).not.toContain('API_KEY');
  });

  it('详情脱敏：只显示 args 数量、env/headers 键名和 URL host', () => {
    const output = formatMcpServerDetail(row());

    expect(output).toContain('args=2 (values hidden)');
    expect(output).toContain('headers=Authorization');
    expect(output).toContain('env=API_KEY');
    expect(output).toContain('url=https://example.com/<path>?<query>');
    expect(output).toContain('tools=1 [search]');
    expect(output).not.toContain('super-secret');
    expect(output).not.toContain('Bearer');
  });

  it('校验输出区分 OK / INVALID_CONFIG', () => {
    const ok = formatMcpValidation('mcp-a', {
      ok: true,
      errors: [],
      warnings: ['name 未设置'],
    });
    expect(ok).toContain('OK id=mcp-a warnings=1');
    expect(ok).toContain('[warning] name 未设置');

    const bad = formatMcpValidation('mcp-a', {
      ok: false,
      errors: ['stdio 服务器必须配置 command'],
      warnings: [],
    });
    expect(bad).toContain('ERROR INVALID_CONFIG id=mcp-a errors=1');
    expect(bad).toContain('[error] stdio 服务器必须配置 command');
  });

  it('apply 结果包含 invalidated / needsRefresh / load errors', () => {
    const result: McpReloadResult = {
      servers: 3,
      enabled: 2,
      invalidated: ['mcp-old'],
      needsRefresh: ['mcp-new'],
      errors: [{ file: 'broken.yaml', message: 'bad yaml' }],
    };
    const output = formatMcpApplyResult(result);

    expect(output).toContain('WARN applied servers=3 enabled=2');
    expect(output).toContain('invalidated=1 needsRefresh=1 errors=1');
    expect(output).toContain('- invalidated: mcp-old');
    expect(output).toContain('- needsRefresh: mcp-new');
    expect(output).toContain('broken.yaml: bad yaml');
  });

  it('refresh / test 结果', () => {
    expect(formatMcpRefreshResult(row())).toBe('OK id=mcp-a tools=1 enabled=true');

    expect(formatMcpTestResult('mcp-a', { ok: true })).toBe(
      'OK id=mcp-a connected',
    );
    expect(
      formatMcpTestResult('mcp-a', {
        ok: false,
        error: 'spawn node ENOENT',
        reason: 'node_missing',
      }),
    ).toContain('ERROR CONNECTION_FAILED id=mcp-a reason=node_missing');
  });
});
