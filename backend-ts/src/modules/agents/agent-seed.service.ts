import * as fs from "fs/promises";
import * as fsSync from "fs";
import * as path from "path";
import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import {
  AgentFileStore,
  resolveBundledAgentsDir,
} from "./agent-file.store";
import {
  DEFAULT_AGENT_ID,
  isAvatarFileName,
  isValidAgentId,
} from "./agent-file.mapper";
import { migrateLegacyDefaultAssistant } from "./default-assistant.migration";
import { PluginAgentRegistry } from "../plugins/registry/plugin-agent.registry";

/**
 * 默认助手补种
 *
 * `bundled-agents/<id>/` 是随包发布的只读默认助手模板（同 bundled-providers 的定位）。
 * 启动时对「用户根缺失且无墓碑」的默认 id 执行复制补种：
 * - 已存在绝不覆盖 → 用户改过的助手不会被冲掉
 * - 已存在但缺头像 → 只补入模板里的 `avatar.*`（已有头像/用户自定义头像不动）
 * - 有墓碑（UI 主动删除）不复活 → 有意删除被尊重
 * - 文件管理器误删（无墓碑）→ 自动恢复默认版本
 */
@Injectable()
export class AgentSeedService implements OnModuleInit {
  private readonly logger = new Logger(AgentSeedService.name);

  constructor(private readonly store: AgentFileStore) {}

  async onModuleInit(): Promise<void> {
    await this.store.initialize();
    try {
      await migrateLegacyDefaultAssistant(this.store, this.logger);
    } catch (err) {
      this.logger.error(`迁移旧默认助手失败: ${String(err)}`);
    }
    await this.seedBundledDefaults();
  }

  private async seedBundledDefaults(): Promise<void> {
    const bundledDir = resolveBundledAgentsDir();
    let entries: fsSync.Dirent[];
    try {
      entries = await fs.readdir(bundledDir, { withFileTypes: true });
    } catch {
      return; // 无 bundled 模板（开发/精简包），无需补种
    }

    const tombstones = await this.store.readTombstones();
    const existing = new Set(
      (await this.store.listAgents()).map((c) => c.id.toLowerCase()),
    );

    let seeded = 0;
    let avatarsBackfilled = 0;
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const id = entry.name;
      if (!isValidAgentId(id)) continue;
      // 默认助手已改由内置系统插件按 bundled 模板注册为固定 id 虚拟智能体，
      // 不再复制到用户目录（避免旧磁盘目录与虚拟视图重复/复活旧提示词）。
      if (id === DEFAULT_AGENT_ID || PluginAgentRegistry.hasAny(id)) {
        continue;
      }
      const bundledAgentDir = path.join(bundledDir, id);
      const userAgentDir = path.join(this.store.getDirectory(), id);
      if (existing.has(id.toLowerCase())) {
        if (!tombstones.has(id)) {
          try {
            if (await this.backfillMissingAvatar(bundledAgentDir, userAgentDir)) {
              avatarsBackfilled++;
            }
          } catch (err) {
            this.logger.warn(`补全默认助手头像失败 ${id}: ${String(err)}`);
          }
        }
        continue;
      }
      if (tombstones.has(id)) continue;
      try {
        await copyDir(bundledAgentDir, userAgentDir);
        seeded++;
      } catch (err) {
        this.logger.warn(`补种默认助手失败 ${id}: ${String(err)}`);
      }
    }

    if (seeded > 0 || avatarsBackfilled > 0) {
      await this.store.reload();
      if (seeded > 0) this.logger.log(`已补种 ${seeded} 个默认助手`);
      if (avatarsBackfilled > 0) {
        this.logger.log(`已补全 ${avatarsBackfilled} 个默认助手头像`);
      }
    }
  }

  /**
   * 已存在的默认助手若没有头像，从内置模板补入 `avatar.<ext>`。
   * 只补缺失：用户目录已有任意 `avatar.*`（含自定义上传）时直接跳过，绝不覆盖。
   */
  private async backfillMissingAvatar(
    bundledAgentDir: string,
    userAgentDir: string,
  ): Promise<boolean> {
    let bundledFiles: string[];
    let userFiles: string[];
    try {
      bundledFiles = await fs.readdir(bundledAgentDir);
      userFiles = await fs.readdir(userAgentDir);
    } catch {
      return false;
    }
    const bundledAvatar = bundledFiles
      .filter(isAvatarFileName)
      .sort((a, b) => a.localeCompare(b))[0];
    if (!bundledAvatar) return false;
    if (userFiles.some(isAvatarFileName)) return false;
    await fs.copyFile(
      path.join(bundledAgentDir, bundledAvatar),
      path.join(userAgentDir, bundledAvatar),
    );
    return true;
  }
}

/** 递归复制目录（Node 16.7+ 用 fs.cp，缺失时手工回退） */
async function copyDir(src: string, dest: string): Promise<void> {
  const anyFs = fs as unknown as { cp?: (...args: any[]) => Promise<void> };
  if (typeof anyFs.cp === "function") {
    await anyFs.cp(src, dest, { recursive: true });
    return;
  }
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) await copyDir(from, to);
    else await fs.copyFile(from, to);
  }
}
