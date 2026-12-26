import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  shell,
  Tray,
  MenuItemConstructorOptions,
  dialog,
  clipboard,
  crashReporter,
  nativeImage,
  powerSaveBlocker,
  powerMonitor,
  Notification,
  screen,
  protocol,
  net,
  session,
  webContents,
  safeStorage,
} from "electron";
import * as path from "path";
import * as os from "os";
import { pathToFileURL } from "node:url";
import { ChildProcess, exec, spawn } from "child_process";
import * as fs from "fs";
// import { autoUpdater } from "electron-updater";
import log from "electron-log";
import { BrowserWebviewManager } from "./browser-tab-manager";
import { DesktopSessionJar } from "./desktop-session-jar";
import { WORKSPACE_PREVIEW_SCHEME, serveWorkspacePreview } from "./workspace-preview";
import { installHtmlPreviewSession, protectHtmlPreviewWebviews } from "./html-preview-guest";
import {
  BridgeServer,
  generatePipePath,
  generateBridgeToken,
} from "./bridge-server";
import { BrowserAutomationService } from "./browser-automation-service";
import { ComputerSidecarClient } from "./computer-sidecar-client";
import { installMicrophonePermissionHandler } from "./microphone-permissions";
import {
  UpdateManager,
  installDeb,
  installMacDmg,
  launchInstaller,
  type UpdateEvent,
  type UpdateInfo,
} from "./updater";
import {
  createTaskbarOverlayImage,
  resolveTaskbarOverlayLayout,
  type TaskbarOverlayLayout,
} from "./taskbar-badge";
import {
  PetWindowController,
  clampPetScale,
  listPetAvatars,
  resolvePetsRootDir,
  resolvePetUiHtmlPath,
  type PetRoot,
  type PetStatePayload,
} from "./pet-window";
import {
  importPetFromDialog,
  installPetFromPetdex,
  openPetsFolder,
} from "./pet-import";
import { getPetMarketDetail, installPetFromMarket } from "./pet-market";
import { uninstallPetAvatar } from "./pet-uninstall";
let backendProcess: ChildProcess | null = null;
let mainWindow: BrowserWindow | null = null;
let windowManager: BrowserWebviewManager | null = null; // 窗口管理器
let isBackendStarting = false; // 防止重复启动
let isBackendStopping = false; // 标记后端正在被主动停止（非异常退出）
let backendPort: number | null = null; // 记录后端端口
let browserBridgeInitialized = false; // Browser Bridge 是否已初始化
let bridgeServer: BridgeServer | null = null;
let automationService: BrowserAutomationService | null = null;
let computerSidecar: ComputerSidecarClient | null = null;
let stderrBuffer: string[] = []; // 后端 stderr 缓冲，用于崩溃诊断
const MAX_STDERR_LINES = 200;
/** 标题栏高度(px)：原生窗口按钮 overlay 用；修改需同步前端 CustomTitlebar.vue 根节点的 h-9 */
const TITLEBAR_HEIGHT = 36;
let tray: Tray | null = null; // 系统托盘图标
let petWindow: PetWindowController | null = null; // 桌面宠物窗（替代旧的托盘悬浮状态卡）
/** 当前聚合的托盘统计信息（桌宠状态同源派生） */
let trayStats = { running: 0, unread: 0 };
/** 最近一次收到的桌宠状态（渲染层就绪前也会缓存，避免首帧空白） */
let petState: PetStatePayload = {
  mode: "idle",
  running: 0,
  unread: 0,
  title: "",
  toolLabel: "",
  sessionId: null,
};
/**
 * 任务栏未读角标：
 * - Windows：app.setBadgeCount 是 no-op，走 BrowserWindow.setOverlayIcon；
 * - macOS：app.setBadgeCount 控制 Dock 角标。
 * 未读只有"有/无"两态（本项目 unread 是布尔语义），overlay 图构建一次缓存复用。
 */
const taskbarOverlayLayout: TaskbarOverlayLayout = resolveTaskbarOverlayLayout(
  process.platform,
  os.release(),
);
let taskbarOverlayImage: import("electron").NativeImage | null =
  process.platform === "win32"
    ? createTaskbarOverlayImage(taskbarOverlayLayout, nativeImage)
    : null;

/** 当前角标是否已点亮；渲染层每 2s 轮询推送，只在状态翻转时调用系统 API，避免任务栏反复重绘。 */
let taskbarUnreadBadgeActive = false;

/** 把未读状态同步到任务栏/Dock 角标（由 tray:update-stats 驱动）。 */
function syncTaskbarUnreadBadge(unread: number) {
  const hasUnread = unread > 0;
  if (hasUnread === taskbarUnreadBadgeActive) return;
  taskbarUnreadBadgeActive = hasUnread;
  if (process.platform === "win32") {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setOverlayIcon(
        hasUnread ? taskbarOverlayImage : null,
        hasUnread ? "有未读消息" : "",
      );
    }
    return;
  }
  if (process.platform === "darwin") {
    app.setBadgeCount(hasUnread ? 1 : 0);
  }
}
/** 悬浮窗设置（默认隐藏，用户在设置页开启后生效） */
/** 桌宠设置（与设置页「桌面宠物」分组同源；后端为单一真相，这里只持 runtime 副本） */
let petSettings = {
  enabled: false,
  opacity: 95,
  avatarId: "silver-haired",
  /** 宠物显示比例（0.6–2）：不同素材的「视觉大小」差很多，允许按形象调 */
  scale: 1,
  /** 播放倍速（0.25–4）：1 = Codex 官方节奏（idle 6 帧 1100ms） */
  animationSpeed: 1,
};
let isBackendReady = false; // 后端真正就绪标志（仅 startBackend resolve 后为 true）
/** 最近一次检查更新的原始响应，供下载/安装流程复用（不接受渲染层传入 URL）。 */
let lastUpdateInfo: UpdateInfo | null = null;
/** 6 小时定时检查器：did-finish-load 会多次触发，必须保证只创建一次。 */
let updateCheckTimer: NodeJS.Timeout | null = null;
/** 防止重复点击“立即安装”拉起多个安装器。 */
let isInstallingUpdate = false;
/** 持有正在显示的系统通知，避免被 GC 提前回收 */
const activeNotifications = new Set<Notification>();

/**
 * 防休眠（keep-awake）：主进程持有 powerSaveBlocker("prevent-app-suspension")，
 * 只阻止系统因空闲休眠（屏幕可照常关闭），防不了合盖/手动睡眠。
 * 三个来源驱动：启动时直读 system.json、设置页 IPC 推送、后端经 bridge 上报的忙碌状态。
 */
type KeepAwakeMode = "off" | "busy" | "always";
let keepAwakeMode: KeepAwakeMode = "busy"; // 与后端 KEEP_AWAKE_MODE_DEFAULT 一致
let keepAwakeBusy = false; // 后端是否有对话/定时任务在执行（bridge keep_awake_state）
let powerSaveBlockerId: number | null = null;

function isKeepAwakeMode(value: unknown): value is KeepAwakeMode {
  return value === "off" || value === "busy" || value === "always";
}

/** 幂等开关 blocker：模式与忙碌状态任一变化后调用 */
function reconcileKeepAwakeBlocker(): void {
  const shouldBlock =
    keepAwakeMode === "always" || (keepAwakeMode === "busy" && keepAwakeBusy);
  if (shouldBlock && powerSaveBlockerId === null) {
    powerSaveBlockerId = powerSaveBlocker.start("prevent-app-suspension");
    console.log(
      `[keep-awake] blocker started id=${powerSaveBlockerId} mode=${keepAwakeMode} busy=${keepAwakeBusy}`,
    );
  } else if (!shouldBlock && powerSaveBlockerId !== null) {
    try {
      powerSaveBlocker.stop(powerSaveBlockerId);
    } catch {
      // id 可能已失效，忽略
    }
    console.log(`[keep-awake] blocker stopped id=${powerSaveBlockerId}`);
    powerSaveBlockerId = null;
  }
}

/**
 * 启动时直读设置文件。后端设置按「一组一文件」落盘，而 Electron 传给后端的
 * SETTINGS_DIR 就是 detectDataPath() 的数据根目录，故路径为 <dataHome>/system.json。
 * 走文件而不是等前端拉取，保证窗口（渲染进程）还没就绪时设置已经生效。
 */
function readKeepAwakeModeFromSettings(): KeepAwakeMode {
  try {
    const file = path.join(detectDataPath(), "system.json");
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (isKeepAwakeMode(raw?.keepAwakeMode)) return raw.keepAwakeMode;
  } catch {
    // 文件不存在/不可读/非法 JSON：按缺省走，不打断启动
  }
  return "busy";
}

// —— 移动访问（默认关闭）——
// 配置的权威来源是后端 SettingsStorage 组 mobile-access（<dataHome>/mobile-access.json）。
// Electron 只做启动期两件事：
//   1. 读配置决定后端监听地址（LAN 开启 → 0.0.0.0）与是否 serve 前端 SPA
//      （LAN 或公网开启都需要）——绑定地址在进程启动期决定，所以局域网开关重启生效；
//   2. 密码兜底：开启任一入口但账户未设密码时自动关闭，避免外部入口无门禁。
// 旧版 lan-access.json（只有 { enabled }）在首次读取时迁移。
const MOBILE_ACCESS_FILE = "mobile-access.json";
const LEGACY_LAN_ACCESS_FILE = "lan-access.json";
const ACCOUNT_FILE = "account.json";

interface MobileAccessBootConfig {
  lanEnabled: boolean;
  publicEnabled: boolean;
  /** 公网模式：relay（独立代理服务）/ ssh（旧反向隧道）；旧配置缺省时按是否填过 SSH 主机判断 */
  publicMode: "relay" | "ssh";
}

function readMobileAccessConfig(): MobileAccessBootConfig {
  const dataHome = detectDataPath();
  try {
    const raw = JSON.parse(
      fs.readFileSync(path.join(dataHome, MOBILE_ACCESS_FILE), "utf8"),
    );
    const publicMode: "relay" | "ssh" =
      raw?.publicMode === "relay" || raw?.publicMode === "ssh"
        ? raw.publicMode
        : raw?.ssh?.host
          ? "ssh"
          : "relay";
    return {
      lanEnabled: raw?.lanEnabled === true,
      publicEnabled: raw?.publicEnabled === true,
      publicMode,
    };
  } catch {
    // 新文件不存在：尝试迁移旧版开关
  }
  try {
    const legacy = JSON.parse(
      fs.readFileSync(path.join(dataHome, LEGACY_LAN_ACCESS_FILE), "utf8"),
    );
    if (typeof legacy?.enabled === "boolean") {
      const migrated: MobileAccessBootConfig = {
        lanEnabled: legacy.enabled,
        publicEnabled: false,
        publicMode: "relay",
      };
      fs.writeFileSync(
        path.join(dataHome, MOBILE_ACCESS_FILE),
        JSON.stringify(migrated, null, 2),
        "utf8",
      );
      log.info("已将 lan-access.json 迁移为 mobile-access.json");
      return migrated;
    }
  } catch {
    // 旧文件也不存在：按缺省（关闭）走
  }
  return { lanEnabled: false, publicEnabled: false, publicMode: "relay" };
}

/** 读取账户是否已设密码（account.json 的 passwordHash 非空） */
function isAccessPasswordSet(): boolean {
  try {
    const raw = JSON.parse(
      fs.readFileSync(path.join(detectDataPath(), ACCOUNT_FILE), "utf8"),
    );
    return typeof raw?.passwordHash === "string" && raw.passwordHash.length > 0;
  } catch {
    return false;
  }
}

/**
 * 启动期密码兜底：配置开启但未设密码时写回全关闭（并告知调用方用于提示用户）。
 * 返回 true 表示发生了自动关闭。
 */
function enforceMobileAccessPasswordGate(): boolean {
  const config = readMobileAccessConfig();
  if ((!config.lanEnabled && !config.publicEnabled) || isAccessPasswordSet()) {
    return false;
  }
  const disabled: MobileAccessBootConfig = {
    lanEnabled: false,
    publicEnabled: false,
    publicMode: config.publicMode,
  };
  try {
    fs.writeFileSync(
      path.join(detectDataPath(), MOBILE_ACCESS_FILE),
      JSON.stringify(disabled, null, 2),
      "utf8",
    );
  } catch (err) {
    log.error("自动关闭移动访问配置失败:", err);
  }
  log.warn("移动访问已自动关闭：账户未设置访问密码");
  return true;
}

// —— 后端健康看门狗状态（仅记录日志，不自动重启）——
// 背景：dev 模式 Electron 只持有 cmd/npx 包装进程，真实 NestJS 进程是孙进程；
// ts-node-dev 也不会因子进程退出而重启它（只有文件变更触发 restart），所以真实进程
// 死亡在全链路里是静默的。死亡定性由两路观测留下：看门狗的 HTTP 判定 +
// watchBackendRealExit 抓到的真实进程退出码。
let backendStartedAt = 0; // 后端子进程 spawn 时刻
let backendHealthFailures = 0;
let backendHealthAlerted = false;
let lastBackendHealthOkAt = 0;
let lastBackendHealthFailReason = "";
let backendWatchdogTimer: NodeJS.Timeout | null = null;
const BACKEND_WATCHDOG_INTERVAL_MS = 15000;
const BACKEND_HEALTH_ALERT_THRESHOLD = 3;

/**
 * 后端自身的真实 PID（由 bridge 的 port_ready 上报）。
 * dev 模式下 backendProcess.pid 是 cmd/npx 包装进程，真实 NestJS 进程是孙进程，
 * 其退出 Electron 收不到 exit 事件 —— 记下真实 PID 才能为它挂退出码监视。
 */
let backendRealPid = 0;
/** 持有后端进程句柄、阻塞等待其退出码的辅助子进程 */
let backendExitWatcher: ChildProcess | null = null;
/**
 * 最近一次 ts-node-dev 在 stdout 上公告重启（"Restarting: xxx has been modified"）的时刻。
 * 热重载走的是 child.kill('SIGTERM')，Windows 下即 TerminateProcess：退出码 1、不留任何
 * JS 侧日志，与 logFatal 的主动 exit(1) 无法区分 —— 这条公告是判定「正常热重载」的唯一硬证据。
 */
let lastHotReloadNoticeAt = 0;
/** 致命错误诊断报告目录（Node 不会自建，目录缺失时报告被静默丢弃） */
function diagnosticReportDir(logsDir: string): string {
  const dir = path.join(logsDir, "diagnostic-reports");
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    log.error("创建诊断报告目录失败:", err);
  }
  return dir;
}

/** 进程是否仍存在。用于校验 taskkill 是否真的清干净了进程树 */
function isPidAlive(pid: number | null | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code !== "ESRCH";
  }
}

/** 退出码语义：区分「自己退出」「被外部强杀」「原生崩溃」的硬证据 */
const EXIT_CODE_HINTS: Record<number, string> = {
  0: "退出码 0：优雅 process.exit(0)（bridge shutdown），或外部 TerminateProcess 以 0 收尾（如 taskkill /F）—— 同码不可区分",
  1: "退出码 1：后端 logFatal 主动退出（error 日志同刻有「进程级 …」条目），或 ts-node-dev 热重载/停机时的 SIGTERM=TerminateProcess（Windows 下同为 1，error 日志无条目）",
  3: "V8 致命错误",
  134: "SIGABRT：原生模块 abort 或堆内存耗尽",
  0xc0000005: "访问违例（原生模块崩溃），通常有 WER 事件",
  0xc00000fd: "栈溢出",
  0xc0000409: "fail-fast（__fastfail）：Node abort 路径，绕过 WER，故常无崩溃报告",
  0xc0000374: "堆损坏",
  // 0x80000003（无符号）以有符号 int32 传给 Electron 时是 -2147483645
  [-2147483645]: "0x80000003：渲染进程中止（常见于 V8 堆内存耗尽/OOM）",
};

function describeExitCode(code: number | null): string {
  if (code === null) return "退出码不可得（监视进程被提前终止或非 Windows 句柄等待）";
  return EXIT_CODE_HINTS[code] || "未分类退出码，无已知语义";
}

/** 崩溃现场落盘（生产/开发共用），供 backend-crash.log 事后分析 */
function writeBackendCrashLog(info: Record<string, unknown>): void {
  try {
    const crashLogsDir = computeDataPaths(detectDataPath()).logsDir;
    const crashLogPath = path.join(crashLogsDir, "backend-crash.log");
    fs.writeFileSync(
      crashLogPath,
      JSON.stringify({ timestamp: new Date().toISOString(), ...info }, null, 2),
      "utf-8",
    );
    log.info(`崩溃日志已保存: ${crashLogPath}`);
  } catch (err) {
    log.error("保存崩溃日志失败:", err);
  }
}

/**
 * 等待真实后端进程退出并取回退出码的 PowerShell 助手。
 * Electron 无法监听非直接子进程的退出，只能 OpenProcess 持句柄 + WaitForSingleObject；
 * 退出码是判定死亡性质的唯一硬证据（历史上三个观测点全部失效，才误判成「外部强杀」）。
 */
const BACKEND_EXIT_WAITER_PS = `param([Parameter(Mandatory = $true)][int]$TargetPid)
$ErrorActionPreference = 'Stop'
Add-Type -Namespace GuadaDiag -Name ProcessWait -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true)]
public static extern System.IntPtr OpenProcess(int access, bool inherit, int pid);
[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true)]
public static extern bool GetExitCodeProcess(System.IntPtr handle, out uint exitCode);
[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true)]
public static extern uint WaitForSingleObject(System.IntPtr handle, uint milliseconds);
'@
$handle = [GuadaDiag.ProcessWait]::OpenProcess(0x101000, $false, $TargetPid)
if ($handle -eq [System.IntPtr]::Zero) {
  Write-Output ("OPENFAILED " + [System.Runtime.InteropServices.Marshal]::GetLastWin32Error())
  exit 0
}
while ([GuadaDiag.ProcessWait]::WaitForSingleObject($handle, 2000) -ne 0) { }
$code = [uint32]0
[void][GuadaDiag.ProcessWait]::GetExitCodeProcess($handle, [ref]$code)
Write-Output ("EXIT " + $code + " 0x" + ("{0:X8}" -f $code))
exit 0
`;

function stopBackendExitWatcher(): void {
  const watcher = backendExitWatcher;
  backendExitWatcher = null; // 先摘引用：助手退出回调据此判断是否已被取代（热重载）
  if (watcher && !watcher.killed) watcher.kill("SIGKILL");
}

