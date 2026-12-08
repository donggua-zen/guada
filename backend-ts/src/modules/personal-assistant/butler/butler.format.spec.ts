import { formatListSessions, formatSearchSessions } from './butler.format';
import type {
  ButlerListResult,
  ButlerSearchResult,
  ButlerSessionSummary,
} from './butler.types';

const item: ButlerSessionSummary = {
  id: 's1',
  title: 'A | B',
  sessionType: 'web',
  workspacePath: 'D:/work',
  groupId: null,
  archived: false,
  pinned: true,
  createdAt: '2026-01-04T08:00:00.000Z',
  lastActiveAt: '2026-01-04T09:00:00.000Z',
};

describe('butler text format', () => {
  it('list_sessions 用表头 + 一行一条，字段名不重复', () => {
    const result: ButlerListResult = {
      items: [item],
      total: 3,
      skip: 0,
      limit: 20,
      hasMore: true,
    };

    const text = formatListSessions(result);
    const lines = text.split('\n');

    expect(lines[0]).toBe('total=3 shown=1 offset=0 limit=20 hasMore=true');
    expect(lines[1]).toContain('id | type | lastActive');
    expect(lines[2]).toContain('s1 | web |');
    expect(lines[2]).toContain('| D:/work | - | no | yes | A | B');
    expect(lines[2].match(/id \|/g)).toBeNull();
  });

  it('search_sessions 的内容命中在下一行给出 snippet', () => {
    const result: ButlerSearchResult = {
      query: 'docker',
      scope: 'both',
      items: [
        {
          ...item,
          matchType: 'content',
          matchSnippet: '...docker compose up...',
        },
      ],
      scannedCandidates: 25,
      totalCandidates: 319,
      truncated: true,
    };

    const text = formatSearchSessions(result);

    expect(text).toContain(
      'query=docker scope=both shown=1 scanned=25 totalCandidates=319 truncated=true',
    );
    expect(text).toContain('| content | A | B');
    expect(text).toContain('  snippet: ...docker compose up...');
  });

  it('空结果也保持文本，不返回 JSON', () => {
    const text = formatListSessions({
      items: [],
      total: 0,
      skip: 0,
      limit: 20,
      hasMore: false,
    });

    expect(text).toContain('(no sessions)');
    expect(text.trim().startsWith('{')).toBe(false);
  });
});
