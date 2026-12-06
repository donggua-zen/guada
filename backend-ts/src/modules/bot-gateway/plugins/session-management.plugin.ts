import { Inject, Logger, Injectable } from '@nestjs/common';
import { z } from "zod";
import { PluginBase } from "../../plugins/base-plugin";
import { PluginContext } from "../../plugins/types/plugin.types";
import { SESSION_STORE_TOKEN } from '../../chat/session-store.facade';
import type { SessionStoreFacade } from '../../chat/session-store.facade';
import { appendResetMarker } from "../utils/external-id";
import { PluginApi } from "../../plugins/api/plugin-api";
import langZh from "./session-management.lang.zh.json";
import langEn from "./session-management.lang.en.json";

@Injectable()
export class SessionManagementPlugin extends PluginBase {
  private readonly logger = new Logger(SessionManagementPlugin.name);

  manifest = {
    id: "session_management",
    name: "%sessionManagement.name%",
    description: "%sessionManagement.description%",
    version: "1.0.0",
    category: "core" as const,
    icon: "images/plugins/session_management.svg",
  };

  constructor(
    @Inject(SESSION_STORE_TOKEN) private sessionStore: SessionStoreFacade,
  ) {
    super();
  }

  async onLoad(api: PluginApi) {
    api.registerNls("zh", langZh);
    api.registerNls("en", langEn);
    const sessionKit = api.registerToolKit({
      id: "session",
      name: "%sessionManagement.toolkitName%",
      description: "%sessionManagement.toolkitDescription%",
      loadMode: "none",
      handler: (ctx: PluginContext) => ({
        loadMode:
          ctx?.session?.sessionType === "bot"
            ? ("eager" as const)
            : ("none" as const),
      }),
    });

    sessionKit.registerTool({
      name: "clear_session",
      description:
        "Clear all message history in the current session and start a fresh conversation. This archives the current session; subsequent messages will create a new session.",
      inputSchema: z.object({ confirm: z.boolean() }),
      execute: async (args, ctx) => {
        const sessionId = ctx?.session.sessionId;
        const sessionType = ctx?.session?.sessionType;
        if (!sessionId) throw new Error("Unable to get the session ID");
        if (sessionType !== "bot")
          throw new Error("This tool is only available in bot sessions");
        if (!args.confirm)
          throw new Error("Set confirm: true to confirm the clear operation");

        const session = await this.sessionStore.get(sessionId);
        if (!session) throw new Error(`Session not found: ${sessionId}`);
        if (session.sessionType !== "bot")
          throw new Error("This tool is only available in bot sessions");

        const oldExternalId = session.externalId;
        const newExternalId = appendResetMarker(oldExternalId);
        this.logger.log(
          `清空会话 ${sessionId}: ${oldExternalId} -> ${newExternalId}`,
        );

        await this.sessionStore.update(sessionId, {
          externalId: newExternalId,
          title: `${session.title || "会话"} (已清空)`,
        });

        return JSON.stringify({
          success: true,
          message: "Session cleared; the next message will create a new session",
          archivedExternalId: newExternalId,
        });
      },
      display: {
        actionType: "clear_session",
        text: { executing: "%clear_session.executing%", completed: "%clear_session.completed%" },
        icon: "chat",
      },
    });

    sessionKit.registerPrompt({
      frequency: "REGULAR",
      description: "会话管理工具使用说明",
      content: (context: PluginContext) => {
        if (context.session.sessionType !== "bot") return "";
        return [
          "# Session Management Tools",
          "",
          "## clear_session",
          "**Purpose**: Clear all message history in the current session and start a fresh conversation",
          "",
          "**When to use**:",
          '- User explicitly asks to "clear chat", "start over", "delete all messages"',
          "- The topic has completely shifted and the old context is no longer relevant",
          "",
          "**Important Notes**:",
          "- This operation cannot be undone",
          "- Must set confirm: true before calling",
        ].join("\n");
      },
    });
  }
}
