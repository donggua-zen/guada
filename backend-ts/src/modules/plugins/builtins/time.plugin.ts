import { Injectable } from "@nestjs/common";
import { PluginBase } from "../base-plugin";
import { PluginContext } from "../types/plugin.types";
import { PluginApi } from "../api/plugin-api";
import { z } from "zod";
import langZh from "./time.lang.zh.json";
import langEn from "./time.lang.en.json";

@Injectable()
export class TimePlugin extends PluginBase {
  manifest = {
    id: "time",
    name: "%time.name%",
    description: "%time.description%",
    version: "1.0.0",
    category: "core" as const,
    icon: "images/plugins/time.svg",
  };

  async onLoad(api: PluginApi) {
    api.registerNls("zh", langZh);
    api.registerNls("en", langEn);
    const timeKit = api.registerToolKit({
      id: "time",
      name: "%time.toolkitName%",
      description: "%time.toolkitDescription%",
      activator: "Get current detailed time information, including date, day of week, time, timezone, etc.",
    });
    timeKit.registerTool({
      name: "get_current_time",
      description:
        "Get detailed current time information: date, weekday, time, timezone, etc. Use when the user asks about the current time, date, day of week, or timezone.",
      inputSchema: z.object({
        timezone: z
          .string()
          .optional()
          .describe(
            "Timezone name, e.g. 'Asia/Shanghai', 'UTC', 'America/New_York'. Defaults to the system local timezone",
          ),
        format: z
          .enum(["iso", "locale", "full"])
          .optional()
          .describe(
            "Time format: iso = ISO 8601, locale = localized, full = full details. Default full",
          ),
      }),
      execute: async (args) => {
        try {
          return this.getTimeString(args);
        } catch (error: any) {
          throw new Error(`Failed to get time information: ${error.message}`);
        }
      },
      display: {
        actionType: "time",
        text: { executing: "%get_current_time.executing%", completed: "%get_current_time.completed%" },
        aggregate: { executing: "%get_current_time.aggregate.executing%", completed: "%get_current_time.aggregate.completed%" },
        icon: "time",
      },
      readOnly: true,
    });

    // 当前时间信息随工具包注入：智能体层禁用 time 工具包时一并隐藏
    timeKit.registerPrompt({
      frequency: "STATIC",
      description: "当前时间信息（自动注入）",
      content: () => this.getCurrentTimeString(),
    });
  }

  private getTimeString(args: { timezone?: string; format?: string }): string {
    const timezone = args.timezone;
    const format = args.format || "full";
    const now = new Date();
    const localeOptions: Intl.DateTimeFormatOptions = {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    };

    let timezoneOffset = "";
    try {
      const tz = timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
        const parts = new Intl.DateTimeFormat("en-US", {
          timeZone: tz,
          timeZoneName: "longOffset",
        }).formatToParts(now);
        const off = parts.find((p) => p.type === "timeZoneName");
        timezoneOffset = off ? off.value : "";
      } catch {
        timezoneOffset = "Unable to determine timezone offset";
      }

      if (format === "iso") return now.toISOString();
      if (format === "locale") return now.toLocaleString("en-US", localeOptions);

      const weekdays = [
        "Sunday",
        "Monday",
        "Tuesday",
        "Wednesday",
        "Thursday",
        "Friday",
        "Saturday",
      ];
      return [
        "[Current time details]",
        `Date: ${now.toLocaleDateString("en-CA", { timeZone: timezone })}`,
        `Weekday: ${weekdays[now.getDay()]}`,
        `Time: ${now.toLocaleTimeString("en-GB", { timeZone: timezone, hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })}`,
        `Timezone: ${timezone || Intl.DateTimeFormat().resolvedOptions().timeZone}`,
        `UTC offset: ${timezoneOffset}`,
        `Timestamp: ${now.getTime()}`,
        `ISO 8601: ${now.toISOString()}`,
      ].join("\n");
  }

  private getCurrentTimeString(): string {
    const now = new Date();
    const currentTime = now.toLocaleDateString("en-CA", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    return [
      "# Current Date",
      currentTime,
      "",
      "When interacting with the user, use the accurate time provided above if you need to mention time-related information.",
      "You can also call the `get_current_time` tool for detailed information.",
    ].join("\n");
  }
}
