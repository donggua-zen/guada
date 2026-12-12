import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  AssistantMemoryError,
  AssistantMemoryService,
} from './assistant-memory.service';

describe('AssistantMemoryService', () => {
  let tmpDir: string;
  let service: AssistantMemoryService;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'assistant-memory-'));
    process.env.ASSISTANT_MEMORY_DIR = tmpDir;
    service = new AssistantMemoryService();
  });

  afterEach(async () => {
    delete process.env.ASSISTANT_MEMORY_DIR;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function rememberFeedback(overrides: Record<string, any> = {}) {
    return service.remember({
      type: 'feedback',
      title: '回复先给结论',
      content: '回复先给结论，再给必要细节。',
      why: '用户多次要求缩短开场。',
      howToApply: '第一句给结论，细节放后面。',
      source: '用户原话',
      ...overrides,
    });
  }

  it('remember 创建 entry、索引和 state，并可 list/get', async () => {
    const result = await rememberFeedback();

    expect(result.action).toBe('created');
    expect(result.entry.id).toBe('m-001');
    expect(result.entry.type).toBe('feedback');

    const entries = await service.listEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: 'm-001',
      type: 'feedback',
      title: '回复先给结论',
      status: 'active',
      basis: 'user_statement',
    });

    const entry = await service.getEntry('m-001');
    expect(entry.content).toContain('先给结论');
    expect(entry.why).toContain('多次要求');
    expect(entry.howToApply).toContain('第一句');

    const index = await fs.readFile(
      path.join(tmpDir, 'MEMORY.md'),
      'utf8',
    );
    expect(index).toContain('## feedback');
    expect(index).toContain('[m-001] 回复先给结论');
    expect(index).toContain('entries/feedback/m-001-entry.md');

    const state = JSON.parse(
      await fs.readFile(path.join(tmpDir, 'state.json'), 'utf8'),
    );
    expect(state.highWater).toBe(1);
  });

  it('search 覆盖标题、正文、why 与 howToApply', async () => {
    await rememberFeedback();
    await service.remember({
      type: 'user',
      title: '称呼',
      content: '用户喜欢被叫“老板”。',
    });

    expect((await service.search('结论')).map((entry) => entry.id)).toEqual([
      'm-001',
    ]);
    expect((await service.search('老板')).map((entry) => entry.id)).toEqual([
      'm-002',
    ]);
    expect((await service.search('多次要求')).map((entry) => entry.id)).toEqual([
      'm-001',
    ]);
    expect((await service.search('第一句')).map((entry) => entry.id)).toEqual([
      'm-001',
    ]);
    await expect(service.search('   ')).rejects.toMatchObject({
      code: 'INVALID_ARGS',
    });
  });

  it('remember 传 id 更新条目，保留 createdAt 并刷新索引', async () => {
    const created = await rememberFeedback();
    const updated = await service.remember({
      id: created.entry.id,
      content: '回复先给结论，再给可执行细节。',
      howToApply: '第一句必须是结论。',
    });

    expect(updated.action).toBe('updated');
    expect(updated.entry.createdAt).toBe(created.entry.createdAt);
    expect(updated.entry.content).toContain('可执行细节');
    expect(updated.entry.howToApply).toBe('第一句必须是结论。');

    const entries = await service.listEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0].content).toContain('可执行细节');
  });

  it('更新记忆时至少提供一个要修改的字段', async () => {
    const created = await rememberFeedback();
    await expect(
      service.remember({ id: created.entry.id }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  });

  it('修改 type 会移动到新目录并重建索引', async () => {
    const created = await rememberFeedback();
    await service.remember({
      id: created.entry.id,
      type: 'user',
      title: '用户偏好',
      content: '用户喜欢先看结论。',
      why: undefined,
      howToApply: undefined,
    });

    const entry = await service.getEntry('m-001');
    expect(entry.type).toBe('user');
    expect(entry.filePath).toContain('entries/user/');
    const index = await fs.readFile(path.join(tmpDir, 'MEMORY.md'), 'utf8');
    expect(index).toContain('## user');
    expect(index).not.toContain('## feedback');
    await expect(
      fs.access(path.join(tmpDir, 'entries/feedback/m-001-entry.md')),
    ).rejects.toThrow();
  });

  it('feedback/project 必须提供 why 和 howToApply', async () => {
    await expect(
      service.remember({
        type: 'feedback',
        content: '先给结论',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });

    await expect(
      service.remember({
        type: 'project',
        content: '项目目标',
        why: '原因',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  });

  it('重复内容拒绝新增，并提示已有 id', async () => {
    await rememberFeedback();

    await expect(
      service.remember({
        type: 'feedback',
        title: '另一条',
        content: '回复先给结论，再给必要细节。',
        why: '重复',
        howToApply: '重复',
      }),
    ).rejects.toMatchObject({ code: 'DUPLICATE' });
  });

  it('forget 删除条目、写墓碑，并阻止同内容复活', async () => {
    await rememberFeedback();
    await service.forget('m-001', '用户要求删除');

    expect(await service.listEntries()).toHaveLength(0);
    const index = await fs.readFile(path.join(tmpDir, 'MEMORY.md'), 'utf8');
    expect(index).toContain('(no memories yet)');
    const forgotten = await fs.readFile(
      path.join(tmpDir, 'forgotten.md'),
      'utf8',
    );
    expect(forgotten).toContain('m-001');
    expect(forgotten).toContain('用户要求删除');

    await expect(rememberFeedback()).rejects.toMatchObject({
      code: 'TOMBSTONED',
    });
  });

  it('buildMemoryPrompt 只对 assistant 返回索引与维护指南', async () => {
    await rememberFeedback();

    const assistantPrompt = await service.buildMemoryPrompt({
      session: { sessionType: 'assistant' },
    });
    expect(assistantPrompt).toContain('<assistant-memory-index>');
    expect(assistantPrompt).toContain('[m-001] 回复先给结论');
    expect(assistantPrompt).toContain('## Memory use');

    await expect(
      service.buildMemoryPrompt({ session: { sessionType: 'web' } }),
    ).resolves.toBe('');
    await expect(service.buildMemoryPrompt()).resolves.toBe('');
  });

  it('非法 id 与不存在条目返回明确错误', async () => {
    await expect(service.getEntry('../escape')).rejects.toMatchObject({
      code: 'INVALID_ARGS',
    });
    await expect(service.getEntry('m-404')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(service.forget('m-404')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('并发 remember 生成唯一 id 并全部进入索引', async () => {
    await Promise.all([
      service.remember({
        type: 'user',
        title: 'A',
        content: '用户信息 A',
      }),
      service.remember({
        type: 'user',
        title: 'B',
        content: '用户信息 B',
      }),
    ]);

    const entries = await service.listEntries();
    expect(entries.map((entry) => entry.id).sort()).toEqual([
      'm-001',
      'm-002',
    ]);
    const index = await fs.readFile(path.join(tmpDir, 'MEMORY.md'), 'utf8');
    expect(index).toContain('m-001');
    expect(index).toContain('m-002');
  });

  it('内容超长会拒绝写入', async () => {
    await expect(
      service.remember({
        type: 'user',
        content: 'x'.repeat(4001),
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  });

  it('AssistantMemoryError 带 code 与 message', () => {
    const error = new AssistantMemoryError('NOT_FOUND', 'missing');
    expect(error.code).toBe('NOT_FOUND');
    expect(error.message).toBe('missing');
  });
});
