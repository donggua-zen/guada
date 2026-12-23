import * as fs from "fs/promises";
import * as path from "path";
import { Injectable } from "@nestjs/common";
import { PluginBase } from "../plugins/base-plugin";
import { PluginApi } from "../plugins/api/plugin-api";
import {
  DEFAULT_AGENT_ID,
  parseAgentMarkdown,
} from "./agent-file.mapper";
import { resolveBundledAgentsDir } from "./agent-paths.util";

/** 内置默认助手插件 id（固定 agent id 由宿主基于内置 system 插件分类自动分配） */
export const DEFAULT_ASSISTANT_PLUGIN_ID = "default-assistant";

/**
 * 默认助手系统插件。
 *
 * 提示词与默认设置来自随包资源 `bundled-agents/assistant-agent/AGENT.md`，
 * 生成为固定 id `assistant-agent` 的虚拟智能体；用户可自由修改除提示词外的
 * 所有配置（名称/描述/模型/头像/能力等），并持久化在 agent-overrides。
 */
@Injectable()
export class DefaultAssistantPlugin extends PluginBase {
  manifest = {
    id: DEFAULT_ASSISTANT_PLUGIN_ID,
    name: "默认助手",
    description: "内置默认助手智能体，系统提示词随版本固定更新。",
    version: "1.0.0",
    category: "system" as const,
    icon: "images/avatars/assistant-default.jpg",
  };

  async onLoad(api: PluginApi): Promise<void> {
    const promptPath = path.join(
      resolveBundledAgentsDir(),
      DEFAULT_AGENT_ID,
      "AGENT.md",
    );
    let content: string;
    try {
      content = await fs.readFile(promptPath, "utf8");
    } catch (err: any) {
      throw new Error(
        `默认助手模板读取失败（${promptPath}）：${err?.message ?? err}`,
      );
    }
    const parsed = parseAgentMarkdown(content, DEFAULT_AGENT_ID);
    const settings = { ...(parsed.settings ?? {}) };
    const systemPrompt =
      typeof settings.systemPrompt === "string"
        ? settings.systemPrompt
        : "";
    delete settings.systemPrompt;

    api.registerAgent({
      id: DEFAULT_AGENT_ID,
      name: parsed.name,
      description: parsed.description,
      avatar: "images/avatars/assistant-default.jpg",
      modelId: parsed.model ?? null,
      systemPrompt,
      settings,
    });
  }
}
