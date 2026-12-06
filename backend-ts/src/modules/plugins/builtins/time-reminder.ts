/**
 * 时间读数（time-context）每轮提醒。
 *
 * 参考 deepseek-harness 的 dsh-time-context：在每个 LLM 迭代的请求准备阶段，
 * 按固定间隔向会话追加一条持久化的 <system_reminder> 时间读数——当前时间
 * （ISO 形，带数字偏移与 IANA 时区）+ 距上一条消息/读数的耗时。
 *
 * 设计要点：
 * - 落库为隐藏 user 消息（role='user' + kind='model' + source.kind='plugin'），
 *   跨迭代与重启保留；节流状态从历史 marker 回扫得出，不依赖插件内存。
 * - 间隔固定 30 分钟（用户指定）；`refreshIntervalMs` 仅用于测试注入。
 * - 时区取服务端进程时区（v1）；读数里明确标注，并提示模型在不确定用户时区时先询问。
 * - provider 是迭代驱动而非定时器：空闲会话不会周期写盘，下一次 LLM 请求时
 *   若已超间隔即注入；压缩遮蔽 marker 后会补一条（保守，最多多一条读数）。
 */
import type { Message } from "../../../common/types/conversation.types";
import { wrapSystemReminder } from "../../../common/utils/system-reminder.util";
import type { ISessionContext } from "../../chat/session-context";
import type { TurnReminderProvider } from "../turn-reminders/turn-reminder.types";

/** 两次持久读数的最小间隔：30 分钟 */
export const TIME_CONTEXT_REFRESH_MS = 30 * 60 * 1000;

/** 读数消息的落库标记（metadata 字段；回扫节流状态用） */
export const TIME_CONTEXT_MARKER = "timeContextReminder";

/** 读数来源插件 id（source.kind='plugin' 的 plugin 字段） */
const TIME_PLUGIN_ID = "time";

/** 服务端时区（与 get_current_time 默认口径一致，进程级解析） */
export function resolveTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/**
 * ISO 形时间戳：`YYYY-MM-DDTHH:mm:ss±HH:MM[IANA]`。
 *
 * 用 en-US Intl（h23 + longOffset）取数字字段，`GMT` 归一为 `+00:00`，
 * 时区名放方括号，避免与模型已有的 ISO 8601 知识冲突。
 */
export function formatTimestamp(now: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    timeZoneName: "longOffset",
  }).formatToParts(now);
  const byType: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== "literal") byType[part.type] = part.value;
  }
  const raw = byType.timeZoneName ?? "GMT+00:00";
  const normalized = raw === "GMT" ? "GMT+00:00" : raw;
  const offset = normalized.slice(3); // "GMT+08:00" → "+08:00"
  return `${byType.year}-${byType.month}-${byType.day}T${byType.hour}:${byType.minute}:${byType.second}${offset}[${timeZone}]`;
}

/** 紧凑整秒耗时：`1d 2h 3m 4s`；负值（墙钟倒退）钳为 0；秒恒显示 */
export function formatElapsed(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);
  return parts.join(" ");
}

/** 是否为一条时间读数消息（metadata marker 判定，与 source 形状解耦） */
export function isTimeReading(message: Message): boolean {
  const metadata = message.metadata as Record<string, unknown> | undefined;
  return metadata?.[TIME_CONTEXT_MARKER] === true;
}

/** 历史里最近一条时间读数；没有则 undefined */
export function findLatestTimeReading(
  history: readonly Message[],
): Message | undefined {
  for (let i = history.length - 1; i >= 0; i--) {
    if (isTimeReading(history[i])) return history[i];
  }
  return undefined;
}

/**
 * 读数采样时刻：metadata.sampledAt 是权威值
 * （落库时 Message.createdAt 会被覆盖为 append 时刻），缺失时回退 createdAt。
 */
export function readingAt(message: Message): number | undefined {
  const metadata = message.metadata as Record<string, unknown> | undefined;
  const at = metadata?.sampledAt;
  if (typeof at === "number" && Number.isFinite(at)) return at;
  return message.createdAt;
}

/** 最近一条非读数消息的落库时间（读数自身不参与基线） */
export function latestMessageAt(history: readonly Message[]): number | undefined {
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i];
    if (isTimeReading(message)) continue;
    if (typeof message.createdAt === "number") return message.createdAt;
  }
  return undefined;
}

/** 读数正文（模型面统一英文） */
export function buildTimeContextText(input: {
  step: number;
  now: number;
  timeZone: string;
  previous?: number;
  previousLabel: "time reading" | "message";
}): string {
  const elapsed =
    input.previous === undefined
      ? "unavailable"
      : formatElapsed(input.now - input.previous);
  return [
    `Time sampled while preparing step ${input.step}: ${formatTimestamp(input.now, input.timeZone)}`,
    `Time zone: ${input.timeZone}. If the user's local time zone is unknown, ask before interpreting otherwise-unqualified dates and times.`,
    `Elapsed since the preceding ${input.previousLabel}: ${elapsed}`,
  ].join("\n");
}

/** 构造持久化读数消息（隐藏 user 消息；落库后跨迭代/重启可见） */
export function createTimeReadingMessage(
  sessionContext: ISessionContext,
  text: string,
  sampledAt: number,
  step: number,
): Message {
  return {
    id: sessionContext.generateMessageId(),
    role: "user",
    kind: "model",
    source: { kind: "plugin", plugin: TIME_PLUGIN_ID },
    metadata: {
      plugin: TIME_PLUGIN_ID,
      hidden: true,
      [TIME_CONTEXT_MARKER]: true,
      sampledAt,
      step,
    },
    content: [{ type: "text", text: wrapSystemReminder(text) }],
  };
}

export interface TimeReminderOptions {
  /** 节流间隔（测试注入用；缺省 30 分钟） */
  refreshIntervalMs?: number;
  /** 服务端时区（缺省解析进程时区；测试注入用） */
  timeZone?: string;
}

/**
 * time-context 每轮提醒 provider。
 *
 * 时序对齐 plan-mode(100) / goal(105) / todo(110)：本 provider 排在其后（120），
 * 持久读数与它们的提醒互不覆盖。
 */
export function createTimeContextReminderProvider(
  options: TimeReminderOptions = {},
): TurnReminderProvider {
  const refreshIntervalMs = options.refreshIntervalMs ?? TIME_CONTEXT_REFRESH_MS;
  const timeZone = options.timeZone ?? resolveTimeZone();
  return {
    id: "time-context",
    order: 120,
    build: ({ sessionContext, iterationCount, history }) => {
      const now = Date.now();
      const latest = findLatestTimeReading(history);
      const lastAt = latest ? readingAt(latest) : undefined;
      // 节流：距上次读数不足间隔则跳过。墙钟倒退（now < lastAt）时不节流，按到期处理。
      if (
        lastAt !== undefined &&
        now >= lastAt &&
        now - lastAt < refreshIntervalMs
      ) {
        return {};
      }
      // 基线：首步距最近一条非读数消息；后续迭代距最近一条读数（无读数则回退消息）
      let previous: number | undefined;
      let previousLabel: "time reading" | "message";
      if (iterationCount > 1 && lastAt !== undefined) {
        previous = lastAt;
        previousLabel = "time reading";
      } else {
        previous = latestMessageAt(history);
        previousLabel = "message";
      }
      const text = buildTimeContextText({
        step: iterationCount,
        now,
        timeZone,
        previous,
        previousLabel,
      });
      return {
        persist: [
          createTimeReadingMessage(sessionContext, text, now, iterationCount),
        ],
      };
    },
  };
}
