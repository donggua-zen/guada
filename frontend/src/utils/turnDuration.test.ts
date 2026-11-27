import { describe, it, expect } from "vitest";
import { formatTurnDuration } from "./turnDuration";

/**
 * 回合耗时文案。与操作栏的时长徽标共用同一实现，因此这里锁的是
 * 「同一轮回复在任何位置写法一致」这条契约。
 */
const t = (id: string, params?: Record<string, unknown>): string => {
  if (id === "chat.messageActions.durationSeconds") return `${params?.seconds} 秒`;
  if (id === "chat.messageActions.durationMinutes") return `${params?.minutes} 分 ${params?.seconds} 秒`;
  return id;
};

describe("formatTurnDuration", () => {
  it("无有效值返回 null（调用方据此隐藏整段）", () => {
    expect(formatTurnDuration(null, t)).toBeNull();
    expect(formatTurnDuration(undefined, t)).toBeNull();
    expect(formatTurnDuration(Number.NaN, t)).toBeNull();
    expect(formatTurnDuration(Number.POSITIVE_INFINITY, t)).toBeNull();
  });

  it("不足一分钟只写秒，并按 0.1s 舍入", () => {
    expect(formatTurnDuration(5_000, t)).toBe("5 秒");
    expect(formatTurnDuration(12_040, t)).toBe("12 秒");
    expect(formatTurnDuration(12_350, t)).toBe("12.4 秒");
  });

  it("59.96s 先舍入成 60s，因此走分秒分支而不是写成「60 秒」", () => {
    expect(formatTurnDuration(59_960, t)).toBe("1 分 0 秒");
    expect(formatTurnDuration(59_940, t)).toBe("59.9 秒");
  });

  it("达到一分钟走分 + 秒", () => {
    expect(formatTurnDuration(60_000, t)).toBe("1 分 0 秒");
    expect(formatTurnDuration(102_000, t)).toBe("1 分 42 秒");
    expect(formatTurnDuration(3_600_000, t)).toBe("60 分 0 秒");
  });

  it("负数按 0 处理（时钟抖动不产生负时长）", () => {
    expect(formatTurnDuration(-500, t)).toBe("0 秒");
  });
});
