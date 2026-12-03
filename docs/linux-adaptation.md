# Linux（Ubuntu）适配现状与待办

> 记录时间：2026-12-03 · 验证机器：Ubuntu 24.04.5 LTS / x86_64 / 2C5G / Xorg（Xvfb 亦可）
> 相关代码：`electron/main.ts`、`scripts/setup-linux.sh`、`package.json` 的 `build.linux`

## 一、已实测通过的部分

| 环节 | 命令 | 结果 |
|---|---|---|
| 依赖安装 | `bash scripts/setup-linux.sh` | ✅ 275（根）+ 861（后端）+ 前端，2m47s |
| 前端构建 | `pnpm run build:frontend` | ✅ 1m13s |
| Electron 主进程编译 | `pnpm run build:electron-ts` | ✅ |
| 后端编译 | `pnpm run build:backend` | ✅ |
| 后端启动 | `node dist/main.js`（设 `UPLOAD_ROOT_DIR` / `UPLOAD_URL_PREFIX`） | ✅ `GET /api/v1/health` → `{"status":"ok"}` |
| 终端（node-pty） | `pty.spawn('/bin/bash', ['-lc','echo PTY_OK; tty'])` | ✅ `PTY_OK` + `/dev/pts/3` |
| 整机启动 | `ELECTRON=true pnpm --dir frontend run build` + `USE_STATIC_FRONTEND=true xvfb-run -a electron . --no-sandbox` | ✅ 窗口渲染、侧栏/引导/输入区正常、后端桥接 3000 上报成功 |
| 数据目录 | 默认 `~/.config/guada-dev`（`GUADA_DEV_DATA=1`） | ✅ 自动创建 |

## 二、环境依赖（踩过的坑）

| 现象 | 原因 | 处理 |
|---|---|---|
| `pnpm install` 卡在 `node-pty`：`gyp ERR! not found: make` | node-pty 的 npm 包**没有 linux-x64 预编译**（只有 darwin/win32） | 装 `build-essential` |
| `cpu-features: Unable to detect compiler type` | 同上，需要 gcc | 同上 |
| Electron postinstall **2 分钟 0 字节** | 从 GitHub Releases 拉二进制，国内不可达 | `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`（已在 `.npmrc` 默认打开）→ 10 秒完成 |
| 启动即退出 / 白屏 | 缺 `libxss1 libatk-bridge2.0-0 libcups2 libatspi2.0-0 libnss3 libgbm1` | `setup-linux.sh` 统一安装 |
| 启动报 `SUID sandbox helper ... not configured correctly` | Ubuntu 23.10+ `kernel.apparmor_restrict_unprivileged_userns=1`，且源码/AppImage 的 `chrome-sandbox` 没有 root:root + 4755 | `scripts/launch-electron.js` 启动前检测，缺失就补 `--no-sandbox`。**注意：`main.ts` 里 `app.commandLine.appendSwitch('no-sandbox')` 来不及**（Electron 在加载应用脚本前就判定沙箱，实测仍 abort），必须命令行传参 |

## 三、待办

### P1

1. **AppImage 的沙箱参数**：`AppRun` 直接 exec 二进制，绕过了 `launch-electron.js`，仍会命中 SUID 沙箱问题。需要给 AppImage 的 desktop entry `Exec=` 加 `--no-sandbox`（或 patch AppRun）；deb 由 electron-builder 设 4755，不受影响。
2. **窗口外观（双标题栏）**：`createWindow()` 用 `titleBarStyle: "hidden"`，Linux 不支持该值 → 出现原生标题栏；而 `MainLayout.vue` 的 `CustomTitlebar` 在 Linux 也渲染（`v-if="!isMac"`）。目前已在 `autoHideMenuBar` 上缓解菜单栏，标题栏仍需二选一：
   - A. Linux 走 `frame: false` + 在自绘标题栏补窗口按钮（现在按钮由 Windows 的原生 `titleBarOverlay` 绘制，Linux 没有）；
   - B. Linux 隐藏自绘标题栏，把其中的搜索/主题/GitHub 放进应用菜单或侧栏。
   需要一台带窗口管理器的桌面做视觉验收（Xvfb 无 WM，看不出装饰差异）。
2. **dev 依赖 `npx`**：`main.ts:1176` 开发模式用 `npx ts-node-dev` 启后端，PATH 里没有 npx 时报 `/bin/sh: 1: npx: not found`（退出码 127）。从 .desktop 启动的开发场景 PATH 很干净 → 建议改成 `node_modules/.bin/ts-node-dev` 绝对路径。打包版走 `process.execPath` + `ELECTRON_BIN_RUN_AS_NODE`，不受影响。
3. **kill 脚本**：`kill:web|kill:backend|kill:ports|kill:dev` 调 `kill-port.bat`，Linux 不可用 → 换成 Node 实现的跨平台脚本（Windows 用 `netstat`/`taskkill`，Linux 用 `ss`/`kill`）。
4. **dev 端口占用清理**：`findPortOwner()` 仅 Windows（`main.ts:573` 直接 return null），Linux 上残留后端占 3000 时不会自动清理。
5. **Computer Use sidecar**：`sidecar.lock.json` 只有 `win32-x64` / `darwin-arm64`；需从 `guada-computer` 仓库构建 `guada-computer-linux-x64`（`scripts/build-sidecar.js` 已跨平台，需 Rust 工具链）并登记校验和，否则该功能在 Linux 不可用。
6. **自动更新**：`build.publish` 仍是占位 `your-username/guada`；Linux 只能走 AppImage 通道，需真实发布源。

### P2

7. 文件管理器文案/图标：前端 `openInFileManager` 用的是 Windows 资源管理器图标，Linux 应显示"文件管理器"。
8. Wayland：目前走 XWayland；如需原生可加 `--ozone-platform-hint=auto`（需回归输入法/装饰）。
9. AppImage 依赖 `libfuse2`（`setup-linux.sh` 已装）；对无 FUSE 的环境建议直接分发 deb。

## 四、冒烟脚本

```bash
# 1) 环境
bash scripts/setup-linux.sh

# 2) 三条编译链路
pnpm run build:electron-ts && pnpm run build:backend && ELECTRON=true pnpm run build:frontend

# 3) 后端独立起
cd backend-ts
PORT=3100 UPLOAD_ROOT_DIR=/tmp/gd-uploads UPLOAD_URL_PREFIX=/uploads node dist/main.js &
curl -s http://127.0.0.1:3100/api/v1/health   # {"status":"ok",...}

# 4) 整机（无桌面环境用 xvfb）
USE_STATIC_FRONTEND=true xvfb-run -a ./node_modules/electron/dist/electron . --no-sandbox
```
