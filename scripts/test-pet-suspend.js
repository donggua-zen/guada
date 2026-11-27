/**
 * 锁屏/休眠时的挂起与恢复：
 *  ① suspendForSystem → 窗口隐藏、穿透轮询停止（省性能）
 *  ② restoreAfterSuspend → 窗口重新显示、轮询恢复
 *  ③ 用户自己关掉的宠物（enabled=false）不会因为系统恢复被强行显示
 *
 * 用法：node scripts/run-electron.cjs scripts/test-pet-suspend.js
 */
const { app, ipcMain } = require("electron");
const path = require("node:path");
const os = require("node:os");
const assert = require("node:assert");
const { PetWindowController, resolvePetUiHtmlPath } = require("../electron/dist/pet-window.js");

const ROOT = path.join(__dirname, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.disableHardwareAcceleration();
app.on("window-all-closed", () => {});

app.whenReady().then(async () => {
  const c = new PetWindowController({
    petsRoots: [{ dir: path.join(ROOT, "build-resources", "pets"), source: "bundled" }],
    uiHtmlPath: resolvePetUiHtmlPath(true, path.join(ROOT, "electron", "dist"), process.resourcesPath),
    avatarId: "silver-haired",
    preloadPath: path.join(ROOT, "electron", "dist", "pet-preload.js"),
    positionFile: path.join(os.tmpdir(), "pet-suspend-test.json"),
  });
  ipcMain.on("pet:ready", () => c.onRendererReady());
  ipcMain.on("pet:hit-geometry", (_e, g) => c.setHitGeometry(g));
  ipcMain.on("pet:hit-heartbeat", () => c.noteHitHeartbeat());
  ipcMain.on("pet:hit-leave", () => c.clearHitHeartbeat());
  c.setEnabled(true);
  await sleep(1500);

  const win = c.window;
  assert.ok(win && !win.isDestroyed(), "应创建窗口");
  assert.strictEqual(win.isVisible(), true, "初始应可见");
  assert.strictEqual(c.debugState().pollRunning, true, "初始应轮询");

  // ① 挂起
  c.suspendForSystem();
  await sleep(300);
  const s1 = c.debugState();
  assert.strictEqual(s1.visible, false, "挂起后窗口应隐藏");
  assert.strictEqual(s1.pollRunning, false, "挂起后应停止轮询（省性能）");
  console.log("PET_SUSPEND_OK suspend-hides-and-stops-poll");

  // ② 恢复
  c.restoreAfterSuspend();
  await sleep(600);
  const s2 = c.debugState();
  assert.strictEqual(s2.visible, true, "恢复后应重新显示");
  assert.strictEqual(s2.pollRunning, true, "恢复后轮询应恢复");
  console.log("PET_SUSPEND_OK restore-shows-and-resumes-poll");

  // ③ 用户关闭宠物后，系统恢复不该强行显示
  c.setEnabled(false);
  await sleep(300);
  assert.strictEqual(c.debugState().visible, false, "关闭宠物后应隐藏");
  c.suspendForSystem();
  c.restoreAfterSuspend();
  await sleep(400);
  assert.strictEqual(
    c.debugState().visible,
    false,
    "用户主动关闭的宠物，系统恢复后不应被强行显示",
  );
  console.log("PET_SUSPEND_OK respects-user-disabled");

  c.destroy();
  console.log("PET_SUSPEND_TEST_OK");
  await sleep(200);
  app.exit(0);
}).catch((e) => { console.error("PET_SUSPEND_FAILED", e); app.exit(1); });
