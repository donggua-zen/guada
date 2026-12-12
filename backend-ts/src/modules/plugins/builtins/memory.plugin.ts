import { Injectable, Logger } from "@nestjs/common";
import * as fs from "fs/promises";
import * as path from "path";
import { PluginBase } from "../base-plugin";
import { PluginContext } from "../types/plugin.types";
import { PluginApi } from "../api/plugin-api";
import {
  MEMORY_INDEX_FILE,
  MEMORY_INDEX_MAX_BYTES,
  MEMORY_INDEX_MAX_LINES,
  MEMORY_INDEX_SOFT_BYTES,
  MEMORY_INDEX_SOFT_LINES,
  countIndexLines,
  isIndexOverSoftCap,
  resolveMemoryDir,
  type MemoryScopeRef,
} from "../../../common/utils/memory-path.util";
import langZh from "./memory.lang.zh.json";
import langEn from "./memory.lang.en.json";

/**
 * 长期记忆插件（prompt-only：不提供专用工具）
 *
 * 记忆形态 = 一个 Markdown 索引 + 按需读取的明细文件，全部位于会话记忆目录：
 *   主会话  → <workspace>/.guada/memory/
 *   子智能体 → <workspace>/.guada/subagents/<sessionId>/memory/（完全隔离）
 *
 * MEMORY.md 是索引，只有它被注入上下文（前 MEMORY_INDEX_MAX_LINES 行）；明细文件由 AI
 * 用文件工具按需读取。索引与明细的写入也全部由 AI 用文件工具完成——格式、排序、瘦身
 * 靠本插件注入的维护指南约束（代码不校验格式），但**体积是确定性强制**的：
 * FilePlugin 的 evaluateMemoryIndexCap 会拒绝把索引写得超硬上限且更长的写入。
 *
 * 压缩前的记忆维护影子轮次见 chat/memory-sync.service.ts：它在记忆目录牢笼内
 * 复用文件工具（setToolScope("file") + setPathJail），不走独立记忆工具（当前禁用）。
 */
@Injectable()
export class MemoryPlugin extends PluginBase {
  private readonly logger = new Logger(MemoryPlugin.name);

  /** 旧版布局（迁移用）：<guadaBase>/memory/factual.md 与 <guadaBase>/memos/*.md */
  private static readonly LEGACY_FACTUAL = "factual.md";
  private static readonly LEGACY_MEMOS_DIR = "memos";

  manifest = {
    id: "memory",
    name: "%memory.name%",
    description: "%memory.description%",
    version: "2.0.0",
    category: "core" as const,
    icon: "images/plugins/memory.svg",
  };

  async onLoad(api: PluginApi) {
    api.registerNls("zh", langZh);
    api.registerNls("en", langEn);

    // ── 记忆能力包：只有提示词、没有工具。保留 toolkit id "memory" 使智能体层的
    //    启停（toolkits_deny/allow）与既有配置零迁移继续生效 ──
    const memoryKit = api.registerToolKit({
      id: "memory",
      name: "%memory.toolkitName%",
      description: "%memory.toolkitDescription%",
      loadMode: "eager",
      // 个人助理使用独立的 assistant_memory 能力包；全局 MemoryPlugin
      // 对 assistant 会话完全不加载（prompt 与工具都不进入），避免双份记忆。
      handler: (ctx: PluginContext) => ({
        loadMode:
          ctx?.session?.sessionType === "assistant" ? "none" : "eager",
      }),
    });

    // 长期记忆索引：随记忆能力包注入（智能体层禁用该包时一并隐藏）。
    // VOLATILE：内容随文件变化，排在提示词末尾，对前缀缓存影响最小
    memoryKit.registerPrompt({
      frequency: "VOLATILE",
      description: "长期记忆索引",
      content: async (context: PluginContext) => {
        try {
          return await this.buildMemoryPrompt(context);
        } catch (error: any) {
          this.logger.error("Memory prompt error: " + (error?.message || error));
          return "";
        }
      },
    });
  }

  // ── 路径 ──

  /** 会话身份投影（路径解析的输入） */
  private memoryScope(context?: PluginContext): MemoryScopeRef {
    const workspacePath = context?.session.workspacePath;
    if (!workspacePath) throw new Error("missing workspace directory");
    return {
      workspacePath,
      sessionId: context!.session.sessionId,
      sessionType: context?.session.sessionType,
    };
  }

  // ── 索引注入 ──

