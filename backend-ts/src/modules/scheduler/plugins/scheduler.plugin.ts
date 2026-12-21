import { z } from "zod";
import { Logger, Injectable } from "@nestjs/common";
import { PluginBase } from "../../plugins/base-plugin";
import { PluginContext } from "../../plugins/types/plugin.types";
import { SchedulerService } from "../scheduler.service";
import { PluginApi } from "../../plugins/api/plugin-api";
import type { UpdateTaskDto } from "../dto/update-task.dto";
import { ASSISTANT_SESSION_ID } from "../../personal-assistant/personal-assistant.constants";
import langZh from "./scheduler.lang.zh.json";
import langEn from "./scheduler.lang.en.json";

@Injectable()
export class SchedulerPlugin extends PluginBase {
  private readonly logger = new Logger(SchedulerPlugin.name);
  manifest = {
    id: "scheduler",
    name: "%scheduler.name%",
    description: "%scheduler.description%",
    version: "1.0.0",
    category: "core" as const,
    icon: "images/plugins/scheduler.svg",
  };

  constructor(private schedulerService: SchedulerService) {
    super();
  }

  async onLoad(api: PluginApi) {
    api.registerNls("zh", langZh);
    api.registerNls("en", langEn);
    const schedKit = api.registerToolKit({
      id: "scheduler",
      name: "%scheduler.toolkitName%",
      description: "%scheduler.toolkitDescription%",
      loadMode: "lazy",
      // 辅助对话是即用即弃的工作面：整包不注入定时任务工具（等价于从未注册）。
      // 否则关闭 tab 后，任务仍会在未来唤醒这个隐藏会话。
      // 这是插件既有的 per-session 运行时开关（同 ask-user / plan-mode 对 sub_agent 的处理）。
      handler: async (ctx) =>
        ctx.session.sessionType === "side_chat"
          ? { loadMode: "none" as const }
          : {},
      activator:
        "Scheduled task management tool for creating, viewing, updating, and deleting scheduled tasks. Use this tool when you need to automatically execute a task at a specified time.",
    });

    schedKit.registerTool({
      name: "scheduler_create_task",
      description:
        "Create a scheduled task that sends a prompt into this conversation at the specified time. The scheduler is an alarm clock: it delivers the prompt only and does not fetch or summarize execution results.",
      inputSchema: z.object({
        name: z
          .string()
          .describe('Task name; keep it short and clear, e.g. "Daily briefing"'),
        prompt: z.string().describe("The prompt content to send when the scheduled time arrives"),
        schedule_type: z
          .enum(["cron", "once"])
          .describe("Schedule type: cron = repeat per cron expression, once = one-shot"),
        cron_expression: z
          .string()
          .optional()
          .describe(
            "Cron expression, required when schedule_type is cron. Example: '0 9 * * *' = daily at 9 AM",
          ),
        execute_at: z
          .string()
          .optional()
          .describe(
            "Execution time, required when schedule_type is once. ISO 8601, e.g. '2026-01-01T00:00:00Z'",
          ),
        expires_at: z
          .string()
          .optional()
          .describe("Expiry ISO timestamp; the task auto-pauses past it (omit = never expires)"),
        max_retries: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Retries on failure, default 0"),
        retry_interval: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Retry interval in seconds, default 60"),
        proactive: z
          .boolean()
          .optional()
          .describe(
            "Assistant proactive mode: when targeting the personal assistant session, let it decide quietly whether to notify the user (default true for assistant session)",
          ),
      }),
      execute: async (args, ctx) => {
        const sessionId = ctx?.session.sessionId;
        if (!sessionId) throw new Error("Unable to get the session ID; cannot create a scheduled task");

        const scheduleType = args.schedule_type;
        if (!scheduleType || !["cron", "once"].includes(scheduleType)) {
          throw new Error("schedule_type must be cron or once");
        }
        if (scheduleType === "cron" && !args.cron_expression) {
          throw new Error("cron tasks require cron_expression");
        }
        if (scheduleType === "once" && !args.execute_at) {
          throw new Error("once tasks require execute_at");
        }

        // AI 只能使用 existing_session 模式（注入当前会话）
        const dto = {
          name: args.name,
          prompt: args.prompt,
          scheduleType,
          cronExpression: args.cron_expression || "",
          executeAt: args.execute_at || null,
          targetMode: "existing_session" as const,
          targetSessionId: sessionId,
          expiresAt: args.expires_at || null,
          maxRetries: args.max_retries ?? 0,
          retryInterval: args.retry_interval ?? 60,
          proactive:
            args.proactive ?? sessionId === ASSISTANT_SESSION_ID,
          enabled: true,
        };

        const task = await this.schedulerService.createTask(dto as any);
        return JSON.stringify({
          success: true,
          message: `Scheduled task "${task.name}" created`,
          task: {
            id: task.id,
            name: task.name,
            nextRunAt: task.nextRunAt,
          },
        });
      },
      display: {
        actionType: "scheduler_create",
        text: { executing: "%scheduler_create_task.executing%", completed: "%scheduler_create_task.completed%" },
        aggregate: { executing: "%scheduler_create_task.aggregate.executing%", completed: "%scheduler_create_task.aggregate.completed%" },
        argsKey: "name",
        icon: "time",
      },
    });

    schedKit.registerTool({
      name: "scheduler_update_task",
      description:
        "Modify an existing scheduled task. Pass only the fields to change; omitted fields keep their values. When changing the schedule, pass schedule_type together with the matching cron_expression/execute_at.",
      inputSchema: z.object({
        task_id: z.string().describe("ID of the task to modify; call scheduler_list_tasks first if unsure"),
        name: z.string().optional().describe("New task name"),
        prompt: z.string().optional().describe("New prompt content"),
        schedule_type: z
          .enum(["cron", "once"])
          .optional()
          .describe("New schedule type: cron = repeat, once = one-shot"),
        cron_expression: z
          .string()
          .optional()
          .describe("New cron expression (required when schedule_type=cron), e.g. '0 9 * * *'"),
        execute_at: z
          .string()
          .optional()
          .describe("New one-shot execution time (required when schedule_type=once), ISO 8601"),
        expires_at: z
          .string()
          .nullable()
          .optional()
          .describe("New expiry ISO timestamp; pass null to cancel expiry"),
        max_retries: z.number().int().min(0).optional().describe("Retries on failure"),
        retry_interval: z.number().int().min(1).optional().describe("Retry interval in seconds"),
        proactive: z
          .boolean()
          .optional()
          .describe("Enable/disable assistant proactive mode for this task"),
      }),
      execute: async (args) => {
        if (!args.task_id) throw new Error("task_id is required");

        const dto: UpdateTaskDto = {};
        if (args.name !== undefined) dto.name = args.name;
        if (args.prompt !== undefined) dto.prompt = args.prompt;
        if (args.schedule_type !== undefined) dto.scheduleType = args.schedule_type;
        if (args.cron_expression !== undefined) dto.cronExpression = args.cron_expression;
        if (args.execute_at !== undefined) dto.executeAt = args.execute_at;
        if (args.expires_at !== undefined) dto.expiresAt = args.expires_at;
        if (args.max_retries !== undefined) dto.maxRetries = args.max_retries;
        if (args.retry_interval !== undefined) dto.retryInterval = args.retry_interval;
        if (args.proactive !== undefined) dto.proactive = args.proactive;

        if (args.schedule_type === "cron") {
          if (!args.cron_expression) throw new Error("cron tasks require cron_expression");
          // 切到 cron 时清掉旧的一次性时间，避免残留
          dto.executeAt = null;
        } else if (args.schedule_type === "once") {
          if (!args.execute_at) throw new Error("once tasks require execute_at");
          dto.cronExpression = "";
        } else if (args.cron_expression !== undefined && args.execute_at !== undefined) {
          throw new Error("Provide only one of cron_expression and execute_at");
        }

        if (Object.keys(dto).length === 0) {
          throw new Error("Provide at least one field to change");
        }

        const task = await this.schedulerService.updateTask(args.task_id, dto);
        return JSON.stringify({
          success: true,
          message: `Scheduled task "${task.name}" updated`,
          task: {
            id: task.id,
            name: task.name,
            scheduleType: task.scheduleType,
            cronExpression: task.cronExpression,
            executeAt: task.executeAt,
            enabled: task.enabled,
            nextRunAt: task.nextRunAt,
          },
        });
      },
      display: {
        actionType: "scheduler_update",
        text: { executing: "%scheduler_update_task.executing%", completed: "%scheduler_update_task.completed%" },
        aggregate: { executing: "%scheduler_update_task.aggregate.executing%", completed: "%scheduler_update_task.aggregate.completed%" },
        argsKey: "task_id",
        icon: "time",
      },
    });

    schedKit.registerTool({
      name: "scheduler_list_tasks",
      description: "List all scheduled tasks",
      inputSchema: z.object({}),
      execute: async (_args, ctx) => {
        const tasks = await this.schedulerService.getTasks();
        return JSON.stringify({
          total: tasks.length,
          items: tasks.map((t) => ({
            id: t.id,
            name: t.name,
            prompt: t.prompt,
            scheduleType: t.scheduleType,
            cronExpression: t.cronExpression,
            executeAt: t.executeAt,
            enabled: t.enabled,
            executionCount: t.executionCount,
            expiresAt: t.expiresAt,
            lastRunAt: t.lastRunAt,
            nextRunAt: t.nextRunAt,
            createdAt: t.createdAt,
          })),
        });
      },
      display: {
        actionType: "scheduler_list",
        text: { executing: "%scheduler_list_tasks.executing%", completed: "%scheduler_list_tasks.completed%" },
        aggregate: { executing: "%scheduler_list_tasks.aggregate.executing%", completed: "%scheduler_list_tasks.aggregate.completed%" },
        icon: "time",
      },
      readOnly: true,
    });

    schedKit.registerTool({
      name: "scheduler_delete_task",
      description: "Delete a scheduled task",
      inputSchema: z.object({
        task_id: z.string().describe("ID of the task to delete"),
      }),
      execute: async (args, ctx) => {
        if (!args.task_id) throw new Error("task_id is required");
        await this.schedulerService.deleteTask(args.task_id);
        return JSON.stringify({ success: true, message: "Task deleted" });
      },
      display: {
        actionType: "scheduler_delete",
        text: { executing: "%scheduler_delete_task.executing%", completed: "%scheduler_delete_task.completed%" },
        aggregate: { executing: "%scheduler_delete_task.aggregate.executing%", completed: "%scheduler_delete_task.aggregate.completed%" },
        icon: "time",
      },
    });

    schedKit.registerTool({
      name: "scheduler_toggle_task",
      description: "Enable or disable a scheduled task",
      inputSchema: z.object({
        task_id: z.string().describe("ID of the task to enable or disable"),
      }),
      execute: async (args, ctx) => {
        if (!args.task_id) throw new Error("task_id is required");
        const task = await this.schedulerService.toggleTask(args.task_id);
        return JSON.stringify({
          success: true,
          message: `Task ${task.enabled ? "enabled" : "disabled"}`,
          task: {
            id: task.id,
            name: task.name,
            enabled: task.enabled,
          },
        });
      },
      display: {
        actionType: "scheduler_toggle",
        text: { executing: "%scheduler_toggle_task.executing%", completed: "%scheduler_toggle_task.completed%" },
        aggregate: { executing: "%scheduler_toggle_task.aggregate.executing%", completed: "%scheduler_toggle_task.aggregate.completed%" },
        icon: "time",
      },
    });

    schedKit.registerPrompt({
      frequency: "REGULAR",
      description: "定时任务工具使用说明",
      content: [
        "# Scheduled Task Tool Instructions",
        "",
        "These tools manage scheduled tasks for the CURRENT conversation.",
        "",
        "## Rules",
        "",
        "1. Tasks created here always belong to the current conversation — do not ask for a session id.",
        "2. cron expressions use 5 fields: minute hour day-of-month month day-of-week, interpreted in the server's local timezone. Do not convert to UTC.",
        "3. For one-shot tasks set schedule_type=\"once\" and provide execute_at as a future ISO 8601 timestamp.",
        '4. Name tasks with the schedule when helpful, e.g. "Daily 9am briefing".',
        "5. Use scheduler_update_task to change an existing task. Pass only the fields that change; call scheduler_list_tasks first if the id is unknown.",
        "6. Do not create a task whose prompt asks the future run to create or modify another scheduled task.",
        "7. After create/update/delete, reply with a brief confirmation; do not restate the whole task in a code block.",
        "",
        "## Common Cron Expressions",
        "",
        "| Requirement | Expression |",
        "|------|--------|",
        "| Every hour at minute 0 | `0 * * * *` |",
        "| Every 2 hours | `0 */2 * * *` |",
        "| Daily at 9 AM | `0 9 * * *` |",
        "| Every weekday at 9 AM | `0 9 * * 1-5` |",
        "| Every Monday at 9 AM | `0 9 * * 1` |",
        "| 1st of each month at midnight | `0 0 1 * *` |",
      ].join("\n"),
    });
  }
}
