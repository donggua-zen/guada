import { Injectable, Logger } from '@nestjs/common';
import * as crypto from 'crypto';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as yaml from 'js-yaml';
import {
  atomicWriteFile,
  removeFileWithRetry,
} from '../../../common/persistence/file-store-kit';
import {
  MEMORY_INDEX_MAX_BYTES,
  MEMORY_INDEX_MAX_LINES,
  countIndexLines,
} from '../../../common/utils/memory-path.util';
import {
  ASSISTANT_MEMORY_CONTENT_MAX_CHARS,
  AssistantMemoryBasis,
  AssistantMemoryEntry,
  AssistantMemoryType,
  ASSISTANT_MEMORY_TYPES,
  memoryTypeOrder,
  truncateMemoryText,
} from './assistant-memory.format';

export interface AssistantMemoryRememberParams {
  id?: string;
  type?: AssistantMemoryType;
  title?: string;
  content?: string;
  why?: string;
  howToApply?: string;
  source?: string;
  basis?: AssistantMemoryBasis;
}

interface AssistantMemoryState {
  highWater: number;
}

interface ParsedEntry extends AssistantMemoryEntry {
  absolutePath: string;
}

export class AssistantMemoryError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AssistantMemoryError';
  }
}

const ENTRY_FILE_RE = /^m-\d{3,}(?:-[a-z0-9-]+)?\.md$/i;
const MEMORY_ID_RE = /^m-\d{3,}$/;
const FORGOTTEN_LINE_RE = /^- (m-\d{3,}) \| hash=([a-f0-9]+) \|/;
const TITLE_MAX_CHARS = 120;
const WHY_MAX_CHARS = 1000;
const SOURCE_MAX_CHARS = 500;

export function resolveAssistantMemoryDir(): string {
  const configured = process.env.ASSISTANT_MEMORY_DIR;
  if (configured) return path.resolve(configured);
  const userData = process.env.USERDATA_DIR;
  if (userData) {
    return path.join(userData, 'personal-assistant', 'memory');
  }
  return path.join(process.cwd(), 'data', 'personal-assistant', 'memory');
}

function normalizeContent(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function contentHash(value: string): string {
  return crypto
    .createHash('sha256')
    .update(normalizeContent(value), 'utf8')
    .digest('hex');
}

function isMemoryType(value: unknown): value is AssistantMemoryType {
  return (
    typeof value === 'string' &&
    (ASSISTANT_MEMORY_TYPES as string[]).includes(value)
  );
}

function isMemoryBasis(value: unknown): value is AssistantMemoryBasis {
  return value === 'user_statement' || value === 'user_confirmation';
}

function slugify(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug || 'entry';
}

function idNumber(id: string): number {
  const match = /^m-(\d+)$/.exec(id);
  return match ? Number(match[1]) : 0;
}

function formatId(value: number): string {
  return `m-${String(value).padStart(3, '0')}`;
}

function timestamp(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value) return value;
  return new Date().toISOString();
}

/**
 * 个人助理独立长期记忆。
 *
 * 与全局 MemoryPlugin 不同：
 * - 存储固定在 USERDATA_DIR/personal-assistant/memory，不跟工作区共享；
 * - 只由助理主会话读写，子代理不自动共享；
 * - 结构化 entry + 生成式索引 + 墓碑，支持 remember/forget/search；
 * - 索引进 system prompt，明细按需读取。
 */
@Injectable()
export class AssistantMemoryService {
  private readonly logger = new Logger(AssistantMemoryService.name);
  private readonly memoryDir: string;
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor() {
    this.memoryDir = resolveAssistantMemoryDir();
  }

  getDirectory(): string {
    return this.memoryDir;
  }