  private async buildMemoryPrompt(context?: PluginContext): Promise<string> {
    const memoryDir = resolveMemoryDir(this.memoryScope(context));
    await this.migrateLegacyLayout(memoryDir);

    const indexPath = path.join(memoryDir, MEMORY_INDEX_FILE);
    const raw = await this.readIfExists(indexPath);

    const normalized = raw === null ? null : raw.replace(/\r\n/g, "\n");
    const totalLines = raw === null ? 0 : countIndexLines(raw);
    const bytes = raw === null ? 0 : Buffer.byteLength(raw, "utf8");
    const visible =
      normalized === null
        ? []
        : normalized.split("\n").slice(0, MEMORY_INDEX_MAX_LINES);

    const parts: string[] = [];
    parts.push("# Memory");
    parts.push("");
    parts.push("<memory-index>");
    parts.push(
      raw === null || raw.trim() === ""
        ? "(no memory index yet)"
        : visible.join("\n"),
    );
    if (totalLines > MEMORY_INDEX_MAX_LINES) {
      parts.push(
        `... index has ${totalLines} lines; only the first ${MEMORY_INDEX_MAX_LINES} are injected. Consolidate older entries (merge or drop them) so the important ones stay visible.`,
      );
    } else if (raw !== null && isIndexOverSoftCap(totalLines, bytes)) {
      parts.push(
        `... index is at ${totalLines} lines / ${bytes} bytes (soft cap ${MEMORY_INDEX_SOFT_LINES} lines / ${MEMORY_INDEX_SOFT_BYTES} bytes). Still fully injected, but consolidate soon — hard cap ${MEMORY_INDEX_MAX_LINES} lines / ${MEMORY_INDEX_MAX_BYTES} bytes, past which writes that grow it are refused.`,
      );
    }
    parts.push("</memory-index>");
    parts.push("");
    parts.push(
      this.buildMaintenanceGuide(
        memoryDir,
        context?.session?.sessionType === "sub_agent",
      ),
    );
    return parts.join("\n");
  }

  /**
   * 记忆维护指南：常驻注入（原 `memory` 工具的说明搬家到这里）。
   *
   * 索引的**格式与排序**只在这里约束（代码不校验）；**体积**由 FilePlugin 的上限守卫
   * 确定性强制（超硬上限且变长的写入会被拒绝），因此这里必须与 memory-path.util.ts
   * 的常量保持同一口径。
   *
   * 目录归属按会话类型如实表述：普通/机器人会话共用工作区级目录（同一工作区的所有
   * 会话共享同一份记忆），子代理才走各自的隔离目录（见 memory-path.util.ts）。
   */
  private buildMaintenanceGuide(
    memoryDir: string,
    isSubAgent: boolean,
  ): string {
    return [
      "# Memory Maintenance",
      "",
      isSubAgent
        ? `Long-term memory lives in this sub-agent session's own memory directory: ${memoryDir}`
        : `Long-term memory lives in this workspace's memory directory: ${memoryDir} — it is shared by every session in this workspace`,
      `\`${MEMORY_INDEX_FILE}\` is the index and the only file injected into your context (first ${MEMORY_INDEX_MAX_LINES} lines). Detail files hold the full content and are read on demand.`,
      "",
      "## Index format",
      "One line per memory, grouped under four headings in this order:",
      "- `## user` — who the user is: identity, role, expertise, durable preferences about them",
      "- `## feedback` — reusable corrections and working methods (how to work, not task-local state)",
      "- `## project` — goals, decisions, constraints, blockers, next step needed to resume (absolute dates)",
      "- `## reference` — pointers to external resources: URLs, dashboards, tickets, log paths",
      "",
      "- Entry line: `[title](topic/file.md) — one-line summary`; order entries by importance inside each heading",
      "- A `feedback` or `project` detail file must carry a `Why:` line and a `How to apply:` line in its body",
      "- `feedback` is how to work (applies across tasks); `project` is what we are working on (\"reply in Chinese\" = feedback; \"resume the blocked serializer test\" = project)",
      "",
      "## Caps",
      `- Soft cap ${MEMORY_INDEX_SOFT_LINES} lines / ${MEMORY_INDEX_SOFT_BYTES} bytes — consolidate when you pass it`,
      `- Hard cap ${MEMORY_INDEX_MAX_LINES} lines / ${MEMORY_INDEX_MAX_BYTES} bytes — anything past it is never injected, and a write that would grow the index past the hard cap is REFUSED; shrinking writes always pass, so you can compact step by step`,
      "- Keep the index under the hard cap. One line = one hook + link; prose that leaked onto an index line belongs in the detail file",
      "",
      "## When to write",
      "- When the user asks you to remember something, or you learn a durable preference, environment fact or recurring correction",
      "- When a task finishes, run ONE curation checkpoint. It is a judgement, not a write: promote what is durable, retire the transient state of this task, and when nothing qualifies write nothing and say so — an empty checkpoint is a complete checkpoint",
      "- Before starting a new thread or a large context switch, sync once",
      "- Never append a per-turn log, and never touch a file just to mark it fresh — a timestamp is not a memory",
      "",
      "## What NOT to store",
      "- Anything the repo, git history or docs already record — point at them instead; a duplicate is a second source of truth that will drift",
      "- Current state that rots: versions, tip commits, test counts — store where to read them",
      "- More than one live `project` note for unfinished work: update it in place, never a dated series (`state-2026-01-15.md`)",
      "- Task progress, session results, TODO states",
      "- Secret values (keys, tokens, passwords) — record only where a secret lives",
      "",
      "- Put detail files in topic subdirectories you choose (e.g. `prefs/`, `feedback/`, `arch/`)",
      "- Prefer updating an existing entry over adding a near-duplicate one",
      "- Memory files go under the memory directory above (this is the prompt-specified location for `.guada` files)",
    ].join("\n");
  }