function watchBackendRealExit(pid: number): void {
  if (!pid || pid === backendRealPid) return; // 同一进程重复上报（bridge 重连）
  stopBackendExitWatcher();
  backendRealPid = pid;

  const wrapperPid = backendProcess?.pid;
  if (wrapperPid === pid) return; // 生产模式：直接子进程，exit 事件已带退出码

  let helper: ChildProcess | null = null;
  let stdout = "";
  try {
    if (process.platform === "win32") {
      const scriptPath = path.join(app.getPath("temp"), "guada-backend-exit-waiter.ps1");
      fs.writeFileSync(scriptPath, BACKEND_EXIT_WAITER_PS, "utf-8");
      helper = spawn(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          scriptPath,
          "-TargetPid",
          String(pid),
        ],
        { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
      );
    } else {
      helper = spawn(
        "/bin/sh",
        ["-c", `while kill -0 ${pid} 2>/dev/null; do sleep 1; done; echo "EXIT null"`],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
    }
  } catch (err) {
    log.error(`[BackendExit] 启动退出码监视失败 (PID=${pid}):`, err);
    return;
  }
  if (!helper) return;
  backendExitWatcher = helper;
  helper.stdout?.on("data", (d) => {
    stdout += String(d);
  });
  helper.on("error", (err) => {
    log.warn(`[BackendExit] 退出码监视进程异常 (PID=${pid}): ${err.message}`);
  });
  helper.on("exit", () => {
    if (backendExitWatcher !== helper) return; // 已被新监视取代 → 视为热重载
    backendExitWatcher = null;
    const m = /EXIT\s+(\d+)/.exec(stdout);
    onBackendRealProcessGone(pid, m ? Number(m[1]) : null, stdout.trim());
  });
}

/**
 * 真实后端进程消失后的定性。
 * 两段式：10s 未见重启只记 warn（ts-node-dev 编译+启动实测 8~20s，一刀切会误报死亡），
 * 再等 35s 仍无重启且期间没有热重载公告才落 error + 崩溃日志。
 */
function onBackendRealProcessGone(
  pid: number,
  code: number | null,
  detail: string,
): void {
  const decide = (final: boolean) => {
    const restarted =
      (backendRealPid !== pid && backendRealPid !== 0) ||
      (bridgeServer?.hasAuthenticatedClient() ?? false);
    const hotReload = Date.now() - lastHotReloadNoticeAt < 60_000;
    const head =
      `后端真实进程 PID=${pid} 已退出，退出码=${code ?? "未知"} —— ${describeExitCode(code)}`;
    if (isBackendStopping || restarted || hotReload) {
      const why = isBackendStopping ? "主动停机" : restarted ? "随后已重启" : "ts-node-dev 热重载";
      log.info(`[BackendExit] ${head}（${why}）`);
      return;
    }
    if (!final) {
      log.warn(`[BackendExit] ${head}，10s 内未见重启，继续观察 35s…`);
      setTimeout(() => decide(true), 35_000);
      return;
    }
    log.error(
      `[BackendExit] ${head}\n` +
        `  包装进程 PID=${backendProcess?.pid ?? "无"} 存活=${isPidAlive(backendProcess?.pid)}` +
        `（包装树存活 = ts-node-dev 仍在，但它不会因子进程退出而重启，只有文件变更会）\n` +
        `  监视助手输出=${detail || "无"}\n` +
        `  判读：若 logs/backend-last-breath.log 同刻无记录 = 句柄级终止（TerminateProcess/原生崩溃）；` +
        `有 exit(N)/beforeExit/signal 行则看 backend-ts 侧退出路径`,
    );
    writeBackendCrashLog({
      pid,
      exitCode: code,
      exitCodeMeaning: describeExitCode(code),
      wrapperPid: backendProcess?.pid ?? null,
      wrapperAlive: isPidAlive(backendProcess?.pid),
      stderrTail: stderrBuffer.slice(-50).join("\n") || "(无 stderr 输出)",
      watcherOutput: detail || null,
    });
  };
  setTimeout(() => decide(false), 10_000);
}

/**
 * 终止后端进程树并校验清理干净。
 * 仅 taskkill 包装树会漏掉已脱离父链的孙进程（曾累积 6 套泄漏包装树 / 1.1GB），
 * 故对包装树与真实 PID 分别下刀并验证，失败时留日志而不是静默置空。
 */
async function forceKillBackendTree(): Promise<void> {
  const wrapperPid = backendProcess?.pid ?? 0;
  const realPid = backendRealPid;
  const taskkill = (pid: number) =>
    new Promise<void>((resolve) => {
      if (!pid) return resolve();
      exec(
        `taskkill /pid ${pid} /T /F`,
        { windowsHide: true },
        (error: any, _stdout: string, stderr: string) => {
          if (error) {
            log.error(`[BackendStop] taskkill PID=${pid} 失败: ${stderr || error.message}`);
          }
          resolve();
        },
      );
    });

  if (process.platform === "win32") {
    await taskkill(wrapperPid);
    if (realPid && realPid !== wrapperPid && isPidAlive(realPid)) {
      log.warn(`[BackendStop] 真实后端 PID=${realPid} 未随包装树退出，单独终止`);
      await taskkill(realPid);
    }
  } else {
    if (wrapperPid) {
      try {
        process.kill(wrapperPid, "SIGKILL");
      } catch {
        /* 已退出 */
      }
    }
    if (realPid && realPid !== wrapperPid) {
      try {
        process.kill(realPid, "SIGKILL");
      } catch {
        /* 已退出 */
      }
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  if (isPidAlive(realPid) || isPidAlive(wrapperPid)) {
    log.error(
      `[BackendStop] 进程树未清理干净：wrapper=${wrapperPid}(${isPidAlive(wrapperPid)}) real=${realPid}(${isPidAlive(realPid)})`,
    );
  } else {
    log.info(`[BackendStop] 进程树已清理（wrapper=${wrapperPid} real=${realPid}）`);
  }
}

/**
 * 查询监听指定端口的进程（PID + 命令行）。
 * 用 -File 传脚本而不是 -Command 内联，避免 exec 的引号转义问题（与退出码监视器同一套路）。
 */
const PORT_OWNER_PS = `param([Parameter(Mandatory = $true)][int]$Port)
$ErrorActionPreference = 'SilentlyContinue'
$conn = Get-NetTCPConnection -LocalPort $Port -State Listen | Select-Object -First 1
if (-not $conn) { Write-Output "NONE"; exit 0 }
$proc = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $conn.OwningProcess)
Write-Output ("PID " + $conn.OwningProcess)
if ($proc) { Write-Output ("CMD " + $proc.CommandLine) }
exit 0
`;

/**
 * Linux：用 `ss -lptnH "sport = :PORT"` 定位监听者。
 * `-p` 只能看到同用户进程（后端是我们自己起的，够用）；取不到 pid 返回 null，
 * 上层会按「不像本项目后端」处理，不会误杀别人的服务。
 * 为什么不用 lsof/fuser：ss 在 Ubuntu/Debian 默认随 iproute2 安装，无需额外依赖。
 */
async function findPortOwnerLinux(port: number): Promise<{ pid: number; commandLine: string } | null> {
  const stdout = await new Promise<string>((resolve) => {
    exec(`ss -lptnH "sport = :${port}"`, (_error, out) => resolve(String(out || "")));
  });
  const pid = Number(/pid=(\d+)/.exec(stdout)?.[1]);
  if (!pid) return null;
  let commandLine = "";
  try {
    commandLine = fs
      .readFileSync(`/proc/${pid}/cmdline`, "utf8")
      .split("\0")
      .filter(Boolean)
      .join(" ");
  } catch {
    /* 进程刚好退出：命令行留空，上层按不可判定处理 */
  }
  return { pid, commandLine };
}

async function findPortOwner(port: number): Promise<{ pid: number; commandLine: string } | null> {
  if (!port) return null;
  if (process.platform === "linux") return findPortOwnerLinux(port);
  if (process.platform !== "win32") return null;
  let scriptPath: string;
  try {
    scriptPath = path.join(app.getPath("temp"), "guada-port-owner.ps1");
    fs.writeFileSync(scriptPath, PORT_OWNER_PS, "utf-8");
  } catch (err) {
    log.error("[BackendReclaim] 写入端口查询脚本失败:", err);
    return null;
  }
  const stdout = await new Promise<string>((resolve) => {
    exec(
      `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${scriptPath}" -Port ${port}`,
      { windowsHide: true },
      (_error, out) => resolve(String(out || "").trim()),
    );
  });
  if (!stdout || stdout.startsWith("NONE")) return null;
  const pid = Number(/^PID (\d+)/m.exec(stdout)?.[1]);
  if (!pid) return null;
  const commandLine = /^CMD (.*)$/m.exec(stdout)?.[1]?.trim() ?? "";
  return { pid, commandLine };
}

/**
 * dev 固定端口启动前对账。
 * 上一次退出若把真实后端孤儿化，它会一直占着该端口，使本次 bind 失败（EADDRINUSE），
 * 而 ts-node-dev 的 --respawn 不会因此重启——表现为「重启无效」。这里在 spawn 前清理：
 * 只有确认占用者就是本仓库的后端进程（命令行含仓库根 + backend-ts/main.ts）才下手，
 * 不是我们的进程一律只告警、绝不误杀。
 */
async function reclaimDevPort(port: number, repoRoot: string): Promise<void> {
  const owner = await findPortOwner(port);
  if (!owner) return;

  const sep = process.platform === "win32" ? "\\" : "/";
  const normalize = (s: string) =>
    process.platform === "win32" ? s.replace(/[\\/]+/g, "\\").toLowerCase() : s.toLowerCase();
  const cmdLine = normalize(owner.commandLine);
  const isOurBackend =
    cmdLine.includes(normalize(repoRoot)) &&
    cmdLine.includes(`backend-ts${sep}`) &&
    /main\.(ts|js)/.test(cmdLine);

  if (!isOurBackend) {
    log.warn(
      `[BackendReclaim] 端口 ${port} 已被 PID=${owner.pid} 占用，但它不像本项目的后端进程，跳过清理：` +
        ((owner.commandLine || "(命令行不可得)").slice(0, 200)),
    );
    return;
  }

  log.warn(`[BackendReclaim] 端口 ${port} 被遗留后端 PID=${owner.pid} 占用，清理进程树...`);
  await new Promise<void>((resolve) => {
    if (process.platform === "win32") {
      exec(`taskkill /pid ${owner.pid} /T /F`, { windowsHide: true }, (error, _out, stderr) => {
        if (error) {
          log.error(`[BackendReclaim] taskkill PID=${owner.pid} 失败: ${stderr || error.message}`);
        } else {
          log.info(`[BackendReclaim] 已清理遗留后端 PID=${owner.pid}`);
        }
        resolve();
      });
      return;
    }
    // Linux/macOS：监听者就是真实后端进程，先 SIGTERM 再补 SIGKILL
    try {
      process.kill(owner.pid, "SIGTERM");
      log.info(`[BackendReclaim] 已向遗留后端 PID=${owner.pid} 发送 SIGTERM`);
    } catch (err) {
      log.error(`[BackendReclaim] 终止 PID=${owner.pid} 失败: ${(err as Error).message}`);
    }
    resolve();
  });

  // 等进程真正消失（最多 ~3s），避免紧接着 spawn 又撞上 EADDRINUSE
  for (let i = 0; i < 15 && isPidAlive(owner.pid); i++) {
    await new Promise((r) => setTimeout(r, 200));
  }
}

// 检查更新函数（定义在全局作用域，供 IPC 和自动检查共用）
async function doCheckForUpdates() {
  try {
    const currentVersion = app.getVersion();
    const platform =
      process.platform === "win32"
        ? "win"
        : process.platform === "darwin"
          ? "mac"
          : "linux";
    // GUADA_UPDATE_API_URL 仅用于本地联调，生产默认走官网。
    const baseUrl =
      process.env.GUADA_UPDATE_API_URL ||
      "https://ai.dingd.cn/api/check_update";
    const separator = baseUrl.includes("?") ? "&" : "?";
    const apiUrl = `${baseUrl}${separator}version=${encodeURIComponent(currentVersion)}&platform=${platform}`;

    const response = await fetch(apiUrl, {
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      throw new Error(`API 请求失败: ${response.status}`);
    }

    type CheckUpdateResponse = UpdateInfo & { hasUpdate?: boolean };
    const data = (await response.json()) as CheckUpdateResponse;

    // 缓存给下载/安装流程使用：渲染层只负责触发，不能替换下载地址。
    lastUpdateInfo = data;
    updateManager.setAvailableInfo(data.hasUpdate ? data : null);

    if (data.hasUpdate) {
      // 已经下载过同一版本（含上次启动留下的安装包）时直接进入“已下载”。
      const downloaded = updateManager.getDownloadedForVersion(
        String(data.version || ""),
      );
      if (downloaded) {
        sendUpdateEvent({
          status: "downloaded",
          version: downloaded.version,
          filePath: downloaded.filePath,
          info: data,
        });
      } else {
        sendUpdateEvent({ status: "available", info: data });
      }
    } else {
      sendUpdateEvent({ status: "not-available" });
    }

    return { success: true, data };
  } catch (error: any) {
    sendUpdateEvent({
      status: "error",
      phase: "check",
      error: error.message,
    });
    return { success: false, error: error.message };
  }
}

// 扩展 App 类型以支持退出标记
interface AppExtended extends Electron.App {
  isQuiting?: boolean;
}

// 配置 electron-log
log.transports.file.level = "info";
log.transports.file.maxSize = 50 * 1024 * 1024; // 50MB
log.transports.file.format = "[{y}-{m}-{d} {h}:{i}:{s}.{ms}] [{level}] {text}";

// ── console transport 断管保护 ──
// 背景：dev 下 Ctrl+C / 关闭终端只打到 concurrently 这一层，Electron 的 stdout 管道随即断开。
// 此后任何一次 log 调用都会在 console transport 里抛 EPIPE，而 electron-log 的
// processInternalErrorFn 又会回头再写一次 console，形成「写日志失败 → 记错误 → 再写日志」
// 的自激循环。2026-11-11 现场：几分钟内刷满 50MB 并触发轮转，真正的启动日志被完全淹没。
// 处理：把 console 写入包一层，一旦写失败就永久关闭该 transport，只保留文件日志。
const consoleTransport = log.transports.console;
const rawConsoleWrite = consoleTransport.writeFn.bind(consoleTransport);
let consoleTransportBroken = false;

/** 关闭 console transport，并把这条事实写进文件日志（不再经过 console，避免自激） */
function disableConsoleTransport(reason: string): void {
  if (consoleTransportBroken) return;
  consoleTransportBroken = true;
  consoleTransport.level = false;
  try {
    log.processMessage(
      {
        data: [`[Log] console transport disabled after write failure: ${reason}`],
        date: new Date(),
        level: "error",
      },
      { transports: ["file"] },
    );
  } catch {
    /* 文件也写不进去就彻底放弃：此时任何日志通路都不可用 */
  }
}

consoleTransport.writeFn = (options) => {
  if (consoleTransportBroken) return;
  try {
    rawConsoleWrite(options);
  } catch (error) {
    disableConsoleTransport(error instanceof Error ? error.message : String(error));
  }
};

// 管道断开时 process.stdout/stderr 还会异步发 'error'，未监听会直接崩进程；
// 这里统一转成「关掉 console transport」，让应用带着文件日志继续跑。
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (error: NodeJS.ErrnoException) => {
    disableConsoleTransport(`stream error ${error.code || error.message}`);
  });
}

// 将 console 输出重定向到日志文件（可选，生产环境建议启用）
// Object.assign(console, log.functions)

// ── 开发实例数据隔离 ──
// GUADA_DEV_DATA=1    ：dev 模式（热重载）使用独立数据 ~/.guada-dev，与正式数据解耦，可与 prod-debug 并行
// GUADA_PROD_DEBUG=1  ：生产调试模式（无热重载、静态前端）直接使用正式数据 ~/.guada
const GUADA_DEV_DATA = process.env.GUADA_DEV_DATA === "1";
const GUADA_PROD_DEBUG = process.env.GUADA_PROD_DEBUG === "1";
if (GUADA_DEV_DATA) {
  app.setPath("userData", path.join(app.getPath("appData"), "guada-dev"));
} else if (GUADA_PROD_DEBUG) {
  app.setPath("userData", path.join(app.getPath("appData"), "guada-prod-debug"));
}
// 锁键基于 userData —— 上述 setPath 必须在 requestSingleInstanceLock() 之前

// ── Linux 沙箱 ──
// 不做运行时处理：Ubuntu 23.10+ 限制非特权 userns 时，缺 setuid 的 chrome-sandbox
// 会让进程在**加载应用脚本之前**就 abort，此时 appendSwitch('no-sandbox') 已经太晚
// （实测仍 abort）。沙箱回退统一放在启动器 scripts/launch-electron.js（命令行传参）。

function sendUpdateEvent(event: UpdateEvent): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("update-status", event);
  }
}

const updateManager = new UpdateManager(sendUpdateEvent);

crashReporter.start({
  uploadToServer: false,
  compress: false,
});
log.info(`[CrashReporter] dumps directory: ${app.getPath("crashDumps")}`);

// 单实例锁：确保同一时间只有一个应用实例运行
const gotTheLock = app.requestSingleInstanceLock();
// ── 进程级异常保护 ──
process.on("uncaughtException", (error) => {
  log.error("[Process] Uncaught exception:", error);
  log.error("[Process] Stack:", error.stack);
  // 不退出，让应用继续运行
});

process.on("unhandledRejection", (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  const stack = reason instanceof Error ? reason.stack : "";
  log.error(`[Process] Unhandled rejection: ${msg}`);
  if (stack) log.error("[Process] Stack:", stack);
  // 不退出，让应用继续运行
});

// ── 终端信号 → 优雅退出 ──
// 背景：dev 下 Ctrl+C 只打到 concurrently/electron，而真实后端是 Electron 的
// 「cmd/npx → ts-node-dev → fork」重孙进程；Electron 若不主动跑 before-quit 清理，
// 这条链就被孤儿化，后端会一直占着 3000（2026-10-10 现场：连环 EADDRINUSE，
// 孤儿进程每 15s 重连一个早已消失的 bridge 管道）。Node 默认的 SIGINT/SIGTERM 行为是
// 直接终止进程、不触发 before-quit，所以必须显式接管。
let terminationRequested = false;
function handleTerminationSignal(signal: NodeJS.Signals): void {
  log.warn(`[Process] received ${signal}, quitting gracefully...`);
  if (terminationRequested) {
    // 第二次 Ctrl+C：用户不想再等，直接退
    log.warn(`[Process] second ${signal}, forcing exit`);
    process.exit(1);
  }
  terminationRequested = true;
  // 兜底：优雅清理若卡住，不能把 Ctrl+C 变成空操作（首次 Ctrl+C 后 12s 强制退出）
  setTimeout(() => {
    log.error("[Process] graceful shutdown timed out, forcing exit");
    process.exit(1);
  }, 12_000);
  app.quit();
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const) {
  process.on(signal, () => handleTerminationSignal(signal));
}

/** 渲染进程崩溃后的自动 reload 冷却：避免「崩溃 → reload → 立刻再崩」死循环 */
const RENDERER_RELOAD_COOLDOWN_MS = 60_000;
let lastRendererReloadAt = 0;

app.on("render-process-gone", (_event, webContents, details) => {
  const hint =
    details.exitCode === -2147483645
      ? "（0x80000003，V8 OOM/渲染进程中止）"
      : "";
  log.error(
    `[Process] Renderer gone: webContentsId=${webContents.id}, reason=${details.reason}, exitCode=${details.exitCode}${hint}, url=${webContents.getURL()}`,
  );

  // 只处理主窗口；webview/浮窗崩溃仍只记录日志
  if (!mainWindow || webContents !== mainWindow.webContents) return;
  if (details.reason === "clean-exit") return;

  const now = Date.now();
  if (now - lastRendererReloadAt < RENDERER_RELOAD_COOLDOWN_MS) {
    log.error("[Process] Renderer crashed again within cooldown, skip auto reload");
    if (!mainWindow.isDestroyed()) {
      void dialog
        .showMessageBox(mainWindow, {
          type: "error",
          title: "界面进程已崩溃",
          message: "界面进程因内存耗尽或异常退出。",
          detail: "建议关闭占用内存较大的工作区后重启应用。",
          buttons: ["确定"],
        })
        .catch(() => undefined);
    }
    return;
  }

  lastRendererReloadAt = now;
  log.warn("[Process] Reloading renderer after crash");
  setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed() && !webContents.isDestroyed()) {
      webContents.reload();
    }
  }, 500);
});

app.on("child-process-gone", (_event, details) => {
  log.error(
    `[Process] Child process gone: type=${details.type}, reason=${details.reason}, exitCode=${details.exitCode}, serviceName=${details.serviceName || ""}, name=${details.name || ""}`,
  );
});

app.on("before-quit", () => {
  log.warn("[Process] before-quit received");
});

app.on("will-quit", () => {
  log.warn("[Process] will-quit received");
});