  async buildMemoryPrompt(context?: {
    session?: { sessionType?: string | null };
  }): Promise<string> {
    if (context?.session?.sessionType !== 'assistant') return '';

    const entries = await this.listEntries();
    const index = this.renderIndex(entries);
    const lines = index.replace(/\r\n/g, '\n').split('\n');
    const visible = lines.slice(0, MEMORY_INDEX_MAX_LINES).join('\n');
    const truncated =
      lines.length > MEMORY_INDEX_MAX_LINES
        ? `\n... 索引共 ${lines.length} 行，仅注入前 ${MEMORY_INDEX_MAX_LINES} 行；请整理或合并旧条目。`
        : '';

    return [
      '# Long-term memory',
      '',
      '<assistant-memory-index>',
      visible || '(no memories yet)',
      '</assistant-memory-index>',
      truncated,
      '',
      '## Memory use',
      '- You have independent long-term memory. When the user says "remember", "don\'t forget", "from now on", or shows a clear durable preference, correction, or project convention, call skill_learn("assistant-memory") first, then use memory_manage.',
      '- Record only what the user explicitly stated or confirmed; do not record task state, temporary progress, secrets, guesses, or one-off behavior.',
      '- Write memory as observation (the user\'s words) → trigger (what you did) → expectation (how to judge later); if you cannot find a trigger, record only the observation.',
      '- Search before writing; update an existing entry by id; when the user asks to forget, use forget and do not rephrase around it.',
      '- Memory belongs to the main assistant only; do not share it with sub-agents. Pass relevant fragments into a sub-task when needed.',
      '- If the user asks about something not in the current context, check long-term memory first; if it is not there, say you do not have that information and ask them to restate it.',
    ]
      .filter(Boolean)
      .join('\n');
  }

  async listEntries(): Promise<AssistantMemoryEntry[]> {
    const entries: AssistantMemoryEntry[] = [];
    for (const type of ASSISTANT_MEMORY_TYPES) {
      const dir = path.join(this.memoryDir, 'entries', type);
      let files: string[];
      try {
        files = (await fsp.readdir(dir)).filter((file) =>
          ENTRY_FILE_RE.test(file),
        );
      } catch {
        continue;
      }
      for (const file of files) {
        const absolutePath = path.join(dir, file);
        try {
          const entry = await this.parseEntryFile(absolutePath);
          if (entry) entries.push(entry);
        } catch (error) {
          this.logger.warn(
            `Skipping invalid assistant memory entry ${absolutePath}: ${
              (error as Error)?.message ?? error
            }`,
          );
        }
      }
    }

    return entries.sort((a, b) => {
      const typeOrder = memoryTypeOrder(a.type) - memoryTypeOrder(b.type);
      return typeOrder !== 0
        ? typeOrder
        : idNumber(a.id) - idNumber(b.id);
    });
  }

  async getEntry(id: string): Promise<AssistantMemoryEntry> {
    this.assertMemoryId(id);
    const entry = (await this.listEntries()).find((item) => item.id === id);
    if (!entry) {
      throw new AssistantMemoryError(
        'NOT_FOUND',
        `长期记忆 ${id} 不存在`,
      );
    }
    return entry;
  }

  async search(
    query: string,
    limit = 10,
  ): Promise<AssistantMemoryEntry[]> {
    const normalized = query.trim().toLowerCase();
    if (!normalized) {
      throw new AssistantMemoryError('INVALID_ARGS', '搜索关键词不能为空');
    }
    const entries = await this.listEntries();
    return entries
      .filter((entry) =>
        [entry.id, entry.title, entry.content, entry.why, entry.howToApply]
          .filter(Boolean)
          .some((value) => String(value).toLowerCase().includes(normalized)),
      )
      .slice(0, Math.max(1, Math.min(limit, 50)));
  }

