import { describe, it, expect, beforeEach } from "vitest";
import {
  prunePreviewTabCache,
  resetPreviewTabCacheForTests,
  resolveOutgoingSessionId,
  usePreviewTabCache,
  WORKSPACE_TAB_MEMORY_MAX_SESSIONS,
  type UnifiedTab,
} from "./usePreviewTabCache";

/**
 * 会话切换的「迁出会话」判定契约：
 * - 本组件实例同步过旧会话 → 旧会话
 * - 组件卸载后重挂载（prev 丢失）→ 依据 tabStore 的归属会话判断
 * - 同会话重挂载 / 首次挂载 → null（保留既有标签）
 */
describe("resolveOutgoingSessionId", () => {
  it("本实例同步过旧会话：返回旧会话", () => {
    expect(resolveOutgoingSessionId("A", "A", "B")).toBe("A");
    expect(resolveOutgoingSessionId("A", "B", "B")).toBe("A");
  });

  it("重挂载且 tabStore 仍归属另一个会话：识别为真实切换", () => {
    expect(resolveOutgoingSessionId(null, "A", "B")).toBe("A");
  });

  it("重挂载但 tabStore 已归属目标会话：不切换（工作区隐藏再打开）", () => {
    expect(resolveOutgoingSessionId(null, "B", "B")).toBeNull();
  });

  it("首次挂载且无归属会话：不切换，保留调用方刚打开的标签", () => {
    expect(resolveOutgoingSessionId(null, null, "B")).toBeNull();
  });

  it("新旧会话相同：不切换", () => {
    expect(resolveOutgoingSessionId("A", "A", "A")).toBeNull();
  });
});

const fileTab = (path: string): UnifiedTab => ({
  type: "file",
  key: `file:${path}`,
  path,
  name: path.split("/").pop() || path,
});

const browserTab = (id: string): UnifiedTab => ({
  type: "browser",
  key: `browser:${id}`,
  windowId: id,
  title: id,
  url: `https://example.com/${id}`,
});

const sidechatTab = (childId: string): UnifiedTab => ({
  type: "sidechat",
  key: `sidechat:${childId}`,
  parentSessionId: "parent",
  ordinal: 1,
});

/** 测试用丢弃规则：文件可丢，浏览器不可丢 */
function discardable(tab: UnifiedTab): boolean {
  return tab.type === "file";
}

describe("usePreviewTabCache（内存态 + 可丢弃标签修剪）", () => {
  const cache = usePreviewTabCache();

  beforeEach(() => {
    resetPreviewTabCacheForTests();
  });

  it("默认上限是 100 个主会话（不是 tab 数）", () => {
    expect(WORKSPACE_TAB_MEMORY_MAX_SESSIONS).toBe(100);

    cache.saveSession("s1", {
      activeTabKey: "file:a",
      tabs: Array.from({ length: 50 }, (_, i) => fileTab(`f${i}`)),
    });
    const result = prunePreviewTabCache({
      keepSessionId: "s1",
      isDiscardableTab: discardable,
    });
    expect(result.removedSessions).toEqual([]);
    expect(result.droppedTabs).toBe(0);
    expect(cache.getSession("s1")?.tabs).toHaveLength(50);
  });

  it("超出上限时先裁可丢弃 tab；浏览器保留，裁空的会话才删除", () => {
    cache.saveSession("old", {
      activeTabKey: "file:old",
      tabs: [fileTab("old"), browserTab("w1")],
    });
    cache.saveSession("empty-after-trim", {
      activeTabKey: "file:e",
      tabs: [fileTab("e")],
    });
    cache.saveSession("current", {
      activeTabKey: "file:c",
      tabs: [fileTab("c")],
    });

    const result = prunePreviewTabCache({
      maxSessions: 2,
      keepSessionId: "current",
      isDiscardableTab: discardable,
    });

    expect(cache.getSession("old")?.tabs.map((t) => t.type)).toEqual([
      "browser",
    ]);
    expect(result.removedSessions).toContain("empty-after-trim");
    expect(cache.getSession("empty-after-trim")).toBeNull();
    expect(cache.getSession("current")?.tabs).toHaveLength(1);
  });

  it("全部是受保护标签时允许软超限，不为了凑数杀资源", () => {
    cache.saveSession("a", {
      activeTabKey: "browser:w1",
      tabs: [browserTab("w1")],
    });
    cache.saveSession("b", {
      activeTabKey: "browser:w2",
      tabs: [browserTab("w2")],
    });
    cache.saveSession("c", {
      activeTabKey: "browser:w3",
      tabs: [browserTab("w3")],
    });

    const result = prunePreviewTabCache({
      maxSessions: 1,
      keepSessionId: "c",
      isDiscardableTab: discardable,
    });

    expect(result.removedSessions).toEqual([]);
    expect(cache.getSession("a")).not.toBeNull();
    expect(cache.getSession("b")).not.toBeNull();
    expect(cache.getSession("c")).not.toBeNull();
  });

  it("正在运行的子会话由调用方判定为不可丢，修剪不会碰它", () => {
    cache.saveSession("a", {
      activeTabKey: "sidechat:child-running",
      tabs: [sidechatTab("child-running")],
    });
    cache.saveSession("b", {
      activeTabKey: null,
      tabs: [],
    });

    const result = prunePreviewTabCache({
      maxSessions: 1,
      isDiscardableTab: (tab) =>
        tab.type === "sidechat" ? false : discardable(tab),
    });

    expect(result.removedSessions).toEqual(["b"]);
    expect(cache.getSession("a")?.tabs.map((t) => t.key)).toEqual([
      "sidechat:child-running",
    ]);
  });

  it("读取会刷新 LRU 顺序：最近读过的会话不会被优先淘汰", () => {
    cache.saveSession("a", { activeTabKey: null, tabs: [fileTab("a")] });
    cache.saveSession("b", { activeTabKey: null, tabs: [fileTab("b")] });
    cache.saveSession("c", { activeTabKey: null, tabs: [fileTab("c")] });

    // 读取 a → 顺序变为 [a, c, b]，最旧的是 b
    expect(cache.getSession("a")).not.toBeNull();

    const result = prunePreviewTabCache({
      maxSessions: 2,
      isDiscardableTab: discardable,
    });

    expect(result.removedSessions).toEqual(["b"]);
    expect(cache.getSession("a")).not.toBeNull();
    expect(cache.getSession("c")).not.toBeNull();
  });
});