app.on("quit", (_event, exitCode) => {
  log.warn(`[Process] quit completed, exitCode=${exitCode}`);
});

if (!gotTheLock) {
  // 如果获取锁失败，说明已有实例在运行，立即退出当前实例
  log.warn("检测到已有应用实例在运行，退出当前实例");
  app.quit();
} else {
  // 如果获取锁成功，监听第二个实例启动事件
  app.on("second-instance", (event, commandLine, workingDirectory) => {
    // 当用户尝试启动第二个实例时，激活已存在的主窗口
    if (mainWindow) {
      // 如果窗口隐藏在托盘，则显示出来
      if (!mainWindow.isVisible()) {
        mainWindow.show();
      }
      // 如果窗口最小化，则还原窗口
      if (mainWindow.isMinimized()) {
        mainWindow.restore();
      }
      // 聚焦窗口（将窗口带到前台）
      mainWindow.focus();
    }
  });
}

// 判断是否为开发模式（根据是否打包，而不是 NODE_ENV）
const isDev = !app.isPackaged;

// dev:prod-debug 也未打包，但使用正式数据。仅独立开发实例换系统图标，不占用未读 overlay。
const useDevIcons = isDev && GUADA_DEV_DATA;
const systemIconDir = useDevIcons
  ? path.resolve(__dirname, "..", "dev-icons")
  : path.join(isDev ? path.resolve(__dirname, "../..") : process.resourcesPath, "build-resources");
const windowIconPath = path.join(systemIconDir, process.platform === "linux" ? "icon.png" : "icon.ico");
const trayLabel = useDevIcons ? "GuaDa DEV" : "GuaDa";
if (useDevIcons && process.platform === "win32") {
  // 两个源码实例都是 electron.exe，分开任务栏分组，避免共用首个窗口的图标。
  app.setAppUserModelId("com.guada.app.dev");
}

// 旧数据目录（Electron 默认 userData）
const DEFAULT_USER_DATA = app.getPath("userData");
// 新数据目录（用户主目录下的 .guada；dev 模式隔离到 .guada-dev，与正式数据解耦）
const GUADA_HOME = GUADA_DEV_DATA
  ? path.join(os.homedir(), ".guada-dev")
  : path.join(os.homedir(), ".guada");
// 历史目录迁移标记：只读兼容（迁移入口已移除，不再写入）
const LEGACY_MIGRATED_FLAG = path.join(GUADA_HOME, ".migrated");

/** 数据根下是否已有文件化存储的落地物（用于区分新旧布局） */
function hasFileStoreData(dataHome: string): boolean {
  return (
    fs.existsSync(path.join(dataHome, "sessions")) ||
    fs.existsSync(path.join(dataHome, "account.json")) ||
    fs.existsSync(path.join(dataHome, "agents"))
  );
}

/**
 * 检测应使用的数据目录
 * 优先级：历史迁移标记 > ~/.guada 已有文件数据 > 老用户 AppData > 新安装
 * 旧 AppData 布局继续原地可用；不再提供目录迁移入口。
 * Electron 环境下，环境变量由主进程动态设置，不作为用户自定义依据
 * @returns 数据根目录（~/guada/ 或 AppData/Roaming/guada-ai/）
 */
function detectDataPath(): string {
  if (fs.existsSync(LEGACY_MIGRATED_FLAG)) {
    return GUADA_HOME;
  }
  if (hasFileStoreData(GUADA_HOME)) {
    return GUADA_HOME;
  }
  // 老用户：AppData 下已有旧库或文件化数据
  if (
    fs.existsSync(path.join(DEFAULT_USER_DATA, "ai_chat.db")) ||
    hasFileStoreData(DEFAULT_USER_DATA)
  ) {
    return DEFAULT_USER_DATA;
  }
  // 新安装：直接使用 ~/.guada/
  return GUADA_HOME;
}

/** 数据路径集合 */
interface DataPaths {
  dataHome: string; // 数据根目录
  dataDir: string; // 数据子目录（知识库等）
  uploadDir: string; // 上传文件目录
  logsDir: string; // 日志目录
  skillsDir: string; // 技能目录
  providersDir: string; // 供应商配置文件目录（YAML）
  workspaceDir: string; // 工作目录
  pluginsDir: string; // 插件目录
  isNewLayout: boolean; // 是否使用新目录结构（data/ 子目录）
}

/**
 * 根据数据根目录计算所有子路径
 * 自动区分新旧布局：
 *   - 旧用户（dataHome === DEFAULT_USER_DATA）：文件直接在根目录
 *   - 新安装/已迁移（dataHome === GUADA_HOME）：文件在 data/ 子目录
 */
function computeDataPaths(dataHome: string): DataPaths {
  const isNewLayout = dataHome !== DEFAULT_USER_DATA;
  if (isNewLayout) {
    return {
      dataHome,
      dataDir: path.join(dataHome, "data"),
      uploadDir: path.join(dataHome, "file_stores"),
      logsDir: path.join(dataHome, "logs"),
      skillsDir: path.join(dataHome, "skills"),
      providersDir: path.join(dataHome, "providers"),
      workspaceDir: path.join(dataHome, "workspaces"),
      pluginsDir: path.join(dataHome, "plugins"),
      isNewLayout: true,
    };
  }
  // 旧布局：上传文件等直接在根目录
  return {
    dataHome,
    dataDir: path.join(dataHome, "data"),
    uploadDir: path.join(dataHome, "file_stores"),
    logsDir: path.join(dataHome, "logs"),
    skillsDir: path.join(dataHome, "skills"),
    providersDir: path.join(dataHome, "providers"),
    workspaceDir: path.join(dataHome, "workspace"),
    pluginsDir: path.join(dataHome, "plugins"),
    isNewLayout: false,
  };
}

// 配置更新（已改为自定义 API 检测，不再使用 electron-updater）
// autoUpdater.autoDownload = false;
// if (isDev) {
//   autoUpdater.forceDevUpdateConfig = true;
// }

// 获取后端路径
function getBackendPath(): string {
  if (isDev) {
    // 编译后的文件在 electron/dist/，需要向上两级到达项目根目录
    return path.join(__dirname, "..", "..", "backend-ts");
  } else {
    // 生产环境：从 resources 目录获取（extraResources）
    return path.join(process.resourcesPath, "backend-ts");
  }
}

/**
 * 后端 node_modules 的位置。
 *
 * 打包版把它打进 app.asar（安装期只需写 1 个大文件，而不是 1.5 万个小文件 ——
 * 实测安装耗时 ≈ 文件数 × 18ms，与包体字节数无关）。入口 dist/main.js 仍是真实
 * 目录，Node 从它出发的 node_modules 向上查找永远走不到 asar 内，所以必须用
 * NODE_PATH 显式指路（ELECTRON_RUN_AS_NODE 下 asar 的 fs/解析补丁有效）。
 */
function getBackendNodeModulesPath(): string {
  return path.join(process.resourcesPath, "app.asar", "backend-ts", "node_modules");
}

/**
 * 把随包分发的 VC++ 运行时目录挂到后端进程 PATH 首位（仅 Windows）。
 *
 * @node-rs/jieba 的原生二进制动态链接 vcruntime140*.dll（全包唯一，其余原生模块都静态
 * 链接 CRT），干净系统没装 VC++ 运行时会 dlopen 失败，而它是在模块顶层被 require 的，
 * 会把整个后端进程带崩（实测：全新 Win10 虚拟机装完包后端起不来）。DLL 单份放在
 * resources/vc-runtime（打包时由 scripts/rebuild-native-electron.js 收集），靠 PATH
 * 让所有原生模块都能解析到。放「可执行文件同级」无效：libuv 用
 * LoadLibraryExW(LOAD_WITH_ALTERED_SEARCH_PATH) 加载 .node，搜索顺序是
 * 「.node 同目录 → System32 → Windows → cwd → PATH」，应用目录那一档会被替换掉。
 *
 * 键名沿用 process.env 里的原始大小写：Windows 环境块按 key 字符串存储，多造一个 "PATH"
 * 会与已有的 "Path" 并存、取值取前一个，注入就会静默失效。
 */
function backendCrtPathEnv(): Record<string, string> {
  if (process.platform !== "win32") return {};
  const crtDir = path.join(process.resourcesPath, "vc-runtime");
  if (!fs.existsSync(crtDir)) return {};
  const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") || "PATH";
  return { [pathKey]: `${crtDir}${path.delimiter}${process.env[pathKey] ?? ""}` };
}

// 确保 data 目录存在（文件化存储的知识库等落地物在 <dataHome>/data 下）
function ensureDataDir(dataHome: string): void {
  const paths = computeDataPaths(dataHome);
  if (!fs.existsSync(paths.dataDir)) {
    fs.mkdirSync(paths.dataDir, { recursive: true });
  }
}

// 后端健康看门狗：HTTP 探测 /api/v1/health，仅记录日志不做恢复动作。
// 探测失败原因必须区分：连接被拒（进程已死/端口未监听）vs 超时（进程在但事件循环阻塞）。
// 与 bridge 断开事件、真实进程退出码监视（watchBackendRealExit）三路交叉才能定性。
async function pingBackendHealth(): Promise<{ ok: boolean; reason: string }> {
  if (!backendPort) return { ok: false, reason: "未获取到端口" };
  try {
    const res = await fetch(`http://127.0.0.1:${backendPort}/api/v1/health`, {
      signal: AbortSignal.timeout(3000),
    });
    return { ok: res.ok, reason: res.ok ? "" : `HTTP ${res.status}` };
  } catch (err: any) {
    const code = err?.cause?.code || err?.code;
    if (err?.name === "TimeoutError" || code === "ETIMEDOUT") {
      return { ok: false, reason: "超时(3s)：进程在但事件循环阻塞" };
    }
    if (code === "ECONNREFUSED") {
      return { ok: false, reason: "连接被拒：端口无监听（进程已死或端口未 bind）" };
    }
    return { ok: false, reason: `${err?.name || "Error"}${code ? `/${code}` : ""}: ${err?.message || ""}` };
  }
}

function startBackendWatchdog(): void {
  if (backendWatchdogTimer) return;
  backendWatchdogTimer = setInterval(() => {
    // 启动期与主动停机期不判定失败
    if (isBackendStarting || isBackendStopping) return;
    void pingBackendHealth().then(({ ok, reason }) => {
      if (ok) {
        lastBackendHealthOkAt = Date.now();
        if (backendHealthAlerted) {
          log.info("[BackendWatchdog] 后端恢复响应");
        }
        backendHealthFailures = 0;
        backendHealthAlerted = false;
        lastBackendHealthFailReason = "";
        return;
      }
      lastBackendHealthFailReason = reason;
      backendHealthFailures += 1;
      if (backendHealthFailures === BACKEND_HEALTH_ALERT_THRESHOLD && !backendHealthAlerted) {
        backendHealthAlerted = true;
        const bridgeConnected = bridgeServer?.hasAuthenticatedClient() ?? false;
        const uptimeMin = backendStartedAt
          ? Math.round((Date.now() - backendStartedAt) / 60000)
          : -1;
        log.error(
          `[BackendWatchdog] 后端健康检查连续 ${BACKEND_HEALTH_ALERT_THRESHOLD} 次失败，` +
            `原因=${reason || "未知"}，bridge 已连接=${bridgeConnected}，` +
            `包装进程 PID=${backendProcess?.pid ?? "无"}(存活=${isPidAlive(backendProcess?.pid)})，` +
            `真实进程 PID=${backendRealPid || "未上报"}(存活=${isPidAlive(backendRealPid)})，` +
            `后端已启动 ${uptimeMin} 分钟，` +
            `最后正常响应=${lastBackendHealthOkAt ? new Date(lastBackendHealthOkAt).toLocaleTimeString() : "无记录"}。` +
            `真实进程退出码由 [BackendExit] 监视器在 10s 内给出；` +
            `若无 [BackendExit] 且真实进程已消失，才是外部强杀（TerminateProcess 不产生 WER/诊断报告）`,
        );
      } else if (backendHealthAlerted && backendHealthFailures % 20 === 0) {
        log.error(
          `[BackendWatchdog] 后端仍无响应（连续失败 ${backendHealthFailures} 次，原因=${lastBackendHealthFailReason}）`,
        );
      }
    });
  }, BACKEND_WATCHDOG_INTERVAL_MS);
}

