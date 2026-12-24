#!/usr/bin/env node
/**
 * 跨平台 Electron 启动器（dev / prod-debug 用）。
 *
 * 为什么需要它：Linux 上 Chromium 的 SUID 沙箱要求 `chrome-sandbox` 是 root:root + 4755。
 * Ubuntu 23.10+ 默认 `kernel.apparmor_restrict_unprivileged_userns=1`，用户命名空间沙箱
 * 被内核策略挡住，于是缺 setuid 时进程**直接 abort**：
 *   FATAL:sandbox/linux/suid/client/setuid_sandbox_host.cc:166
 *   The SUID sandbox helper binary was found, but is not configured correctly.
 *
 * 注意：在 main.ts 里 `app.commandLine.appendSwitch('no-sandbox')` **来不及**——
 * Electron 在加载应用脚本之前就完成沙箱判定（实测仍然 abort），必须由命令行传入。
 * 所以放到启动器里：启动前检查 setuid，缺失就补 `--no-sandbox`。
 *
 * 用法：
 *   node scripts/launch-electron.js <appPath> [electron args...]
 *   node scripts/launch-electron.js . --remote-debugging-port=9222
 *
 * 环境变量：
 *   GUADA_LINUX_KEEP_SANDBOX=1  强制保留沙箱（自己修好 chrome-sandbox 权限后做安全验证用）
 */
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const electronBinary = require("electron");

const args = process.argv.slice(2);
if (args.length === 0) {
  console.error("[launch-electron] 缺少 appPath。用法：node scripts/launch-electron.js <appPath> [args...]");
  process.exit(2);
}

/** chrome-sandbox 是否是 root:root + setuid（缺失/权限不对都需要回退） */
function hasUsableSuidSandbox() {
  const candidates = [path.join(path.dirname(electronBinary), "chrome-sandbox")];
  return candidates.some((p) => {
    try {
      const st = fs.statSync(p);
      return st.uid === 0 && (st.mode & 0o4000) !== 0;
    } catch {
      return false;
    }
  });
}

const extra = [];
if (
  process.platform === "linux" &&
  process.env.GUADA_LINUX_KEEP_SANDBOX !== "1" &&
  !args.includes("--no-sandbox") &&
  !hasUsableSuidSandbox()
) {
  extra.push("--no-sandbox");
  console.warn(
    "[launch-electron] Linux: chrome-sandbox 不是 root:root + 4755，自动追加 --no-sandbox。" +
      "生产分发请用 deb 包，或执行 sudo chown root:root <app>/chrome-sandbox && sudo chmod 4755 <app>/chrome-sandbox",
  );
}

// 与 run-electron.cjs 同样剔除 ELECTRON_RUN_AS_NODE：Electron 按「变量是否存在」判断运行
// 模式，空串也会退化成纯 Node。若从 GuaDa 的 AI shell / 集成终端（继承了该变量）启动
// dev Electron，没有这一步会拿不到 app/BrowserWindow。
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(electronBinary, [...extra, ...args], {
  stdio: "inherit",
  env,
});

child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => child.kill(sig));
}
