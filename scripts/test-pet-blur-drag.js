/**
 * 复现并验证「按下后假 blur 打断拖动」的修复。
 *
 * WS_EX_NOACTIVATE 的窗口在 mousedown 时会尝试激活却被系统拒绝，
 * Chromium 随即触发一次 blur。若 blur 里无条件 endDrag，
 * 就会出现「pointerdown 之后 drag.active 立刻被清空、pointermove 全被丢弃」。
 *
 * 用法：node scripts/run-electron.cjs scripts/test-pet-blur-drag.js
 */
const { app, ipcMain, BrowserWindow } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const assert = require("node:assert");
const { pathToFileURL } = require("node:url");

const ROOT = path.join(__dirname, "..");
const ASSETS = path.join(ROOT, "build-resources", "pets", "silver-haired");
const UI = path.join(ROOT, "build-resources", "pet-ui", "pet.html");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.disableHardwareAcceleration();
app.on("window-all-closed", () => {});

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 360, height: 380, x: 300, y: 200, show: false,
    webPreferences: {
      preload: path.join(ROOT, "electron", "dist", "pet-preload.js"),
      contextIsolation: true, backgroundThrottling: false,
    },
  });
  const moves = [];
  ipcMain.on("pet:ready", () => {
    win.webContents.send("pet:config", fs.readFileSync(path.join(ASSETS, "manifest.json"), "utf8"), "frames", `${pathToFileURL(ASSETS).href}/`);
    win.webContents.send("pet:state", { mood: "idle", mode: "idle", running: 0, unread: 0, title: "", toolLabel: "", sessionId: null });
  });
  ipcMain.on("pet:hit-geometry", () => {});
  ipcMain.on("pet:pointer-down", () => {});
  ipcMain.on("pet:pointer-hold", () => {});
  ipcMain.on("pet:drag-move", (_e, d) => moves.push(d));
  ipcMain.on("pet:drag-end", () => {});

  await win.loadFile(UI);
  win.showInactive();
  await sleep(1000);

  const fire = (type, opts = {}) =>
    win.webContents.executeJavaScript(`(function(){
      document.dispatchEvent(new PointerEvent(${JSON.stringify(type)}, Object.assign({
        bubbles: true, cancelable: true, pointerId: 31, pointerType: 'mouse',
        button: 0, buttons: 1, screenX: 400, screenY: 300, clientX: 180, clientY: 250
      }, ${JSON.stringify(opts)})));
      return true;
    })()`);

  // ① 按下
  await fire("pointerdown");
  await sleep(80);
  const afterDown = JSON.parse(
    await win.webContents.executeJavaScript("JSON.stringify({active: window.__petDrag.active})"),
  );
  assert.strictEqual(afterDown.active, true, "按下后 drag.active 应为 true");
  console.log("PET_BLUR_OK after-pointerdown-active");

  // ② 立刻触发 blur（模拟 NOACTIVATE 窗口被拒激活）
  await win.webContents.executeJavaScript("window.dispatchEvent(new Event('blur')); true");
  await sleep(80);
  const afterBlur = JSON.parse(
    await win.webContents.executeJavaScript(
      "JSON.stringify({active: window.__petDrag.active, fake: window.__petFakeBlur || 0})",
    ),
  );
  assert.strictEqual(afterBlur.active, true, "假 blur 不应清掉 drag.active（否则拖不动）");
  assert.ok(afterBlur.fake >= 1, "应识别为假 blur 并计数");
  console.log("PET_BLUR_OK fake-blur-ignored", JSON.stringify(afterBlur));

  // ③ 之后 pointermove 能正常产生 drag-move
  const before = moves.length;
  await fire("pointermove", { screenX: 420, screenY: 315 });
  await sleep(80);
  await fire("pointermove", { screenX: 440, screenY: 330 });
  await sleep(80);
  assert.ok(moves.length > before, `假 blur 后仍应能拖动（实际 ${moves.length - before} 次）`);
  console.log("PET_BLUR_OK drag-works-after-fake-blur");

  // ④ 真实失焦（按下很久之后）仍应正常收尾
  await sleep(450);
  await win.webContents.executeJavaScript("window.dispatchEvent(new Event('blur')); true");
  await sleep(80);
  const afterRealBlur = JSON.parse(
    await win.webContents.executeJavaScript("JSON.stringify({active: window.__petDrag.active})"),
  );
  assert.strictEqual(afterRealBlur.active, false, "真实失焦应正常收尾");
  console.log("PET_BLUR_OK real-blur-ends-drag");

  win.destroy();
  console.log("PET_BLUR_TEST_OK");
  await sleep(200);
  app.exit(0);
}).catch((e) => { console.error("PET_BLUR_FAILED", e); app.exit(1); });