// 启动 NestJS 后端服务
async function startBackend(): Promise<void> {
  // 防止重复启动
  if (isBackendStarting) {
    console.warn("⚠️  后端已在启动中，跳过重复调用");
    return Promise.resolve();
  }

  // 如果后端已经在运行，直接返回
  if (backendProcess && !backendProcess.killed) {
    console.warn("⚠️  后端已在运行，跳过重复调用");
    return Promise.resolve();
  }

  isBackendStarting = true;
  stderrBuffer = []; // 清空上次的 stderr 缓冲

  return new Promise(async (resolve, reject) => {
    const backendPath = getBackendPath();

    if (isDev) {
      // 开发模式：端口可通过 PORT 环境变量配置（0 = 系统自动分配，默认 3000）。
      // 移动访问开关**不改变** dev 端口：Vite dev server 的 /api 代理写死指向 3000，
      // 改端口会让浏览器直接访问 5173 时全部 500。开关只影响绑定地址（127.0.0.1
      // vs 0.0.0.0）与是否由后端 serve SPA，见下面的 env 注入。
      const mobileAccess = readMobileAccessConfig();
      backendPort = parseInt(process.env.PORT || "3000", 10);
      // 生产调试模式禁用热重载（改代码不触发后端重启，用于自举开发）
      const noWatch = GUADA_PROD_DEBUG;
      // 与 createWindow 的加载方式保持一致：USE_STATIC_FRONTEND=true 时窗口加载
      // dist，移动访问也应回落 dist；否则窗口走 Vite，移动访问同样指向 5173
      const useViteDevServer = process.env.USE_STATIC_FRONTEND !== "true";
      if (mobileAccess.lanEnabled && useViteDevServer) {
        console.log("开发模式：移动访问由 Vite dev server (http://127.0.0.1:5173) 提供，支持热重载");
      }
      const portDesc = backendPort === 0 ? "自动分配（随机）" : String(backendPort);
      console.log(
        `开发模式：使用端口 ${portDesc}${noWatch ? "（生产调试，无热重载）" : "（热重载）"}`,
      );
      // dev 端口固定（默认 3000）：先对账清掉上一次遗留的孤儿后端，否则本次 bind 必失败
      if (backendPort !== 0) {
        await reclaimDevPort(backendPort, path.resolve(backendPath, ".."));
      }
      // 开发模式：使用 spawn 启动后端
      const { spawn } = await import("child_process");
      const nodePath = process.platform === "win32" ? "npx.cmd" : "npx";
      const launcher = noWatch ? "ts-node" : "ts-node-dev";
      const entryScript = path.join(backendPath, "src", "main.ts");

      // 检测数据目录（先算路径：下面要给 ts-node-dev 传忽略插件目录的 --ignore-watch）
      const dataHome = detectDataPath();
      const paths = computeDataPaths(dataHome);
      const devPluginsDir = path.resolve(backendPath, "..", "plugins");

      // ts-node-dev 会监视子进程 require 过的每个文件（deps-level 0 = 非 node_modules 全纳入）。
      // 外置插件入口就在插件目录里，装/重装会替换该文件并重新 require → chokidar 判成
      // 「文件被修改」→ ts-node-dev 杀掉后端重启（TerminateProcess，退出码 1，无 lastBreath
      // /诊断报告）→ 内存里的安装任务随进程消失，前端轮询 404 报「连接中断」。
      // 插件目录是用户数据不是源码，必须排除在热重载监视之外。
      const args = noWatch
        ? [launcher, "--transpile-only", entryScript]
        : [
            launcher,
            "--respawn",
            "--transpile-only",
            "--ignore-watch",
            paths.pluginsDir,
            "--ignore-watch",
            devPluginsDir,
            entryScript,
          ];

      console.log(
        noWatch
          ? "生产调试模式：使用 ts-node 启动后端（无热重载）"
          : "开发模式：使用 ts-node-dev 启动后端（支持热重载）",
      );

      console.log(`数据目录: ${dataHome}`);

      ensureDataDir(dataHome);

      const staticDir = path.join(backendPath, "static");

      console.log("Static directory:", staticDir);
      console.log("Upload directory:", paths.uploadDir);
      console.log("Backend logs directory:", paths.logsDir);
      console.log("Skills directory:", paths.skillsDir);
      console.log("Workspace directory:", paths.workspaceDir);
      console.log("Plugins directory:", paths.pluginsDir);

      const spawnOptions: any = {
        cwd: backendPath,
        env: {
          ...process.env,
          // Windows：VC++ 运行时目录进 PATH 首位（见 backendCrtPathEnv），
          // 保证 @node-rs/jieba 这类动态链接运行时的原生模块在干净系统上也能加载
          ...backendCrtPathEnv(),
          NODE_ENV: "development",
          PORT: String(backendPort),
          BASE_URL: "__auto__", // 相对路径模式：页面源 guada-app://app，资源与 API 由主进程代理
          // 致命错误诊断报告：原生崩溃/内存耗尽时生成完整现场（native 栈、模块列表）。
          // 外部强杀（TerminateProcess）与 process.exit() 都不产生报告：报告缺失不能证明是他杀，
          // 定性以 [BackendExit] 记录的退出码为准（Node 不会自建 --report-dir，故需先 mkdir）
          NODE_OPTIONS: [
            process.env.NODE_OPTIONS,
            "--max-old-space-size=4096",
            "--report-on-fatalerror",
            "--report-uncaught-exception",
            `--report-dir=${diagnosticReportDir(paths.logsDir)}`,
          ].filter(Boolean).join(" "),
          STATIC_DIR: staticDir,
          UPLOAD_ROOT_DIR: paths.uploadDir,
          UPLOAD_URL_PREFIX: "/uploads",
          SETTINGS_DIR: dataHome, // 传递设置目录
          USERDATA_DIR: dataHome, // 传递用户数据目录
          LOGS_DIR: paths.logsDir, // 传递后端日志目录
          SKILLS_DIR: paths.skillsDir, // 传递技能目录
          PROVIDERS_DIR: paths.providersDir, // 供应商配置文件目录（YAML）
          WORKSPACE_BASE_DIR: paths.workspaceDir, // 传递会话工作目录基础路径
          PLUGINS_USER_DIR: paths.pluginsDir, // 用户安装的插件目录
          PLUGINS_DEV_DIR: devPluginsDir, // 开发模式外部插件目录
          ELECTRON_APP: "true", // 标识这是 Electron 环境
          // 移动访问：LAN 开启时绑 0.0.0.0，否则只绑回环（公网隧道走 127.0.0.1，
          // 不需要对外监听）。
          // dev + Vite：移动端入口指向 Vite dev server（5173，host:true），
          // 局域网/公网访问都能享受热重载；后端不再 serve 编译产物。
          // dev + USE_STATIC_FRONTEND：退回 dist 模式。
          LISTEN_HOST: mobileAccess.lanEnabled ? "0.0.0.0" : "127.0.0.1",
          // relay 模式经隧道客户端（127.0.0.1）转发并携带 X-Forwarded-Proto，
          // 信任回环代理以便后端正确判断 https / Secure Cookie。
          ...(mobileAccess.publicEnabled && mobileAccess.publicMode === "relay"
            ? { TRUST_PROXY: process.env.TRUST_PROXY || "loopback" }
            : {}),
          ...(useViteDevServer
            ? ({
                MOBILE_WEB_HOST: "127.0.0.1",
                MOBILE_WEB_PORT: "5173",
              } as Record<string, string>)
            : {}),
          ...(mobileAccess.lanEnabled || mobileAccess.publicEnabled
            ? useViteDevServer
              ? {}
              : ({
                  FRONTEND_DIST_DIR: path.join(
                    __dirname,
                    "..",
                    "..",
                    "frontend",
                    "dist",
                  ),
                } as Record<string, string>)
            : {}),
          GUADA_BRIDGE_PATH: process.env.GUADA_BRIDGE_PATH,
          GUADA_BRIDGE_TOKEN: process.env.GUADA_BRIDGE_TOKEN,
        },
        stdio: ["pipe", "pipe", "pipe"],
        shell: true,
      // 后端保持隐藏；终端使用 node-pty 随包 conpty.dll，
      // 不再依赖 Electron/ts-node-dev 的控制台上下文。
      windowsHide: true,
      };

      backendProcess = spawn(nodePath, args, spawnOptions);
      backendStartedAt = Date.now();
    } else {
      // 生产模式：使用 0 让系统自动分配端口，通过 IPC 获取
      // 移动访问开启时仅额外传前端目录让后端 serve SPA（端口不变）
      const mobileAccess = readMobileAccessConfig();
      backendPort = 0;
      const { spawn } = await import("child_process");
      const nodePath = process.execPath;
      const scriptPath = path.join(backendPath, "dist", "main.js");

      // 检查文件是否存在
      if (!fs.existsSync(scriptPath)) {
        console.error("后端文件不存在:", scriptPath);
        reject(new Error("Backend files not found"));
        return;
      }

      console.log("生产模式：从 unpacked 目录启动后端");
      console.log("后端路径:", backendPath);

      // 检测数据目录
      const dataHome = detectDataPath();
      const paths = computeDataPaths(dataHome);
      console.log(`数据目录: ${dataHome}`);

      // 确保数据目录存在
      ensureDataDir(dataHome);

      const staticDir = path.join(backendPath, "static");

      console.log("Static directory:", staticDir);
      console.log("Upload directory:", paths.uploadDir);
      console.log("Backend logs directory:", paths.logsDir);
      console.log("Skills directory:", paths.skillsDir);
      console.log("Workspace directory:", paths.workspaceDir);
      console.log("Plugins directory:", paths.pluginsDir);
      // 随包分发的插件目录（extraResources: plugins/guada-themes → resources/plugins）。
      // 生产后端没有 TS loader，插件入口必须是 JS；内置主题靠这里才加载得到。
      const builtinPluginsDir = path.join(process.resourcesPath, "plugins");
      console.log("Builtin plugins directory:", builtinPluginsDir);

      // 使用 spawn 启动后端
      const spawnOptions: any = {
        cwd: backendPath,
        env: {
          ...process.env,
          // Windows：VC++ 运行时目录进 PATH 首位（见 backendCrtPathEnv），
          // 保证 @node-rs/jieba 这类动态链接运行时的原生模块在干净系统上也能加载
          ...backendCrtPathEnv(),
          NODE_ENV: "production",
          ELECTRON_RUN_AS_NODE: "1", // 关键：以纯 Node 模式运行
          NODE_NO_WARNINGS: "1", // 抑制 Node.js 警告（如 punycode 弃用警告）
          // 致命错误诊断报告：原生崩溃/内存耗尽时生成完整现场（native 栈、模块列表）。
          // 外部强杀（TerminateProcess）与 process.exit() 都不产生报告：报告缺失不能证明是他杀，
          // 定性以 [BackendExit] 记录的退出码为准（Node 不会自建 --report-dir，故需先 mkdir）
          NODE_OPTIONS: [
            process.env.NODE_OPTIONS,
            "--max-old-space-size=4096",
            "--report-on-fatalerror",
            "--report-uncaught-exception",
            `--report-dir=${diagnosticReportDir(paths.logsDir)}`,
          ].filter(Boolean).join(" "),
          // 后端依赖在 app.asar 内（见 getBackendNodeModulesPath），真实目录里没有 node_modules
          NODE_PATH: getBackendNodeModulesPath(),
          PORT: backendPort.toString(),
          BASE_URL: "__auto__", // 相对路径模式（桌面页面源固定为 guada-app://app）
          STATIC_DIR: staticDir,
          UPLOAD_ROOT_DIR: paths.uploadDir,
          UPLOAD_URL_PREFIX: "/uploads",
          SETTINGS_DIR: dataHome, // 传递设置目录
          USERDATA_DIR: dataHome, // 传递用户数据目录
          LOGS_DIR: paths.logsDir, // 传递后端日志目录
          SKILLS_DIR: paths.skillsDir, // 传递技能目录
          WORKSPACE_BASE_DIR: paths.workspaceDir, // 传递会话工作目录基础路径
          PLUGINS_USER_DIR: paths.pluginsDir, // 用户安装的插件目录
          PLUGINS_BUILTIN_DIR: builtinPluginsDir, // 随包分发的内置插件目录（只读）
          ELECTRON_APP: "true", // 标识这是 Electron 环境
          // 移动访问：LAN 开启时绑 0.0.0.0，否则只绑回环；LAN/公网任一开启都由
          // 后端 serve 打包前端（asar 内路径，后端已从 asar 读 node_modules，
          // 读静态文件同样可行）。公网模式走 127.0.0.1 + SSH 反向隧道，不对外监听。
          LISTEN_HOST: mobileAccess.lanEnabled ? "0.0.0.0" : "127.0.0.1",
          // relay 模式经隧道客户端（127.0.0.1）转发并携带 X-Forwarded-Proto，
          // 信任回环代理以便后端正确判断 https / Secure Cookie。
          ...(mobileAccess.publicEnabled && mobileAccess.publicMode === "relay"
            ? { TRUST_PROXY: process.env.TRUST_PROXY || "loopback" }
            : {}),
          ...(mobileAccess.lanEnabled || mobileAccess.publicEnabled
            ? ({
                FRONTEND_DIST_DIR: path.join(
                  __dirname,
                  "..",
                  "..",
                  "frontend",
                  "dist",
                ),
              } as Record<string, string>)
            : {}),
          GUADA_BRIDGE_PATH: process.env.GUADA_BRIDGE_PATH,
          GUADA_BRIDGE_TOKEN: process.env.GUADA_BRIDGE_TOKEN,
        },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      };

      backendProcess = spawn(nodePath, [scriptPath], spawnOptions);
      backendStartedAt = Date.now();
    }

    if (!backendProcess) {
      reject(new Error("Failed to create backend process"));
      return;
    }

    let isResolved = false;
    // 通过 BridgeServer 监听后端端口上报事件
    bridgeServer?.onEvent("port_ready", (data: any) => {
      // 后端上报自身 PID：dev 包装链下 Electron 只能看到 cmd/npx，真实进程的死亡
      // 需要它自己的句柄退出监视来留证据（ts-node-dev 热重载会再次上报，据此换监视器）
      if (typeof data?.pid === "number") watchBackendRealExit(data.pid);
      if (data?.port && !isResolved) {
        backendPort = data.port;
        console.log(`通过 Bridge 接收到后端端口号 ${backendPort}`);
        isBackendStarting = false;
        isResolved = true;
        resolve();
      }
    });

    // 处理 stdout
    backendProcess.stdout?.on("data", (data) => {
      const message = data.toString().trim();
      if (message) {
        console.log(`[Backend] ${message}`);
        // ts-node-dev 的 restart() 会往 stdout 打 "[INFO] HH:MM:ss Restarting: <file> has been modified"
        // （timestamp 默认开启，因此中间隔着时间戳），这是判定热重载的唯一硬证据
        // （Windows 下 SIGTERM=TerminateProcess，退出码与日志都和异常死亡一样）
        const plain = message.replace(/\u001b\[[0-9;]*m/g, "");
        if (/\[(INFO|WARN)\]\s*(?:\d{2}:\d{2}:\d{2}\s+)?(Restarting|Reinitializing TS compilation)/.test(plain)) {
          lastHotReloadNoticeAt = Date.now();
          log.info(`[BackendReload] ${plain}`);
        }
      }

      // // 开发模式：通过日志检测启动成功（开发环境固定端口 3000）
      // if (isDev && message.includes("Application is running on") && !isResolved) {
      //   isBackendStarting = false;
      //   isResolved = true;
      //   console.log(`[Backend] Application is running on port ${backendPort}`);
      //   resolve();
      // }
    });

    // 处理 stderr
    backendProcess.stderr?.on("data", (data) => {
      const errorMessage = data.toString().trim();
      if (errorMessage) {
        console.error(`[Backend Error] ${errorMessage}`);
        stderrBuffer.push(errorMessage);
        if (stderrBuffer.length > MAX_STDERR_LINES) {
          stderrBuffer.shift();
        }
      }
    });

    // 处理错误
    backendProcess.on("error", (error) => {
      log.error("后端进程启动失败:", error);
      isBackendStarting = false; // 重置标志
      reject(error);
    });

    // 处理退出（dev 下这是 cmd/npx 包装进程，真实后端的退出由 [BackendExit] 监视器报告）
    backendProcess.on("exit", (code) => {
      log.info(`后端包装进程退出，退出码: ${code} (pid=${backendProcess?.pid})`);
      isBackendStarting = false; // 重置标志
      isBackendReady = false;
      backendProcess = null;
      stopBackendExitWatcher();
      const realAlive = isPidAlive(backendRealPid);
      if (realAlive && !isBackendStopping) {
        log.error(
          `[BackendExit] 包装树已死但真实后端 PID=${backendRealPid} 仍在运行（孤儿进程，无人重启它），请检查进程树清理`,
        );
      }
      backendRealPid = 0;

      if (code !== 0 && code !== null && !isBackendStopping) {
        log.error(`后端进程异常退出，退出码: ${code} —— ${describeExitCode(code)}`);

        // 保存崩溃日志（stderr 最后 200 行）
        writeBackendCrashLog({
          exitCode: code,
          exitCodeMeaning: describeExitCode(code),
          signal: code === 134 ? "SIGABRT (原生模块崩溃或内存不足)" : undefined,
          realProcessAlive: realAlive,
          stderr: stderrBuffer.join("\n") || "(无 stderr 输出)",
        });

        // 显示重启对话框
        const exitCodeDesc = code === 134 ? "\n\n退出码 134 = SIGABRT，通常由原生模块崩溃或内存不足引起。" : "";
        const msgOptions = {
          type: "error" as const,
          title: "后端异常退出",
          message: `后端服务异常退出（退出码: ${code}）`,
          detail: `可能由于内存不足或原生模块异常导致。${exitCodeDesc}\n\n是否重新启动后端服务？`,
          buttons: ["重启后端", "不重启"],
          defaultId: 0,
          cancelId: 1,
        };

        (mainWindow && !mainWindow.isDestroyed()
          ? dialog.showMessageBox(mainWindow, msgOptions)
          : dialog.showMessageBox(msgOptions)
        ).then((result) => {
          if (result.response === 0) {
            log.info("用户选择重启后端");
            stderrBuffer = [];
            backendReadyPromise = startBackend()
              .then(() => {
                isBackendReady = true;
                log.info("后端重启成功");
              })
              .catch((err) => {
                log.error("后端重启失败:", err);
                isBackendReady = true;
              });
          }
        });
      }
    });

    // 设置超时
    setTimeout(() => {
      reject(new Error("Backend startup timeout"));
    }, 60000);
  });
}

// 创建系统托盘图标
function createTray() {
  const isMac = process.platform === "darwin";
  const iconPath = isMac ? path.join(systemIconDir, "menubar-iconTemplate.png") : windowIconPath;

  // macOS 菜单栏使用 Template 图标（自动适配深色/浅色菜单栏）
  const trayIcon = nativeImage.createFromPath(iconPath);
  if (isMac) {
    trayIcon.setTemplateImage(true);
  }

  tray = new Tray(trayIcon);
  tray.setToolTip(trayLabel);

  updateTrayMenu();

  // 左键单击恢复窗口
  tray.on("click", () => {
    if (mainWindow) {
      if (mainWindow.isVisible()) {
        mainWindow.focus();
      } else {
        mainWindow.show();
      }
    } else {
      createWindow();
    }
  });

  // macOS 双击行为
  tray.on("double-click", () => {
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

/** 更新托盘上下文菜单（含动态状态信息） */
function updateTrayMenu() {
  if (!tray) return;
  const items: MenuItemConstructorOptions[] = [
    {
      label: `运行中: ${trayStats.running}  未读: ${trayStats.unread}`,
      enabled: trayStats.running > 0 || trayStats.unread > 0,
      icon: undefined,
    },
    { type: "separator" },
    {
      label: "显示主窗口",
      click: () => {
        if (mainWindow) {
          mainWindow.show();
          mainWindow.focus();
        } else {
          createWindow();
        }
      },
    },
    {
      // 与设置页同一个开关（后端为单一真相）：这里只改 runtime 并通知渲染层落盘
      label: "显示桌面宠物",
      type: "checkbox",
      checked: petSettings.enabled,
      click: (item) => {
        petSettings = { ...petSettings, enabled: item.checked };
        applyPetSettings();
        mainWindow?.webContents.send("pet:action", {
          kind: "toggle-enabled",
          enabled: item.checked,
        });
        updateTrayMenu();
      },
    },
    { type: "separator" },
    {
      label: "退出",
      click: () => {
        app.quit();
      },
    },
  ];
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

/**
 * 用户形象目录（导入的形象落这里，不随安装包升级被覆盖）
 */
function userPetsDir(): string {
  const dir = path.join(app.getPath("userData"), "pets");
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (error) {
    log.warn("[pet] 创建用户形象目录失败:", error);
  }
  return dir;
}

/**
 * 桌宠素材根（顺序即优先级，先命中者胜出）。
 *
 * - user    ：我们导入的，可写，放在 userData 下（不随升级丢失）
 * - petdex  ：用户自己在终端跑 `npx petdex install <slug>` 装的目录，只读扫描
 * - codex   ：Codex 桌面端自己的宠物目录，只读扫描
 * - bundled ：随安装包内置（柒）
 *
 * 之所以把 petdex/codex 也扫进来：用户在外部装完宠物后不该再回来手动导入一遍。
 */
function resolvePetRoots(): PetRoot[] {
  const home = app.getPath("home");
  return [
    { dir: userPetsDir(), source: "user" },
    { dir: path.join(home, ".petdex", "pets"), source: "petdex" },
    { dir: path.join(home, ".codex", "pets"), source: "codex" },
    {
      dir: resolvePetsRootDir(isDev, __dirname, process.resourcesPath),
      source: "bundled",
    },
  ];
}

/**
 * 监听外部宠物目录，变化时通知设置页刷新。
 *
 * 覆盖的场景：用户在终端里 `npx petdex install boba`、或者在 Codex 里装了新宠物，
 * 设置页开着就能自动出现，不用关掉重开。
 * 只监听这三个「可能出现新目录」的根；bundled 是安装包内的，不会变。
 */
function watchPetRootDirs(): void {
  const dirs = resolvePetRoots()
    .filter((root) => root.source !== "bundled")
    .map((root) => root.dir);

  let timer: NodeJS.Timeout | null = null;
  const notify = () => {
    if (timer) clearTimeout(timer);
    // 防抖：petdex 安装会连续创建多个文件，逐个事件都刷新会闪
    timer = setTimeout(() => {
      timer = null;
      mainWindow?.webContents.send("pet:avatars-changed");
    }, 400);
  };

  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    try {
      const watcher = fs.watch(dir, { persistent: false }, notify);
      watcher.on("error", (error) => log.warn(`[pet] 监听目录失败 ${dir}:`, error));
    } catch (error) {
      log.warn(`[pet] 无法监听目录 ${dir}:`, error);
    }
  }
}

/**
 * 应用桌宠设置（形象 + 显隐 + 透明度）
 *
 * 与旧的「悬浮任务状态卡」不同：桌宠**常驻桌面**，不再跟随主窗口的最小化/隐藏状态。
 * 开关只由 petSettings.enabled 决定。
 */
function applyPetSettings() {
  if (!petWindow) return;
  // 先切形象（会重建窗口），再套用大小/速度/显隐/透明度
  petWindow.setAvatar(petSettings.avatarId);
  petWindow.setScale(petSettings.scale);
  petWindow.setAnimationSpeed(petSettings.animationSpeed);
  petWindow.setEnabled(petSettings.enabled);
  petWindow.setOpacity(petSettings.opacity);
}

// ── guada-app:// 特权协议（桌面生产形态的页面源） ──
//
// 为什么要换掉 file://：file: 页面没有可用的源，既不能让 Cookie 成为同源凭据，
// 也无法安全地代理 API。改为注册一个标准安全协议，页面源固定为
// `guada-app://app/`：
// - 页面与静态资源从 frontend/dist 返回；
// - /api、/uploads、/static、/agents 由主进程代理到 127.0.0.1:<动态端口>，
//   并注入主进程内存里的会话 Cookie（渲染进程永远读不到它）；
// - 后端 Set-Cookie 被捕获后不再回传给页面（HttpOnly 语义由代理层兜住）。
// 必须在 app ready 之前注册，否则协议不生效。
const GUADA_APP_SCHEME = "guada-app";
const GUADA_APP_ORIGIN = `${GUADA_APP_SCHEME}://app`;
protocol.registerSchemesAsPrivileged([
  WORKSPACE_PREVIEW_SCHEME,
  {
    scheme: GUADA_APP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      codeCache: true,
    },
  },
]);

/** 需要转发到后端的路径前缀（其余路径都从 dist 读取） */
const PROXIED_PREFIXES = ["/api/", "/uploads/", "/static/", "/agents/"];

/**
 * 主进程会话 Cookie 罐（实现见 desktop-session-jar.ts）。
 *
 * 加密落盘：勾选「记住我」的登录会在应用重启后自动恢复；会话 Cookie 只留内存。
 * 必须在 app ready 后创建并 await restore()，早于主窗口加载。
 */
let desktopSessionJar: DesktopSessionJar | null = null;

function resolveFrontendDistDir(): string {
  // dev: electron/dist → repo/frontend/dist；packaged: app.asar/frontend/dist
  return path.resolve(path.join(__dirname, "..", "..", "frontend", "dist"));
}

function guadaAppNotFound(): Response {
  return new Response("Not Found", { status: 404 });
}

function serveDistFile(filePath: string): Promise<Response> {
  // net.fetch 支持 file:，并自动带 Content-Type
  return net.fetch(pathToFileURL(filePath).toString());
}

/**
 * 把页面内的后端请求转发到 127.0.0.1:<动态端口>。
 *
 * - 剥离渲染进程带来的 host/cookie/origin 等头，换成主进程持有的会话 Cookie；
 * - 不添加 Origin（后端 CSRF 对「无 Origin 的同源代理」放行，凭据由 Cookie 证明）；
 * - 请求体以流透传（上传大文件不落内存），响应体流式返回（Range/206 可边下边播）；
 * - 响应剔除 set-cookie（凭据不得进入渲染进程）与逐跳头。
 */
async function proxyToBackend(request: Request, url: URL): Promise<Response> {
  if (!backendPort) {
    return new Response("Backend not ready", { status: 503 });
  }

  const targetUrl = `http://127.0.0.1:${backendPort}${url.pathname}${url.search}`;
  const headers = new Headers(request.headers);
  // 只有应用页面自身的同源请求才带会话 Cookie。Markdown 的沙箱预览 iframe
  // 是不透明源，其请求在 Chromium 里标记为 cross-site：不能给它注入凭据，
  // 并把 Origin 固定为 null，让后端 CSRF 拒掉任何写操作。
  // （预览子资源靠路径里的票据鉴权，不需要 Cookie。）
  const fetchSite = (request.headers.get("sec-fetch-site") ?? "").toLowerCase();
  const fromAppPage = fetchSite === "" || fetchSite === "same-origin";
  for (const name of [
    "host",
    "cookie",
    "origin",
    "referer",
    "accept-encoding",
    "sec-fetch-site",
    "sec-fetch-mode",
    "sec-fetch-dest",
    "connection",
  ]) {
    headers.delete(name);
  }
  if (fromAppPage) {
    const cookie = desktopSessionJar?.header() ?? "";
    if (cookie) headers.set("cookie", cookie);
  } else {
    headers.set("origin", "null");
  }

  const init: RequestInit & { duplex?: "half" } = {
    method: request.method,
    headers,
    redirect: "manual",
  };
  if (request.method !== "GET" && request.method !== "HEAD" && request.body) {
    init.body = request.body;
    init.duplex = "half";
  }

  const upstream = await fetch(targetUrl, init);

  // 捕获后端下发的会话 Cookie，但不透传给页面
  const setCookie =
    typeof (upstream.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie ===
    "function"
      ? (upstream.headers as unknown as { getSetCookie: () => string[] }).getSetCookie()
      : [];
  desktopSessionJar?.capture(setCookie);

  const responseHeaders = new Headers(upstream.headers);
  for (const name of [
    "set-cookie",
    "content-encoding",
    "content-length",
    "transfer-encoding",
    "connection",
    "keep-alive",
  ]) {
    responseHeaders.delete(name);
  }

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
}

/** 注册 guada-app:// 处理器（必须在 app ready 之后调用一次） */
function registerGuadaAppProtocol(): void {
  const distDir = resolveFrontendDistDir();

  protocol.handle(GUADA_APP_SCHEME, async (request) => {
    const url = new URL(request.url);
    if (url.host !== "app") return guadaAppNotFound();

    let pathname: string;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return guadaAppNotFound();
    }

    if (pathname === "/" || pathname === "/index.html") {
      return serveDistFile(path.join(distDir, "index.html"));
    }

    // 先看 dist 里是否真有这个文件（/assets、/images、/favicon.ico…）
    const candidate = path.resolve(distDir, `.${pathname}`);
    if (
      candidate.startsWith(distDir + path.sep) &&
      fs.existsSync(candidate) &&
      fs.statSync(candidate).isFile()
    ) {
      return serveDistFile(candidate);
    }

    if (PROXIED_PREFIXES.some((prefix) => pathname.startsWith(prefix))) {
      try {
        return await proxyToBackend(request, url);
      } catch (error) {
        log.error("[guada-app] 代理请求失败:", error);
        return new Response("Bad Gateway", { status: 502 });
      }
    }

    return guadaAppNotFound();
  });

  log.info(`[guada-app] protocol ready (dist: ${distDir})`);
}

/**
 * WebSocket 握手头注入。
 *
 * 打包桌面里页面源是 guada-app://app，而事件/终端 WS 必须连到后端的真实端口
 * （协议处理器只代理 HTTP）。Chromium 不会把主进程 Cookie 罐里的会话带到 WS
 * 握手上，Origin 也是 guada-app://app；这里只对「主窗口发往本应用后端」的升级
 * 请求注入 Cookie 并把 Origin 改写为后端源。其它 127.0.0.1 的 WS（浏览器自动化
 * 打开的本机网站）原样放行。
 */
function installDesktopWsCookieInjection(): void {
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ["ws://127.0.0.1/*", "wss://127.0.0.1/*"] },
    (details, callback) => {
      let target: URL;
      try {
        target = new URL(details.url);
      } catch {
        return callback({});
      }
      // 只接管发往本应用后端的连接
      if (!backendPort || target.port !== String(backendPort)) {
        return callback({});
      }

      const sender =
        typeof details.webContentsId === "number"
          ? webContents.fromId(details.webContentsId)
          : null;
      const fromMainWindow =
        !!mainWindow &&
        !!sender &&
        !mainWindow.isDestroyed() &&
        sender.id === mainWindow.webContents.id &&
        sender.getURL().startsWith(`${GUADA_APP_ORIGIN}/`);

      if (!fromMainWindow) {
        // 其它渲染上下文（浏览器自动化 webview 等）不得携带本应用的会话
        return callback({ cancel: true });
      }

      const requestHeaders = details.requestHeaders ?? {};
      // 头名大小写不敏感：先删掉渲染进程带来的同名头，避免重复/旧值残留
      for (const key of Object.keys(requestHeaders)) {
        const lower = key.toLowerCase();
        if (lower === "cookie" || lower === "origin") delete requestHeaders[key];
      }
      const cookie = desktopSessionJar?.header() ?? "";
      if (cookie) requestHeaders["Cookie"] = cookie;
      requestHeaders["Origin"] = `http://127.0.0.1:${backendPort}`;
      return callback({ requestHeaders });
    },
  );
}

// 判断是否为本地地址（允许在主窗口内导航）
function isLocalUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === GUADA_APP_SCHEME + ":") return true;
    if (parsed.protocol === "file:") return true;
    if (
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "[::1]"
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

// 判断是否为安全的外部链接（仅允许 http/https）
function isSafeExternalUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * "用系统默认程序打开本地文件" 的路径校验。
 *
 * 与 open-external 的 http(s) 白名单不同，这里必须接受任意绝对路径
 * （markdown 里的 file:// 链接指向的地方本来就不受工作目录约束），
 * 因此改从「防执行」角度收口：
 * - 必须是绝对路径，且不含 NUL；
 * - 拒绝可执行/脚本/安装包扩展名 —— 模型输出一条 file:///.../evil.bat
 *   不应变成一次代码执行（shell.openPath 会按扩展名交给系统关联程序）。
 */
const BLOCKED_OPEN_PATH_EXTENSIONS = new Set([
  ".exe", ".com", ".bat", ".cmd", ".msi", ".scr", ".pif",
  ".ps1", ".psm1", ".vbs", ".vbe", ".js", ".jse", ".wsf", ".wsh",
  ".hta", ".cpl", ".jar", ".reg", ".lnk", ".app", ".sh", ".command",
  ".scpt", ".msc", ".inf", ".sct", ".dll",
]);

function validateOpenPath(targetPath: unknown): { ok: true } | { ok: false; error: string } {
  if (typeof targetPath !== "string" || !targetPath.trim()) {
    return { ok: false, error: "路径不能为空" };
  }
  if (targetPath.includes("\0")) {
    return { ok: false, error: "路径非法" };
  }
  if (!path.isAbsolute(targetPath)) {
    return { ok: false, error: "仅支持绝对路径" };
  }
  const ext = path.extname(targetPath).toLowerCase();
  if (BLOCKED_OPEN_PATH_EXTENSIONS.has(ext)) {
    log.warn(`[Security] Blocked open-path for executable extension: ${targetPath}`);
    return { ok: false, error: `出于安全考虑，不允许直接打开该类型文件（${ext}）` };
  }
  return { ok: true };
}

// 拦截外部链接：弹窗确认后用系统默认浏览器打开
async function handleExternalUrl(url: string): Promise<void> {
  if (!isSafeExternalUrl(url)) {
    log.warn(`[Security] Blocked non-http(s) URL: ${url}`);
    return;
  }
  const result = await dialog.showMessageBox(mainWindow!, {
    type: "question",
    title: "打开外部链接",
    message: "即将在默认浏览器中打开以下链接：",
    detail: url,
    buttons: ["打开", "取消"],
    defaultId: 0,
    cancelId: 1,
  });
  if (result.response === 0) {
    await shell.openExternal(url);
  }
}

// 设置应用菜单（macOS 需要标准菜单栏：App 菜单 / 编辑 / 视图 / 窗口 / 帮助）
function setupApplicationMenu() {
  const isMac = process.platform === "darwin";

  const appMenuItems: MenuItemConstructorOptions[] = isMac
    ? [
        { role: "about" },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ]
    : [];

  const editSubmenu: MenuItemConstructorOptions[] = [
    { role: "undo" },
    { role: "redo" },
    { type: "separator" },
    { role: "cut" },
    { role: "copy" },
    { role: "paste" },
    ...(isMac
      ? ([
          { role: "pasteAndMatchStyle" },
          { role: "delete" },
          { role: "selectAll" },
        ] as MenuItemConstructorOptions[])
      : ([
          { role: "delete" },
          { type: "separator" },
          { role: "selectAll" },
        ] as MenuItemConstructorOptions[])),
  ];

  const windowSubmenu: MenuItemConstructorOptions[] = isMac
    ? [
        { role: "minimize" },
        { role: "zoom" },
        { type: "separator" },
        { role: "front" },
        { type: "separator" },
        { role: "window" },
      ]
    : [{ role: "minimize" }, { role: "close" }];

  const template: MenuItemConstructorOptions[] = [
    ...(isMac ? ([{ label: app.name, submenu: appMenuItems }] as MenuItemConstructorOptions[]) : []),
    {
      label: "编辑",
      submenu: editSubmenu,
    },
    {
      label: "视图",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: "窗口",
      submenu: windowSubmenu,
    },
    {
      role: "help",
      submenu: [
        {
          label: "打开数据目录",
          click: () => shell.openPath(app.getPath("userData")),
        },
        {
          label: "打开安装目录",
          click: () => {
            const installPath = isDev ? __dirname : path.dirname(app.getPath("exe"));
            shell.openPath(installPath);
          },
        },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// 创建窗口
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    // 保持现有 hidden 与原生边缘配置，不设置 frame:false。
    // Windows 只关闭 overlay 按钮，由面板内 DOM 控件承载；Linux 保持原生 overlay。
    titleBarStyle: "hidden",
    titleBarOverlay: process.platform === "win32" ? false : {
      color: "#00000000",
      symbolColor: "#ffffff",
      height: TITLEBAR_HEIGHT,
    },
    icon: windowIconPath,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true, // 启用 <webview> 标签，用于浏览器自动化内嵌预览
      // 关闭后台节流：隐藏到托盘/最小化时渲染进程定时器会被默认节流（可降到 1 次/分钟），
      // 而任务栏未读角标依赖 useTrayStats 的 2s 轮询推送 unread，节流会让红点滞后出现/滞后消失。
      backgroundThrottling: false,
    },
    show: false,
    // Linux：应用菜单是窗口内的一条横栏，与自绘标题行叠在一起会多占一行，
    // 默认收起（Alt 唤出），与 GNOME 习惯一致
    autoHideMenuBar: process.platform === "linux",
    // Linux 的窗口是无边框的（titleBarStyle: hidden 生效）。
    // 注意：**不要**在这里开 transparent —— 实测 X11（Ubuntu 24.04 + GNOME）下
    // 透明窗口会让渲染进程整页空白（无合成路径），圆角/阴影方案见
    // style.css 的 html.platform-linux（当前只做描边与圆角，阴影用原生装饰时才有）。
    backgroundColor: "#000000",
    // macOS：红绿灯与 40px 高标题行垂直对齐（默认位置偏上）
    trafficLightPosition: { x: 14, y: 13 },
  });

  protectHtmlPreviewWebviews(mainWindow.webContents);

  // 设置应用菜单
  setupApplicationMenu();

  // 新窗口没有 overlay：重置角标状态，让下一次轮询按当前未读重新应用
  // （macOS 关窗后由 Dock 承载角标，重新激活时同样需要重新 setBadgeCount）
  taskbarUnreadBadgeActive = false;

  if (isDev) {
    // 开发环境：根据 USE_STATIC_FRONTEND 决定加载方式
    if (process.env.USE_STATIC_FRONTEND === "true") {
      // 使用编译后的静态前端文件：同样走特权协议，保持与生产一致的源与 Cookie 行为
      mainWindow.loadURL(`${GUADA_APP_ORIGIN}/`);
    } else {
      // 使用 Vite 开发服务器（热重载）；页面与 /api 同源，Cookie 天然携带
      mainWindow.loadURL("http://localhost:5173");
    }

    // 不再自动打开开发者工具，用户可以通过 Debug 菜单手动打开
    // setTimeout(() => {
    //   mainWindow?.webContents.openDevTools({ mode: 'right' })
    // }, 1000)
  } else {
    // 生产环境：页面源固定为 guada-app://app；静态资源与 /api 都由主进程协议处理，
    // 渲染进程不接触后端动态端口，也不持有任何凭据。
    mainWindow.loadURL(`${GUADA_APP_ORIGIN}/`);

    // 生产环境也不自动打开开发者工具
    // if (process.env.DEBUG_MODE === 'true') {
    //   setTimeout(() => {
    //     mainWindow?.webContents.openDevTools({ mode: 'right' })
    //   }, 1000)
    // }
  }

  // 窗口准备好后显示。
  // 主题防闪烁由前端加载页承担：后端未就绪时路由守卫强制停留在品牌加载页
  // （/empty），后端就绪后前端先应用主题再跳回主页面（frontend/src/main.js
  // 的 waitBackendReady 回调），因此窗口显示时机无需等待主题，首帧即为
  // 加载页或主题已就绪的主页面。
  mainWindow.once("ready-to-show", () => {
    mainWindow?.show();
  });

  // 拦截 window.open() 和 target="_blank" 链接
  mainWindow.webContents.setWindowOpenHandler(({ url }: { url: string }) => {
    if (isLocalUrl(url)) {
      return { action: "allow" };
    }
    handleExternalUrl(url);
    return { action: "deny" };
  });

  // 拦截页面内导航（如点击 <a href="..."> 链接）
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (isLocalUrl(url)) {
      return; // 允许本地导航
    }
    event.preventDefault();
    handleExternalUrl(url);
  });

  // 前端加载完成后检查更新
  mainWindow.webContents.on("did-finish-load", () => {
    if ((app as AppExtended).isQuiting) return;
    log.info("Frontend loaded, checking for updates...");
    doCheckForUpdates();

    // 每 6 小时定期检查更新（did-finish-load 可能多次触发，只创建一次）
    if (!updateCheckTimer) {
      updateCheckTimer = setInterval(
        () => {
          log.info("Periodic update check...");
          doCheckForUpdates();
        },
        6 * 60 * 60 * 1000,
      );
    }
  });

  // 关闭按钮最小化到托盘（hide 事件中执行 applyPetSettings，避免重复触发闪烁）
  mainWindow.on("close", (event) => {
    if (!(app as AppExtended).isQuiting) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  // 桌宠常驻桌面：主窗口隐藏/最小化/显示/恢复都不再联动显隐，
  // 显隐只由「显示桌面宠物」开关决定（见 applyPetSettings）。
  // 主窗口全屏时桌宠仍保持置顶（screen-saver 层级），这是刻意的：
  // 用户要的是「随时能看到它在干活」，而不是全屏游戏时被藏起来。

  // 全屏状态推送给渲染进程：macOS 原生全屏会隐藏红绿灯，
  // 前端据此取消标题栏/侧边栏为其预留的左侧留白
  const sendFullscreenState = (isFullscreen: boolean) => {
    mainWindow?.webContents.send("window-fullscreen-changed", isFullscreen);
  };
  mainWindow.on("enter-full-screen", () => sendFullscreenState(true));
  mainWindow.on("leave-full-screen", () => sendFullscreenState(false));

  // 双击拖动区、系统快捷键、拖动还原也会改变最大化状态，不能只在点击按钮后更新。
  const sendMaximizedState = () => {
    if (mainWindow && !mainWindow.isDestroyed())
      mainWindow.webContents.send("window-maximized-changed", mainWindow.isMaximized());
  };
  mainWindow.on("maximize", sendMaximizedState);
  mainWindow.on("unmaximize", sendMaximizedState);

  mainWindow.on("closed", () => {
    // 清理窗口管理器
    windowManager?.closeAllWindows();
    windowManager = null;
    mainWindow = null;
  });

  // 初始化窗口管理器（webview 架构：绑定主窗口监听 did-attach-webview）
  windowManager = new BrowserWebviewManager();
  windowManager.attachMainWindow(mainWindow);

  // 监听窗口大小变化（独立窗口不需要）
  // mainWindow.on('resize', () => {
  //   windowManager?.handleResize()
  // })
}

// IPC 通信处理
function setupIpcHandlers() {
  ipcMain.handle("get-app-info", () => {
    return {
      platform: process.platform,
      version: app.getVersion(),
      userDataPath: app.getPath("userData"),
      backendPort: backendPort,
    };
  });

  // wait-backend-ready：单次 IPC 调用，后端就绪后返回，无需双向通信
  ipcMain.handle("wait-backend-ready", async () => {
    if (!isBackendReady) {
      await backendReadyPromise;
    }
    return { port: backendPort, error: null };
  });

  // 重启应用：移动访问的监听地址变更需要重启进程，设置页提供一键触发
  ipcMain.handle("app:relaunch", () => {
    log.info("用户从设置页请求重启应用");
    app.relaunch();
    app.exit(0);
  });

  // 桌面 Computer Use：状态查询与设置页测试按钮
  ipcMain.handle("computer-use:status", async () => {
    if (!computerSidecar) {
      return { available: false, error: "computer sidecar is not initialized" };
    }
    return computerSidecar.start();
  });

  ipcMain.handle("computer-use:test", async () => {
    if (!computerSidecar) {
      return { ok: false, error: "computer sidecar is not initialized" };
    }
    return computerSidecar.test();
  });

  // macOS：打开「系统设置 → 隐私与安全性」具体面板。Computer Use 需要
  // 屏幕录制 + 辅助功能两项 TCC 授权；渲染进程不能直接 spawn open，
  // 也不允许走 open-external（它只放行 http/https）。
  ipcMain.handle("computer-use:open-privacy-settings", async () => {
    if (process.platform !== "darwin") {
      return { success: false, error: "only supported on macOS" };
    }
    try {
      await shell.openExternal(
        "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
      );
      return { success: true };
    } catch (error) {
      log.error("打开 macOS 隐私设置失败:", error);
      return { success: false, error: String(error) };
    }
  });

  // 同步查询后端就绪状态（用于刷新场景，在 Vue 挂载前阻塞式确定初始值）
  // 附带端口：刷新场景下前端无需再走异步 IPC 获取端口，避免竞态
  ipcMain.on("get-backend-status-sync", (event) => {
    event.returnValue = { ready: isBackendReady, port: backendPort };
  });

  /**
   * 系统通知：定时任务完成/失败时由渲染进程请求。
   *
   * 只在没有窗口处于聚焦状态时弹出（用户正在看应用就不打扰），
   * 点击后聚焦主窗口并把 sessionId 回传给渲染进程做跳转。
   */
  ipcMain.handle(
    "show-notification",
    (
      _,
      payload: {
        title?: string;
        body?: string;
        sessionId?: string | null;
        kind?: "scheduler" | "assistant";
        messageId?: string | null;
      },
    ) => {
      const title = payload?.title?.trim();
      if (!title) return false;
      if (!Notification.isSupported()) return false;

      const focused = BrowserWindow.getAllWindows().some(
        (window) => !window.isDestroyed() && window.isVisible() && window.isFocused(),
      );
      if (focused) return false;

      try {
        const notification = new Notification({
          title,
          body: payload?.body || "",
          silent: true,
        });
        activeNotifications.add(notification);
        notification.on("close", () => activeNotifications.delete(notification));
        notification.on("click", () => {
          activeNotifications.delete(notification);
          if (mainWindow && !mainWindow.isDestroyed()) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.show();
            mainWindow.focus();
            mainWindow.webContents.send("notification-clicked", {
              sessionId: payload?.sessionId ?? null,
              kind: payload?.kind ?? null,
              messageId: payload?.messageId ?? null,
            });
          }
        });
        notification.show();
        return true;
      } catch (error) {
        log.warn("show-notification failed:", error);
        return false;
      }
    },
  );

  // 接收渲染进程推送的托盘统计信息，更新桌宠 + 托盘菜单
  ipcMain.on(
    "tray:update-stats",
    (
      _,
      stats: {
        running: number;
        unread: number;
        awaiting?: number;
        /** 语义状态（渲染层按素材能力映射成动作）；漏传会让 atlas 素材永远 idle */
        mood?: PetStatePayload["mood"];
        mode?: PetStatePayload["mode"];
        title?: string;
        toolLabel?: string;
        sessionId?: string | null;
        sessions?: PetStatePayload["sessions"];
      },
    ) => {
      trayStats = { running: stats.running, unread: stats.unread };
      // 更新托盘工具提示
      if (tray) {
        const parts: string[] = [];
        if (stats.running > 0) parts.push(`${stats.running} 个任务运行中`);
        if (stats.unread > 0) parts.push(`${stats.unread} 条未读`);
        tray.setToolTip(
          `${trayLabel}${parts.length > 0 ? ` - ${parts.join("，")}` : ""}`,
        );
      }
      // 更新托盘菜单
      updateTrayMenu();
      // 更新桌宠（模式/计数/标题/工具名/会话列表）
      petState = {
        // mood 是语义状态（渲染层按素材能力映射成动作）；
        // 漏传它会退回 mode（4 段素材的动作名），atlas 素材里没有 walk/run → 永远 idle
        mood: stats.mood ?? "idle",
        mode: stats.mode ?? "idle",
        running: stats.running,
        unread: stats.unread,
        awaiting: stats.awaiting,
        title: stats.title ?? "",
        toolLabel: stats.toolLabel ?? "",
        sessionId: stats.sessionId ?? null,
        sessions: stats.sessions,
      };
      petWindow?.pushState(petState);
      // 任务栏/Dock 未读角标与桌宠、托盘菜单同源（stats.unread）
      syncTaskbarUnreadBadge(stats.unread);
    },
  );

  // 桌宠首帧就绪 → 补发配置/设置/状态缓存
  ipcMain.on("pet:ready", () => {
    petWindow?.onRendererReady();
  });

  // 桌宠上报可交互几何（当前动画紧包围盒 + 气泡矩形）→ 决定是否放开穿透
  ipcMain.on("pet:hit-geometry", (_, geometry: unknown) => {
    if (!geometry || typeof geometry !== "object") return;
    petWindow?.setHitGeometry(
      geometry as {
        image: { x: number; y: number; w: number; h: number };
        bubble: { x: number; y: number; w: number; h: number } | null;
      },
    );
  });

  // 命中心跳：窗口穿透时 forward 只转发 mousemove，渲染层收到就上报，
  // 主进程据此放开穿透，让后续的 pointerdown 能进入渲染层。
  // 这是「息屏唤醒后拖不动」的关键恢复通道（不依赖 cursor 坐标或系统事件）。
  ipcMain.on("pet:hit-heartbeat", () => petWindow?.noteHitHeartbeat());
  ipcMain.on("pet:hit-leave", () => petWindow?.clearHitHeartbeat());
  // 诊断：记录渲染层最近一次 mousemove（抓状态时能看清为何 miss）
  ipcMain.on("pet:debug-move", (_e, info: unknown) => petWindow?.noteMousemove(info));
  // 诊断：确认 pointerdown 是否真的到达渲染层（排查「拖不动」时分界点）
  ipcMain.on("pet:debug-pointer", (_e, pos: unknown) => {
    const p = pos as { x?: number; y?: number } | undefined;
    log.info(`[pet] pointerdown at ${p?.x ?? "?"},${p?.y ?? "?"}`);
  });

  // 按下即进入交互态：避免「按下→首帧 move」之间窗口被设回穿透而丢事件
  ipcMain.on("pet:pointer-down", () => petWindow?.setInteracting(true));
  // 按住期间心跳：刷新时间戳，避免 4s 超时误伤「按住不动」
  ipcMain.on("pet:pointer-hold", () => petWindow?.refreshInteracting());

  // 桌宠拖动：按下即进入交互态，位置按**绝对屏幕坐标**计算
  ipcMain.on(
    "pet:drag-move",
    (_, p: { dx?: number; dy?: number; sx?: number; sy?: number; x?: number; y?: number }) => {
      if (!p) return;
      if (!petWindow) {
        log.warn("[pet] drag-move 但 petWindow 为空");
        return;
      }
      petWindow.setInteracting(true);

      // 优先绝对坐标：窗口 1:1 跟随光标时，增量会因「光标相对窗口不变、
      // Chromium 不再发 pointermove」而断流（实测一次拖动只收到 1 次 move）。
      if (
        typeof p.sx === "number" && typeof p.sy === "number" &&
        typeof p.x === "number" && typeof p.y === "number"
      ) {
        petWindow.dragTo(p.sx, p.sy, p.x, p.y);
        return;
      }

      // 兼容旧的增量协议
      const dx = Number(p.dx) || 0;
      const dy = Number(p.dy) || 0;
      if (dx === 0 && dy === 0) return;
      petWindow.moveBy(dx, dy);
    },
  );

  // 拖动诊断：渲染层每次 pointermove 都会发一条（仅用于排查，正常不刷屏）
  ipcMain.on("pet:drag-debug", (_e, info: Record<string, unknown>) => {
    log.info(`[pet] drag-debug ${JSON.stringify(info)}`);
  });

  // 拖动结束：退出交互态 + 落盘位置
  ipcMain.on("pet:drag-end", (_, payload?: { moved?: boolean }) => {
    petWindow?.setInteracting(false);
    petWindow?.clearDragOrigin();
    // 只有真的拖动过才落盘位置（单击也会走 drag-end，避免每次点击都写文件）
    if (payload?.moved !== false) petWindow?.persistPosition();
  });
  // 单击桌宠：唤起主窗口（带 sessionId 时由渲染层跳转）
  ipcMain.on("pet:click", (_, payload: { sessionId?: string | null }) => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    } else {
      createWindow();
    }
    if (payload?.sessionId) {
      mainWindow?.webContents.send("pet:action", {
        kind: "open-session",
        sessionId: payload.sessionId,
      });
    }
  });

  // 气泡「停止」：交给渲染层调 cancelResponse（后端 stop 接口由前端持有 token）
  ipcMain.on("pet:stop-session", (_, payload: { sessionId?: string | null }) => {
    if (!payload?.sessionId) return;
    mainWindow?.webContents.send("pet:action", {
      kind: "stop-session",
      sessionId: payload.sessionId,
    });
  });

  // 桌宠右键菜单
  ipcMain.on(
    "pet:context-menu",
    (_, payload: { x?: number; y?: number } | undefined) => {
      const win = petWindow?.window;
      if (!win || win.isDestroyed()) return;

      // Menu.popup 的 x/y 是**窗口内坐标**，渲染层给的是屏幕坐标 → 先换算
      const bounds = win.getBounds();
      const localX = Math.round((payload?.x ?? bounds.x) - bounds.x);
      const localY = Math.round((payload?.y ?? bounds.y) - bounds.y);

      const menu = Menu.buildFromTemplate([
        {
          label: "打开主窗口",
          click: () => {
            if (mainWindow) {
              mainWindow.show();
              mainWindow.focus();
            } else {
              createWindow();
            }
          },
        },
        {
          label: "隐藏桌宠",
          click: () => {
            petSettings = { ...petSettings, enabled: false };
            applyPetSettings();
            mainWindow?.webContents.send("pet:action", {
              kind: "toggle-enabled",
              enabled: false,
            });
            updateTrayMenu();
          },
        },
        { type: "separator" },
        {
          label: "调试：打开开发者工具",
          click: () => {
            const w = petWindow?.window;
            if (!w || w.isDestroyed()) return;
            // focusable:false 的窗口 DevTools 需要临时可聚焦，否则面板点不动
            const wasFocusable = w.isFocusable();
            if (!wasFocusable) w.setFocusable(true);
            w.webContents.openDevTools({ mode: "detach" });
            w.webContents.once("devtools-closed", () => {
              if (!wasFocusable && !w.isDestroyed()) w.setFocusable(false);
            });
          },
        },
        {
          label: "调试：复制诊断信息",
          click: () => {
            const state = petWindow?.debugState() ?? {};
            // tickTrace / lastMousemove 单独打（太长，混在主状态里看不清）
            const { tickTrace, lastMousemove, ...rest } = state as Record<string, unknown>;
            const lines = Object.entries(rest)
              .map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`)
              .join("\n");
            clipboard.writeText(
              `[桌宠诊断] ${new Date().toISOString()}\n${lines}\n` +
                `tickTrace: ${JSON.stringify(tickTrace)}\n` +
                `lastMousemove: ${JSON.stringify(lastMousemove)}\n\n` +
                `platform: ${process.platform} ${process.arch}\n` +
                `electron: ${process.versions.electron}\n`,
            );
            log.info(`[pet] 诊断信息已复制\n${lines}`);
            log.info(`[pet] tickTrace ${JSON.stringify(tickTrace ?? null)}`);
            log.info(`[pet] lastMousemove ${JSON.stringify(lastMousemove ?? null)}`);
          },
        },
        {
          label: "调试：抓取渲染层状态",
          click: () => {
            const w = petWindow?.window;
            if (!w || w.isDestroyed()) return;
            void w.webContents
              .executeJavaScript(
                `(function(){
                  var d = window.__petDrag || {};
                  // 渲染层自己算的命中判定（与 reportHitAt 同一套 bboxRect）
                  var selfHit = null;
                  try {
                    if (window.__petProbeHit) selfHit = window.__petProbeHit();
                  } catch (e) { selfHit = 'err:' + e.message; }
                  return JSON.stringify({
                    dragActive: d.active,
                    dragMoved: d.moved,
                    pointerId: d.pointerId,
                    noButton: d.noButtonCount,
                    downCount: window.__petPointerDownCount || 0,
                    moveCount: window.__petMoveCount || 0,
                    moveIgnored: window.__petMoveIgnored || 0,
                    idMismatch: window.__petMoveIdMismatch || 0,
                    endDrag: window.__petEndDragCount || 0,
                    ghostUp: window.__petGhostUp || 0,
                    realUp: window.__petRealUp || 0,
                    mode: window.__petGetMode ? window.__petGetMode() : null,
                    heartbeat: window.__petHeartbeat || null,
                    selfHit: selfHit,
                  });
                })()`,
              )
              .then((info) => {
                clipboard.writeText(info);
                log.info(`[pet] 渲染层状态: ${info}`);
              })
              .catch((error) => log.warn("[pet] 抓取渲染层状态失败:", error));
          },
        },
        {
          label: "调试：重建窗口",
          click: () => void petWindow?.seamlessRebuild("debug"),
        },
        { type: "separator" },
        {
          label: "退出 GuaDa",
          click: () => app.quit(),
        },
      ]);

      // Windows 上 focusable:false 的窗口弹不出原生菜单：临时放开焦点，
      // 菜单关闭后立刻收回（否则桌宠会开始抢主窗口的焦点）。
      const wasFocusable = win.isFocusable();
      if (!wasFocusable) win.setFocusable(true);
      menu.popup({
        window: win,
        x: localX,
        y: localY,
        callback: () => {
          if (!wasFocusable && !win.isDestroyed()) win.setFocusable(false);
        },
      });
    },
  );

  // 接收前端推送的桌宠配置（形象 + 显隐 + 透明度）
  ipcMain.on(
    "pet:update-settings",
    (
      _,
      settings: {
        enabled?: boolean;
        opacity?: number;
        avatarId?: string;
        scale?: number;
        animationSpeed?: number;
      },
    ) => {
      if (!settings || typeof settings !== "object") return;
      petSettings = {
        enabled: settings.enabled === true,
        opacity:
          typeof settings.opacity === "number" && Number.isFinite(settings.opacity)
            ? Math.min(100, Math.max(0, settings.opacity))
            : petSettings.opacity,
        avatarId:
          typeof settings.avatarId === "string" && settings.avatarId
            ? settings.avatarId
            : petSettings.avatarId,
        // 越界/NaN 统一收回 0.6–2（clampPetScale），不让它把窗口撑爆
        scale:
          typeof settings.scale === "number"
            ? clampPetScale(settings.scale)
            : petSettings.scale,
        // 0.25–4，1 = Codex 官方节奏
        animationSpeed:
          typeof settings.animationSpeed === "number" &&
          Number.isFinite(settings.animationSpeed)
            ? Math.min(4, Math.max(0.25, settings.animationSpeed))
            : petSettings.animationSpeed,
      };
      applyPetSettings();
      updateTrayMenu();
    },
  );

  // 设置页形象选择器：扫描 build-resources/pets/ 下的可用形象
  ipcMain.handle("pet:list-avatars", () => {
    if (!petWindow) return [];
    return listPetAvatars(resolvePetRoots());
  });

  // 桌宠：从本地文件夹导入形象（复制进用户目录，不覆盖已有）
  ipcMain.handle("pet:import-avatar", async () => {
    const result = await importPetFromDialog(userPetsDir());
    if (result.ok) log.info(`[pet] 导入完成: ${result.id}`);
    return result;
  });

  // 桌宠市场：从 Petdex 安装
  // 走「抓详情 → 直接下载精灵图」，不需要 Node/npx（客户端大概率没装）。
  // pet:install-petdex 仅保留给手动输入 slug 的高级路径（走 CLI）。
  ipcMain.handle(
    "pet:install-from-market",
    async (_e, slug: unknown, spriteUrl?: unknown) => {
      if (typeof slug !== "string" || !slug.trim()) {
        return { ok: false, error: "缺少宠物标识" };
      }
      // spriteUrl 由渲染层从索引带过来，省掉一次详情页抓取
      const result = await installPetFromMarket(
        slug,
        userPetsDir(),
        typeof spriteUrl === "string" ? spriteUrl : undefined,
      );
      if (!result.ok) log.warn("[pet] 市场安装失败:", result.error);
      return result;
    },
  );

  // 桌宠：从 Petdex 安装（CLI 兜底路径：手动输入 slug 且直连失败时用）
  ipcMain.handle("pet:install-petdex", async (_e, slug: unknown) => {
    if (typeof slug !== "string" || !slug.trim()) {
      return { ok: false, error: "请输入 Petdex 宠物名称" };
    }
    // 先试直连（不需要 Node）；失败再退回 CLI —— 但 CLI 需要 npx，客户端常常没有
    const direct = await installPetFromMarket(slug, userPetsDir());
    if (direct.ok) return direct;
    const result = await installPetFromPetdex(slug, userPetsDir());
    if (result.ok) log.info(`[pet] Petdex 安装完成: ${result.id}`);
    else if (!result.error?.includes("未找到 npx")) {
      // CLI 有明确失败原因就透出它；否则把直连的错误给用户更贴切
      return result;
    }
    return { ok: false, error: direct.error || result.error };
  });

  // 桌宠：诊断快照（排查「唤醒后拖不动」时读一次即可定位是哪一环）
  ipcMain.handle("pet:debug-state", () => petWindow?.debugState() ?? null);

  // 桌宠：用户形象目录路径（设置页「导入」tab 展示/复制用）
  ipcMain.handle("pet:pets-dir", () => userPetsDir());

  // 桌宠：在资源管理器里打开用户形象目录
  ipcMain.on("pet:open-pets-folder", () => {
    openPetsFolder(userPetsDir());
  });

  // 桌宠：卸载形象（只删 <userData>/pets 下的，内置/外部只读目录不许动）
  ipcMain.handle("pet:uninstall-avatar", async (_e, id: unknown) => {
    if (typeof id !== "string") return { ok: false, error: "缺少形象标识" };
    const result = uninstallPetAvatar(resolvePetRoots(), id);
    if (!result.ok) return result;

    // 删除已经成功了，下面的收尾（切形象/通知 UI）**绝不能反过来把结果改成失败**：
    // 之前 applyPetSettings() 在窗口重建期间抛异常会让整个 handle reject，
    // 渲染层 catch 到就弹「卸载失败」，但目录其实已经删掉（用户看到的那个假失败）。
    try {
      // 正在使用这个形象 → 先切回内置柒，避免窗口引用已删除的素材目录
      if (petSettings.avatarId === id) {
        petSettings = { ...petSettings, avatarId: "silver-haired" };
        applyPetSettings();
      }
      log.info(`[pet] 已卸载形象 ${id}`);
      mainWindow?.webContents.send("pet:avatars-changed");
    } catch (error) {
      log.warn("[pet] 卸载后的收尾失败（不影响卸载结果）:", error);
    }
    return { ok: true };
  });

  // 桌宠市场：索引拉取在渲染层做（索引站已开 CORS，HTTP 缓存负责去重，见
  // frontend/src/utils/petMarket.ts）。主进程只留「详情兜底」与「安装」。

  // 兜底：老索引没有详情时，按需抓单只宠物（含真精灵图直链）
  ipcMain.handle("pet:market-detail", async (_e, slug: unknown) => {
    if (typeof slug !== "string") return { ok: false, error: "缺少宠物标识" };
    return getPetMarketDetail(slug);
  });

  // 防休眠模式：设置页「通用 → 桌面行为」变更时推送（落盘由后端负责，这里只管 blocker）
  ipcMain.on("power:update-keep-awake-mode", (_, mode: unknown) => {
    if (!isKeepAwakeMode(mode)) return;
    if (mode === keepAwakeMode) return;
    keepAwakeMode = mode;
    reconcileKeepAwakeBlocker();
  });

  // 窗口控制
  ipcMain.on("window-minimize", () => {
    mainWindow?.minimize();
  });

  ipcMain.on("window-maximize", () => {
    if (mainWindow?.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow?.maximize();
    }
  });

  ipcMain.on("window-close", () => {
    mainWindow?.close();
  });

  // 获取窗口最大化状态
  ipcMain.handle("is-window-maximized", () => {
    return mainWindow?.isMaximized() || false;
  });

  // 获取窗口全屏状态（渲染进程挂载时查询初始值）
  ipcMain.handle("is-window-fullscreen", () => {
    return mainWindow?.isFullScreen() || false;
  });

  // 主题切换时仅 Linux 仍可能使用原生 overlay；Windows 已关闭 overlay。
  ipcMain.on(
    "titlebar-overlay-color",
    (_e, c: { color?: string; symbolColor?: string; height?: number }) => {
      // Windows 已关闭 overlay，忽略旧渲染进程的调色消息，避免调用禁用的 API。
      if (process.platform !== "linux") return;
      if (c && typeof c === "object")
        mainWindow?.setTitleBarOverlay({ color: "#00000000", height: TITLEBAR_HEIGHT, ...c });
    },
  );

  // 打开/关闭开发者工具
  ipcMain.on("toggle-devtools", () => {
    if (mainWindow) {
      if (mainWindow.webContents.isDevToolsOpened()) {
        mainWindow.webContents.closeDevTools();
      } else {
        mainWindow.webContents.openDevTools({ mode: "right" });
      }
    }
  });

  // 自动更新相关 IPC（官网检查 + GitCode 下载 + 安装向导）
  ipcMain.handle("check-for-updates", async () => {
    return doCheckForUpdates();
  });

  ipcMain.handle("update:get-state", () => {
    const current = updateManager.getPublicState();
    if (current.status !== "not-available") {
      return { ...current, info: lastUpdateInfo || undefined };
    }
    if (lastUpdateInfo?.hasUpdate) {
      return { status: "available", info: lastUpdateInfo };
    }
    if (lastUpdateInfo) {
      return { status: "not-available" };
    }
    return { status: "idle" };
  });

  ipcMain.handle("update:download", async () => {
    if (!updateManager.getDownloadAsset()) {
      return {
        success: false,
        error: "当前平台不支持应用内更新，请手动下载",
      };
    }
    // 下载耗时较长，立即返回；进度与结果通过 update-status 推送。
    void updateManager.download().catch((error: any) => {
      log.error("[updater] 下载更新失败:", error);
      sendUpdateEvent({
        status: "error",
        phase: "download",
        error: error?.message || String(error),
      });
    });
    return { success: true };
  });

  ipcMain.handle("update:cancel-download", () => {
    updateManager.cancel();
    return { success: true };
  });

  ipcMain.handle("update:install", async () => {
    if (isInstallingUpdate) {
      return { success: false, error: "正在安装更新" };
    }
    const installerPath = updateManager.getDownloadedFile();
    if (!installerPath) {
      return { success: false, error: "安装包不存在，请重新下载" };
    }

    isInstallingUpdate = true;
    sendUpdateEvent({ status: "installing" });

    try {
      // 先完成完整的优雅退出（后端、Bridge、浏览器自动化），
      // 再打开安装向导；用户在向导中完成后会自动启动新版本。
      await performShutdown();
      if (process.platform === "darwin") {
        // macOS：就地安装 dmg（挂载 → 覆盖 /Applications → 清隔离），随后重启。
        await installMacDmg(installerPath);
        // relaunch 的 execPath 是「要执行的程序」，不是 .app 包目录：
        // 传包目录时 Electron 会 exec 那个目录（是一个 bundle，不是 Mach-O），
        // 启动必然失败；而紧接着的 app.exit() 已经让当前进程退出 ——
        // 用户看到的就是「更新完成后不自动启动，必须手动点图标」。
        // 安装后 bundle 已被整体替换，重新解析一次可执行文件路径。
        const exePath = app.getPath("exe");
        const relaunchExe = fs.existsSync(exePath) ? exePath : process.execPath;
        setTimeout(() => {
          app.relaunch({ execPath: relaunchExe });
          app.exit(0);
        }, 500);
        return { success: true };
      }
      if (process.platform === "linux") {
        // Linux：用 pkexec 调 apt 安装 deb（弹一次 polkit 授权）。
        // 安装完成后旧进程仍在跑旧文件，直接 relaunch 到新版本即可。
        await installDeb(installerPath);
        setTimeout(() => {
          app.relaunch();
          app.exit(0);
        }, 300);
        return { success: true };
      }
      await launchInstaller(installerPath);
      setTimeout(() => app.exit(0), 200);
      return { success: true };
    } catch (error: any) {
      isInstallingUpdate = false;
      log.error("[updater] 启动安装程序失败:", error);
      sendUpdateEvent({
        status: "error",
        phase: "install",
        error: error?.message || String(error),
      });
      // 安装器没起来时恢复应用，避免停留在“正在退出”画面。
      setTimeout(() => {
        app.relaunch();
        app.exit(1);
      }, 500);
      return { success: false, error: error?.message || String(error) };
    }
  });

  // 显示调试菜单（固定菜单项）
  ipcMain.handle("show-debug-menu", async (event) => {
    log.debug("[DebugMenu] Showing debug menu");
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) {
      log.error("[DebugMenu] No window found");
      return;
    }

    const menuItems: MenuItemConstructorOptions[] = [
      {
        label: "Open DevTools",
        click: () => {
          log.debug("[DebugMenu] Opening dev tools");
          win.webContents.openDevTools();
        },
      },
      { type: "separator" },
      {
        label: "Open Data Directory",
        click: () => {
          log.debug("[DebugMenu] Opening user data folder");
          shell.openPath(app.getPath("userData"));
        },
      },
      {
        label: "Open Install Directory",
        click: () => {
          log.debug("[DebugMenu] Opening install folder");
          const installPath = isDev
            ? path.join(__dirname, "..", "..")
            : path.dirname(app.getPath("exe"));
          shell.openPath(installPath);
        },
      },
    ];

    const menu = Menu.buildFromTemplate(menuItems);
    menu.popup({ window: win });
  });

  // 显示标签页右键菜单
  ipcMain.handle(
    "show-tab-context-menu",
    async (
      event,
      { tabId, isSplitMode }: { tabId: string; isSplitMode: boolean },
    ) => {
      log.debug("[TabMenu] Showing context menu for tab:", tabId);
      const win = BrowserWindow.fromWebContents(event.sender);
      if (!win) {
        log.error("[TabMenu] No window found");
        return;
      }

      // 获取目标窗口的 WebContents
      const targetWin = windowManager?.getWebContents(tabId);
      if (!targetWin) {
        log.error("[TabMenu] Target window not found:", tabId);
        return;
      }

      const menuItems: MenuItemConstructorOptions[] = [];

      // 打开开发者工具（内联模式）
      menuItems.push({
        label: "打开开发者工具",
        click: () => {
          targetWin.openDevTools({ mode: "right" });
        },
      });

      menuItems.push({ type: "separator" });

      // 隐藏/显示窗口（后台/前台模式）
      const isVisible = windowManager?.isWindowVisible(tabId) ?? false;
      menuItems.push({
        label: isVisible ? "隐藏窗口（后台模式）" : "显示窗口（前台模式）",
        click: () => {
          if (isVisible) {
            windowManager?.hideWindow(tabId);
          } else {
            windowManager?.showWindow(tabId);
          }
        },
      });

      menuItems.push({ type: "separator" });

      // 关闭窗口
      menuItems.push({
        label: "关闭窗口",
        click: () => {
          log.debug("[TabMenu] Closing window:", tabId);
          windowManager?.closeWindow(tabId);
        },
      });

      const menu = Menu.buildFromTemplate(menuItems);
      menu.popup({ window: win });
    },
  );

  // 打开用户数据目录
  ipcMain.on("open-user-data-folder", () => {
    const targetPath = detectDataPath();
    shell.openPath(targetPath).then((error) => {
      if (error) {
        console.error("Failed to open user data folder:", error);
      }
    });
  });

  // 打开安装目录
  ipcMain.on("open-install-folder", () => {
    let installPath: string;
    if (isDev) {
      // 开发环境：打开项目根目录
      installPath = path.join(__dirname, "..", "..");
    } else {
      // 生产环境：打开应用安装目录
      installPath = path.dirname(app.getPath("exe"));
    }
    shell.openPath(installPath).then((error) => {
      if (error) {
        console.error("Failed to open install folder:", error);
      }
    });
  });

  // 打开指定文件夹
  ipcMain.handle("open-folder", async (_, folderPath: string) => {
    try {
      await shell.openPath(folderPath);
      return { success: true };
    } catch (error) {
      log.error("打开文件夹失�?", error);
      return { success: false, error: String(error) };
    }
  });

  // 在资源管理器中显示并选中文件
  ipcMain.handle("show-item-in-folder", async (_, filePath: string) => {
    try {
      if (typeof filePath !== "string" || !filePath.trim()) {
        return { success: false, error: "Invalid path" };
      }
      // showItemInFolder 对不存在的路径是静默 no-op（也不抛错）；先判存在，
      // 把失败明确回传给渲染进程，避免用户点了按钮「毫无反应」
      if (!fs.existsSync(filePath)) {
        return { success: false, error: `File not found: ${filePath}` };
      }
      shell.showItemInFolder(filePath);
      return { success: true };
    } catch (error) {
      log.error("在资源管理器中显示文件失败", error);
      return { success: false, error: String(error) };
    }
  });

  // 用系统默认程序打开本地文件（markdown 里工作区外的 file:// 链接）
  // 校验见 validateOpenPath：必须是绝对路径且非可执行/脚本扩展名。
  // shell.openPath 以「空字符串 = 成功，非空 = 错误信息」返回，不能当异常处理。
  ipcMain.handle("open-path", async (_, targetPath: string) => {
    const check = validateOpenPath(targetPath);
    if (!check.ok) {
      return { success: false, error: check.error };
    }
    try {
      const errorMessage = await shell.openPath(targetPath);
      if (errorMessage) {
        log.warn(`open-path failed for ${targetPath}: ${errorMessage}`);
        return { success: false, error: errorMessage };
      }
      return { success: true };
    } catch (error) {
      log.error("用系统程序打开文件失败", error);
      return { success: false, error: String(error) };
    }
  });

  // 用外部编辑器打开文件/目录（支持 vscode, 后续可扩展 cursor, webstorm 等）
  ipcMain.handle(
    "open-with-editor",
    async (_, params: { path: string; editor: string }) => {
      const { path: targetPath, editor } = params;
      try {
        let cmd: string;
        switch (editor) {
          case "vscode":
            cmd = `code "${targetPath}"`;
            break;
          case "terminal":
            // 系统终端打开：按平台选择打开方式
            if (process.platform === "win32") {
              cmd = `start "" cmd /k "cd /d ${targetPath}"`;
            } else if (process.platform === "darwin") {
              cmd = `open -a Terminal "${targetPath}"`;
            } else {
              cmd = `x-terminal-emulator --working-directory="${targetPath}"`;
            }
            break;
          default:
            return { success: false, error: `Unknown editor: ${editor}` };
        }
        await new Promise<void>((resolve, reject) => {
          exec(cmd, { windowsHide: true }, (error) => {
            if (error) reject(error);
            else resolve();
          });
        });
        return { success: true };
      } catch (error) {
        log.error(`用 ${editor} 打开失败`, error);
        return { success: false, error: String(error) };
      }
    },
  );

  // 选择文件夹对话框
  ipcMain.handle("select-folder", async () => {
    const result = await dialog.showOpenDialog({
      properties: ["openDirectory"],
      title: "选择工作目录",
    });

    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }

    return result.filePaths[0];
  });

  // 选择文件对话框(私钥路径选择)
  ipcMain.handle("select-file", async () => {
    const result = await dialog.showOpenDialog({
      properties: ["openFile"],
      title: "选择私钥文件",
      filters: [
        { name: "Private Key", extensions: ["pem", "key", "ppk", "id_rsa", "id_ed25519", "*"] },
      ],
    });

    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }

    return result.filePaths[0];
  });

  // 剪贴板操作（通过 IPC）
  ipcMain.handle("clipboard-write-text", (_, text: string) => {
    try {
      clipboard.writeText(text);
      return { success: true };
    } catch (error) {
      console.error("[Main] 剪贴板写入失败", error);
      return { success: false, error: (error as Error).message };
    }
  });

  ipcMain.handle("clipboard-read-text", () => {
    try {
      const text = clipboard.readText();
      return { success: true, text };
    } catch (error) {
      console.error("[Main] 剪贴板读取失败", error);
      return { success: false, error: (error as Error).message };
    }
  });

  // 写入图片到系统剪贴板。渲染层传 PNG/JPEG 字节；WebP 等格式由渲染层先转 PNG。
  ipcMain.handle("clipboard-write-image", (_, data: Uint8Array | ArrayBuffer) => {
    try {
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
      if (!bytes.byteLength) {
        return { success: false, error: "图片数据为空" };
      }
      const image = nativeImage.createFromBuffer(Buffer.from(bytes));
      if (image.isEmpty()) {
        return { success: false, error: "无法解析图片数据" };
      }
      clipboard.writeImage(image);
      return { success: true };
    } catch (error) {
      console.error("[Main] 复制图片失败", error);
      return { success: false, error: (error as Error).message };
    }
  });

  // 触发原生粘贴命令：等价于应用菜单里的 role: "paste"。
  // 会重新派发 DOM paste 事件，渲染进程的编辑器才能拿到 clipboardData.files（图片）。
  ipcMain.handle("clipboard-paste", (event) => {
    try {
      event.sender.paste();
      return { success: true };
    } catch (error) {
      console.error("[Main] 剪贴板粘贴失败", error);
      return { success: false, error: (error as Error).message };
    }
  });

  // 打开外部链接
  ipcMain.handle("open-external", async (_, url: string) => {
    try {
      if (!isSafeExternalUrl(url)) {
        log.warn(`[Security] Blocked open-external for non-http(s) URL: ${url}`);
        return { success: false, error: "仅允许 http/https 协议" };
      }
      await shell.openExternal(url);
      return { success: true };
    } catch (error) {
      log.error("打开外部链接失败:", error);
      return { success: false, error: String(error) };
    }
  });

  // ==================== 浏览器窗口管理 IPC ====================

  // 创建新窗口
  ipcMain.handle("browser:create-window", async (_, { url, metadata }) => {
    try {
      // 人类路径唯一漏斗（侧边栏/概览面板新建、聊天内点链接都走本 IPC）：
      // 打标记供前端区分——AI 打开的网页走 bridge 内部 createWindow，不经过这里。
      const meta = { ...(metadata || {}), openedBy: "user" };
      const windowInfo = await windowManager!.createWindow(url, meta);
      return { success: true, window: windowInfo };
    } catch (error: any) {
      log.error("创建窗口失败:", error.message);
      return { success: false, error: error.message };
    }
  });

  // 关闭窗口
  ipcMain.handle("browser:close-window", async (_, { windowId }) => {
    try {
      const success = await windowManager!.closeWindow(windowId);
      return { success };
    } catch (error: any) {
      log.error("关闭窗口失败:", error.message);
      return { success: false, error: error.message };
    }
  });

  // 强制释放 webview 内的指针锁 / 全屏 / 键盘锁
  ipcMain.handle(
    "browser:release-input",
    async (_, { windowId, focusHost }) => {
      try {
        const success = await windowManager!.releaseInput(windowId, {
          focusHost: focusHost !== false,
        });
        return { success };
      } catch (error: any) {
        log.error("释放浏览器输入失败:", error.message);
        return { success: false, error: error.message };
      }
    },
  );

  // 获取窗口列表
  ipcMain.handle("browser:get-windows", () => {
    try {
      const windows = windowManager!.getWindowList();
      return { success: true, windows };
    } catch (error: any) {
      log.error("获取窗口列表失败:", error.message);
      return { success: false, error: error.message };
    }
  });

  // 激活/聚焦窗口
  ipcMain.handle("browser:activate-window", async (_, { windowId }) => {
    try {
      // 使用 windowManager 的 showWindow 方法，会自动触发 window-updated 事件
      windowManager!.showWindow(windowId);
      return { success: true };
    } catch (error: any) {
      log.error("激活窗口失败:", error.message);
      return { success: false, error: error.message };
    }
  });

  // ==================== Browser Shell IPC（已废弃 — webview 架构下无需外壳窗口）====================

  // ==================== 浏览器窗口文件存储 IPC ====================

  // 获取浏览器窗口数据存储目录
  function getBrowserDataDir(sessionPath?: string): string {
    if (!sessionPath) {
      throw new Error("缺少会话路径，无法确定文件保存位置");
    }

    // 确保目录存在
    if (!fs.existsSync(sessionPath)) {
      fs.mkdirSync(sessionPath, { recursive: true });
    }

    return sessionPath;
  }

  // 验证文件名安全性（防止路径穿越）
  function sanitizeFilename(filename: string): {
    valid: boolean;
    sanitized?: string;
    error?: string;
  } {
    if (!filename || typeof filename !== "string") {
      return { valid: false, error: "文件名不能为空" };
    }

    // 移除非法字符，仅保留字母、数字、下划线、连字符、点和中文
    const sanitized = filename.replace(/[<>:"/\\|?*\x00-\x1f]/g, "").trim();

    if (!sanitized) {
      return { valid: false, error: "文件名无效" };
    }

    // 禁止路径穿越特征
    if (
      sanitized.includes("..") ||
      sanitized.startsWith("/") ||
      sanitized.startsWith("\\")
    ) {
      return { valid: false, error: "文件名包含非法路径字符" };
    }

    // 限制文件名长度
    if (sanitized.length > 255) {
      return { valid: false, error: "文件名过长（最大255字符）" };
    }

    return { valid: true, sanitized };
  }

  // 保存数据到文件
  ipcMain.handle(
    "browser:save-to-file",
    async (event, { filename, data, options }) => {
      try {
        const validation = sanitizeFilename(filename);
        if (!validation.valid) {
          return { success: false, error: validation.error };
        }

        // 通过 event.sender 反查窗口元数据，获取会话工作路径
        const senderId = (event.sender as any).id;
        const windowId = windowManager!.getWindowIdByWebContentsId(senderId);
        const metadata = windowId
          ? windowManager!.getWindowMetadata(windowId)
          : undefined;
        const sessionPath = metadata?.sessionPath as string | undefined;

        const targetDir = getBrowserDataDir(sessionPath);
        const filePath = path.join(targetDir, validation.sanitized!);

        // 根据编码方式处理数据
        const encoding = options?.encoding || "utf8";

        if (encoding === "base64") {
          // base64 模式：剥离 data URI 前缀后解码为 Buffer 写入
          let base64Data =
            typeof data === "string" ? data : JSON.stringify(data);
          // 处理 data URI 格式：data:image/png;base64,iVBOR...
          const dataUriMatch = base64Data.match(
            /^data:[^;]+;base64,(.*)$/,
          );
          if (dataUriMatch) {
            base64Data = dataUriMatch[1];
          }
          await fs.promises.writeFile(
            filePath,
            Buffer.from(base64Data, "base64"),
          );
          log.info(`[BrowserData] 二进制文件已保存: ${filePath}`);
        } else {
          // utf8 模式：文本或 JSON 数据异步写入
          await fs.promises.writeFile(
            filePath,
            typeof data === "string" ? data : JSON.stringify(data, null, 2),
            "utf-8",
          );
          log.info(`[BrowserData] 文本文件已保存: ${filePath}`);
        }

        return { success: true, filePath };
      } catch (error: any) {
        log.error("[BrowserData] 保存文件失败:", error);
        return { success: false, error: error.message || "保存文件失败" };
      }
    },
  );

  // 从文件读取数据
  ipcMain.handle(
    "browser:read-from-file",
    async (event, { filename, options }) => {
      try {
        const validation = sanitizeFilename(filename);
        if (!validation.valid) {
          return { success: false, error: validation.error };
        }

        // 通过 event.sender 反查窗口元数据，获取会话工作路径
        const senderId = (event.sender as any).id;
        const windowId = windowManager!.getWindowIdByWebContentsId(senderId);
        const metadata = windowId
          ? windowManager!.getWindowMetadata(windowId)
          : undefined;
        const sessionPath = metadata?.sessionPath as string | undefined;

        const targetDir = getBrowserDataDir(sessionPath);
        const filePath = path.join(targetDir, validation.sanitized!);

        try {
          await fs.promises.access(filePath);
        } catch {
          return { success: false, error: "文件不存在" };
        }

        // 根据编码方式读取文件
        const encoding = options?.encoding || "utf8";

        if (encoding === "base64") {
          // base64 模式：异步读取为 Buffer 后编码为 base64 字符串
          const buffer = await fs.promises.readFile(filePath);
          log.info(`[BrowserData] 二进制文件已读取: ${filePath}`);
          return { success: true, content: buffer.toString("base64") };
        } else {
          // utf8 模式：异步读取为文本
          const content = await fs.promises.readFile(filePath, "utf-8");
          log.info(`[BrowserData] 文本文件已读取: ${filePath}`);
          return { success: true, content };
        }
      } catch (error: any) {
        log.error("[BrowserData] 读取文件失败:", error);
        return { success: false, error: error.message || "读取文件失败" };
      }
    },
  );

  // 获取 Cookie
  ipcMain.handle("browser:get-cookies", async (event, filter) => {
    try {
      const sender = event.sender;
      const cookies = await sender.session.cookies.get(filter || {});
      log.info(`[BrowserCookie] 获取到 ${cookies.length} 个 cookie`);
      return { success: true, cookies };
    } catch (error: any) {
      log.error("[BrowserCookie] 获取 cookie 失败:", error);
      return { success: false, error: error.message || "获取 cookie 失败" };
    }
  });

  // 设置 Cookie
  ipcMain.handle("browser:set-cookie", async (event, cookie) => {
    try {
      const sender = event.sender;
      await sender.session.cookies.set(cookie);
      log.info(`[BrowserCookie] 设置 cookie: ${cookie.name}`);
      return { success: true };
    } catch (error: any) {
      log.error("[BrowserCookie] 设置 cookie 失败:", error);
      return { success: false, error: error.message || "设置 cookie 失败" };
    }
  });

  // 删除 Cookie
  ipcMain.handle("browser:remove-cookie", async (event, { url, name }) => {
    try {
      const sender = event.sender;
      // 补全 URL scheme：Electron cookies.remove 要求完整 URL
      let cookieUrl = url;
      if (cookieUrl && !/^[a-z]+:\/\//i.test(cookieUrl)) {
        cookieUrl = "http://" + cookieUrl;
      }
      await sender.session.cookies.remove(cookieUrl, name);
      log.info(`[BrowserCookie] 删除 cookie: ${name}`);
      return { success: true };
    } catch (error: any) {
      log.error("[BrowserCookie] 删除 cookie 失败:", error);
      return { success: false, error: error.message || "删除 cookie 失败" };
    }
  });

  // ==================== 浏览器窗口后台/前台模式控制 ====================

  // 隐藏窗口（后台模式）
  ipcMain.handle("browser:hide-window", async (_, { windowId }) => {
    try {
      windowManager!.hideWindow(windowId);
      return { success: true };
    } catch (error: any) {
      log.error("隐藏窗口失败:", error.message);
      return { success: false, error: error.message };
    }
  });

  // 显示窗口（前台模式）
  ipcMain.handle("browser:show-window", async (_, { windowId }) => {
    try {
      windowManager!.showWindow(windowId);
      return { success: true };
    } catch (error: any) {
      log.error("显示窗口失败:", error.message);
      return { success: false, error: error.message };
    }
  });

  // 切换窗口可见性
  ipcMain.handle(
    "browser:toggle-window-visibility",
    async (_, { windowId }) => {
      try {
        const isVisible = windowManager!.toggleWindowVisibility(windowId);
        return { success: true, isVisible };
      } catch (error: any) {
        log.error("切换窗口可见性失败:", error.message);
        return { success: false, error: error.message };
      }
    },
  );

  // 获取窗口可见性状态
  ipcMain.handle("browser:get-window-visibility", async (_, { windowId }) => {
    try {
      const isVisible = windowManager!.isWindowVisible(windowId);
      return { success: true, isVisible };
    } catch (error: any) {
      log.error("获取窗口可见性失败:", error.message);
      return { success: false, error: error.message };
    }
  });

  // renderer 工具栏/自适应回写：主进程是视口权威，renderer 只表达用户意图。
  ipcMain.handle("browser:set-guest-viewport", async (_, payload) => {
    try {
      const windowId = typeof payload?.windowId === "string" ? payload.windowId : "";
      if (!windowId) throw new Error("windowId is required");
      const viewport =
        payload?.viewport === null || payload?.viewport === undefined
          ? null
          : {
              width: Number(payload.viewport.width),
              height: Number(payload.viewport.height),
            };
      const applied = await windowManager!.setTabViewportFromRenderer(
        windowId,
        viewport,
      );
      return { success: true, viewport: applied };
    } catch (error: any) {
      log.error("设置浏览器视口失败:", error.message);
      return { success: false, error: error.message };
    }
  });

  // 清空所有浏览器自动化 session 数据（cookie、缓存、localStorage 等）
  ipcMain.handle("browser:clear-all-data", async () => {
    try {
      await windowManager?.clearAllBrowserData();
      return { success: true };
    } catch (error: any) {
      log.error("清除浏览器数据失败:", error.message);
      return { success: false, error: error.message };
    }
  });

  // glob 转正则匹配 URL（* → .*，? → .）
  function matchUrl(pattern: string, url: string): boolean {
    const re =
      "^" +
      pattern
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*")
        .replace(/\?/g, ".") +
      "$";
    return new RegExp(re).test(url);
  }

  // 解析 @match / @exclude 头
  function parseUserscriptHeader(code: string): {
    include: string[];
    exclude: string[];
  } {
    const result = { include: ["**"] as string[], exclude: [] as string[] };
    const headerMatch = code.match(
      /\/\/ ==UserScript==\n([\s\S]*?)\/\/ ==\/UserScript==/,
    );
    if (!headerMatch) return result;
    const header = headerMatch[1];
    const matches = header.matchAll(/\/\/ @(match|include|exclude)\s+(\S+)/g);
    let hasMatch = false;
    const include: string[] = [];
    for (const [, key, pattern] of matches) {
      if (key === "exclude") result.exclude.push(pattern);
      else {
        include.push(pattern);
        hasMatch = true;
      }
    }
    if (hasMatch) result.include = include;
    return result;
  }

  // 获取用户脚本（preload 读取 .browser-work/scripts/*.js 用，带 URL 匹配过滤）
  ipcMain.handle(
    "browser:get-user-scripts",
    async (event, currentUrl: string) => {
      try {
        if (
          !currentUrl ||
          currentUrl.startsWith("chrome-error://") ||
          currentUrl.startsWith("about:")
        ) {
          return { success: true, scripts: [] };
        }

        const senderId = (event.sender as any).id;
        const windowId = windowManager!.getWindowIdByWebContentsId(senderId);
        if (!windowId) {
          log.warn("[UserScripts] no windowId for sender " + senderId);
          return { success: true, scripts: [] };
        }
        const metadata = windowManager!.getWindowMetadata(windowId);
        const sessionPath = metadata?.sessionPath as string | undefined;
        if (!sessionPath) {
          log.warn("[UserScripts] no sessionPath for window " + windowId);
          return { success: true, scripts: [] };
        }
        const scriptsDir = path.join(sessionPath, ".browser-work", "scripts");
        log.info(
          "[UserScripts] scanning: " + scriptsDir + " for URL: " + currentUrl,
        );
        if (!fs.existsSync(scriptsDir)) {
          log.warn("[UserScripts] dir not found: " + scriptsDir);
          return { success: true, scripts: [] };
        }
        const files = (await fs.promises.readdir(scriptsDir)).filter((f) =>
          f.endsWith(".js"),
        );
        log.info("[UserScripts] found files: " + JSON.stringify(files));
        const scripts = [];
        for (const f of files) {
          const code = await fs.promises.readFile(
            path.join(scriptsDir, f),
            "utf-8",
          );
          const { include, exclude } = parseUserscriptHeader(code);
          const matchesUrl = exclude.some((p) => matchUrl(p, currentUrl))
            ? false
            : include.some((p) => matchUrl(p, currentUrl));
          if (matchesUrl) scripts.push({ id: f, code, matchesUrl });
        }
        return { success: true, scripts };
      } catch (error: any) {
        log.error("获取用户脚本失败:", error.message);
        return { success: true, scripts: [] };
      }
    },
  );
}

// 后端启动 Promise（供 IPC 和 Browser Bridge 等待）
let backendReadyPromise: Promise<void> | null = null;

// GPU 合成故障排查开关：黑屏（窗口活、路由已到主页但画面全黑）时用
// GUADA_DISABLE_GPU=1 走软件渲染验证是否显卡/驱动/远程会话的硬件加速问题
if (process.env.GUADA_DISABLE_GPU === "1") {
  app.disableHardwareAcceleration();
  log.info("GUADA_DISABLE_GPU=1：已禁用硬件加速（软件渲染）");
}

app.whenReady().then(async () => {
  try {
    log.info("Application starting...");
    setupIpcHandlers();

    // 会话 Cookie 罐：先恢复加密的持久会话，再注册协议/创建窗口。
    // 「记住我」登录后关闭应用再启动，主窗口的首个 /user/profile 就能认回用户。
    desktopSessionJar = new DesktopSessionJar({
      filePath: path.join(app.getPath("userData"), "desktop-session.v1"),
      cipher: safeStorage,
      log: (message) => log.warn(`[desktop-session] ${message}`),
    });
    await desktopSessionJar.restore();

    // 桌面页面源：guada-app://app（静态资源 + 后端代理）。
    // 必须先于 createWindow 注册，否则首帧 loadURL 会失败。
    registerGuadaAppProtocol();
    // 后端启动/重启后端口可能变化，按请求读取，不能在注册时捕获初始值。
    protocol.handle(WORKSPACE_PREVIEW_SCHEME.scheme, (request) => serveWorkspacePreview(request, backendPort));
    installHtmlPreviewSession(() => backendPort, () => mainWindow?.webContents);
    installDesktopWsCookieInjection();
    // 语音输入：只允许主窗口的音频采集（拒绝摄像头与其他权限）。
    // 必须在 createWindow 之前安装，首个 getUserMedia 才能命中该策略。
    installMicrophonePermissionHandler({
      appOrigins: [GUADA_APP_ORIGIN, "http://localhost:5173"],
      log: (message) => log.info(message),
    });

    // 防休眠：启动即按设置持有 blocker，不等设置页打开或任何前端请求
    keepAwakeMode = readKeepAwakeModeFromSettings();
    reconcileKeepAwakeBlocker();

    // 移动访问密码兜底：配置开启但账户没有密码时自动关闭（必须在 startBackend
    // 之前，环境变量决定后端监听地址；此时写回后 spawn 读到的是关闭状态）
    const mobileAccessAutoDisabled = enforceMobileAccessPasswordGate();

    // 创建桌面宠物窗控制器（懒创建：只有开关打开时才真正建窗；这里先持有控制器，
    // 让 pet:ready / 状态推送在窗口尚未创建时也能安全落到缓存里）。
    // 必须在 createWindow 之前：渲染层挂载即推 tray:update-settings，
    // 控制器晚于主窗口创建会让这次推送被空指针丢掉、桌宠要等下一次设置变更才出现。
    petWindow = new PetWindowController({
      petsRoots: resolvePetRoots(),
      uiHtmlPath: resolvePetUiHtmlPath(isDev, __dirname, process.resourcesPath),
      avatarId: petSettings.avatarId,
      preloadPath: path.join(__dirname, "pet-preload.js"),
      positionFile: path.join(app.getPath("userData"), "pet-window.json"),
    });

    // macOS 的 BrowserWindow.icon 不控制 Dock；正式版沿用应用包自带的图标。
    if (useDevIcons && process.platform === "darwin") {
      app.dock?.setIcon(path.join(systemIconDir, "icon.png"));
    }

    // 立即创建窗口，不用等后端启动
    createWindow();

    // 创建系统托盘图标
    createTray();

    // 外部宠物目录（Petdex / Codex / 用户导入）变化时通知设置页刷新
    watchPetRootDirs();

    if (mobileAccessAutoDisabled && Notification.isSupported()) {
      new Notification({
        title: "移动访问已关闭",
        body: "账户未设置访问密码，局域网/公网入口已自动关闭。",
      }).show();
    }

    // 启动后端服务（不阻塞窗口）
    log.info("Starting backend service in background...");

    // 先启动 Bridge Server，后端启动时需要连接
    const bridgePipePath = generatePipePath();
    const bridgeToken = generateBridgeToken();
    bridgeServer = new BridgeServer(bridgePipePath, bridgeToken);
    await bridgeServer.start();

    // Computer Use sidecar：由主进程持有生命周期，后端通过 Bridge 精确方法调用。
    const sidecar = new ComputerSidecarClient();
    computerSidecar = sidecar;
    bridgeServer.registerHandler("computer_observe", (params: any) =>
      sidecar.dispatch("computer_observe", params)
    );
    bridgeServer.registerHandler("computer_a11y_observe", (params: any) =>
      sidecar.dispatch("computer_a11y_observe", params)
    );
    bridgeServer.registerHandler("computer_input", (params: any) =>
      sidecar.dispatch("computer_input", params)
    );
    bridgeServer.registerHandler("launch_app", (params: any) =>
      sidecar.dispatch("launch_app", params)
    );
    bridgeServer.registerHandler("computer_status", () =>
      sidecar.dispatch("computer_status", {})
    );
    bridgeServer.registerHandler("computer_test", () =>
      sidecar.dispatch("computer_test", {})
    );
    // The sidecar starts lazily on the first status/test/tool request, so a
    // disabled Computer Use capability does not spawn a desktop control process.

    // 防休眠：后端每 5s 幂等上报忙碌状态（有对话/定时任务在跑 = true）。
    // 后端断开/热重载时复位为 false —— 没有后端在干活，就不该继续占着 blocker。
    bridgeServer.onEvent("keep_awake_state", (data: any) => {
      const busy = data?.busy === true;
      if (busy === keepAwakeBusy) return;
      keepAwakeBusy = busy;
      reconcileKeepAwakeBlocker();
    });
    bridgeServer.onClientDisconnected(() => {
      if (!keepAwakeBusy) return;
      keepAwakeBusy = false;
      reconcileKeepAwakeBlocker();
    });

    // 系统唤醒：旧 SSH 连接大概率已死且 close 事件可能迟到。踢掉 Bridge 连接，
    // 后端 BridgeClient 自动重连成功（reconnected 信号）即主动重建公网隧道 ——
    // 比等 bind 失败再退避重试更快，也覆盖了「旧连接僵死但未报错」的情况。
    powerMonitor.on("resume", () => {
      log.info("System resumed from sleep, kicking bridge to rebuild mobile tunnel");
      // 桌宠：休眠期间我们隐藏了窗口，恢复后重新显示
      petWindow?.restoreAfterSuspend();
      // 等 3s 让网络栈就绪（Wi-Fi 重关联），再断开 bridge；后端会在 1s 内重连
      setTimeout(() => {
        try {
          bridgeServer?.kickConnections();
        } catch (err) {
          log.warn("kick bridge connections failed:", err);
        }
      }, 3000);
    });

    // 锁屏 / 解锁（WIN+L）。
    // 锁屏时用户看不见桌宠，也没法拖拽 —— 直接隐藏，省掉动画与轮询开销；
    // 解锁后重新显示。不需要重建窗口（显示/隐藏本身不会破坏窗口表面）。
    powerMonitor.on("lock-screen", () => {
      log.info("[pet] screen locked → suspend（隐藏省性能）");
      petWindow?.suspendForSystem();
    });
    powerMonitor.on("unlock-screen", () => {
      log.info("[pet] screen unlocked → resume");
      petWindow?.restoreAfterSuspend();
    });

    // 显示器省电息屏/恢复：SC_MONITORPOWER 不触发任何 powerMonitor 事件，
    // display-metrics-changed 是这里唯一能拿到的信号。只用于「补一次显示检查」，
    // 不做重建（正常插拔副屏也会触发，重建会闪）。
    screen.on("display-metrics-changed", () => {
      petWindow?.restoreAfterSuspend();
      petWindow?.persistPosition();
    });

    // 将 Bridge 路径和 token 通过环境变量传递给后端
    process.env.GUADA_BRIDGE_PATH = bridgePipePath;
    process.env.GUADA_BRIDGE_TOKEN = bridgeToken;

    // backendReadyPromise 在 startBackend 完成后 resolve（无论成功失败），供 IPC 和 Browser Bridge 使用
    backendReadyPromise = startBackend()
      .then(() => {
        log.info("Backend service started successfully");
        isBackendReady = true;
      })
      .catch((error) => {
        log.error("Backend service failed to start:", error);
        isBackendReady = true; // 让 UI 正常显示，错误由前端自行处理
      });

    // 窗口创建后，初始化 Browser Bridge（等后端就绪后再初始化）
    await backendReadyPromise;

    // 后端就绪后启动健康看门狗（仅记录日志）
    startBackendWatchdog();

    // 注册浏览器自动化服务为 Bridge 默认 handler
    if (windowManager && bridgeServer) {
      automationService = new BrowserAutomationService();
      automationService.initializeWindowManager(windowManager);
      bridgeServer.registerDefaultHandler(async (params: any, method: string) => {
        return automationService!.handleToolCall({ id: "0", method, params });
      });

      browserBridgeInitialized = true;
      log.info("Browser automation registered with Bridge Server");
    } else {
      log.error("WindowManager not available, cannot initialize browser automation");
    }

    log.info("Application initialized");
    // 构建标记：排查「改动没生效」时一眼看出跑的是哪一份代码
    try {
      const st = fs.statSync(__filename);
      log.info(`[build] main.js mtime=${st.mtime.toISOString()}`);
    } catch {
      /* 忽略 */
    }
  } catch (error: any) {
    log.error("Application initialization failed:", error);
    app.quit();
  }
});

// 所有窗口关闭时
app.on("window-all-closed", () => {
  // 停止后端服务
  if (backendProcess) {
    console.log("Stopping backend service...");
    isBackendStopping = true;
    // 异步清理进程树；app.quit() 随即触发 before-quit，其兜底逻辑会等待同一目标
    void forceKillBackendTree().then(() => {
      backendProcess = null;
    });
  }

  if (process.platform !== "darwin") {
    app.quit();
  }
});

// macOS 激活应用
app.on("activate", () => {
  // 不能按「所有窗口数为 0」判断：桌宠窗常驻，会让计数永远非 0，
  // 点 Dock 图标就不会重建主窗口。以 mainWindow 实例为准。
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
  } else {
    mainWindow.show();
    mainWindow.focus();
  }
});

// 应用退出前清理（before-quit 与更新安装流程共用）
let isCleaningUp = false;

async function performShutdown(): Promise<void> {
  if (isCleaningUp) return;
  isCleaningUp = true;
  (app as AppExtended).isQuiting = true;

  // 下载中的更新包直接中断，避免半包残留
  updateManager.abortSilently();

  // 会话 Cookie 可能有 200ms 防抖窗口未落盘（登录后立刻退出）：退出前强制刷盘
  await desktopSessionJar?.flush();

  // 停掉健康看门狗，避免退出流程中误报
  if (backendWatchdogTimer) {
    clearInterval(backendWatchdogTimer);
    backendWatchdogTimer = null;
  }

  // 0. 显示退出画面，浏览器导航会断开前端 keep-alive HTTP 连接
  if (mainWindow && !mainWindow.isDestroyed()) {
    // spinner 用品牌粉 #fb7299，与启动加载页（BackendWaitingOverlay.vue）一致
    const shutdownHtml = `<html><body style="margin:0;display:flex;align-items:center;justify-content:center;height:100vh;background:#1a1a2e;color:#e0e0e0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;flex-direction:column"><div style="width:40px;height:40px;border:3px solid rgba(255,255,255,0.1);border-top-color:#fb7299;border-radius:50%;animation:spin 0.8s linear infinite;margin-bottom:20px"></div><p>正在退出...</p></div><style>@keyframes spin{to{transform:rotate(360deg)}}</style></body></html>`;
    mainWindow.loadURL(
      `data:text/html;charset=utf-8,${encodeURIComponent(shutdownHtml)}`,
    );

    // 等待导航完成，确保前端 HTTP 连接全部断开
    await new Promise<void>((resolve) => {
      mainWindow!.webContents.once("did-finish-load", resolve);
      setTimeout(resolve, 1500); // 兜底
    });
  }

  // 1. 通过 Bridge 发送优雅关闭信号，等待后端自行退出
  if (bridgeServer && backendProcess && !backendProcess.killed) {
    isBackendStopping = true;
    console.log("Sending graceful shutdown to backend...");
    bridgeServer.broadcast("shutdown", {});

    // 等待后端优雅退出（最多 7 秒：后端 shutdown reaper 自身有 5s 预算）
    let backendExited = false;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 7000);
      backendProcess?.once("exit", (code) => {
        clearTimeout(timer);
        backendExited = true;
        console.log(`Backend exited with code ${code}`);
        resolve();
      });
    });

    // 如果后端仍未退出，强制终止
    if (!backendExited && backendProcess && !backendProcess.killed) {
      console.log("Backend did not exit gracefully, force killing...");
      await forceKillBackendTree();
    }
    stopBackendExitWatcher();
    backendProcess = null;
    backendRealPid = 0;
  }

  // 2. 停止 Bridge Server
  if (bridgeServer) {
    await bridgeServer.stop();
    bridgeServer = null;
  }

  // 3. 停止 Computer Use sidecar
  if (computerSidecar) {
    await computerSidecar.stop();
    computerSidecar = null;
  }

  // 4. 清理浏览器自动化服务
  if (automationService) {
    await automationService.destroy();
    automationService = null;
  }

  // 后续由调用方决定：普通退出调用 app.quit()，更新安装则启动安装器后 app.exit()
}

app.on("before-quit", async (event) => {
  (app as AppExtended).isQuiting = true;

  if (isCleaningUp) return;
  event.preventDefault();

  await performShutdown();
  app.quit();
});