  // ── 旧版布局懒迁移（一次性、幂等、只复制不删除） ──

  /**
   * 旧布局（<guadaBase>/memory/factual.md + <guadaBase>/memos/*.md）→ 新布局
   * （<guadaBase>/memory/MEMORY.md + 明细文件）。仅在索引不存在时尝试一次；
   * 全程 best-effort：失败只记日志，不影响注入。
   */
  private async migrateLegacyLayout(memoryDir: string): Promise<void> {
    const indexPath = path.join(memoryDir, MEMORY_INDEX_FILE);
    try {
      await fs.access(indexPath);
      return; // 索引已在 → 迁移已完成或用户自建，不动
    } catch {
      /* 继续探测旧布局 */
    }

    const guadaBase = path.dirname(memoryDir);
    const legacyFactual = path.join(memoryDir, MemoryPlugin.LEGACY_FACTUAL);
    const legacyMemosDir = path.join(guadaBase, MemoryPlugin.LEGACY_MEMOS_DIR);

    const entries: string[] = [];

    // ① 旧 factual.md → 明细 notes/legacy_factual.md
    const factual = await this.readIfExists(legacyFactual);
    if (factual !== null && factual.trim() !== "") {
      const notesDir = path.join(memoryDir, "notes");
      await fs.mkdir(notesDir, { recursive: true });
      await this.copyIfAbsent(
        legacyFactual,
        path.join(notesDir, "legacy_factual.md"),
      );
      entries.push(
        "[Legacy factual memory (migrated)](notes/legacy_factual.md) — old factual.md, pending curation",
      );
    }

    // ② 旧 memos/*.md → 明细 memos/*.md（摘要留空，由 AI 后补）
    const memos = await this.listMarkdown(legacyMemosDir);
    if (memos.length > 0) {
      const memosDir = path.join(memoryDir, "memos");
      await fs.mkdir(memosDir, { recursive: true });
      for (const name of memos) {
        await this.copyIfAbsent(
          path.join(legacyMemosDir, name),
          path.join(memosDir, name),
        );
        entries.push(`[${name.replace(/\.md$/, "")}](memos/${name}) — `);
      }
    }

    if (entries.length === 0) return;

    const content = [
      "# Long-term memory index",
      "",
      "<!-- Generated by the legacy memory layout migration: format pending curation; delete this comment after reordering entries -->",
      "",
      ...entries,
      "",
    ].join("\n");

    // wx：并发会话同时迁移时只让一方写入，另一方忽略
    try {
      await fs.writeFile(indexPath, content, { encoding: "utf-8", flag: "wx" });
      this.logger.log(
        `Migrated legacy memory into ${indexPath} (${entries.length} entries)`,
      );
    } catch (error: any) {
      if (error.code !== "EEXIST") throw error;
    }
  }

  private async readIfExists(filePath: string): Promise<string | null> {
    try {
      return await fs.readFile(filePath, "utf-8");
    } catch (error: any) {
      if (error.code === "ENOENT") return null;
      this.logger.warn("Failed to read " + filePath + ": " + error.message);
      return null;
    }
  }

  private async listMarkdown(dir: string): Promise<string[]> {
    try {
      const files = await fs.readdir(dir);
      return files.filter((f) => f.endsWith(".md")).sort();
    } catch (error: any) {
      if (error.code === "ENOENT") return [];
      this.logger.warn("Failed to read " + dir + ": " + error.message);
      return [];
    }
  }

  /** 目标已存在则保留目标（不动用户/AI 已写的内容） */
  private async copyIfAbsent(source: string, target: string): Promise<void> {
    try {
      await fs.copyFile(source, target, fs.constants.COPYFILE_EXCL);
    } catch (error: any) {
      if (error.code !== "EEXIST") throw error;
    }
  }
}
