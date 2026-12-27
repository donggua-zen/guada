import type { Dirent } from "fs";
import { lstat, opendir } from "fs/promises";
import * as path from "path";
import { MAX_TREE_ENTRIES_PER_DIR } from "./workspace-tree.util";

const MAX_QUERY_LENGTH = 256;
const MAX_RESULTS = 30;
const MAX_ENTRIES = 20_000;
const MAX_DIRECTORIES = 1_024;
const QUICK_SEARCH_DIRECTORIES = 256;
const MAX_PARALLEL_DIRECTORIES = 4;
const MAX_DEPTH = 32;
const IGNORED_DIRS = new Set([
  ".git", ".hg", ".svn", "node_modules", "node_modules_production", ".pnpm-store",
  ".next", ".nuxt", ".output", ".cache", ".venv", "__pycache__", "coverage",
  "dist", "build", "target", "vendor",
]);

const SOURCE_DIRS = new Set(["src", "source", "sources", "app", "lib", "packages"]);
const DEFERRED_DIRS = new Set([
  "tmp", "temp", "cache", "log", "logs", "out", "output", "outputs", "artifacts", "release", "releases",
]);

enum Priority { Requested, Source, Normal, Deferred }

function directoryPriority(name: string, parent: Priority, requested: Set<string>): Priority {
  if (requested.has(name)) return Priority.Requested;
  if (parent === Priority.Deferred || name.startsWith(".") || DEFERRED_DIRS.has(name) || /[-_](tmp|temp)$/.test(name)) {
    return Priority.Deferred;
  }
  if (parent === Priority.Source || SOURCE_DIRS.has(name)) return Priority.Source;
  return Priority.Normal;
}

function normalizeQuery(value: unknown): string {
  if (typeof value !== "string" || value.length > MAX_QUERY_LENGTH) return "";
  let query = value.trim().replaceAll("\\", "/");
  while (query.startsWith("./")) query = query.slice(2);
  if (query.startsWith("/") || query[1] === ":" || query.includes("\0") || query.split("/").includes("..")) {
    return "";
  }
  return query.toLowerCase();
}

function matchRank(name: string, relativePath: string, query: string): number {
  // 回车会直接打开首项，完整路径必须排在同名文件和路径片段之前。
  const normalizedPath = relativePath.toLowerCase();
  if (normalizedPath === query) return 0;
  if (name === query) return 1;
  if (name.startsWith(query)) return 2;
  if (name.includes(query)) return 3;
  return normalizedPath.includes(query) ? 4 : -1;
}

async function readEntries(directory: string, limit: number, isCancelled?: () => boolean) {
  const entries: Dirent[] = [];
  try {
    // 包括工作区根目录，打开前复查，避免入队后被换成链接或 junction。
    if (!(await lstat(directory)).isDirectory()) return { entries, truncated: true };
    const dir = await opendir(directory, { bufferSize: 128 });
    for await (const entry of dir) {
      if (entries.length === limit || isCancelled?.()) return { entries, truncated: true };
      entries.push(entry);
    }
    return { entries, truncated: false };
  } catch {
    // 扫描时目录可能消失或不可访问，保留其它目录的结果。
    return { entries, truncated: true };
  }
}

/** 按优先级分层扫描；只有实际枚举到的目录名参与文件系统寻址。 */
export async function searchWorkspaceFilesBounded(
  workspaceDir: string,
  rawQuery: unknown,
  isCancelled?: () => boolean,
  maxDirectories = MAX_DIRECTORIES,
): Promise<{ paths: string[]; truncated: boolean }> {
  const query = normalizeQuery(rawQuery);
  if (!query) return { paths: [], truncated: false };

  // 路径片段只用于排序。普通查询优先扫源码，避免临时目录在浅层用完预算。
  const requested = new Set(query.split("/").slice(0, -1));
  const queues: { prefix: string; depth: number }[][] = [[], [], [], []];
  queues[Priority.Normal].push({ prefix: "", depth: 0 });
  const hits: { path: string; rank: number }[] = [];
  const directoryLimit = Math.min(Math.floor(maxDirectories), MAX_DIRECTORIES);
  let visited = 0;
  let remainingEntries = MAX_ENTRIES;
  let truncated = false;

  while (visited < directoryLimit && remainingEntries > 0 && !isCancelled?.()) {
    const priority = queues.findIndex(queue => queue.length > 0);
    if (priority < 0) break;
    // 已有精确命中或一整页结果时，优先队列扫完即可缩短普通目录的扫描，未命中仍用完整预算。
    if (visited >= QUICK_SEARCH_DIRECTORIES && priority >= Priority.Normal &&
        (hits.length === MAX_RESULTS || (hits.length && hits[0].rank <= 1))) break;
    const batch = queues[priority].splice(0, Math.min(directoryLimit - visited, remainingEntries, MAX_PARALLEL_DIRECTORIES));
    visited += batch.length;
    // 并发读取、按入队顺序归并：不让磁盘响应先后决定哪些目录被截断。
    const limit = Math.min(MAX_TREE_ENTRIES_PER_DIR, Math.floor(remainingEntries / batch.length));
    const results = await Promise.all(batch.map(({ prefix }) =>
      readEntries(path.join(workspaceDir, prefix), limit, isCancelled),
    ));
    for (const [i, { entries, truncated: partial }] of results.entries()) {
      const { prefix, depth } = batch[i];
      remainingEntries -= entries.length;
      if (partial) truncated = true;
      for (const entry of entries) {
        // POSIX 上的反斜杠或盘符样式的名字不能被客户端误解为 Windows 路径。
        if (entry.isSymbolicLink() || entry.name.includes("\\") || entry.name[1] === ":") continue;
        const name = entry.name.toLowerCase();
        const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (IGNORED_DIRS.has(name)) continue;
          const queue = queues[directoryPriority(name, priority, requested)];
          if (depth >= MAX_DEPTH || queue.length >= directoryLimit - visited) truncated = true;
          else queue.push({ prefix: relativePath, depth: depth + 1 });
          continue;
        }
        if (!entry.isFile()) continue;

        const rank = matchRank(name, relativePath, query);
        if (rank < 0) continue;
        // 只保留最佳 30 条；达到上限后仍让后遇到的精确命中替换弱匹配。
        const index = hits.findIndex(hit => rank < hit.rank || (rank === hit.rank && relativePath < hit.path));
        hits.splice(index < 0 ? hits.length : index, 0, { path: relativePath, rank });
        if (hits.length > MAX_RESULTS) {
          hits.pop();
          truncated = true;
        }
      }
    }
  }
  return { paths: hits.map(hit => hit.path), truncated: truncated || queues.some(queue => queue.length > 0) };
}
