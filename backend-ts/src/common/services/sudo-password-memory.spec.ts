import { SudoPasswordMemory } from "./sudo-password-memory";

/**
 * 远程 sudo 密码内存表：
 * - 只在内存；按 session + connection 隔离
 * - 10 秒内二次请求视为密码错误 → 清缓存
 * - 30 分钟 TTL
 * - 新回合/会话结束清空
 */
describe("SudoPasswordMemory", () => {
  let mem: SudoPasswordMemory;

  beforeEach(() => {
    mem = new SudoPasswordMemory();
    jest.useRealTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("remember 后首次 take 返回密码，并写入命中时间", () => {
    mem.remember("s1", "prod", "pw");
    expect(mem.take("s1", "prod")).toBe("pw");
  });

  it("同一连接 10 秒内再次取用 → 视为密码错误并清除", () => {
    mem.remember("s1", "prod", "pw");
    expect(mem.take("s1", "prod")).toBe("pw");
    // 第一次 take 已记录 lastAutoAnswerAt；紧接着的第二次是 sudo 重试
    expect(mem.take("s1", "prod")).toBeNull();
    // 已清除：10 秒后也不会复活
    expect(mem.take("s1", "prod")).toBeNull();
    expect(mem.size()).toBe(0);
  });

  it("超过 10 秒后的取用仍可复用", () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    mem.remember("s1", "prod", "pw");
    expect(mem.take("s1", "prod")).toBe("pw");
    jest.setSystemTime(new Date("2026-01-01T00:00:11Z"));
    expect(mem.take("s1", "prod")).toBe("pw");
  });

  it("30 分钟 TTL 到期后失效", () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    mem.remember("s1", "prod", "pw");
    jest.setSystemTime(new Date("2026-01-01T00:30:01Z"));
    expect(mem.take("s1", "prod")).toBeNull();
    expect(mem.size()).toBe(0);
  });

  it("按连接隔离，且 clearSession 只清本会话", () => {
    mem.remember("s1", "prod", "pw-prod");
    mem.remember("s1", "staging", "pw-staging");
    mem.remember("s2", "prod", "pw-other");
    expect(mem.size()).toBe(3);

    expect(mem.take("s1", "prod")).toBe("pw-prod");
    expect(mem.take("s1", "staging")).toBe("pw-staging");

    mem.clearSession("s1");
    expect(mem.size()).toBe(1);
    expect(mem.take("s1", "prod")).toBeNull();
    // s2 尚未取用过，首次取用正常返回
    expect(mem.take("s2", "prod")).toBe("pw-other");
  });

  it("空会话/空密码不写入", () => {
    mem.remember("", "prod", "pw");
    mem.remember("s1", "prod", "");
    expect(mem.size()).toBe(0);
  });
});