  async remember(
    params: AssistantMemoryRememberParams,
  ): Promise<{ action: 'created' | 'updated'; entry: AssistantMemoryEntry }> {
    return this.withWriteLock(async () => {
      await this.ensureDirs();
      const existing = params.id
        ? (await this.listEntries()).find((entry) => entry.id === params.id)
        : undefined;

      if (params.id && !existing) {
        throw new AssistantMemoryError(
          'NOT_FOUND',
          `长期记忆 ${params.id} 不存在`,
        );
      }
      if (
        existing &&
        params.type === undefined &&
        params.title === undefined &&
        params.content === undefined &&
        params.why === undefined &&
        params.howToApply === undefined &&
        params.source === undefined &&
        params.basis === undefined
      ) {
        throw new AssistantMemoryError(
          'INVALID_ARGS',
          '更新记忆时至少提供一个要修改的字段',
        );
      }

      const type = params.type ?? existing?.type;
      if (!type || !isMemoryType(type)) {
        throw new AssistantMemoryError(
          'INVALID_ARGS',
          'type 必须是 user、feedback、project 或 reference',
        );
      }

      const content = (params.content ?? existing?.content ?? '').trim();
      if (!content) {
        throw new AssistantMemoryError('INVALID_ARGS', 'content 不能为空');
      }
      if (content.length > ASSISTANT_MEMORY_CONTENT_MAX_CHARS) {
        throw new AssistantMemoryError(
          'INVALID_ARGS',
          `content 不能超过 ${ASSISTANT_MEMORY_CONTENT_MAX_CHARS} 字符`,
        );
      }

      const title = (
        params.title ??
        existing?.title ??
        truncateMemoryText(content.split('\n')[0], 60)
      ).trim();
      if (!title) {
        throw new AssistantMemoryError('INVALID_ARGS', 'title 不能为空');
      }
      if (title.length > TITLE_MAX_CHARS) {
        throw new AssistantMemoryError(
          'INVALID_ARGS',
          `title 不能超过 ${TITLE_MAX_CHARS} 字符`,
        );
      }

      const why = (params.why ?? existing?.why ?? '').trim() || undefined;
      const howToApply =
        (params.howToApply ?? existing?.howToApply ?? '').trim() || undefined;
      if (type === 'feedback' || type === 'project') {
        if (!why || !howToApply) {
          throw new AssistantMemoryError(
            'INVALID_ARGS',
            `${type} 类型必须同时提供 why 和 howToApply`,
          );
        }
        if (why.length > WHY_MAX_CHARS || howToApply.length > WHY_MAX_CHARS) {
          throw new AssistantMemoryError(
            'INVALID_ARGS',
            `why/howToApply 不能超过 ${WHY_MAX_CHARS} 字符`,
          );
        }
      }

      const source = (params.source ?? existing?.source ?? '').trim();
      if (source.length > SOURCE_MAX_CHARS) {
        throw new AssistantMemoryError(
          'INVALID_ARGS',
          `source 不能超过 ${SOURCE_MAX_CHARS} 字符`,
        );
      }

      const basis = params.basis ?? existing?.basis ?? 'user_statement';
      if (!isMemoryBasis(basis)) {
        throw new AssistantMemoryError(
          'INVALID_ARGS',
          'basis 必须是 user_statement 或 user_confirmation',
        );
      }

      const hash = contentHash(content);
      if (await this.isForgotten(hash)) {
        throw new AssistantMemoryError(
          'TOMBSTONED',
          '这条内容已被用户删除，不能重新写入',
        );
      }

      const entries = await this.listEntries();
      const duplicate = entries.find(
        (entry) =>
          entry.id !== existing?.id &&
          contentHash(entry.content) === hash,
      );
      if (duplicate) {
        throw new AssistantMemoryError(
          'DUPLICATE',
          `相同内容已存在：${duplicate.id}（${duplicate.title}）`,
        );
      }

      const now = new Date().toISOString();
      const state = await this.readState(entries);
      const id = existing?.id ?? formatId(state.highWater + 1);
      this.assertMemoryId(id);

      const filePath =
        existing && existing.type === type
          ? existing.filePath
          : path.posix.join(
              'entries',
              type,
              `${id}-${slugify(title)}.md`,
            );
      const absolutePath = path.join(
        this.memoryDir,
        ...filePath.split('/'),
      );

      const entry: ParsedEntry = {
        id,
        type,
        title,
        status: 'active',
        basis,
        ...(source ? { source } : {}),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        content,
        ...(why ? { why } : {}),
        ...(howToApply ? { howToApply } : {}),
        filePath,
        absolutePath,
      };

      const nextEntries = existing
        ? entries.map((item) => (item.id === id ? entry : item))
        : [...entries, entry];
      const index = this.renderIndex(nextEntries);
      this.assertIndexFits(index);

      await fsp.mkdir(path.dirname(absolutePath), { recursive: true });
      await atomicWriteFile(absolutePath, this.serializeEntry(entry));

      if (existing && existing.filePath !== filePath) {
        await removeFileWithRetry(
          path.join(this.memoryDir, ...existing.filePath.split('/')),
        );
      }

      await this.writeIndex(index);
      if (!existing) {
        await this.writeState({
          highWater: Math.max(state.highWater, idNumber(id)),
        });
      }

      return {
        action: existing ? 'updated' : 'created',
        entry,
      };
    });
  }

