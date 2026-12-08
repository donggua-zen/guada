/**
 * 侧栏相对时间：按紧凑单位返回结构化结果，文案交给调用方 i18n。
 *
 * 阈值：<1 分=刚刚；<1 小时=N 分；<1 天=N 小时；<7 天=N 天；<35 天=N 周；
 * 更早=日期。未来时间（时钟偏差）按「刚刚」处理，避免负数。
 *
 * 独立成纯函数，便于单测；组件只负责把 kind 映射到文案/日期。
 */
export type RelativeTimeParts =
  | { kind: "justNow" }
  | { kind: "minutes" | "hours" | "days" | "weeks"; value: number }
  | { kind: "date"; date: Date };

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;

export function relativeTimeParts(
  value: string | number | null | undefined,
  now: number = Date.now(),
): RelativeTimeParts | null {
  if (value === null || value === undefined || value === "") return null;
  const timestamp = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(timestamp)) return null;

  const diff = Math.max(0, now - timestamp);
  if (diff < MINUTE_MS) return { kind: "justNow" };
  if (diff < HOUR_MS) {
    return { kind: "minutes", value: Math.floor(diff / MINUTE_MS) };
  }
  if (diff < DAY_MS) {
    return { kind: "hours", value: Math.floor(diff / HOUR_MS) };
  }
  if (diff < WEEK_MS) {
    return { kind: "days", value: Math.floor(diff / DAY_MS) };
  }
  if (diff < 5 * WEEK_MS) {
    return { kind: "weeks", value: Math.floor(diff / WEEK_MS) };
  }
  return { kind: "date", date: new Date(timestamp) };
}
