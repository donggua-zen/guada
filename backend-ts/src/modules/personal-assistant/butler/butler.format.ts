/**
 * 管家工具的人类可读文本格式。
 *
 * 列表型结果没必要用 JSON：重复的 key、引号与转义既浪费 token，也会让模型
 * 在超长时拿到不完整的 JSON。改为“一行一条”的管道分隔表，字段名只在表头出现一次。
 */
import type {
  ButlerDelegateResult,
  ButlerListResult,
  ButlerSearchResult,
  ButlerTakeoverResult,
} from './butler.types';

function text(value: string | null | undefined): string {
  if (value === null || value === undefined) return '-';
  const normalized = String(value).replace(/\s+/g, ' ').trim();
  return normalized || '-';
}

function flag(value: boolean): string {
  return value ? 'yes' : 'no';
}

function time(value: string | null): string {
  if (!value) return '-';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return text(value);
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

export function formatListSessions(result: ButlerListResult): string {
  const lines = [
    `total=${result.total} shown=${result.items.length} offset=${result.skip} limit=${result.limit} hasMore=${result.hasMore}`,
    'id | type | lastActive | created | workspace | group | archived | pinned | title',
  ];
  if (result.items.length === 0) {
    lines.push('(no sessions)');
    return lines.join('\n');
  }
  for (const item of result.items) {
    lines.push(
      [
        item.id,
        item.sessionType,
        time(item.lastActiveAt),
        time(item.createdAt),
        text(item.workspacePath),
        text(item.groupId),
        flag(item.archived),
        flag(item.pinned),
        // title 放最后一列：标题可能含 "|"，不影响前面的定宽字段
        text(item.title),
      ].join(' | '),
    );
  }
  return lines.join('\n');
}

export function formatSearchSessions(result: ButlerSearchResult): string {
  const lines = [
    `query=${text(result.query)} scope=${result.scope} shown=${result.items.length} ` +
      `scanned=${result.scannedCandidates} totalCandidates=${result.totalCandidates} ` +
      `truncated=${result.truncated}`,
    'id | type | lastActive | workspace | match | title',
  ];
  if (result.items.length === 0) {
    lines.push('(no matches)');
    return lines.join('\n');
  }
  for (const item of result.items) {
    lines.push(
      [
        item.id,
        item.sessionType,
        time(item.lastActiveAt),
        text(item.workspacePath),
        item.matchType,
        text(item.title),
      ].join(' | '),
    );
    if (item.matchType === 'content' && item.matchSnippet) {
      lines.push(`  snippet: ${text(item.matchSnippet)}`);
    }
  }
  return lines.join('\n');
}

export function formatDelegateResult(result: ButlerDelegateResult): string {
  const parts = [
    `delegated session=${result.sessionId}`,
    `title=${text(result.title)}`,
    `agent=${result.agentId}`,
    `work=${result.jobId ?? '-'}`,
    `status=${result.status}`,
  ];
  if (result.note) parts.push(`note=${result.note}`);
  return parts.join(' ');
}

export function formatTakeoverResult(result: ButlerTakeoverResult): string {
  const head = [
    `takeover session=${result.sessionId}`,
    `status=${result.status}`,
    ...(result.itemId ? [`item=${result.itemId}`] : []),
    ...(result.note ? [`note=${result.note}`] : []),
  ].join(' ');
  return result.reply ? `${head}\nreply:\n${result.reply}` : head;
}
