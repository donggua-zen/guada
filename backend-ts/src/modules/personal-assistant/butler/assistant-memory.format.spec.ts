import {
  AssistantMemoryEntry,
  formatForgetResult,
  formatMemoryEntry,
  formatMemoryList,
  formatMemorySearch,
  formatRememberResult,
} from './assistant-memory.format';

const entry: AssistantMemoryEntry = {
  id: 'm-001',
  type: 'feedback',
  title: '回复先给结论',
  status: 'active',
  basis: 'user_statement',
  source: '用户原话',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  content: '回复先给结论，再给必要细节。',
  why: '用户多次要求。',
  howToApply: '第一句给结论。',
  filePath: 'entries/feedback/m-001-entry.md',
};

describe('assistant-memory.format', () => {
  it('列表与搜索输出紧凑文本', () => {
    const list = formatMemoryList([entry]);
    expect(list).toContain('total=1');
    expect(list).toContain('m-001 | feedback | 回复先给结论');

    const search = formatMemorySearch('结论', [entry]);
    expect(search).toContain('query=结论 matches=1');
    expect(search).toContain('m-001 | feedback | 回复先给结论');
  });

  it('详情包含正文、why、howToApply 与文件路径', () => {
    const detail = formatMemoryEntry(entry);
    expect(detail).toContain('id=m-001');
    expect(detail).toContain('basis=user_statement');
    expect(detail).toContain('source=用户原话');
    expect(detail).toContain('content:');
    expect(detail).toContain('why: 用户多次要求。');
    expect(detail).toContain('howToApply: 第一句给结论。');
    expect(detail).toContain('file=entries/feedback/m-001-entry.md');
  });

  it('remember/forget 回执', () => {
    expect(formatRememberResult('created', entry)).toContain(
      'OK created id=m-001 type=feedback title=回复先给结论',
    );
    expect(formatRememberResult('updated', entry)).toContain('OK updated');
    expect(formatForgetResult(entry)).toBe(
      'OK forgot id=m-001 title=回复先给结论',
    );
  });
});
