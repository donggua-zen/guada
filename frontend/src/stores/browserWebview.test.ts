import { describe, it, expect, beforeEach } from "vitest";
import { setActivePinia, createPinia } from "pinia";
import { useBrowserWebviewStore } from "./browserWebview";

/**
 * browserWebview 渲染视口测试
 *
 * 约束：
 * - 默认固定视口：未覆盖网页使用全局默认尺寸
 * - 自适应视口：布局盒跟随预览面板最近一次有效尺寸
 * - 面板隐藏（0×0 / null）时冻结最后一次有效尺寸，避免后台页面被压成 0
 * - 覆盖优先级：网页覆盖 > 全局默认；固定尺寸覆盖在全局自适应下不能被误删
 */

const WID = "w1";

function addWindow(store: ReturnType<typeof useBrowserWebviewStore>, id = WID): void {
  store.addWebview({
    windowId: id,
    url: "about:blank",
    title: "t",
    partition: "p",
    preloadUrl: "preload",
    isVisible: false,
  });
}

describe("browserWebview viewport", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("固定模式：未覆盖时使用全局默认尺寸", () => {
    const store = useBrowserWebviewStore();
    addWindow(store);

    expect(store.getViewportMode(WID)).toBe("fixed");
    expect(store.getViewportSize(WID)).toEqual({ width: 1280, height: 720 });

    store.setViewportSize(1366, 768);
    expect(store.getViewportSize(WID)).toEqual({ width: 1366, height: 768 });
  });

  it("自适应覆盖：跟随最近一次有效面板尺寸", () => {
    const store = useBrowserWebviewStore();
    addWindow(store);
    store.setWebviewAdaptive(WID, true);

    expect(store.getViewportMode(WID)).toBe("adaptive");
    // 尚未测量：退回全局固定尺寸
    expect(store.getViewportSize(WID)).toEqual({ width: 1280, height: 720 });

    store.setPreviewRect({ x: 0, y: 0, width: 823.6, height: 1147.2 });
    expect(store.getViewportSize(WID)).toEqual({ width: 824, height: 1147 });
  });

  it("自适应后台页冻结在最后一次前台尺寸，重新激活后跟随当前面板", () => {
    const store = useBrowserWebviewStore();
    addWindow(store, "a");
    addWindow(store, "b");
    store.setWebviewAdaptive("a", true);
    store.setWebviewAdaptive("b", true);

    store.setActive("a");
    store.setPreviewRect({ x: 0, y: 0, width: 900, height: 1000 });
    expect(store.getViewportSize("a")).toEqual({ width: 900, height: 1000 });

    // 切到 b 并缩放面板：b 跟随新尺寸，a 冻结在 900×1000
    store.setActive("b");
    store.setPreviewRect({ x: 0, y: 0, width: 700, height: 800 });
    expect(store.getViewportSize("b")).toEqual({ width: 700, height: 800 });
    expect(store.getViewportSize("a")).toEqual({ width: 900, height: 1000 });

    // 切回 a：立即应用当前面板尺寸
    store.setActive("a");
    expect(store.getViewportSize("a")).toEqual({ width: 700, height: 800 });
  });

  it("从未激活过的自适应后台页：退回当前面板尺寸", () => {
    const store = useBrowserWebviewStore();
    addWindow(store, "a");
    addWindow(store, "b");
    store.setWebviewAdaptive("b", true);

    store.setActive("a");
    store.setPreviewRect({ x: 0, y: 0, width: 700, height: 800 });

    expect(store.getViewportSize("b")).toEqual({ width: 700, height: 800 });
  });

  it("面板隐藏时后台自适应页保持冻结尺寸", () => {
    const store = useBrowserWebviewStore();
    addWindow(store, "a");
    addWindow(store, "b");
    store.setWebviewAdaptive("a", true);
    store.setWebviewAdaptive("b", true);

    store.setActive("a");
    store.setPreviewRect({ x: 0, y: 0, width: 900, height: 1000 });
    store.setActive("b");
    store.setPreviewRect({ x: 0, y: 0, width: 0, height: 0 });
    store.setPreviewRect(null);

    expect(store.getViewportSize("a")).toEqual({ width: 900, height: 1000 });
    expect(store.getViewportSize("b")).toEqual({ width: 900, height: 1000 });
  });

  it("固定覆盖在后台不受冻结逻辑影响", () => {
    const store = useBrowserWebviewStore();
    addWindow(store, "a");
    addWindow(store, "b");
    store.setWebviewViewport("a", 1920, 1080);

    store.setActive("a");
    store.setPreviewRect({ x: 0, y: 0, width: 900, height: 1000 });
    store.setActive("b");
    store.setPreviewRect({ x: 0, y: 0, width: 700, height: 800 });

    expect(store.getViewportSize("a")).toEqual({ width: 1920, height: 1080 });
  });

  it("面板隐藏（0×0 / null）时冻结最后一次有效尺寸", () => {
    const store = useBrowserWebviewStore();
    addWindow(store);
    store.setWebviewAdaptive(WID, true);

    store.setPreviewRect({ x: 0, y: 0, width: 900, height: 1000 });
    store.setPreviewRect({ x: 0, y: 0, width: 0, height: 0 });
    expect(store.getViewportSize(WID)).toEqual({ width: 900, height: 1000 });

    store.setPreviewRect(null);
    expect(store.getViewportSize(WID)).toEqual({ width: 900, height: 1000 });
  });

  it("全局自适应：未覆盖网页跟随面板，固定覆盖优先", () => {
    const store = useBrowserWebviewStore();
    addWindow(store);
    addWindow(store, "w2");

    store.setViewportAdaptive(true);
    store.setPreviewRect({ x: 0, y: 0, width: 700, height: 800 });

    expect(store.getViewportMode(WID)).toBe("adaptive");
    expect(store.getViewportSize(WID)).toEqual({ width: 700, height: 800 });

    // 全局自适应时，尺寸即使等于固定默认值也必须落成固定覆盖
    store.setWebviewViewport(WID, 1280, 720);
    expect(store.getViewportMode(WID)).toBe("fixed");
    expect(store.getViewportSize(WID)).toEqual({ width: 1280, height: 720 });

    // 另一个网页仍跟随全局自适应
    expect(store.getViewportMode("w2")).toBe("adaptive");
    expect(store.getViewportSize("w2")).toEqual({ width: 700, height: 800 });
  });

  it("固定模式下与全局默认一致的覆盖保持“跟随默认”语义", () => {
    const store = useBrowserWebviewStore();
    addWindow(store);

    store.setWebviewViewport(WID, 1280, 720);
    expect(store.viewportOverrides.has(WID)).toBe(false);
    expect(store.getViewportMode(WID)).toBe("fixed");
  });

  it("AI 显式设置视口：即使等于全局默认也保留覆盖", () => {
    const store = useBrowserWebviewStore();
    addWindow(store);

    store.setWebviewViewportExact(WID, 1280, 720);
    expect(store.viewportOverrides.get(WID)).toEqual({ width: 1280, height: 720 });

    // 全局默认变化后该页仍保持显式尺寸
    store.setViewportSize(1920, 1080);
    expect(store.getViewportSize(WID)).toEqual({ width: 1280, height: 720 });
  });

  it("自适应切回固定：写入全局固定尺寸覆盖", () => {
    const store = useBrowserWebviewStore();
    addWindow(store);

    store.setViewportAdaptive(true);
    store.setWebviewAdaptive(WID, false);

    expect(store.getViewportMode(WID)).toBe("fixed");
    expect(store.viewportOverrides.get(WID)).toEqual({ width: 1280, height: 720 });
  });

  it("关闭网页时清理自适应覆盖与冻结尺寸", () => {
    const store = useBrowserWebviewStore();
    addWindow(store);
    store.setWebviewAdaptive(WID, true);
    store.setActive(WID);
    store.setPreviewRect({ x: 0, y: 0, width: 900, height: 1000 });

    expect(store.viewportOverrides.has(WID)).toBe(true);
    expect(store.frozenAdaptiveSizes.has(WID)).toBe(true);
    store.removeWebview(WID);
    expect(store.viewportOverrides.has(WID)).toBe(false);
    expect(store.frozenAdaptiveSizes.has(WID)).toBe(false);
  });

  it("clearAll 清理冻结表但保留最近面板尺寸（后台自适应页面不跳变）", () => {
    const store = useBrowserWebviewStore();
    addWindow(store);
    store.setWebviewAdaptive(WID, true);
    store.setActive(WID);
    store.setPreviewRect({ x: 0, y: 0, width: 800, height: 900 });

    store.clearAll();
    expect(store.frozenAdaptiveSizes.size).toBe(0);
    expect(store.lastAdaptiveSize).toEqual({ width: 800, height: 900 });
  });

  // ── 人类打开的网页默认自适应（BrowserWebviewLayer.handleCreateWebview 按标记应用）──

  it("人类窗口（openedBy=user 标记）：单页覆盖生效，视口跟随面板", () => {
    const store = useBrowserWebviewStore();
    addWindow(store);
    store.setWebviewAdaptive(WID, true); // handleCreateWebview 对 openedBy=user 的应用

    expect(store.getViewportMode(WID)).toBe("adaptive");
    store.setPreviewRect({ x: 0, y: 0, width: 900, height: 1000 });
    expect(store.getViewportSize(WID)).toEqual({ width: 900, height: 1000 });
  });

  it("AI 窗口（无标记）：跟随全局默认 fixed，不受人类默认影响", () => {
    const store = useBrowserWebviewStore();
    addWindow(store); // 不调用 setWebviewAdaptive

    expect(store.getViewportMode(WID)).toBe("fixed");
    expect(store.getViewportSize(WID)).toEqual({ width: 1280, height: 720 });
  });

  it("全局默认已是自适应时，人类窗口不落覆盖项（跟随默认语义）", () => {
    const store = useBrowserWebviewStore();
    addWindow(store);
    store.setViewportAdaptive(true);
    store.setWebviewAdaptive(WID, true);

    expect(store.viewportOverrides.has(WID)).toBe(false);
    expect(store.getViewportMode(WID)).toBe("adaptive");
    // 全局默认后续变化时自动跟随
    store.setViewportAdaptive(false);
    expect(store.getViewportMode(WID)).toBe("fixed");
  });

  it("截图临时渲染标记在关闭网页或激活前台时被清理", () => {
    const store = useBrowserWebviewStore();
    addWindow(store, "a");
    addWindow(store, "b");

    store.setRenderableOverride("a", true);
    expect(store.renderableOverrides.has("a")).toBe(true);
    store.removeWebview("a");
    expect(store.renderableOverrides.has("a")).toBe(false);

    store.setRenderableOverride("b", true);
    expect(store.renderableOverrides.has("b")).toBe(true);
    store.setActive("b");
    expect(store.renderableOverrides.has("b")).toBe(false);
  });
});

