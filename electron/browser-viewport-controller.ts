import type { WebContents } from "electron";

/**
 * 浏览器 tab 的逻辑视口尺寸（CSS px）。
 *
 * 与渲染层 <webview> 的布局盒保持一致：布局盒负责可见 surface 与输入坐标，
 * controller 负责把这个尺寸应用到 guest 的页面指标。二者必须同源，否则
 * sendInputEvent 的坐标会与页面 CSS 坐标系错位。
 */
export interface BrowserViewportSize {
  width: number;
  height: number;
}

/** Agent 新建 tab 的默认逻辑视口；人类预览偏好由 renderer 投影决定。 */
export const DEFAULT_AGENT_BROWSER_VIEWPORT: BrowserViewportSize = {
  width: 1280,
  height: 720,
};

/** 隐藏/0×0 面板的兜底视口，仅在 guest 无法给出自然尺寸时使用。 */
export const DEFAULT_BACKGROUND_BROWSER_VIEWPORT: BrowserViewportSize = {
  width: 800,
  height: 600,
};

/** 与 backend runtime、前端 toolbar 共用的安全边界。 */
export const MIN_VIEWPORT_WIDTH = 320;
export const MAX_VIEWPORT_WIDTH = 3840;
export const MIN_VIEWPORT_HEIGHT = 240;
export const MAX_VIEWPORT_HEIGHT = 2160;

export function isValidViewportSize(value: unknown): value is BrowserViewportSize {
  if (!value || typeof value !== "object") return false;
  const width = Number((value as BrowserViewportSize).width);
  const height = Number((value as BrowserViewportSize).height);
  return (
    Number.isInteger(width) &&
    Number.isInteger(height) &&
    width >= MIN_VIEWPORT_WIDTH &&
    width <= MAX_VIEWPORT_WIDTH &&
    height >= MIN_VIEWPORT_HEIGHT &&
    height <= MAX_VIEWPORT_HEIGHT
  );
}

/**
 * 视口应用层：只负责把逻辑视口写进 guest 的 Chromium device metrics。
 *
 * 主进程的 desired state、重放、fallback 都在 BrowserWebviewManager 里，
 * 这里保持无状态，方便后续在 Electron 原生 API 与 CDP 之间切换。
 */
export interface BrowserViewportController {
  apply(webContents: WebContents, viewport: BrowserViewportSize): Promise<void>;
  clear(webContents: WebContents): Promise<void>;
  dispose(webContents: WebContents): void;
}

/**
 * Electron 原生 device emulation。
 *
 * 与 CDP `Emulation.setDeviceMetricsOverride` 语义一致，但不需要占用
 * webContents.debugger，避免与截图 / AX snapshot / dialog tracker 争抢同一个
 * CDP session。
 *
 * deviceScaleFactor=0 表示沿用宿主 DPR：可见 surface 仍由 <webview> 的布局盒
 * 和宿主 backing scale 决定，CDP 只改 CSS viewport。spike 已确认在
 * visibility:hidden / display:none / 最小化 / 遮挡 / reload 后 innerWidth 仍会更新。
 */
export class ElectronDeviceEmulationController implements BrowserViewportController {
  async apply(webContents: WebContents, viewport: BrowserViewportSize): Promise<void> {
    if (webContents.isDestroyed()) {
      throw new Error("webContents is destroyed");
    }
    webContents.enableDeviceEmulation({
      screenPosition: "desktop",
      screenSize: { width: viewport.width, height: viewport.height },
      viewPosition: { x: 0, y: 0 },
      viewSize: { width: viewport.width, height: viewport.height },
      deviceScaleFactor: 0,
      scale: 1,
    });
  }

  async clear(webContents: WebContents): Promise<void> {
    if (webContents.isDestroyed()) return;
    webContents.disableDeviceEmulation();
  }

  dispose(webContents: WebContents): void {
    try {
      if (!webContents.isDestroyed()) webContents.disableDeviceEmulation();
    } catch {
      // guest 可能正在销毁；清理失败不应影响窗口关闭。
    }
  }
}
