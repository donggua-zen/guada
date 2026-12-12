import { describe, it, expect, beforeEach, vi } from "vitest";
import { setActivePinia, createPinia } from "pinia";

// workspacePreview 会拖进浏览器侧依赖链（node 环境不需要），只保留本组应用时要调的 setter
vi.mock("@/utils/workspacePreview", () => ({
  setLinkOpenMode: vi.fn(),
  setAutoShowSidebar: vi.fn(),
}));

// 切断 ApiService → locales → localStorage 导入链（node 环境无 localStorage）；
// 用 vi.hoisted 让 mock 函数在 resetModules 之后仍是同一个引用
const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock("@/services/ApiService", () => ({
  apiService: { fetchGroupSettings: fetchMock },
}));

import { extractBrowserSettings, isValidViewportSize } from "./browserViewport";

/**
 * browser 分组加载测试
 *
 * 该分组（视口 + 链接打开方式 + 侧边栏自动展开）由启动流程一次拉取：
 * - extractBrowserSettings 是纯函数，脏值必须被丢弃，否则会写进
 *   browserWebview store 与 localStorage 缓存
 * - loadBrowserSettings 是幂等的单飞入口（设置页与启动加载共享同一次请求），
 *   失败不留缓存以便下次重试
 */
describe("extractBrowserSettings", () => {
  it("合法视口：取整后产出（老配置无 mode 时视为固定）", () => {
    expect(
      extractBrowserSettings({ viewportWidth: 1366, viewportHeight: 768.4 }),
    ).toEqual({
      viewport: { width: 1366, height: 768 },
      viewportMode: "fixed",
    });
  });

  it("越界 / 非数值视口：不产出 viewport", () => {
    expect(extractBrowserSettings({ viewportWidth: 100, viewportHeight: 768 })).toEqual({});
    expect(extractBrowserSettings({ viewportWidth: 5000, viewportHeight: 768 })).toEqual({});
    expect(extractBrowserSettings({ viewportWidth: "wide", viewportHeight: null })).toEqual({});
    expect(extractBrowserSettings({ viewportWidth: 1280 })).toEqual({});
  });

  it("viewportMode：仅接受 adaptive / fixed，非法值忽略", () => {
    expect(extractBrowserSettings({ viewportMode: "adaptive" })).toEqual({
      viewportMode: "adaptive",
    });
    expect(extractBrowserSettings({ viewportMode: "fixed" })).toEqual({
      viewportMode: "fixed",
    });
    expect(extractBrowserSettings({ viewportMode: "auto" })).toEqual({});
    // 有合法固定尺寸时，非法 mode 回退为 fixed（老配置兼容）
    expect(
      extractBrowserSettings({
        viewportWidth: 1280,
        viewportHeight: 720,
        viewportMode: "auto",
      }),
    ).toEqual({
      viewport: { width: 1280, height: 720 },
      viewportMode: "fixed",
    });
    // 自适应不要求固定尺寸同时存在
    expect(
      extractBrowserSettings({
        viewportWidth: 1280,
        viewportHeight: 720,
        viewportMode: "adaptive",
      }),
    ).toEqual({
      viewport: { width: 1280, height: 720 },
      viewportMode: "adaptive",
    });
  });

  it("链接打开方式：仅接受三个枚举值", () => {
    expect(extractBrowserSettings({ linkOpenMode: "internal" })).toEqual({
      linkOpenMode: "internal",
    });
    expect(extractBrowserSettings({ linkOpenMode: "external" })).toEqual({
      linkOpenMode: "external",
    });
    expect(extractBrowserSettings({ linkOpenMode: "ask" })).toEqual({ linkOpenMode: "ask" });
    expect(extractBrowserSettings({ linkOpenMode: "new-tab" })).toEqual({});
    expect(extractBrowserSettings({ linkOpenMode: 1 })).toEqual({});
  });

  it("autoShowSidebar：仅接受 boolean", () => {
    expect(extractBrowserSettings({ autoShowSidebar: true })).toEqual({
      autoShowSidebar: true,
    });
    expect(extractBrowserSettings({ autoShowSidebar: false })).toEqual({
      autoShowSidebar: false,
    });
    expect(extractBrowserSettings({ autoShowSidebar: "true" })).toEqual({});
  });

  it("四项同时存在：一次产出；空/缺失响应：产出空对象", () => {
    expect(
      extractBrowserSettings({
        viewportWidth: 1920,
        viewportHeight: 1080,
        viewportMode: "adaptive",
        linkOpenMode: "internal",
        autoShowSidebar: true,
      }),
    ).toEqual({
      viewport: { width: 1920, height: 1080 },
      viewportMode: "adaptive",
      linkOpenMode: "internal",
      autoShowSidebar: true,
    });
    expect(extractBrowserSettings({})).toEqual({});
    expect(extractBrowserSettings(null)).toEqual({});
    expect(extractBrowserSettings(undefined)).toEqual({});
  });
});

