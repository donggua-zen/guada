import { validateMcpServerYaml } from './mcp-config.validator';

function yaml(lines: string[]): string {
  return lines.join('\n');
}

describe('validateMcpServerYaml', () => {
  it('合法 stdio 配置', () => {
    const result = validateMcpServerYaml(
      yaml([
        'name: 本地工具',
        'type: stdio',
        'command: node',
        'args:',
        '  - server.js',
        'env:',
        '  API_KEY: test',
        'enabled: false',
        "createdAt: '2026-01-01T00:00:00.000Z'",
      ]),
      'mcp-local',
    );

    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('合法 HTTP 配置', () => {
    const result = validateMcpServerYaml(
      yaml([
        'name: Web Search',
        'type: streamableHttp',
        'url: https://example.com/mcp',
        'headers:',
        '  Authorization: Bearer test',
        'enabled: false',
      ]),
      'mcp-web',
    );

    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('stdio 缺 command、HTTP 缺 url', () => {
    const stdio = validateMcpServerYaml('type: stdio', 'mcp-a');
    expect(stdio.ok).toBe(false);
    expect(stdio.errors.join('\n')).toContain('stdio 服务器必须配置 command');

    const http = validateMcpServerYaml('type: sse', 'mcp-b');
    expect(http.ok).toBe(false);
    expect(http.errors.join('\n')).toContain('HTTP 服务器必须配置 url');
  });

  it('url 与 command 不能同时存在', () => {
    const result = validateMcpServerYaml(
      yaml(['url: https://example.com/mcp', 'command: node']),
      'mcp-a',
    );

    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('不能同时配置');
  });

  it('拒绝非法 id 与非法 URL', () => {
    const badId = validateMcpServerYaml('command: node', '../evil');
    expect(badId.ok).toBe(false);
    expect(badId.errors.join('\n')).toContain('不是合法 id');

    const badUrl = validateMcpServerYaml('url: not-a-url', 'mcp-a');
    expect(badUrl.ok).toBe(false);
    expect(badUrl.errors.join('\n')).toContain('url 不是合法 URL');
  });

  it('enabled 必须是布尔值，字符串 "false" 会被拦截', () => {
    const stringFalse = validateMcpServerYaml(
      yaml(['command: node', 'enabled: "false"']),
      'mcp-a',
    );
    expect(stringFalse.ok).toBe(false);
    expect(stringFalse.errors.join('\n')).toContain('enabled 必须是布尔值');

    const numeric = validateMcpServerYaml(
      yaml(['command: node', 'enabled: 1']),
      'mcp-a',
    );
    expect(numeric.ok).toBe(false);
    expect(numeric.errors.join('\n')).toContain('enabled 必须是布尔值');
  });

  it('args 必须是字符串数组', () => {
    const notArray = validateMcpServerYaml(
      yaml(['command: node', 'args: server.js']),
      'mcp-a',
    );
    expect(notArray.ok).toBe(false);
    expect(notArray.errors.join('\n')).toContain('args 必须是字符串数组');

    const withNumber = validateMcpServerYaml(
      yaml(['command: node', 'args:', '  - 8080']),
      'mcp-a',
    );
    expect(withNumber.ok).toBe(false);
    expect(withNumber.errors.join('\n')).toContain(
      'args 的每一项都必须是字符串',
    );
  });

  it('env 允许非字符串但给 warning；headers 非字符串直接报错', () => {
    const env = validateMcpServerYaml(
      yaml(['command: node', 'env:', '  PORT: 8080']),
      'mcp-a',
    );
    expect(env.ok).toBe(true);
    expect(env.warnings.join('\n')).toContain('env 的值将统一转成字符串');

    const headers = validateMcpServerYaml(
      yaml(['url: https://example.com/mcp', 'headers:', '  X-Test: 1']),
      'mcp-a',
    );
    expect(headers.ok).toBe(false);
    expect(headers.errors.join('\n')).toContain(
      'headers 的值必须都是字符串',
    );
  });

  it('timeoutMs 必须为正数；字符串数字给 warning', () => {
    const zero = validateMcpServerYaml(
      yaml(['command: node', 'timeoutMs: 0']),
      'mcp-a',
    );
    expect(zero.ok).toBe(false);
    expect(zero.errors.join('\n')).toContain('timeoutMs 必须是正数');

    const stringValue = validateMcpServerYaml(
      yaml(['command: node', 'timeoutMs: "60000"']),
      'mcp-a',
    );
    expect(stringValue.ok).toBe(true);
    expect(stringValue.warnings.join('\n')).toContain(
      'timeoutMs 建议写成数字',
    );
  });

  it('未知字段、YAML 内 id、缺少 name 给 warning', () => {
    const result = validateMcpServerYaml(
      yaml(['id: other', 'command: node', 'foo: bar']),
      'mcp-a',
    );

    expect(result.ok).toBe(true);
    expect(result.warnings.join('\n')).toContain('不要在 YAML 里写 id');
    expect(result.warnings.join('\n')).toContain('未知字段 "foo"');
    expect(result.warnings.join('\n')).toContain('name 未设置');
  });

  it('type 只接受 stdio / sse / streamableHttp', () => {
    const result = validateMcpServerYaml(
      yaml(['type: streamable_http', 'url: https://example.com/mcp']),
      'mcp-a',
    );

    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('type 必须是');
  });

  it('YAML 解析失败 / 空文档 / 根节点不是映射', () => {
    const broken = validateMcpServerYaml('name: [unclosed', 'mcp-a');
    expect(broken.ok).toBe(false);
    expect(broken.errors.join('\n')).toContain('YAML 解析失败');

    const empty = validateMcpServerYaml('', 'mcp-a');
    expect(empty.ok).toBe(false);
    expect(empty.errors).toContain('配置文件为空');

    const array = validateMcpServerYaml('- foo', 'mcp-a');
    expect(array.ok).toBe(false);
    expect(array.errors.join('\n')).toContain('根节点必须是映射');
  });
});
