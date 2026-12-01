const { app, BrowserWindow, webContents } = require("electron");
const http = require("node:http");
const path = require("node:path");
const os = require("node:os");
const { BrowserWebviewManager } = require("../electron/dist/browser-tab-manager");
const { BrowserAutomationService } = require("../electron/dist/browser-automation-service");

process.env.GUADA_DISABLE_DIALOG_TRACKING = "1";

app.setPath(
  "userData",
  path.join(os.tmpdir(), `guada-browser-viewport-${process.pid}`),
);

if (process.env.BROWSER_VIEWPORT_TEST_DSF) {
  app.commandLine.appendSwitch(
    "force-device-scale-factor",
    process.env.BROWSER_VIEWPORT_TEST_DSF,
  );
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`timeout waiting for ${label}`);
    await sleep(50);
  }
}

const GUEST_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>Viewport Guest</title>
<style>html,body{margin:0;height:100%;background:#eee}button{width:120px;height:60px}</style>
</head><body><button id="btn">click</button>
<script>
window.__lastClick = null;
document.getElementById('btn').addEventListener('click', (event) => {
  window.__lastClick = { x: event.clientX, y: event.clientY, id: event.target.id };
});
</script></body></html>`;

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((request, response) => {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(GUEST_HTML);
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ server, url: `http://127.0.0.1:${address.port}/guest.html` });
    });
  });
}

async function main() {
  await app.whenReady();
  const { server, url } = await startServer();

  const host = new BrowserWindow({
    width: 1000,
    height: 800,
    show: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    webPreferences: {
      preload: path.join(__dirname, "fixtures", "webview-viewport-host-preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true,
    },
  });
  await host.loadURL("data:text/html;charset=utf-8,<html><body></body></html>");

  const manager = new BrowserWebviewManager();
  manager.attachMainWindow(host);
  const service = new BrowserAutomationService();
  service.initializeWindowManager(manager);

  await service.createWindow(url, { createdBy: "vp-test" });
  const windows = manager.getWindowList().filter((w) => w.metadata?.createdBy === "vp-test");
  assert(windows.length === 1, `expected one tab, got ${windows.length}`);
  const windowId = windows[0].windowId;
  const guest = manager.getWebContents(windowId);
  assert(guest && !guest.isDestroyed(), "guest webContents missing");

  await waitFor(
    () => guest.getURL().startsWith("http") && !guest.isLoading(),
    8000,
    "guest load",
  );
  await sleep(300);

  const probe = () =>
    guest.executeJavaScript(
      "({ width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio })",
      true,
    );

  const initial = await probe();
  assert(
    initial.width === 1280 && initial.height === 720,
    `initial viewport should be 1280x720, got ${initial.width}x${initial.height}`,
  );
  console.log("VIEWPORT_TEST_OK default-1280x720");

  const first = await service.setViewport(390, 844, "vp-test", windowId);
  assert(first.ok === true, "setViewport(390x844) should be ok");
  assert(first.applied === true, "setViewport(390x844) should be applied");
  assert(first.width === 390 && first.height === 844, "setViewport should return 390x844");
  await waitFor(async () => {
    const value = await probe();
    return value.width === 390 && value.height === 844;
  }, 3000, "guest innerWidth 390x844");
  console.log("VIEWPORT_TEST_OK visible-390x844");

  manager.hideWindow(windowId);
  await sleep(150);
  const hidden = await service.setViewport(1280, 800, "vp-test", windowId);
  assert(hidden.ok === true && hidden.applied === true, "hidden setViewport should apply");
  await waitFor(async () => {
    const value = await probe();
    return value.width === 1280 && value.height === 800;
  }, 3000, "hidden guest innerWidth 1280x800");
  console.log("VIEWPORT_TEST_OK hidden-1280x800");

  const viewportShot = await service.screenshot("vp-test", false, false);
  assert(viewportShot && viewportShot.ok === true, "viewport screenshot should succeed");
  assert(
    viewportShot.width === 1280 && viewportShot.height === 800,
    `viewport screenshot should be 1280x800, got ${viewportShot.width}x${viewportShot.height}`,
  );
  const viewportPng = Buffer.from(viewportShot.data, "base64");
  assert(
    viewportPng.readUInt32BE(16) === 1280 && viewportPng.readUInt32BE(20) === 800,
    `viewport PNG should be 1280x800, got ${viewportPng.readUInt32BE(16)}x${viewportPng.readUInt32BE(20)}`,
  );
  console.log("VIEWPORT_TEST_OK screenshot-matches-viewport");

  const shot = await service.screenshot("vp-test", true, true);
  assert(shot && shot.ok === true, "fullPage screenshot should succeed");
  const attachedAfterScreenshot = guest.debugger.isAttached();
  assert(
    attachedAfterScreenshot === false,
    `cdpCaptureScreenshot should detach debugger, got attached=${attachedAfterScreenshot}`,
  );
  const afterScreenshot = await probe();
  assert(
    afterScreenshot.width === 1280 && afterScreenshot.height === 800,
    `viewport must survive CDP detach, got ${afterScreenshot.width}x${afterScreenshot.height}`,
  );
  console.log("VIEWPORT_TEST_OK survives-cdp-detach");

  manager.showWindow(windowId);
  await sleep(400);
  const afterShow = await probe();
  assert(
    afterShow.width === 1280 && afterShow.height === 800,
    `showWindow must keep fixed viewport, got ${afterShow.width}x${afterShow.height}`,
  );
  console.log("VIEWPORT_TEST_OK show-keeps-desired");

  const tabs = await service.tabsManage("list", "vp-test");
  assert(Array.isArray(tabs) && tabs.length === 1, "tabs.list should return one tab");
  assert(
    tabs[0].viewport?.width === 1280 && tabs[0].viewport?.height === 800,
    `tabs.list viewport mismatch: ${JSON.stringify(tabs[0].viewport)}`,
  );
  console.log("VIEWPORT_TEST_OK tabs-list-viewport");

  const second = await service.setViewport(390, 844, "vp-test", windowId);
  assert(second.ok === true && second.applied === true, "second setViewport should apply");
  await waitFor(async () => {
    const value = await probe();
    return value.width === 390 && value.height === 844;
  }, 3000, "guest innerWidth 390x844 after show");
  console.log("VIEWPORT_TEST_OK set-after-show");

  const visibleShot = await service.screenshot("vp-test", false, false);
  assert(visibleShot && visibleShot.ok === true, "visible viewport screenshot should succeed");
  assert(
    visibleShot.width === 390 && visibleShot.height === 844,
    `visible viewport screenshot should be 390x844, got ${visibleShot.width}x${visibleShot.height}`,
  );
  const visiblePng = Buffer.from(visibleShot.data, "base64");
  assert(
    visiblePng.readUInt32BE(16) === 390 && visiblePng.readUInt32BE(20) === 844,
    `visible viewport PNG should be 390x844, got ${visiblePng.readUInt32BE(16)}x${visiblePng.readUInt32BE(20)}`,
  );
  console.log("VIEWPORT_TEST_OK visible-screenshot-css-px");

  console.log("BROWSER_VIEWPORT_TEST_OK");
  server.close();
  app.exit(0);
}

main().catch((error) => {
  console.error("BROWSER_VIEWPORT_TEST_FAILED", error && error.stack ? error.stack : error);
  app.exit(1);
});
