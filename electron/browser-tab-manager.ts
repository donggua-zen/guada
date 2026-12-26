import {
  BrowserWindow,
  WebContents,
  session,
  Menu,
  MenuItem,
  ipcMain,
} from "electron";
import * as path from "path";
import * as url from "url";
import log from "electron-log/main";
import { RenderableLease } from "./renderable-lease";
import {
  acquireTransparentPresentation,
  type TransparentPresentation,
} from "./transparent-presentation";
import { BrowserDialogTracker, type PendingDialog } from "./browser-dialogs";
import { applyBrowserPermissionPolicy } from "./browser-permission-policy";
import { BrowserDownloadTracker, type DownloadRecord } from "./browser-downloads";
import { installWindowOpenHandler } from "./browser-popups";
import {
  DEFAULT_AGENT_BROWSER_VIEWPORT,
  DEFAULT_BACKGROUND_BROWSER_VIEWPORT,
  ElectronDeviceEmulationController,
  isValidViewportSize,
  type BrowserViewportController,
  type BrowserViewportSize,
} from "./browser-viewport-controller";

/** 宿主释放键：Ctrl+Alt+R（macOS 为 Control+Option+R） */
const RELEASE_SHORTCUT_CODE = "KeyR";

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timeout after ${timeoutMs}ms`)), timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * 在目标 frame 中执行：释放指针锁 / HTML 全屏 / 键盘锁。
 * 仅当当前 frame 真的处于锁定或全屏状态时才设置重新锁定封锁，
 * 避免普通页面按 Esc 后误伤后续的 pointer lock 请求。
 */
const RELEASE_INPUT_SCRIPT = `(() => {
  const locked = !!document.pointerLockElement;
  const fullscreen = !!document.fullscreenElement;
  if (locked || fullscreen) {
    try { window.__guadaBlockPointerLock = true; } catch (e) {}
    try { if (locked) document.exitPointerLock(); } catch (e) {}
    try {
      if (fullscreen) {
        const result = document.exitFullscreen();
        if (result && typeof result.catch === "function") result.catch(() => {});
      }
    } catch (e) {}
  }
  try {
    if (navigator.keyboard && typeof navigator.keyboard.unlock === "function") {
      const result = navigator.keyboard.unlock();
      if (result && typeof result.catch === "function") result.catch(() => {});
    }
  } catch (e) {}
  return { locked, fullscreen };
})()`;

/**
 * 防止页面在宿主释放后立即重新锁定。
 * 只有下一次真实用户 pointerdown 才解除封锁，实现类似虚拟机的 Host Key 切换。
 */
const INPUT_GUARD_SCRIPT = `(() => {
  if (window.__guadaInputGuardInstalled) return;
  window.__guadaInputGuardInstalled = true;

  try {
    const originalPointerLock = Element.prototype.requestPointerLock;
    if (typeof originalPointerLock === "function") {
      Element.prototype.requestPointerLock = function () {
        if (window.__guadaBlockPointerLock) {
          return Promise.reject(new DOMException("Pointer lock released by host", "NotAllowedError"));
        }
        return originalPointerLock.apply(this, arguments);
      };
    }
  } catch (e) {}

  try {
    const originalFullscreen = Element.prototype.requestFullscreen;
    if (typeof originalFullscreen === "function") {
      Element.prototype.requestFullscreen = function () {
        if (window.__guadaBlockPointerLock) {
          return Promise.reject(new DOMException("Fullscreen released by host", "NotAllowedError"));
        }
        return originalFullscreen.apply(this, arguments);
      };
    }
  } catch (e) {}

  window.addEventListener("pointerdown", function (event) {
    if (event && event.isTrusted) {
      window.__guadaBlockPointerLock = false;
    }
  }, true);

  // 兜底：页面若绕过上面的包装重新锁定，立即退出
  document.addEventListener("pointerlockchange", function () {
    if (window.__guadaBlockPointerLock && document.pointerLockElement) {
      try { document.exitPointerLock(); } catch (e) {}
    }
  }, true);

  // 子 frame（含跨域 iframe）通过 postMessage 把锁定状态汇总到顶层 preload。
  // 只上报本 frame 真正进入/退出锁定或全屏的时刻，避免尚未锁定的新 iframe
  // 用一次 "false" 覆盖其它 frame 的 true 状态。
  var wasActive = false;
  function reportState() {
    var locked = !!document.pointerLockElement;
    var fullscreen = !!document.fullscreenElement;
    var active = locked || fullscreen;
    if (!active && !wasActive) return;
    wasActive = active;
    try {
      window.top.postMessage({
        __guadaPointerLock: true,
        locked: locked,
        fullscreen: fullscreen
      }, "*");
    } catch (e) {}
  }
  document.addEventListener("pointerlockchange", reportState, true);
  document.addEventListener("fullscreenchange", reportState, true);
  reportState();
})()`;

/**
 * 窗口信息接口
 */
export interface WindowInfo {
  windowId: string;
  title: string;
  url: string;
  favicon?: string;
  createdAt: number;
  lastActiveAt: number;
  isActive: boolean;
  isMainApp: boolean;
  isVisible: boolean; // 窗口是否可见（前台/后台模式）
  metadata?: Record<string, any>; // 元数据支持（用于 session 隔离和作用域标识）
  /** 当前生效的逻辑视口；由 getWindowList 派生，不参与创建入参。 */
  viewport?: BrowserViewportSize;
}

/**
 * 单个 tab 的视口状态。
 *
 * desired 是唯一权威：undefined 表示跟随宿主/自适应尺寸。revision 用于
 * 丢弃并发 apply 的旧结果；mutation 串行化同一 tab 的所有 controller 调用。
 */
interface TabViewportState {
  desired?: BrowserViewportSize;
  source: "default" | "agent" | "renderer";
  revision: number;
  backgroundFallback?: BrowserViewportSize;
  natural?: BrowserViewportSize;
  mutation: Promise<void>;
}

export type { DownloadRecord };

/**
 * 浏览器 Webview 管理器（基于主窗口内 <webview> 标签）
 *
 * 不再创建独立 BrowserWindow，而是在主窗口的前端渲染层中创建 <webview> 元素。
 * 主进程通过 mainWindow.webContents 的 did-attach-webview 事件获取 webview 的 WebContents。
 * 显隐通过 IPC 通知前端切换 CSS（visibility: hidden + z-index），不销毁 DOM 以保留渲染进度。
 */
export class BrowserWebviewManager {
  private mainWindow: BrowserWindow | null = null;
  private webviews = new Map<
    string,
    {
      webContents?: WebContents;
      info: WindowInfo;
      consoleLogs: string[];
      partition: string;
    }
  >();
  private maxWindows: number = Infinity;
  private nextWindowId = 1;

  // FIFO 队列：createWindow 按顺序 push，did-attach-webview 按顺序 shift
  private pendingAttachQueue: string[] = [];
  // windowId → { resolve, reject, timer }，did-attach-webview 时 resolve
  private pendingResolvers = new Map<
    string,
    { resolve: (wc: WebContents) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  // guest → 主进程的指针锁状态监听只注册一次
  private pointerLockIpcRegistered = false;
  // 当前处于 Pointer Lock / HTML 全屏的窗口，用于 Esc 兜底与状态清理
  private pointerLockedWindows = new Set<string>();
  private fullscreenWindows = new Set<string>();

  // 截图/CDP 动作的临时可渲染租约：引用计数 + TTL，避免卡死的调用方永久留下透明页
  private readonly renderableLeases = new RenderableLease({
    ttlMs: 45_000,
    onChange: (windowId, active) => {
      this.sendWebviewRenderable(windowId, active);
      if (!active) this.restoreHostFocusIfGuestFocused(windowId);
    },
  });

  // JS 原生弹窗跟踪：交给模型决策（getDialog/handleDialog），弹窗事件写入控制台日志
  readonly dialogs = new BrowserDialogTracker((windowId, type, message) => {
    this.appendDialogLog(windowId, type, message);
  });

  // 下载记录：will-download 自动落盘系统 Downloads 并登记
  readonly downloads = new BrowserDownloadTracker();

  // window.open 路由回调：由 BrowserAutomationService 注入（开新标签）
  onOpenInNewTab: ((url: string, originWindowId: string) => void) | null = null;

  // 托盘隐藏窗口的截图 presentation 也要共享：并发截图不能互相 hide/恢复 opacity
  private screenshotPresentation: {
    presentation: TransparentPresentation;
    count: number;
    timer?: ReturnType<typeof setTimeout>;
  } | null = null;

  /** per-tab 逻辑视口状态；desired 是唯一权威。 */
  private readonly viewportStates = new Map<string, TabViewportState>();
  /** 只负责把视口写进 guest 的 device metrics；重放/fallback 在 manager 内。 */
  private readonly viewportController: BrowserViewportController;

  constructor(
    _maxWindows?: number,
    viewportController: BrowserViewportController = new ElectronDeviceEmulationController(),
  ) {
    // 参数已忽略，不再限制窗口数量
    this.viewportController = viewportController;
  }

  /**
   * 绑定主窗口，监听 did-attach-webview 事件
   */
  attachMainWindow(mainWindow: BrowserWindow): void {
    this.mainWindow = mainWindow;

    if (!this.pointerLockIpcRegistered) {
      this.pointerLockIpcRegistered = true;
      ipcMain.on("browser:pointer-lock-state", (event, state) => {
        const windowId = this.getWindowIdByWebContentsId(event.sender.id);
        if (!windowId) return;
        const locked = !!state?.locked;
        const fullscreen = !!state?.fullscreen;
        if (locked) {
          this.pointerLockedWindows.add(windowId);
        } else {
          this.pointerLockedWindows.delete(windowId);
        }
        if (fullscreen) {
          this.fullscreenWindows.add(windowId);
        } else {
          this.fullscreenWindows.delete(windowId);
        }
        this.sendPointerLockStateToHost(windowId, locked, fullscreen);
      });
    }

    mainWindow.webContents.on(
      "did-attach-webview",
      (_event: any, webviewWC: WebContents) => {
        // 文件面板有独立的 HTML guest，它不能消耗自动化浏览器等待挂接的 FIFO 槽位。
        if (webviewWC.session !== session.fromPartition("persist:browser_shared")) return;
        this.handleWebviewAttach(webviewWC);
      },
    );

    // 前端页面刷新时，所有 <webview> DOM 元素销毁，需清理 Manager 中的残留记录
    // 仅在真正离开应用页面时才清理（刷新/导航到非 app URL）
    mainWindow.webContents.on("did-start-navigation", (_e, url, _isInPlace, isMainFrame) => {
      if (!isMainFrame) return;
      // 应用页面：Vite 开发源、特权协议（生产）与旧 file://（兼容）
      const isAppUrl = url.startsWith("http://localhost:5173") ||
                       url.startsWith("guada-app://app/") ||
                       url.startsWith("file://") ||
                       url === "about:blank";
      if (!isAppUrl) {
        this.handleFrontendReload();
      }
    });

    log.info("BrowserWebviewManager attached to main window");
  }

  /**
   * 前端刷新/导航时的清理：
   * 所有 <webview> DOM 元素已销毁，清除 Manager 中的 webContents 引用，
   * 保留窗口元数据（webview 可由前端重新创建）。
   * 通知前端同步清空 store。
   */
  private handleFrontendReload(): void {
    if (this.webviews.size === 0 && this.pendingAttachQueue.length === 0) return;
    log.info(`Frontend reloading, clearing ${this.webviews.size} webview records`);

    // reject 所有 pending createWindow Promise
    for (const [windowId, resolver] of this.pendingResolvers) {
      clearTimeout(resolver.timer);
      resolver.reject(new Error("Frontend reloaded, webview creation aborted"));
    }
    this.pendingResolvers.clear();
    this.pendingAttachQueue.length = 0;
    this.pointerLockedWindows.clear();
    this.fullscreenWindows.clear();
    this.renderableLeases.releaseAll();
    this.releaseScreenshotPresentation();
    this.dialogs.disposeAll();
    this.downloads.disposeAll();
    for (const entry of this.webviews.values()) {
      if (entry.webContents) this.viewportController.dispose(entry.webContents);
    }
    this.viewportStates.clear();

    this.webviews.clear();
  }

  /**
   * 处理 webview attach 事件：FIFO 队列取出 windowId，设置事件监听
   *
   * IPC 事件有序、Vue v-for 有序、Electron attach 有序 → FIFO 顺序可靠
   */
  private handleWebviewAttach(webviewWC: WebContents): void {
    const windowId = this.pendingAttachQueue.shift();

    if (!windowId) {
      log.warn(
        `did-attach-webview: no pending window in queue for webContentsId ${webviewWC.id}`,
      );
      return;
    }

    const wv = this.webviews.get(windowId);
    if (!wv) {
      log.warn(`did-attach-webview: windowId ${windowId} not in webviews map`);
      return;
    }

    wv.webContents = webviewWC;

    log.info(
      `Webview attached for window ${windowId}, webContentsId: ${webviewWC.id}`,
    );

    this.setupWebviewEvents(webviewWC, windowId);

    // resolve createWindow() 的 Promise
    const resolver = this.pendingResolvers.get(windowId);
    if (resolver) {
      clearTimeout(resolver.timer);
      this.pendingResolvers.delete(windowId);
      resolver.resolve(webviewWC);
    }

    // attach 是重放 desired viewport 的唯一可靠起点；后续 dom-ready /
    // did-finish-load 会再幂等重放一次，覆盖首屏 reflow。
    void this.replayTabViewport(windowId, "attach").catch((error: unknown) => {
      log.warn(
        `[browser-viewport] attach replay failed window=${windowId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  }

  /**
   * 为 webview WebContents 设置所有事件监听
   */
  private setupWebviewEvents(webviewWC: WebContents, windowId: string): void {
    const wv = this.webviews.get(windowId);
    if (!wv) return;

    // 控制台日志内存缓存
    const logs = wv.consoleLogs;
    logs.length = 0;

    webviewWC.on("console-message", (event: any) => {
      const level = typeof event?.level === "string" ? event.level : "log";
      const message = event?.message ?? "";
      if (!message) return;
      const line = `[${level}] ${message}`;
      logs.push(line);
      if (logs.length > 200) logs.shift();
    });

    let mainFrameLoadFailed = false;

    // 新的主框架导航开始后，允许正常页面在完成时重新注入脚本。
    // Chromium 的内部错误页不会可靠地反映在 getURL() 中，因此不能只靠 URL 判断。
    webviewWC.on(
      "did-start-navigation",
      (_event, navigationUrl, _isInPlace, isMainFrame) => {
        if (isMainFrame && !navigationUrl.startsWith("chrome-error://")) {
          mainFrameLoadFailed = false;
        }
        if (isMainFrame) {
          // 导航会销毁旧文档，指针锁/全屏状态随之失效
          this.pointerLockedWindows.delete(windowId);
          this.fullscreenWindows.delete(windowId);
          this.sendPointerLockStateToHost(windowId, false, false);
        }
      },
    );

    // 导航开始时清空上一页的日志（did-start-loading 在整个加载周期只触发一次，不会因重定向重复）
    webviewWC.on("did-start-loading", () => {
      logs.length = 0;
    });

    // 在 guest 页面上下文中读取 favicon 并转换为 data URL，复用目标页面的 session/cookie。
    webviewWC.on("page-favicon-updated", (_event, favicons) => {
      log.info(
        `[Favicon] event window=${windowId} pageUrl=${webviewWC.getURL()} candidates=${Array.isArray(favicons) ? favicons.length : 0}`,
      );
      this.updateFaviconFromPage(webviewWC, windowId, favicons);
    });

    // 设置 Edge User Agent
    const edgeUserAgent =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36 Edg/146.0.0.0";
    webviewWC.setUserAgent(edgeUserAgent);
    log.info(`Custom User Agent set to Edge for webview ${windowId}`);

    // 拦截新窗口请求：永远不让 Chromium 开真实新窗。
    // 白名单 URL 路由到新内部标签（与主流浏览器习惯一致，原页面保留）；
    // 发起标签没有 createdBy（用户手动打开）或路由失败时降级为当前页导航。
    installWindowOpenHandler(webviewWC, windowId, {
      onOpenInNewTab: (url, originWindowId) =>
        this.onOpenInNewTab ? this.onOpenInNewTab(url, originWindowId) : false,
    });

    // 宿主释放键。before-input-event 在页面之前触发，即使页面启用了
    // Keyboard Lock 也能可靠拦截。
    webviewWC.on("before-input-event", (event, input) => {
      const isReleaseCombo =
        input.code === RELEASE_SHORTCUT_CODE &&
        input.control &&
        input.alt &&
        !input.shift &&
        !input.meta;

      if (isReleaseCombo) {
        event.preventDefault();
        if (input.type === "keyDown" && !input.isAutoRepeat) {
          log.info(`Window ${windowId} release shortcut pressed`);
          void this.releaseInput(windowId, { focusHost: true });
        }
        return;
      }

      if (
        input.type === "keyDown" &&
        !input.isAutoRepeat &&
        input.key === "Escape" &&
        (this.pointerLockedWindows.has(windowId) ||
          this.fullscreenWindows.has(windowId))
      ) {
        // 不 preventDefault：页面仍能收到 Esc（游戏暂停菜单等），
        // 但宿主保证指针锁/全屏被释放。
        void this.releaseInput(windowId, { focusHost: true });
      }
    });

    // 尽早安装输入守卫，防止页面在宿主释放后立刻重新 requestPointerLock。
    webviewWC.on("dom-ready", () => {
      this.installInputGuard(webviewWC);
      void this.replayTabViewport(windowId, "dom-ready").catch((error: unknown) => {
        log.warn(
          `[browser-viewport] dom-ready replay failed window=${windowId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
    });
    webviewWC.on("did-frame-finish-load", () =>
      this.installInputGuard(webviewWC),
    );

    // 监听导航完成 — 注入新标签页内容（反检测脚本已通过 CDP addScriptToEvaluateOnNewDocument 预注册）
    webviewWC.on("did-finish-load", () => {
      const w = this.webviews.get(windowId);
      if (w) {
        w.info.url = webviewWC.getURL();
      }
      const currentUrl = webviewWC.getURL();

      // 文档提交后重放一次视口；导航/首帧/renderer 恢复都以这里为准。
      void this.handleTabLoaded(windowId, "did-finish-load").catch((error: unknown) => {
        log.warn(
          `[browser-viewport] finish-load replay failed window=${windowId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });

      // 注入新建标签页内容
      if (currentUrl === "about:newtab" || currentUrl === "about:blank") {
        this.injectNewTabPage(webviewWC);
        return;
      }
    });

    // 加载失败只记录并通知前端，不在回调内取消或重入导航。
    // Chromium 仍可能在 did-fail-load 后完成内部错误页处理，回调内 loadURL 会造成导航重入。
    webviewWC.on(
      "did-fail-load",
      (
        _event: Electron.Event,
        errorCode: number,
        errorDescription: string,
        validatedURL: string,
        isMainFrame: boolean,
      ) => {
        if (!isMainFrame) return;
        mainFrameLoadFailed = true;
        log.error(
          `Window ${windowId} webview failed to load: ${errorCode} - ${errorDescription}`,
        );
        if (this.mainWindow && !this.mainWindow.isDestroyed()) {
          this.mainWindow.webContents.send("window-navigation-error", {
            windowId,
            errorCode,
            errorDescription,
            validatedURL,
            url: webviewWC.getURL(),
          });
        }
      },
    );

    // beforeunload：Electron 不会把它作为 JS 弹窗暴露给 CDP（默认按 will-prevent-unload
    // 策略处理），这里只记录到控制台日志，让模型能解释「点了链接但 URL 没变」。
    webviewWC.on("will-prevent-unload", () => {
      this.appendDialogLog(
        windowId,
        "beforeunload",
        "navigation prevented by page (Electron does not surface beforeunload as a JS dialog)",
      );
    });

    // 监听 webview 崩溃
    (webviewWC as any).on(
      "render-process-gone",
      (_event: any, details: any) => {
        log.error(
          `Window ${windowId} webview render process gone, reason=${details?.reason}, exitCode=${details?.exitCode}`,
        );
        this.pointerLockedWindows.delete(windowId);
        this.fullscreenWindows.delete(windowId);
        this.sendPointerLockStateToHost(windowId, false, false);
      },
    );

    log.info(`Window ${windowId} webview webContentsId: ${webviewWC.id}`);

    // JS 原生弹窗交给模型决策（getDialog/handleDialog）；setup 是异步的，
    // 失败只记日志——弹窗跟踪缺失时动作层 probe 探不到，行为退化为页面真实弹窗。
    if (process.env.GUADA_DISABLE_DIALOG_TRACKING !== "1") {
      void this.dialogs.setup(webviewWC, windowId).catch((error: any) => {
        log.warn(`Dialog tracking setup failed for ${windowId}: ${error?.message || error}`);
      });
    }

    // 下载：自动落盘系统 Downloads，登记记录供 tab.waitForDownload/downloads 查询
    this.downloads.setup(webviewWC, windowId);

    // 设置右键菜单
    this.setupContextMenu(webviewWC, windowId);

    // 监听 webview 销毁（前端刷新或关闭标签时 DOM 元素移除）
    // 直接删除 entry，防止 getWindowList()/getCurrentTabId() 返回已销毁的 windowId
    webviewWC.once("destroyed", () => {
      this.pointerLockedWindows.delete(windowId);
      this.fullscreenWindows.delete(windowId);
      this.renderableLeases.releaseAll(windowId);
      this.viewportController.dispose(webviewWC);
      this.viewportStates.delete(windowId);
      this.dialogs.dispose(windowId);
      this.downloads.dispose(windowId);
      if (this.webviews.delete(windowId)) {
        log.info(`Window ${windowId} destroyed, entry removed`);
      }
    });
  }

  /** 等待该标签的下一个下载完成；已有 pending 记录时立即返回。超时返回 null。 */
  waitForDownload(windowId: string, timeoutMs: number, signal?: AbortSignal): Promise<DownloadRecord | null> {
    return this.downloads.wait(windowId, timeoutMs, signal);
  }

  /** 最近的下载记录（新→旧，最多 limit 条）。 */
  listDownloads(windowId?: string, limit = 20): DownloadRecord[] {
    return this.downloads.list(windowId, limit);
  }

  /**
   * 获取 WebContents 下所有未销毁的 frame（含主 frame 与 iframe）。
   */
  private getFrames(webContents: WebContents): Electron.WebFrameMain[] {
    try {
      return webContents.mainFrame.framesInSubtree.filter((frame) => {
        try {
          return !frame.isDestroyed();
        } catch {
          return false;
        }
      });
    } catch {
      return [];
    }
  }

  /**
   * 在指定 frame 执行脚本，吞掉同步异常与异步 rejection。
   * 跨域 frame、正在导航的 frame、已销毁的 frame 都可能失败。
   */
  private executeInFrame(
    frame: Electron.WebFrameMain,
    script: string,
    userGesture = false,
  ): Promise<unknown> {
    try {
      return frame.executeJavaScript(script, userGesture).catch(() => undefined);
    } catch {
      return Promise.resolve(undefined);
    }
  }

  /**
   * 在所有 frame 安装输入守卫：宿主释放后阻止页面立即重新锁定，
   * 直到下一次真实用户 pointerdown。
   */
  private installInputGuard(webContents: WebContents): void {
    if (webContents.isDestroyed()) return;
    for (const frame of this.getFrames(webContents)) {
      void this.executeInFrame(frame, INPUT_GUARD_SCRIPT);
    }
  }

  /**
   * 强制释放窗口内的鼠标/键盘捕获。
   * 遍历主 frame 与所有 iframe，兼容游戏嵌在 iframe 里的场景。
   */
  async releaseInput(
    windowId: string,
    options: { focusHost?: boolean } = {},
  ): Promise<boolean> {
    const wv = this.webviews.get(windowId);
    const webContents = wv?.webContents;
    if (!webContents || webContents.isDestroyed()) return false;

    // 先清状态，保证预览区提示立即消失
    this.pointerLockedWindows.delete(windowId);
    this.fullscreenWindows.delete(windowId);
    this.sendPointerLockStateToHost(windowId, false, false);

    const frames = this.getFrames(webContents);
    await Promise.race([
      Promise.allSettled(
        frames.map((frame) => this.executeInFrame(frame, RELEASE_INPUT_SCRIPT)),
      ),
      new Promise<void>((resolve) => setTimeout(resolve, 600)),
    ]);

    if (options.focusHost && this.mainWindow && !this.mainWindow.isDestroyed()) {
      try {
        this.mainWindow.focus();
        this.mainWindow.webContents.focus();
      } catch {
        // 窗口可能正在销毁
      }
    }

    log.info(`Window ${windowId} input released`);
    return true;
  }

  /** 将 guest 的指针锁/全屏状态转发给宿主渲染进程 */
  private sendPointerLockStateToHost(
    windowId: string,
    locked: boolean,
    fullscreen: boolean,
  ): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      try {
        this.mainWindow.webContents.send("browser:pointer-lock-changed", {
          windowId,
          locked,
          fullscreen,
        });
      } catch {
        // 窗口/渲染进程正在销毁
      }
    }
  }

  /**
   * 将页面 favicon 在 guest session 内转换为 data URL，避免主窗口直接请求目标站点图标。
   */
  private updateFaviconFromPage(
    webContents: WebContents,
    windowId: string,
    favicons: string[],
  ): void {
    const wv = this.webviews.get(windowId);
    if (!wv || webContents.isDestroyed() || !favicons?.length) return;

    const candidates = [...favicons]
      .map((icon) => {
        try {
          return new URL(icon, webContents.getURL()).href;
        } catch {
          return null;
        }
      })
      .filter((icon): icon is string => Boolean(icon));

    if (!candidates.length) {
      log.warn(`[Favicon] no valid candidates window=${windowId}`);
      return;
    }

    log.info(
      `[Favicon] normalized window=${windowId} candidates=${candidates.map((candidate) => {
        try {
          const parsed = new URL(candidate);
          return `${parsed.origin}${parsed.pathname}`;
        } catch {
          return "invalid";
        }
      }).join(" | ")}`,
    );

    const pageUrl = webContents.getURL();
    const guestSession = webContents.session as Electron.Session & {
      fetch?: (input: string, init?: RequestInit) => Promise<Response>;
    };

    (async () => {
      for (const [index, candidate] of candidates.entries()) {
        try {
          log.info(`[Favicon] fetch start window=${windowId} index=${index} url=${candidate}`);
          if (candidate.startsWith("data:image/")) {
            log.info(`[Favicon] data candidate accepted window=${windowId} index=${index}`);
            return candidate;
          }
          if (!guestSession.fetch) {
            log.warn(`[Favicon] session.fetch unavailable window=${windowId}`);
            return null;
          }

          const response = await guestSession.fetch(candidate, {
            credentials: "include",
            headers: { Referer: pageUrl },
          });
          const contentType = response.headers.get("content-type") || "";
          log.info(
            `[Favicon] fetch response window=${windowId} index=${index} status=${response.status} ok=${response.ok} mime=${contentType}`,
          );
          if (!response.ok) continue;
          if (!contentType.startsWith("image/")) continue;

          const buffer = Buffer.from(await response.arrayBuffer());
          log.info(`[Favicon] response bytes window=${windowId} index=${index} bytes=${buffer.length}`);
          if (buffer.length === 0) continue;
          return `data:${contentType.split(";", 1)[0]};base64,${buffer.toString("base64")}`;
        } catch (error: any) {
          log.warn(
            `[Favicon] fetch failed window=${windowId} index=${index} error=${error?.message || String(error)}`,
          );
        }
      }
      log.warn(`[Favicon] all candidates failed window=${windowId}`);
      return null;
    })().then((favicon) => {
      const current = this.webviews.get(windowId);
      if (!current || webContents.isDestroyed()) {
        log.warn(`[Favicon] result discarded window=${windowId} reason=window-destroyed`);
        return;
      }
      if (webContents.getURL() !== pageUrl) {
        log.warn(`[Favicon] result discarded window=${windowId} reason=navigated old=${pageUrl} current=${webContents.getURL()}`);
        return;
      }
      if (typeof favicon !== "string") {
        log.warn(`[Favicon] no data URL produced window=${windowId}`);
        return;
      }
      current.info.favicon = favicon;
      log.info(`[Favicon] data URL ready window=${windowId} chars=${favicon.length}`);
      if (this.mainWindow && !this.mainWindow.isDestroyed()) {
        this.mainWindow.webContents.send("window-favicon-updated", {
          windowId,
          favicon,
        });
        log.info(`[Favicon] IPC sent window=${windowId}`);
      } else {
        log.warn(`[Favicon] IPC skipped window=${windowId} reason=main-window-unavailable`);
      }
    }).catch((error) => {
      log.warn(`[Favicon] conversion failed window=${windowId} error=${error?.message || String(error)}`);
    });
  }

  /**
   * 获取 browser-preload.js 的 file:// URL
   */
  private getBrowserPreloadUrl(): string {
    const preloadPath = path.join(__dirname, "browser-preload.js");
    return url.pathToFileURL(preloadPath).href;
  }

  /**
   * 创建新的 webview 窗口
   * 通过 IPC 通知前端创建 <webview> 元素，主进程等待 did-attach-webview 事件
   * Promise 在 webview attach 完成后才 resolve，前端调用方可直接使用结果
   */
  async createWindow(
    url?: string,
    metadata?: Record<string, any>,
  ): Promise<WindowInfo> {
    if (!this.mainWindow) {
      throw new Error("Main window not initialized");
    }

    const windowId = `win_${this.nextWindowId++}`;
    const partition = "persist:browser_shared";

    log.info(`Creating new webview window: ${windowId}`);

    const sharedSession = session.fromPartition(partition, { cache: true });
    // 权限治理：共享 session 首次创建时注册 fail-closed handler（模块内防重）
    applyBrowserPermissionPolicy(sharedSession, "browser_shared");

    const now = Date.now();
    const windowInfo: WindowInfo = {
      windowId,
      title: url || "New Window",
      url: url || "about:blank",
      createdAt: now,
      lastActiveAt: now,
      isActive: false,
      isMainApp: false,
      isVisible: false,
      metadata,
    };

    this.webviews.set(windowId, {
      info: windowInfo,
      consoleLogs: [],
      partition,
    });

    // Agent 创建的 tab 固定 1280×720（与人类预览偏好解耦）；人类 tab 跟随
    // renderer 投影/自适应，主进程先不落 desired。
    const initialViewport =
      metadata?.openedBy === "user"
        ? undefined
        : { ...DEFAULT_AGENT_BROWSER_VIEWPORT };
    this.viewportStates.set(windowId, {
      desired: initialViewport,
      source: initialViewport ? "default" : "renderer",
      revision: 0,
      mutation: Promise.resolve(),
    });

    // 入队等待 did-attach-webview 匹配
    this.pendingAttachQueue.push(windowId);

    // 通知前端创建 <webview> 元素
    this.mainWindow.webContents.send("browser:create-webview", {
      windowId,
      partition,
      url: url || "about:blank",
      preloadUrl: this.getBrowserPreloadUrl(),
      metadata,
      viewport: initialViewport ?? null,
    });

    log.info(`Webview window created: ${windowId} (total: ${this.webviews.size})`);

    // 等待 did-attach-webview 事件 resolve（10s 超时）
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingResolvers.delete(windowId);
        // 从队列中移除超时的 windowId
        const idx = this.pendingAttachQueue.indexOf(windowId);
        if (idx !== -1) this.pendingAttachQueue.splice(idx, 1);
        reject(new Error(`Webview attach timeout for ${windowId}`));
      }, 10000);

      this.pendingResolvers.set(windowId, {
        resolve: () => resolve(),
        reject,
        timer,
      });
    }).catch((err) => {
      // attach 超时：清理记录，向上抛出
      this.webviews.delete(windowId);
      this.viewportStates.delete(windowId);
      log.error(err.message);
      throw err;
    });

    return windowInfo;
  }

  /**
   * 关闭窗口
   */
  async closeWindow(windowId: string): Promise<boolean> {
    const wv = this.webviews.get(windowId);
    if (!wv) {
      // 可能在 pending 状态（attach 未完成）就被关闭
      const idx = this.pendingAttachQueue.indexOf(windowId);
      if (idx !== -1) this.pendingAttachQueue.splice(idx, 1);
      const resolver = this.pendingResolvers.get(windowId);
      if (resolver) {
        clearTimeout(resolver.timer);
        this.pendingResolvers.delete(windowId);
      }
      return false;
    }

    log.info(`🗑️ Closing webview window: ${windowId}`);

    // 销毁 guest 前先撤销截图租约并释放指针锁/全屏
    this.renderableLeases.releaseAll(windowId);
    void this.releaseInput(windowId, { focusHost: false }).catch(() => {});

    try {
      // 通知前端销毁 <webview> 元素
      if (this.mainWindow && !this.mainWindow.isDestroyed()) {
        this.mainWindow.webContents.send("browser:destroy-webview", {
          windowId,
        });
      }

      if (wv.webContents) this.viewportController.dispose(wv.webContents);
      this.viewportStates.delete(windowId);
      this.webviews.delete(windowId);

      return true;
    } catch (error) {
      log.error(`Error closing webview window ${windowId}:`, error);
      return false;
    }
  }

  /**
   * 获取所有窗口列表
   */
  getWindowList(): WindowInfo[] {
    return Array.from(this.webviews.values())
      .filter(
        ({ webContents }) => webContents && !webContents.isDestroyed(),
      )
      .map(({ info, webContents }) => {
        const viewport = this.getTabViewport(info.windowId);
        if (webContents && !webContents.isDestroyed()) {
          return {
            ...info,
            viewport,
            url: webContents.getURL() || info.url,
            title: webContents.getTitle() || info.title,
          };
        }
        return { ...info, viewport };
      });
  }

  /**
   * 获取指定窗口的 WebContents
   */
  getWebContents(windowId: string): WebContents | null {
    const wv = this.webviews.get(windowId);
    if (!wv) return null;
    if (wv.webContents && !wv.webContents.isDestroyed()) {
      return wv.webContents;
    }
    return null;
  }

  /**
   * 等待并获取指定窗口的 webview WebContents
   */
  async getWebviewWebContents(
    windowId: string,
    timeoutMs: number = 10000,
  ): Promise<WebContents | null> {
    const wv = this.webviews.get(windowId);
    if (!wv) return null;
    if (wv.webContents && !wv.webContents.isDestroyed()) {
      return wv.webContents;
    }

    // 等待 did-attach-webview 设置 webContents
    const pollInterval = 50;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, pollInterval));
      const w = this.webviews.get(windowId);
      if (w?.webContents && !w.webContents.isDestroyed()) {
        return w.webContents;
      }
    }
    log.warn(
      `getWebviewWebContents: webview not attached for window ${windowId} after ${timeoutMs}ms`,
    );
    return null;
  }

  /**
   * 获取指定窗口的外壳 WebContents（兼容接口，返回 webview 的 WebContents）
   */
  getShellWebContents(windowId: string): WebContents | null {
    return this.getWebContents(windowId);
  }

  /**
   * 根据 WebContents ID 查找对应的窗口 ID
   */
  getWindowIdByWebContentsId(webContentsId: number): string | null {
    for (const [windowId, wv] of this.webviews.entries()) {
      try {
        if (
          wv.webContents &&
          !wv.webContents.isDestroyed() &&
          wv.webContents.id === webContentsId
        ) {
          return windowId;
        }
      } catch {
        // webContents 可能已失效
      }
    }
    return null;
  }

  /**
   * 获取指定窗口的元数据
   */
  getWindowMetadata(windowId: string): Record<string, any> | undefined {
    const wv = this.webviews.get(windowId);
    return wv ? wv.info.metadata : undefined;
  }

  /** 获取指定窗口的控制台日志 */
  getConsoleLogs(windowId: string): string[] {
    const wv = this.webviews.get(windowId);
    return wv ? wv.consoleLogs : [];
  }

  /** 清空指定窗口的控制台日志 */
  clearConsoleLogs(windowId: string): void {
    const wv = this.webviews.get(windowId);
    if (wv) wv.consoleLogs.length = 0;
  }

  async closeAllWindows(): Promise<void> {
    this.renderableLeases.releaseAll();
    this.releaseScreenshotPresentation();
    this.dialogs.disposeAll();
    this.downloads.disposeAll();
    const windowIds = Array.from(this.webviews.keys());
    for (const windowId of windowIds) {
      await this.closeWindow(windowId);
    }
  }

  /**
   * 清空所有浏览器自动化 session 数据（cookie、localStorage、indexedDB、缓存等）
   * 关闭所有 webview 窗口后清理共享 partition 数据
   * 不影响主程序的默认 session
   */
  async clearAllBrowserData(): Promise<void> {
    log.info("Clearing all browser automation session data...");

    // 先关闭所有窗口（销毁 webview DOM，释放 session 引用）
    await this.closeAllWindows();

    // 清理共享 session 的全部存储数据
    const sharedSession = session.fromPartition("persist:browser_shared", {
      cache: true,
    });
    await sharedSession.clearStorageData({
      storages: [
        "cookies",
        "filesystem",
        "indexdb",
        "localstorage",
        "shadercache",
        "websql",
        "serviceworkers",
        "cachestorage",
      ],
    });
    await sharedSession.clearCache();

    log.info("All browser shared session data cleared");
  }

  /**
   * 设置窗口为置顶悬浮模式（webview 架构下为 no-op）
   */
  setAlwaysOnTop(_windowId: string, _alwaysOnTop: boolean): void {
    // webview 架构下不适用，保留接口兼容
    log.warn("setAlwaysOnTop is not supported in webview architecture");
  }

  /**
   * 临时设置 webview 可渲染（窗口内透明表面，不改变 activeWindowId）。
   *
   * 语义是租约而不是裸 boolean：多次 true 引用计数累加，false 递减，
   * 归零才真正撤销；45s TTL 兜底调用方挂死。前端会同时关闭该页的命中测试，
   * 因此渲染期间也不会吞掉应用点击。
   */
  setWebviewRenderable(windowId: string, renderable: boolean): void {
    if (renderable) {
      this.renderableLeases.acquire(windowId);
    } else {
      this.renderableLeases.release(windowId);
    }
  }

  /** 强制撤销某个窗口（或全部）的临时可渲染租约。 */
  releaseWebviewRenderable(windowId?: string): void {
    this.renderableLeases.releaseAll(windowId);
  }

  private sendWebviewRenderable(windowId: string, renderable: boolean): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send("browser:set-webview-renderable", {
        windowId,
        renderable,
      });
    }
  }

  /**
   * 后台页曾通过 sendInputEvent 路径拿过焦点；租约结束时若它仍持有焦点，
   * 把焦点还给宿主。只在主窗口本来就有焦点时做，避免把用户从别的应用抢回来。
   */
  private restoreHostFocusIfGuestFocused(windowId: string): void {
    const wv = this.webviews.get(windowId);
    const guest = wv?.webContents;
    const win = this.mainWindow;
    if (!guest || guest.isDestroyed()) return;
    if (wv?.info.isVisible) return;
    if (!win || win.isDestroyed() || !win.isFocused()) return;
    try {
      if (guest.isFocused()) win.webContents.focus();
    } catch {
      // 窗口/guest 正在销毁
    }
  }

  /** 当前未处理的 JS 弹窗（无则 null）。 */
  getPendingDialog(windowId: string): PendingDialog | null {
    return this.dialogs.get(windowId);
  }

  async handleDialog(
    windowId: string,
    accept: boolean,
    promptText?: string,
  ): Promise<{ ok: true; handled: boolean }> {
    return this.dialogs.handle(windowId, accept, promptText);
  }

  /** 有残留弹窗时静默关闭；导航/脚本结束兜底。 */
  async dismissPendingDialogs(windowId: string): Promise<void> {
    await this.dialogs.dismissAll(windowId);
  }

  /** 主窗口是否处于用户可见、可交互的前台状态。 */
  isHostForeground(): boolean {
    const win = this.mainWindow;
    if (!win || win.isDestroyed()) return false;
    return win.isVisible() && win.isFocused() && !win.isMinimized();
  }

  getHostWebContents(): WebContents | null {
    const win = this.mainWindow;
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return null;
    return win.webContents;
  }

  /**
   * 窗口隐藏到托盘时，为截图临时建立一次不可见的窗口 presentation。
   * 可见/最小化窗口返回 undefined（最小化不做透明激活）。
   */
  acquireScreenshotPresentation(): TransparentPresentation | undefined {
    const win = this.mainWindow;
    if (!win || win.isDestroyed()) return undefined;

    let entry = this.screenshotPresentation;
    if (!entry) {
      const presentation = acquireTransparentPresentation(win, {
        hideTaskbar: process.platform === "win32",
        log: (message) => log.warn(message),
      });
      if (!presentation) return undefined;
      entry = { presentation, count: 0 };
      this.screenshotPresentation = entry;
    }

    entry.count += 1;
    this.resetScreenshotPresentationTimer(entry);
    let released = false;
    const current = entry;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.releaseScreenshotPresentationEntry(current);
      },
    };
  }

  /** 强制结束托盘截图 presentation（窗口关闭/前端重载/退出时）。 */
  releaseScreenshotPresentation(): void {
    const entry = this.screenshotPresentation;
    if (!entry) return;
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    this.screenshotPresentation = null;
    entry.presentation.release();
  }

  private releaseScreenshotPresentationEntry(entry: {
    presentation: TransparentPresentation;
    count: number;
    timer?: ReturnType<typeof setTimeout>;
  }): void {
    if (this.screenshotPresentation !== entry) return;
    entry.count = Math.max(0, entry.count - 1);
    if (entry.count > 0) return;
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    this.screenshotPresentation = null;
    entry.presentation.release();
  }

  private resetScreenshotPresentationTimer(entry: {
    presentation: TransparentPresentation;
    count: number;
    timer?: ReturnType<typeof setTimeout>;
  }): void {
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      if (this.screenshotPresentation !== entry) return;
      log.warn("[screenshot-presentation] ttl expired, releasing hidden presentation");
      entry.count = 0;
      this.screenshotPresentation = null;
      entry.presentation.release();
    }, 20_000);
    if (typeof (entry.timer as { unref?: () => void }).unref === "function") {
      (entry.timer as { unref: () => void }).unref();
    }
  }

  /**
   * 纯通知：把当前生效视口同步给 owner renderer。
   * 只用于 main → renderer 的视觉 frame 同步，不改变主进程 desired state。
   */
  setWebviewViewport(windowId: string, width: number, height: number): void {
    const state = this.viewportStates.get(windowId);
    this.sendWebviewViewport(windowId, { width, height }, state?.revision ?? 0, "agent");
  }

  /**
   * 设置某个 tab 的逻辑视口。主进程 desired state 是唯一权威：
   * 先写 desired/revision，再串行应用 controller，最后通知 renderer。
   * 不依赖 webview 是否已 attach；attach 后会重放。
   */
  async setTabViewport(
    windowId: string,
    viewport: BrowserViewportSize,
    source: "default" | "agent" | "renderer" = "agent",
  ): Promise<BrowserViewportSize> {
    const candidate = viewport as { width?: unknown; height?: unknown };
    if (!isValidViewportSize(candidate)) {
      throw new Error(
        `Invalid viewport ${String(candidate.width)}x${String(candidate.height)}`,
      );
    }
    const state = this.viewportStates.get(windowId);
    if (!state) {
      throw new Error(`Window ${windowId} not found`);
    }

    const target: BrowserViewportSize = {
      width: candidate.width,
      height: candidate.height,
    };
    state.desired = target;
    state.source = source;
    state.revision += 1;
    state.backgroundFallback = undefined;
    const revision = state.revision;

    const run = async (): Promise<void> => {
      const wc = this.getWebContents(windowId);
      if (!wc) return;
      await this.viewportController.apply(wc, target);
      const current = this.viewportStates.get(windowId);
      if (!current || current.revision !== revision || !current.desired) return;
      this.sendWebviewViewport(windowId, target, revision, source);
    };

    state.mutation = state.mutation.catch(() => undefined).then(run);
    await state.mutation;
    log.info(
      `[browser-viewport] set window=${windowId} ${target.width}x${target.height} source=${source} revision=${revision}`,
    );
    return target;
  }

  /** Renderer 工具栏/自适应回写：viewport=null 表示回到宿主自然尺寸。 */
  async setTabViewportFromRenderer(
    windowId: string,
    viewport: BrowserViewportSize | null,
  ): Promise<BrowserViewportSize | null> {
    if (!this.webviews.has(windowId)) {
      throw new Error(`Window ${windowId} not found`);
    }
    if (viewport === null) {
      await this.clearTabViewport(windowId);
      return null;
    }
    return this.setTabViewport(windowId, viewport, "renderer");
  }

  /** 清除固定视口，回到宿主自然尺寸。 */
  async clearTabViewport(windowId: string): Promise<void> {
    const state = this.viewportStates.get(windowId);
    if (!state) return;

    state.desired = undefined;
    state.source = "renderer";
    state.revision += 1;
    state.backgroundFallback = undefined;
    const revision = state.revision;

    const run = async (): Promise<void> => {
      const wc = this.getWebContents(windowId);
      if (wc) await this.viewportController.clear(wc);
      const current = this.viewportStates.get(windowId);
      if (current && current.revision === revision) {
        await this.rememberNaturalViewport(windowId);
      }
    };

    state.mutation = state.mutation.catch(() => undefined).then(run);
    await state.mutation;
    log.info(`[browser-viewport] cleared window=${windowId}`);
  }

  /** 当前生效的逻辑视口：desired → fallback → natural → 默认 1280×720。 */
  getTabViewport(windowId: string): BrowserViewportSize {
    const state = this.viewportStates.get(windowId);
    if (state?.desired) return { ...state.desired };
    if (state?.backgroundFallback) return { ...state.backgroundFallback };
    if (state?.natural) return { ...state.natural };
    return { ...DEFAULT_AGENT_BROWSER_VIEWPORT };
  }

  /** 是否有显式固定视口（AI setViewportSize / renderer 固定尺寸）。 */
  hasFixedViewport(windowId: string): boolean {
    return Boolean(this.viewportStates.get(windowId)?.desired);
  }

  /**
   * 生命周期钩子：attach / dom-ready / did-finish-load / show 时重放 desired。
   * 只负责把已有状态再写一次，不读取/覆盖它。
   */
  async replayTabViewport(windowId: string, _reason: string): Promise<void> {
    const state = this.viewportStates.get(windowId);
    const wc = this.getWebContents(windowId);
    if (!state || !wc) return;
    if (state.desired) {
      await this.viewportController.apply(wc, state.desired);
      this.sendWebviewViewport(windowId, state.desired, state.revision, state.source);
      return;
    }
    if (state.backgroundFallback) {
      await this.viewportController.apply(wc, state.backgroundFallback);
    }
  }

  /** 文档提交后：重放 desired；人类/自适应 tab 记录自然尺寸供 tabs.list 使用。 */
  private async handleTabLoaded(windowId: string, _reason: string): Promise<void> {
    const state = this.viewportStates.get(windowId);
    const wc = this.getWebContents(windowId);
    if (!state || !wc) return;
    if (state.desired) {
      await this.viewportController.apply(wc, state.desired);
      this.sendWebviewViewport(windowId, state.desired, state.revision, state.source);
      return;
    }
    if (state.backgroundFallback) {
      await this.viewportController.apply(wc, state.backgroundFallback);
      return;
    }
    await this.rememberNaturalViewport(windowId);
  }

  private async readGuestViewport(windowId: string): Promise<BrowserViewportSize | null> {
    const wc = this.getWebContents(windowId);
    if (!wc) return null;
    try {
      const value = await withTimeout(
        wc.executeJavaScript(
          "({ width: window.innerWidth, height: window.innerHeight })",
          true,
        ),
        1500,
        "readGuestViewport",
      );
      const width = Number(value?.width);
      const height = Number(value?.height);
      if (
        Number.isFinite(width) &&
        Number.isFinite(height) &&
        width > 0 &&
        height > 0
      ) {
        return { width: Math.round(width), height: Math.round(height) };
      }
    } catch {
      // 隐藏/销毁中的 guest 读不到尺寸；由 fallback 兜底。
    }
    return null;
  }

  private async rememberNaturalViewport(windowId: string): Promise<void> {
    const state = this.viewportStates.get(windowId);
    if (!state) return;
    const natural = await this.readGuestViewport(windowId);
    if (natural) state.natural = natural;
  }

  /**
   * 隐藏/0×0 面板：无 desired 时给后台 guest 一个稳定尺寸，避免 innerWidth=0
   * 让页面布局坍缩。tab 回前台时由 clearBackgroundViewportFallback 清除。
   */
  private async ensureBackgroundViewportFallback(windowId: string): Promise<void> {
    const state = this.viewportStates.get(windowId);
    if (!state || state.desired || state.backgroundFallback) return;
    const wc = this.getWebContents(windowId);
    if (!wc) return;

    const natural = await this.readGuestViewport(windowId);
    if (natural) {
      state.natural = natural;
      return;
    }
    // 读取期间可能有用户/AI 的显式视口落地：desired 永远优先，不能再套 fallback。
    if (state.desired || state.backgroundFallback) return;

    const fallback = state.natural ?? { ...DEFAULT_BACKGROUND_BROWSER_VIEWPORT };
    state.backgroundFallback = { ...fallback };
    try {
      if (state.desired) {
        state.backgroundFallback = undefined;
        return;
      }
      await this.viewportController.apply(wc, fallback);
      log.info(
        `[browser-viewport] background fallback window=${windowId} ${fallback.width}x${fallback.height}`,
      );
    } catch (error) {
      state.backgroundFallback = undefined;
      throw error;
    }
  }

  private async clearBackgroundViewportFallback(windowId: string): Promise<void> {
    const state = this.viewportStates.get(windowId);
    const fallback = state?.backgroundFallback;
    if (!state || !fallback || state.desired) return;
    const wc = this.getWebContents(windowId);
    if (!wc) {
      state.backgroundFallback = undefined;
      return;
    }

    await this.viewportController.clear(wc);
    if (state.desired) {
      state.backgroundFallback = undefined;
      return;
    }
    const natural = await this.readGuestViewport(windowId);
    if (state.desired) {
      state.backgroundFallback = undefined;
      return;
    }
    if (natural) {
      state.natural = natural;
      state.backgroundFallback = undefined;
      return;
    }
    // renderer 还没完成可见布局：保留 fallback，避免退回 0×0。
    await this.viewportController.apply(wc, fallback);
  }

  private sendWebviewViewport(
    windowId: string,
    viewport: BrowserViewportSize,
    revision: number,
    source: "default" | "agent" | "renderer",
  ): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send("browser:set-webview-viewport", {
        windowId,
        width: viewport.width,
        height: viewport.height,
        revision,
        source,
      });
    }
  }

  /**
   * 隐藏窗口（后台模式）— 通知前端切换 CSS
   */
  hideWindow(windowId: string): void {
    const wv = this.webviews.get(windowId);
    if (!wv) return;

    wv.info.isVisible = false;
    // 转后台前撤销截图租约，避免透明页继续占用合成资源
    this.renderableLeases.releaseAll(windowId);
    // 隐藏前释放鼠标/键盘捕获，避免后台页面继续锁定输入
    void this.releaseInput(windowId, { focusHost: false }).catch(() => {});
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send("browser:set-webview-visibility", {
        windowId,
        visible: false,
      });
    }
    // 后台 guest 若被面板隐藏成 0×0，给它一个稳定的 fallback 尺寸；
    // 固定视口（AI tab）不需要，ensure 会直接返回。
    void this.ensureBackgroundViewportFallback(windowId).catch((error: unknown) => {
      log.warn(
        `[browser-viewport] background fallback failed window=${windowId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
    log.info(`Window ${windowId} hidden (background mode)`);
  }

  /**
   * 显示窗口（前台模式）— 通知前端切换 CSS
   */
  showWindow(windowId: string): void {
    const wv = this.webviews.get(windowId);
    if (!wv) return;

    wv.info.isVisible = true;
    wv.info.lastActiveAt = Date.now();
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send("browser:set-webview-visibility", {
        windowId,
        visible: true,
      });
    }
    // 回前台：先清掉后台 fallback，再重放 desired（固定视口/自适应都幂等）。
    void this.clearBackgroundViewportFallback(windowId)
      .then(() => this.replayTabViewport(windowId, "show"))
      .catch((error: unknown) => {
        log.warn(
          `[browser-viewport] show replay failed window=${windowId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
    log.info(`Window ${windowId} shown (foreground mode)`);
  }

  /**
   * 切换窗口显示状态
   */
  toggleWindowVisibility(windowId: string): boolean {
    const wv = this.webviews.get(windowId);
    if (!wv) return false;

    if (wv.info.isVisible) {
      this.hideWindow(windowId);
      return false;
    } else {
      this.showWindow(windowId);
      return true;
    }
  }

  /**
   * 获取窗口可见性状态
   */
  isWindowVisible(windowId: string): boolean {
    const wv = this.webviews.get(windowId);
    return wv ? wv.info.isVisible : false;
  }

  /**
   * 注入简约新建标签页（地球图标 + 提示文案）
   * 使用 executeJavaScript 直接写入 DOM，避免 loadURL 触发二次 did-finish-load
   */
  private injectNewTabPage(webContents: WebContents): void {
    if (webContents.isDestroyed()) return;
    // 用 <base> 标记当前 URL 为 about:newtab，地址栏显示友好
    const js = `
document.head.innerHTML = \`<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>New Tab</title>\`;
document.body.innerHTML = '';
document.body.style.cssText = 'margin:0;padding:0;display:flex;flex-direction:column;align-items:center;justify-content:center;width:100%;height:100vh;background:#ffffff;color:#1f2937;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;gap:12px';
var icon = document.createElementNS('http://www.w3.org/2000/svg','svg');
icon.setAttribute('class','icon');
icon.setAttribute('width','48'); icon.setAttribute('height','48');
icon.setAttribute('viewBox','0 0 24 24'); icon.setAttribute('fill','none');
icon.setAttribute('stroke','currentColor'); icon.setAttribute('stroke-width','1.5');
icon.setAttribute('stroke-linecap','round'); icon.setAttribute('stroke-linejoin','round');
icon.innerHTML = '<circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>';
icon.style.cssText = 'color:#9ca3af;margin-bottom:4px';
document.body.appendChild(icon);
var title = document.createElement('div'); title.className='title';
title.textContent = '开始浏览';
title.style.cssText = 'font-size:18px;font-weight:500';
document.body.appendChild(title);
var sub = document.createElement('div'); sub.className='subtext';
sub.textContent = '在地址栏输入 URL 以打开页面';
sub.style.cssText = 'font-size:13px;color:#9ca3af';
document.body.appendChild(sub);
document.title = '新标签页';
// 暗色模式适配
if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
  document.body.style.background = '#1a1b1e';
  document.body.style.color = '#e8e9ed';
  icon.style.color = '#6b6d73';
  sub.style.color = '#6b6d73';
}`;
    webContents.executeJavaScript(js).catch(() => {});
  }

  /**
   * 记录弹窗事件到控制台日志（供 AI 查询 consoleLogs 时可见）
   */
  appendDialogLog(windowId: string, type: string, message: string): void {
    const wv = this.webviews.get(windowId);
    if (!wv) return;
    const line = `[dialog] ${type}: ${message}`;
    wv.consoleLogs.push(line);
    if (wv.consoleLogs.length > 200) wv.consoleLogs.shift();
  }

  /**
   * 为 webview 设置右键菜单
   */
  private setupContextMenu(webContents: WebContents, windowId: string): void {
    webContents.on("context-menu", (_event, params) => {
      const menu = new Menu();

      menu.append(
        new MenuItem({
          label: "后退",
          enabled: webContents.navigationHistory.canGoBack(),
          click: () => {
            if (webContents.navigationHistory.canGoBack()) {
              webContents.navigationHistory.goBack();
            }
          },
        }),
      );

      menu.append(
        new MenuItem({
          label: "前进",
          enabled: webContents.navigationHistory.canGoForward(),
          click: () => {
            if (webContents.navigationHistory.canGoForward()) {
              webContents.navigationHistory.goForward();
            }
          },
        }),
      );

      menu.append(
        new MenuItem({
          label: "刷新",
          click: () => {
            webContents.reload();
          },
        }),
      );

      menu.append(
        new MenuItem({
          label: "释放鼠标 / 退出全屏",
          click: () => {
            void this.releaseInput(windowId, { focusHost: true });
          },
        }),
      );

      menu.append(new MenuItem({ type: "separator" }));

      menu.append(
        new MenuItem({
          label: "打开开发者工具",
          click: () => {
            webContents.openDevTools({ mode: "right" });
          },
        }),
      );

      menu.append(new MenuItem({ type: "separator" }));

      // 隐藏/显示窗口
      const wv = this.webviews.get(windowId);
      if (wv) {
        const isVisible = wv.info.isVisible;
        menu.append(
          new MenuItem({
            label: isVisible ? "隐藏窗口（后台模式）" : "显示窗口（前台模式）",
            click: () => {
              if (isVisible) {
                this.hideWindow(windowId);
              } else {
                this.showWindow(windowId);
              }
            },
          }),
        );

        // 静音/取消静音
        const wc = wv.webContents;
        if (wc && !wc.isDestroyed()) {
          const isMuted = wc.isAudioMuted();
          menu.append(
            new MenuItem({
              label: isMuted ? "取消静音" : "静音",
              type: "checkbox",
              checked: isMuted,
              click: (item) => {
                wc.setAudioMuted(item.checked);
                log.info(`Window ${windowId} audio muted: ${item.checked}`);
              },
            }),
          );
        }
      }

      // 显示菜单（使用主窗口）
      menu.popup({ window: this.mainWindow || undefined });
    });
  }
}

// 保持向后兼容的导出
export { BrowserWebviewManager as BrowserWindowManager };
export { BrowserWebviewManager as BrowserTabManager };
export type { WindowInfo as TabInfo };
