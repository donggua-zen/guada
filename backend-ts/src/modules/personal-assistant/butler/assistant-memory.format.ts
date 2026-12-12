export type AssistantMemoryType =
  | 'user'
  | 'feedback'
  | 'project'
  | 'reference';

export type AssistantMemoryBasis =
  | 'user_statement'
  | 'user_confirmation';

export interface AssistantMemoryEntry {
  id: string;
  type: AssistantMemoryType;
  title: string;
  status: 'active';
  basis: AssistantMemoryBasis;
  source?: string;
  createdAt: string;
  updatedAt: string;
  content: string;
  why?: string;
  howToApply?: string;
  /** 相对 memory 根目录的 entry 路径 */
  filePath: string;
}

export const ASSISTANT_MEMORY_TYPES: AssistantMemoryType[] = [
  'user',
  'feedback',
  'project',
  'reference',
];

export const ASSISTANT_MEMORY_TYPE_LABELS: Record<
  AssistantMemoryType,
  string
> = {
  user: '用户',
  feedback: '做法',
  project: '项目',
  reference: '去处',
};

export const ASSISTANT_MEMORY_CONTENT_MAX_CHARS = 4000;
export const ASSISTANT_MEMORY_LIST_MAX = 100;

export function truncateMemoryText(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1))}…`;
}

export function memoryTypeOrder(type: AssistantMemoryType): number {
  const index = ASSISTANT_MEMORY_TYPES.indexOf(type);
  return index >= 0 ? index : ASSISTANT_MEMORY_TYPES.length;
}

export function formatMemoryList(entries: AssistantMemoryEntry[]): string {
  const lines = [`total=${entries.length}`];
  if (entries.length === 0) {
    lines.push('(no memories yet)');
    return lines.join('\n');
  }

  lines.push('id | type | title | updatedAt');
  for (const entry of entries.slice(0, ASSISTANT_MEMORY_LIST_MAX)) {
    lines.push(
      `${entry.id} | ${entry.type} | ${entry.title} | ${entry.updatedAt}`,
    );
  }
  if (entries.length > ASSISTANT_MEMORY_LIST_MAX) {
    lines.push(`... ${entries.length - ASSISTANT_MEMORY_LIST_MAX} more`);
  }
  return lines.join('\n');
}

export function formatMemorySearch(
  query: string,
  entries: AssistantMemoryEntry[],
): string {
  const lines = [`query=${query} matches=${entries.length}`];
  if (entries.length === 0) {
    lines.push('(no matches)');
    return lines.join('\n');
  }

  for (const entry of entries.slice(0, ASSISTANT_MEMORY_LIST_MAX)) {
    const snippet = entry.content.replace(/\s+/g, ' ').trim();
    lines.push(
      `- ${entry.id} | ${entry.type} | ${entry.title} | ${truncateMemoryText(
        snippet,
        160,
      )}`,
    );
  }
  if (entries.length > ASSISTANT_MEMORY_LIST_MAX) {
    lines.push(`... ${entries.length - ASSISTANT_MEMORY_LIST_MAX} more`);
  }
  return lines.join('\n');
}

export function formatMemoryEntry(entry: AssistantMemoryEntry): string {
  const lines = [
    `id=${entry.id}`,
    `type=${entry.type}`,
    `title=${entry.title}`,
    `status=${entry.status}`,
    `basis=${entry.basis}`,
    `source=${entry.source || '-'}`,
    `createdAt=${entry.createdAt}`,
    `updatedAt=${entry.updatedAt}`,
    `file=${entry.filePath}`,
    'content:',
    truncateMemoryText(
      entry.content,
      ASSISTANT_MEMORY_CONTENT_MAX_CHARS,
    ),
  ];
  if (entry.content.length > ASSISTANT_MEMORY_CONTENT_MAX_CHARS) {
    lines.push(`... [truncated: ${entry.content.length} chars total]`);
  }
  if (entry.why) {
    lines.push(`why: ${truncateMemoryText(entry.why, 1000)}`);
  }
  if (entry.howToApply) {
    lines.push(
      `howToApply: ${truncateMemoryText(entry.howToApply, 1000)}`,
    );
  }
  return lines.join('\n');
}

export function formatRememberResult(
  action: 'created' | 'updated',
  entry: AssistantMemoryEntry,
): string {
  return `OK ${action} id=${entry.id} type=${entry.type} title=${entry.title}`;
}

export function formatForgetResult(entry: AssistantMemoryEntry): string {
  return `OK forgot id=${entry.id} title=${entry.title}`;
}
