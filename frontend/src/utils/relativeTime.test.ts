import { describe, expect, it } from "vitest";
import { relativeTimeParts } from "./relativeTime";

const NOW = Date.parse("2026-12-07T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();

describe("relativeTimeParts", () => {
  it("空/非法值返回 null", () => {
    expect(relativeTimeParts(null, NOW)).toBeNull();
    expect(relativeTimeParts(undefined, NOW)).toBeNull();
    expect(relativeTimeParts("", NOW)).toBeNull();
    expect(relativeTimeParts("not-a-date", NOW)).toBeNull();
  });

  it("1 分钟内 → justNow", () => {
    expect(relativeTimeParts(ago(0), NOW)).toEqual({ kind: "justNow" });
    expect(relativeTimeParts(ago(59_999), NOW)).toEqual({ kind: "justNow" });
  });

  it("分钟阈值：60s → 1 分，59 分 59 秒 → 59 分", () => {
    expect(relativeTimeParts(ago(60_000), NOW)).toEqual({
      kind: "minutes",
      value: 1,
    });
    expect(relativeTimeParts(ago(59 * 60_000 + 59_999), NOW)).toEqual({
      kind: "minutes",
      value: 59,
    });
  });

  it("小时阈值：1 小时 → 1 小时，23 小时 59 分 → 23 小时", () => {
    expect(relativeTimeParts(ago(60 * 60_000), NOW)).toEqual({
      kind: "hours",
      value: 1,
    });
    expect(relativeTimeParts(ago(23 * 60 * 60_000 + 59 * 60_000), NOW)).toEqual({
      kind: "hours",
      value: 23,
    });
  });

  it("天/周阈值：1 天 → 1 天，6 天 → 6 天，7 天 → 1 周，34 天 → 4 周", () => {
    const DAY = 24 * 60 * 60_000;
    expect(relativeTimeParts(ago(DAY), NOW)).toEqual({ kind: "days", value: 1 });
    expect(relativeTimeParts(ago(6 * DAY), NOW)).toEqual({
      kind: "days",
      value: 6,
    });
    expect(relativeTimeParts(ago(7 * DAY), NOW)).toEqual({
      kind: "weeks",
      value: 1,
    });
    expect(relativeTimeParts(ago(34 * DAY), NOW)).toEqual({
      kind: "weeks",
      value: 4,
    });
  });

  it("超过 5 周 → 日期", () => {
    const DAY = 24 * 60 * 60_000;
    const parts = relativeTimeParts(ago(35 * DAY), NOW);
    expect(parts?.kind).toBe("date");
    if (parts?.kind === "date") {
      expect(parts.date.toISOString()).toBe(ago(35 * DAY));
    }
  });

  it("未来时间按 justNow（避免负数）", () => {
    expect(relativeTimeParts(new Date(NOW + 60_000).toISOString(), NOW)).toEqual({
      kind: "justNow",
    });
  });
});