  async forget(
    id: string,
    reason?: string,
  ): Promise<AssistantMemoryEntry> {
    return this.withWriteLock(async () => {
      this.assertMemoryId(id);
      const entries = await this.listEntries();
      const entry = entries.find((item) => item.id === id);
      if (!entry) {
        throw new AssistantMemoryError(
          'NOT_FOUND',
          `长期记忆 ${id} 不存在`,
        );
      }

      await this.appendForgotten(entry, reason);
      await removeFileWithRetry(
        path.join(this.memoryDir, ...entry.filePath.split('/')),
      );
      const nextEntries = entries.filter((item) => item.id !== id);
      await this.writeIndex(this.renderIndex(nextEntries));
      return entry;
    });
  }

  // ── 内部：文件/索引 ──

  private async ensureDirs(): Promise<void> {
    for (const type of ASSISTANT_MEMORY_TYPES) {
      await fsp.mkdir(path.join(this.memoryDir, 'entries', type), {
        recursive: true,
      });
    }
  }

  private renderIndex(entries: AssistantMemoryEntry[]): string {
    const lines = ['# Assistant Memory'];
    if (entries.length === 0) {
      lines.push('', '(no memories yet)');
      return `${lines.join('\n')}\n`;
    }

    for (const type of ASSISTANT_MEMORY_TYPES) {
      const group = entries
        .filter((entry) => entry.type === type)
        .sort((a, b) => idNumber(a.id) - idNumber(b.id));
      if (group.length === 0) continue;
      lines.push('', `## ${type}`);
      for (const entry of group) {
        const summary = truncateMemoryText(
          entry.content.replace(/\s+/g, ' ').trim(),
          120,
        );
        lines.push(
          `- [${entry.id}] ${entry.title} — ${summary} ([detail](${entry.filePath}))`,
        );
      }
    }
    return `${lines.join('\n')}\n`;
  }

  private assertIndexFits(index: string): void {
    const lines = countIndexLines(index);
    const bytes = Buffer.byteLength(index, 'utf8');
    if (lines > MEMORY_INDEX_MAX_LINES || bytes > MEMORY_INDEX_MAX_BYTES) {
      throw new AssistantMemoryError(
        'CAPACITY',
        `记忆索引超过上限（${lines} 行 / ${bytes} 字节）；请先 forget 或合并旧条目`,
      );
    }
  }

  private async writeIndex(index: string): Promise<void> {
    this.assertIndexFits(index);
    await fsp.mkdir(this.memoryDir, { recursive: true });
    await atomicWriteFile(path.join(this.memoryDir, 'MEMORY.md'), index);
  }

  private async readState(
    entries: AssistantMemoryEntry[],
  ): Promise<AssistantMemoryState> {
    let highWater = 0;
    try {
      const raw = await fsp.readFile(
        path.join(this.memoryDir, 'state.json'),
        'utf8',
      );
      const parsed = JSON.parse(raw) as { highWater?: unknown };
      if (
        typeof parsed?.highWater === 'number' &&
        Number.isFinite(parsed.highWater) &&
        parsed.highWater >= 0
      ) {
        highWater = Math.floor(parsed.highWater);
      }
    } catch {
      // state 缺失/损坏时从条目和墓碑重建
    }

    for (const entry of entries) {
      highWater = Math.max(highWater, idNumber(entry.id));
    }
    for (const id of await this.listForgottenIds()) {
      highWater = Math.max(highWater, idNumber(id));
    }
    return { highWater };
  }

  private async writeState(state: AssistantMemoryState): Promise<void> {
    await fsp.mkdir(this.memoryDir, { recursive: true });
    await atomicWriteFile(
      path.join(this.memoryDir, 'state.json'),
      `${JSON.stringify(state, null, 2)}\n`,
    );
  }