/**
 * 会话过滤（sessionWebviews / currentSessionId）
 *
 * 约束：
 * - 渲染用 allWebviews（不过滤会话），侧栏标签投影用 sessionWebviews（按会话过滤）：
 *   两者不一致时表现为「网页打开且可操作，侧栏没有标签」——必须由绑定方保证
 *   currentSessionId 及时非空（见 composables/useBrowserSessionBinding）
 * - 子代理创建的标签由后端写入 sessionId = 父会话、createdBy = 子会话，
 *   因此父会话侧栏能看到它们
 */
describe("browserWebview 会话过滤", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  function addOwnedWindow(
    store: ReturnType<typeof useBrowserWebviewStore>,
    id: string,
    metadata: Record<string, unknown>,
  ): void {
    store.addWebview({
      windowId: id,
      url: "about:blank",
      title: "t",
      partition: "p",
      preloadUrl: "preload",
      isVisible: false,
      metadata,
    });
  }

  it("未绑定会话：sessionWebviews 为空但 allWebviews 仍有窗口（网页可见、标签不可见）", () => {
    const store = useBrowserWebviewStore();
    addOwnedWindow(store, "win_1", { sessionId: "s1", createdBy: "s1" });

    expect(store.currentSessionId).toBeNull();
    expect(store.sessionWebviews).toEqual([]);
    expect(store.agentWebviews).toEqual([]);
    expect(store.allWebviews.map((w) => w.windowId)).toEqual(["win_1"]);
  });

  it("绑定会话：只返回 metadata.sessionId 匹配的窗口", () => {
    const store = useBrowserWebviewStore();
    addOwnedWindow(store, "win_1", { sessionId: "s1", createdBy: "s1" });
    addOwnedWindow(store, "win_2", { sessionId: "s2", createdBy: "s2" });
    // 人类打开的窗口可能没有 createdBy
    addOwnedWindow(store, "win_3", { sessionId: "s1", openedBy: "user" });

    store.setCurrentSession("s1");

    expect(store.sessionWebviews.map((w) => w.windowId)).toEqual(["win_1", "win_3"]);
    // agentWebviews 按 createdBy 过滤：win_3 没有 createdBy，不属于任何代理
    expect(store.agentWebviews.map((w) => w.windowId)).toEqual(["win_1"]);
  });

  it("子代理标签归属于父会话：父会话侧栏可见，agentWebviews 只列自己创建的", () => {
    const store = useBrowserWebviewStore();
    // 子代理 sub_1 创建的标签：后端写 sessionId=父会话 s1、createdBy=sub_1
    addOwnedWindow(store, "win_sub", { sessionId: "s1", createdBy: "sub_1" });

    store.setCurrentSession("s1");
    expect(store.sessionWebviews.map((w) => w.windowId)).toEqual(["win_sub"]);
    expect(store.agentWebviews).toEqual([]);

    store.setCurrentSession("sub_1");
    expect(store.sessionWebviews).toEqual([]);
    expect(store.agentWebviews.map((w) => w.windowId)).toEqual(["win_sub"]);
  });

  it("切换会话：隐藏活跃窗口与预览坐标，webview 本身不销毁", () => {
    const store = useBrowserWebviewStore();
    addOwnedWindow(store, "win_1", { sessionId: "s1" });

    store.setCurrentSession("s1");
    store.setActive("win_1");
    store.setPreviewRect({ x: 0, y: 0, width: 800, height: 600 });

    store.setCurrentSession("s2");

    expect(store.activeWindowId).toBeNull();
    expect(store.previewRect).toBeNull();
    expect(store.allWebviews.map((w) => w.windowId)).toEqual(["win_1"]);
    expect(store.sessionWebviews).toEqual([]);
  });

  it("主进程视口回写：revision 较新才应用，旧回显被丢弃", () => {
    const store = useBrowserWebviewStore();
    addWindow(store);

    store.applyRemoteViewport(WID, 390, 844, 2);
    expect(store.getViewportSize(WID)).toEqual({ width: 390, height: 844 });
    expect(store.viewportRevisions.get(WID)).toBe(2);
    expect(store.lastRemoteViewports.get(WID)).toMatchObject({
      width: 390,
      height: 844,
      revision: 2,
    });

    // 乱序到达的旧回显不能把 AI 刚设的尺寸回退。
    store.applyRemoteViewport(WID, 1280, 800, 1);
    expect(store.getViewportSize(WID)).toEqual({ width: 390, height: 844 });

    store.applyRemoteViewport(WID, 1280, 800, 3);
    expect(store.getViewportSize(WID)).toEqual({ width: 1280, height: 800 });
  });

  it("关闭网页清理视口 revision / remote 状态", () => {
    const store = useBrowserWebviewStore();
    addWindow(store);

    store.applyRemoteViewport(WID, 390, 844, 2);
    store.removeWebview(WID);

    expect(store.viewportOverrides.has(WID)).toBe(false);
    expect(store.viewportRevisions.has(WID)).toBe(false);
    expect(store.lastRemoteViewports.has(WID)).toBe(false);
  });
});
