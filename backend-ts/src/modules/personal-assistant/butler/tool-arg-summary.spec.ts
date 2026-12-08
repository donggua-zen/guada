import type { ToolHandlerDef } from '../../plugins/types/plugin.types';
import { summarizeToolArguments } from './tool-arg-summary';

function def(overrides: Partial<ToolHandlerDef> & Record<string, any>): ToolHandlerDef {
  return {
    name: 'tool',
    description: '',
    parameters: { type: 'object', properties: {} },
    handler: async () => '',
    ...overrides,
  } as ToolHandlerDef;
}

function index(...defs: ToolHandlerDef[]): Map<string, ToolHandlerDef> {
  return new Map(defs.map((item) => [item.name, item]));
}

describe('summarizeToolArguments', () => {
  it('write：保留 file_path/encoding，过滤 content 并标注长度', () => {
    const defs = index(
      def({
        name: 'write',
        argsKey: 'file_path',
        displayRenderer: {
          kind: 'content',
          fields: { file: 'file_path', content: 'content' },
        },
        parameters: {
          type: 'object',
          properties: {
            file_path: { type: 'string' },
            content: { type: 'string' },
            encoding: { type: 'string' },
          },
        },
      }),
    );

    const result = summarizeToolArguments(
      'write',
      JSON.stringify({
        file_path: 'src/foo.ts',
        content: 'x'.repeat(5000),
        encoding: 'utf-8',
      }),
      defs,
    );

    expect(result).toContain('"file_path":"src/foo.ts"');
    expect(result).toContain('"encoding":"utf-8"');
    expect(result).not.toContain('x'.repeat(100));
    expect(result).toContain('content omitted: 5000 chars');
  });

  it('edit：丢弃 old_text/new_text，保留文件名', () => {
    const defs = index(
      def({
        name: 'edit',
        argsKey: 'file_path',
        displayRenderer: {
          kind: 'diff',
          fields: {
            file: 'file_path',
            oldValue: 'old_text',
            newValue: 'new_text',
          },
        },
        parameters: {
          type: 'object',
          properties: {
            file_path: { type: 'string' },
            old_text: { type: 'string' },
            new_text: { type: 'string' },
          },
        },
      }),
    );

    const result = summarizeToolArguments(
      'edit',
      JSON.stringify({
        file_path: 'src/foo.ts',
        old_text: 'a'.repeat(320),
        new_text: 'b'.repeat(340),
      }),
      defs,
    );

    expect(result).toContain('"file_path":"src/foo.ts"');
    expect(result).not.toContain('aaaaaaaa');
    expect(result).toContain('old_text omitted: 320 chars');
    expect(result).toContain('new_text omitted: 340 chars');
  });

  it('run_command：保留 command/description 与小参数', () => {
    const defs = index(
      def({
        name: 'run_command',
        argsKey: 'command',
        descriptionKey: 'description',
        displayRenderer: { kind: 'terminal', fields: { command: 'command' } },
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string' },
            description: { type: 'string' },
            encoding: { type: 'string' },
            background: { type: 'boolean' },
            workspace: { type: 'string' },
          },
        },
      }),
    );

    const result = summarizeToolArguments(
      'run_command',
      JSON.stringify({
        command: 'npm test',
        description: 'Run the test suite',
        encoding: 'utf-8',
        background: false,
        workspace: 'nas',
      }),
      defs,
    );

    expect(result).toContain('"command":"npm test"');
    expect(result).toContain('"description":"Run the test suite"');
    expect(result).toContain('"workspace":"nas"');
  });

  it('subagent_spawn：保留 name，过滤长 task', () => {
    const defs = index(
      def({
        name: 'subagent_spawn',
        argsKey: 'name',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            task: { type: 'string' },
            agentId: { type: 'string' },
            mode: { type: 'string' },
          },
        },
      }),
    );

    const result = summarizeToolArguments(
      'subagent_spawn',
      JSON.stringify({
        name: '代码调研',
        task: '只读调研'.repeat(300),
        agentId: 'generic',
        mode: 'foreground',
      }),
      defs,
    );

    expect(result).toContain('"name":"代码调研"');
    expect(result).toContain('"mode":"foreground"');
    expect(result).not.toContain('只读调研只读调研');
    expect(result).toContain('task omitted:');
  });

  it('主参数过长时单独截断', () => {
    const defs = index(
      def({
        name: 'run_command',
        argsKey: 'command',
        parameters: {
          type: 'object',
          properties: { command: { type: 'string' } },
        },
      }),
    );

    const result = summarizeToolArguments(
      'run_command',
      JSON.stringify({ command: 'x'.repeat(1000) }),
      defs,
    );

    expect(result).toContain('truncated 700 chars');
    expect(result).not.toContain('x'.repeat(301));
  });

  it('未知工具回退到原始参数截断', () => {
    const result = summarizeToolArguments(
      'unknown_tool',
      JSON.stringify({ content: 'x'.repeat(1200) }),
      new Map(),
    );

    expect(result).toContain('[truncated');
    expect(result).not.toContain('x'.repeat(501));
  });

  it('参数不是合法 JSON 时也回退截断', () => {
    const result = summarizeToolArguments(
      'write',
      'not-json'.repeat(200),
      index(def({ name: 'write', argsKey: 'file_path' })),
    );

    expect(result).toContain('[truncated');
  });
});