  private async parseEntryFile(
    absolutePath: string,
  ): Promise<ParsedEntry | null> {
    const raw = await fsp.readFile(absolutePath, 'utf8');
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
    if (!match) return null;

    const front = yaml.load(match[1]);
    if (!front || typeof front !== 'object' || Array.isArray(front)) {
      return null;
    }
    const rawFront = front as Record<string, any>;
    const id = String(rawFront.id ?? '');
    if (!MEMORY_ID_RE.test(id)) return null;
    if (!isMemoryType(rawFront.type)) return null;
    if (!isMemoryBasis(rawFront.basis)) return null;
    if (rawFront.status !== 'active') return null;

    const content = String(match[2] ?? '').trim();
    if (!content) return null;
    const title = String(rawFront.title ?? '').trim();
    if (!title) return null;

    return {
      id,
      type: rawFront.type,
      title,
      status: 'active',
      basis: rawFront.basis,
      ...(rawFront.source ? { source: String(rawFront.source) } : {}),
      createdAt: timestamp(rawFront.createdAt),
      updatedAt: timestamp(rawFront.updatedAt),
      content,
      ...(rawFront.why ? { why: String(rawFront.why) } : {}),
      ...(rawFront.howToApply
        ? { howToApply: String(rawFront.howToApply) }
        : {}),
      filePath: path
        .relative(this.memoryDir, absolutePath)
        .replace(/\\/g, '/'),
      absolutePath,
    };
  }

  private serializeEntry(entry: AssistantMemoryEntry): string {
    const front: Record<string, any> = {
      id: entry.id,
      type: entry.type,
      title: entry.title,
      status: entry.status,
      basis: entry.basis,
    };
    if (entry.source) front.source = entry.source;
    front.createdAt = entry.createdAt;
    front.updatedAt = entry.updatedAt;
    if (entry.why) front.why = entry.why;
    if (entry.howToApply) front.howToApply = entry.howToApply;

    return `---\n${yaml.dump(front, {
      lineWidth: -1,
      noRefs: true,
      sortKeys: false,
    })}---\n${entry.content}\n`;
  }

  private async isForgotten(hash: string): Promise<boolean> {
    return (await this.listForgottenHashes()).has(hash);
  }

  private async listForgottenHashes(): Promise<Set<string>> {
    const hashes = new Set<string>();
    try {
      const raw = await fsp.readFile(
        path.join(this.memoryDir, 'forgotten.md'),
        'utf8',
      );
      for (const line of raw.split(/\r?\n/)) {
        const match = FORGOTTEN_LINE_RE.exec(line.trim());
        if (match) hashes.add(match[2]);
      }
    } catch {
      // no forgotten file
    }
    return hashes;
  }

  private async listForgottenIds(): Promise<string[]> {
    const ids: string[] = [];
    try {
      const raw = await fsp.readFile(
        path.join(this.memoryDir, 'forgotten.md'),
        'utf8',
      );
      for (const line of raw.split(/\r?\n/)) {
        const match = FORGOTTEN_LINE_RE.exec(line.trim());
        if (match) ids.push(match[1]);
      }
    } catch {
      // no forgotten file
    }
    return ids;
  }

  private async appendForgotten(
    entry: AssistantMemoryEntry,
    reason?: string,
  ): Promise<void> {
    const file = path.join(this.memoryDir, 'forgotten.md');
    let raw = '# Forgotten\n\n';
    try {
      raw = await fsp.readFile(file, 'utf8');
    } catch {
      // create new
    }
    const line = `- ${entry.id} | hash=${contentHash(entry.content)} | title=${entry.title} | deletedAt=${new Date().toISOString()}${
      reason ? ` | reason=${reason.replace(/\s+/g, ' ').slice(0, 200)}` : ''
    }`;
    await fsp.mkdir(this.memoryDir, { recursive: true });
    await atomicWriteFile(file, `${raw.replace(/\s+$/, '')}\n${line}\n`);
  }

  private assertMemoryId(id: string): void {
    if (!MEMORY_ID_RE.test(id)) {
      throw new AssistantMemoryError(
        'INVALID_ARGS',
        '非法记忆 id；应为 m-NNN',
      );
    }
  }

  private withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(fn, fn);
    this.writeChain = run.catch(() => undefined);
    return run;
  }
}
