import * as fs from "fs/promises";
import * as path from "path";
import { Logger } from "@nestjs/common";
import { AgentFileStore, VIRTUAL_AVATAR_DIR } from "./agent-file.store";
import {
  DEFAULT_AGENT_ID,
  isAvatarFileName,
  parseAgentMarkdown,
} from "./agent-file.mapper";
import { resolveBundledAgentsDir } from "./agent-paths.util";

/** 不应迁移到默认助手 override 的内部/提示词字段 */
const EXCLUDED_SETTINGS_KEYS = new Set([
  "systemPrompt",
  "hidden",
  "__pluginAgent",
  "__personalAssistant",
  "assistantPromptVersion",
  "assistantCapabilityVersion",
]);

function sanitizeSettings(
  settings: Record<string, any> | undefined,
): Record<string, any> {
  const out: Record<string, any> = {};
  if (!settings || typeof settings !== "object") return out;
  for (const [key, value] of Object.entries(settings)) {
    if (EXCLUDED_SETTINGS_KEYS.has(key)) continue;
    out[key] = value;
  }
  return out;
}

async function matchesBundledAvatar(filePath: string): Promise<boolean> {
  try {
    const bundledDir = path.join(resolveBundledAgentsDir(), DEFAULT_AGENT_ID);
    const files = await fs.readdir(bundledDir);
    const bundledAvatar = files.filter(isAvatarFileName).sort()[0];
    if (!bundledAvatar) return false;
    const [current, bundled] = await Promise.all([
      fs.readFile(filePath),
      fs.readFile(path.join(bundledDir, bundledAvatar)),
    ]);
    return current.equals(bundled);
  } catch {
    return false;
  }
}

/**
 * 旧磁盘默认助手 → 系统插件虚拟默认助手的一次性迁移。
 *
 * - 保留除 systemPrompt / 内部标记 / hidden 外的全部用户配置到 override；
 * - 旧自定义头像复制到虚拟头像目录；与模板默认头像相同则沿用插件默认头像；
 * - 旧目录整体归档到 `.legacy/assistant-agent-<timestamp>/`，保留旧提示词备份；
 * - 幂等：旧目录不存在时直接跳过。
 */
export async function migrateLegacyDefaultAssistant(
  store: AgentFileStore,
  logger: Logger,
): Promise<boolean> {
  const usersDir = store.getDirectory();
  const legacyDir = path.join(usersDir, DEFAULT_AGENT_ID);
  const mdPath = path.join(legacyDir, "AGENT.md");

  let content: string;
  try {
    content = await fs.readFile(mdPath, "utf8");
  } catch {
    return false;
  }

  const def = parseAgentMarkdown(content, DEFAULT_AGENT_ID);
  const existing = store.getOverride(DEFAULT_AGENT_ID);
  const existingSettings = sanitizeSettings(existing?.settings);
  const legacySettings = sanitizeSettings(def.settings);

  let avatarUrl: string | undefined;
  if (existing?.avatarUrl === undefined) {
    try {
      const files = await fs.readdir(legacyDir);
      const avatarFile = files.find(isAvatarFileName);
      if (avatarFile) {
        const sourcePath = path.join(legacyDir, avatarFile);
        if (!(await matchesBundledAvatar(sourcePath))) {
          const ext = avatarFile
            .substring("avatar.".length)
            .replace(/[^a-z0-9]/gi, "")
            .toLowerCase();
          const targetDir = path.join(
            usersDir,
            VIRTUAL_AVATAR_DIR,
            DEFAULT_AGENT_ID,
          );
          await fs.mkdir(targetDir, { recursive: true });
          const fileName = `avatar.${ext || "png"}`;
          await fs.copyFile(sourcePath, path.join(targetDir, fileName));
          avatarUrl = `agents/${VIRTUAL_AVATAR_DIR}/${DEFAULT_AGENT_ID}/${fileName}`;
        }
      }
    } catch (err: any) {
      logger.warn(
        `迁移默认助手头像失败（将使用插件默认头像）：${err?.message ?? err}`,
      );
    }
  }

  // 已有 override 优先：迁移只补缺失字段，不覆盖用户/新版本字段。
  await store.updateOverride(DEFAULT_AGENT_ID, {
    ...(existing?.name === undefined ? { name: def.name } : {}),
    ...(existing?.description === undefined && def.description !== undefined
      ? { description: def.description }
      : {}),
    ...(existing?.modelId === undefined
      ? { modelId: def.model ?? null }
      : {}),
    ...(avatarUrl ? { avatarUrl } : {}),
    settings: { ...legacySettings, ...existingSettings },
  });

  const legacyRoot = path.join(usersDir, ".legacy");
  await fs.mkdir(legacyRoot, { recursive: true });
  const archivedTo = path.join(
    legacyRoot,
    `${DEFAULT_AGENT_ID}-${Date.now()}`,
  );
  await fs.rename(legacyDir, archivedTo);
  await store.reload();
  logger.log(
    `已迁移旧默认助手配置并归档旧文件：${archivedTo}（提示词改用系统插件固定版本）`,
  );
  return true;
}