describe("loadBrowserSettings", () => {
  beforeEach(() => {
    // 单飞状态在模块级：每个用例拿一份干净的模块实例
    vi.resetModules();
    setActivePinia(createPinia());
    fetchMock.mockReset();
  });

  it("并发/重复调用只发一次请求，并返回同一份归一化结果", async () => {
    const { loadBrowserSettings } = await import("./browserViewport");
    fetchMock.mockResolvedValue({
      viewportWidth: 1600,
      viewportHeight: 900,
      linkOpenMode: "internal",
    });

    const [first, second] = await Promise.all([
      loadBrowserSettings(),
      loadBrowserSettings(),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(first).toEqual({
      viewport: { width: 1600, height: 900 },
      viewportMode: "fixed",
      linkOpenMode: "internal",
    });
    expect(second).toEqual(first);
  });

  it("请求失败：返回 null 且不留缓存，下次调用会重试", async () => {
    const { loadBrowserSettings } = await import("./browserViewport");
    fetchMock.mockRejectedValueOnce(new Error("backend down"));
    expect(await loadBrowserSettings()).toBeNull();

    fetchMock.mockResolvedValueOnce({ linkOpenMode: "external" });
    expect(await loadBrowserSettings()).toEqual({ linkOpenMode: "external" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("trackBrowserSettingsLoad", () => {
  beforeEach(() => {
    // 单飞状态在模块级：每个用例拿一份干净的模块实例
    vi.resetModules();
    setActivePinia(createPinia());
    fetchMock.mockReset();
  });

  it("挂到启动批上：不再单发请求，并复用同一份归一化结果", async () => {
    const { trackBrowserSettingsLoad, loadBrowserSettings, getBrowserSettings } =
      await import("./browserViewport");
    trackBrowserSettingsLoad(Promise.resolve({ viewportWidth: 1600, viewportHeight: 900 }));

    const result = await loadBrowserSettings();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toEqual({
      viewport: { width: 1600, height: 900 },
      viewportMode: "fixed",
    });
    expect(getBrowserSettings()).toEqual(result);
  });

  it("启动批失败（null 或 reject）：返回 null 且不留缓存，下次调用改走单组请求重试", async () => {
    const { trackBrowserSettingsLoad, loadBrowserSettings } = await import("./browserViewport");
    trackBrowserSettingsLoad(Promise.resolve(null));
    expect(await loadBrowserSettings()).toBeNull();

    trackBrowserSettingsLoad(Promise.reject(new Error("boot batch failed")));
    expect(await loadBrowserSettings()).toBeNull();

    fetchMock.mockResolvedValueOnce({ linkOpenMode: "external" });
    expect(await loadBrowserSettings()).toEqual({ linkOpenMode: "external" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("isValidViewportSize", () => {
  it("接受边界整数，拒绝小数/越界/非有限值", () => {
    expect(isValidViewportSize(320, 240)).toBe(true);
    expect(isValidViewportSize(3840, 2160)).toBe(true);
    expect(isValidViewportSize(390.5, 844)).toBe(false);
    expect(isValidViewportSize(390, 844.5)).toBe(false);
    expect(isValidViewportSize(319, 844)).toBe(false);
    expect(isValidViewportSize(390, 239)).toBe(false);
    expect(isValidViewportSize(Number.NaN, 844)).toBe(false);
    expect(isValidViewportSize(Number.POSITIVE_INFINITY, 844)).toBe(false);
  });
});
