const { app, BrowserWindow, webContents, screen } = require("electron");
const path = require("node:path");
const os = require("node:os");

app.setPath(
  "userData",
  path.join(os.tmpdir(), `guada-device-emulation-spike-${process.pid}`),
);

if (process.env.SPIKE_FORCE_DSF) {
  app.commandLine.appendSwitch("force-device-scale-factor", process.env.SPIKE_FORCE_DSF);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, timeoutMs, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timeout after ${timeoutMs}ms`)), timeoutMs),
    ),
  ]);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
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

function pngSize(buffer) {
  if (!buffer || buffer.length < 24) return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

async function probeGuest(guest) {
  try {
    return await withTimeout(
      guest.executeJavaScript("window.__probe()", true),
      2500,
      "probeGuest",
    );
  } catch (error) {
    return { error: String(error && error.message ? error.message : error) };
  }
}

async function probeHost(win) {
  try {
    return await withTimeout(
      win.webContents.executeJavaScript("window.__hostProbe()", true),
      2500,
      "probeHost",
    );
  } catch (error) {
    return { error: String(error && error.message ? error.message : error) };
  }
}

async function setHost(win, mode, width, height) {
  await win.webContents.executeJavaScript(
    `window.__setVisibility(${JSON.stringify(mode)}); window.__setWrapperSize(${width}, ${height}); true`,
    true,
  );
}

function deviceEmulationArgs(width, height) {
  return {
    screenPosition: "desktop",
    screenSize: { width, height },
    viewPosition: { x: 0, y: 0 },
    viewSize: { width, height },
    deviceScaleFactor: 0,
    scale: 1,
  };
}

async function applyElectron(guest, width, height) {
  const startedAt = Date.now();
  try {
    guest.enableDeviceEmulation(deviceEmulationArgs(width, height));
  } catch (error) {
    return {
      ok: false,
      error: String(error && error.message ? error.message : error),
      durationMs: Date.now() - startedAt,
    };
  }
  await sleep(400);
  const probe = await probeGuest(guest);
  return {
    ok: true,
    durationMs: Date.now() - startedAt,
    probe,
    applied:
      probe.innerWidth === width && probe.innerHeight === height,
  };
}

async function ensureCdp(guest) {
  const debuggerApi = guest.debugger;
  const attachedByUs = !debuggerApi.isAttached();
  if (attachedByUs) debuggerApi.attach("1.3");
  await withTimeout(debuggerApi.sendCommand("Page.enable"), 3000, "Page.enable");
  return attachedByUs;
}

async function applyCdp(guest, width, height, deviceScaleFactor) {
  const startedAt = Date.now();
  try {
    await ensureCdp(guest);
    await withTimeout(
      guest.debugger.sendCommand("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor,
        mobile: false,
        dontSetVisibleSize: true,
      }),
      3000,
      "setDeviceMetricsOverride",
    );
  } catch (error) {
    return {
      ok: false,
      error: String(error && error.message ? error.message : error),
      durationMs: Date.now() - startedAt,
    };
  }
  await sleep(400);
  const probe = await probeGuest(guest);
  return {
    ok: true,
    durationMs: Date.now() - startedAt,
    probe,
    applied: probe.innerWidth === width && probe.innerHeight === height,
  };
}

async function capturePageSize(guest) {
  try {
    const image = await withTimeout(guest.capturePage(), 5000, "capturePage");
    if (image.isEmpty()) return { error: "empty image" };
    return { size: image.getSize() };
  } catch (error) {
    return { error: String(error && error.message ? error.message : error) };
  }
}

async function cdpScreenshotSize(guest) {
  try {
    await ensureCdp(guest);
    const result = await withTimeout(
      guest.debugger.sendCommand("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: false,
      }),
      8000,
      "captureScreenshot",
    );
    if (!result || !result.data) return { error: "no screenshot data" };
    return { size: pngSize(Buffer.from(result.data, "base64")) };
  } catch (error) {
    return { error: String(error && error.message ? error.message : error) };
  }
}

async function sendElectronClick(guest, x, y) {
  try {
    await withTimeout(
      guest.executeJavaScript("window.__lastClick = null", true),
      2500,
      "clearClick",
    );
    guest.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
    guest.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
    await sleep(250);
    return await withTimeout(
      guest.executeJavaScript("window.__lastClick", true),
      2500,
      "readClick",
    );
  } catch (error) {
    return { error: String(error && error.message ? error.message : error) };
  }
}

async function sendCdpClick(guest, x, y) {
  try {
    await withTimeout(
      guest.executeJavaScript("window.__lastClick = null", true),
      2500,
      "clearClick",
    );
    await ensureCdp(guest);
    await withTimeout(
      guest.debugger.sendCommand("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x,
        y,
        button: "left",
        clickCount: 1,
      }),
      3000,
      "mousePressed",
    );
    await withTimeout(
      guest.debugger.sendCommand("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x,
        y,
        button: "left",
        clickCount: 1,
      }),
      3000,
      "mouseReleased",
    );
    await sleep(250);
    return await withTimeout(
      guest.executeJavaScript("window.__lastClick", true),
      2500,
      "readClick",
    );
  } catch (error) {
    return { error: String(error && error.message ? error.message : error) };
  }
}

async function main() {
  console.log("SPIKE_STEP app.whenReady");
  await app.whenReady();

  const results = {
    platform: process.platform,
    electronVersion: process.versions.electron,
    display: screen.getPrimaryDisplay().scaleFactor,
    electron: {},
    cdp: {},
    screenshots: {},
    input: {},
  };

  const win = new BrowserWindow({
    width: 900,
    height: 600,
    show: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
    },
  });
  await win.loadFile(
    path.join(__dirname, "fixtures", "webview-device-emulation-host.html"),
  );
  console.log("SPIKE_STEP host loaded");

  const guestId = await waitFor(
    () =>
      win.webContents.executeJavaScript(
        "document.getElementById('wv').getWebContentsId?.() || 0",
        true,
      ),
    8000,
    "webview attach",
  );
  const guest = webContents.fromId(guestId);
  assert(guest && !guest.isDestroyed(), "guest webContents missing");
  await waitFor(() => guest.getURL().startsWith("file:"), 8000, "guest load");
  await sleep(300);

  results.hostDpr = await win.webContents.executeJavaScript(
    "window.devicePixelRatio",
    true,
  );
  console.log("SPIKE_STEP initial probe");
  results.initial = {
    host: await probeHost(win),
    guest: await probeGuest(guest),
  };

  // 1) 可见：Electron device emulation，布局盒与目标一致
  console.log("SPIKE_STEP electron visible390");
  await setHost(win, "visible", 390, 844);
  results.electron.visible390 = await applyElectron(guest, 390, 844);
  results.screenshots.electronVisible390CapturePage = await capturePageSize(guest);

  // 2) visibility:hidden 后改到 1280x800
  console.log("SPIKE_STEP electron hidden1280");
  await setHost(win, "hidden", 1280, 800);
  results.electron.hidden1280 = await applyElectron(guest, 1280, 800);
  results.screenshots.electronHidden1280CapturePage = await capturePageSize(guest);

  // 3) display:none 后改到 390x844
  console.log("SPIKE_STEP electron displayNone390");
  await setHost(win, "display-none", 390, 844);
  results.electron.displayNone390 = await applyElectron(guest, 390, 844);

  // 4) 最小化后改到 1280x800
  console.log("SPIKE_STEP electron minimized1280");
  await setHost(win, "visible", 1280, 800);
  win.minimize();
  await sleep(350);
  results.electron.minimized1280 = await applyElectron(guest, 1280, 800);
  win.restore();
  win.show();
  await sleep(300);

  // 5) 被不透明置顶窗口遮挡 + 宿主失焦
  console.log("SPIKE_STEP electron occluded390");
  const cover = new BrowserWindow({
    width: 1200,
    height: 800,
    show: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    backgroundColor: "#000000",
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  await cover.loadURL("data:text/html,<body style='margin:0;background:#000'></body>");
  cover.setAlwaysOnTop(true, "screen-saver");
  cover.show();
  cover.focus();
  win.blur();
  await sleep(450);
  results.electron.occluded390 = await applyElectron(guest, 390, 844);
  cover.destroy();
  win.show();
  win.focus();
  await sleep(300);

  // 6) 导航/刷新后是否保留
  console.log("SPIKE_STEP electron reload");
  await setHost(win, "visible", 390, 844);
  await applyElectron(guest, 390, 844);
  const beforeReload = await probeGuest(guest);
  guest.reload();
  await waitFor(() => !guest.isLoading(), 8000, "guest reload");
  await sleep(400);
  results.electron.afterReload = {
    before: beforeReload,
    after: await probeGuest(guest),
  };

  // 7) disableDeviceEmulation 后回到宿主布局盒
  await setHost(win, "visible", 1280, 800);
  try {
    guest.disableDeviceEmulation();
  } catch (error) {
    results.electron.disableError = String(
      error && error.message ? error.message : error,
    );
  }
  await sleep(400);
  results.electron.afterDisable = await probeGuest(guest);

  // 8) CDP 对照：DPR=1 + dontSetVisibleSize
  console.log("SPIKE_STEP cdp visible390");
  await setHost(win, "visible", 390, 844);
  results.cdp.visible390 = await applyCdp(guest, 390, 844, 1);
  results.screenshots.cdpVisible390 = await cdpScreenshotSize(guest);

  await setHost(win, "hidden", 1280, 800);
  results.cdp.hidden1280 = await applyCdp(guest, 1280, 800, 1);
  results.screenshots.cdpHidden1280 = await cdpScreenshotSize(guest);

  await setHost(win, "display-none", 390, 844);
  results.cdp.displayNone390 = await applyCdp(guest, 390, 844, 1);

  await setHost(win, "visible", 390, 844);
  results.cdp.visible390Dpr0 = await applyCdp(guest, 390, 844, 0);
  results.screenshots.cdpVisible390Dpr0 = await cdpScreenshotSize(guest);

  try {
    await guest.debugger.sendCommand("Emulation.clearDeviceMetricsOverride");
  } catch (error) {
    results.cdp.clearError = String(error && error.message ? error.message : error);
  }
  if (guest.debugger.isAttached()) guest.debugger.detach();
  await sleep(300);

  // 9) 输入坐标对照：Electron emulation 下 sendInputEvent
  console.log("SPIKE_STEP input");
  await setHost(win, "visible", 390, 844);
  await applyElectron(guest, 390, 844);
  results.input.electronSendInputEvent = await sendElectronClick(guest, 30, 20);

  // 10) 输入坐标对照：CDP emulation 下 Input.dispatchMouseEvent
  await applyCdp(guest, 390, 844, 1);
  results.input.cdpDispatchMouseEvent = await sendCdpClick(guest, 30, 20);
  if (guest.debugger.isAttached()) guest.debugger.detach();

  const electronHiddenOk =
    results.electron.hidden1280.ok &&
    results.electron.hidden1280.probe.innerWidth === 1280 &&
    results.electron.hidden1280.probe.innerHeight === 800;
  const electronDisplayNoneOk =
    results.electron.displayNone390.ok &&
    results.electron.displayNone390.probe.innerWidth === 390 &&
    results.electron.displayNone390.probe.innerHeight === 844;
  const electronMinimizedOk =
    results.electron.minimized1280.ok &&
    results.electron.minimized1280.probe.innerWidth === 1280 &&
    results.electron.minimized1280.probe.innerHeight === 800;
  const electronOccludedOk =
    results.electron.occluded390.ok &&
    results.electron.occluded390.probe.innerWidth === 390 &&
    results.electron.occluded390.probe.innerHeight === 844;
  const electronReloadOk =
    results.electron.afterReload.after.innerWidth === 390 &&
    results.electron.afterReload.after.innerHeight === 844;
  const cdpHiddenOk =
    results.cdp.hidden1280.ok &&
    results.cdp.hidden1280.probe.innerWidth === 1280 &&
    results.cdp.hidden1280.probe.innerHeight === 800;
  const cdpDisplayNoneOk =
    results.cdp.displayNone390.ok &&
    results.cdp.displayNone390.probe.innerWidth === 390 &&
    results.cdp.displayNone390.probe.innerHeight === 844;

  results.summary = {
    electronHiddenOk,
    electronDisplayNoneOk,
    electronMinimizedOk,
    electronOccludedOk,
    electronReloadOk,
    cdpHiddenOk,
    cdpDisplayNoneOk,
    electronRecommendation:
      electronHiddenOk &&
      electronDisplayNoneOk &&
      electronMinimizedOk &&
      electronOccludedOk &&
      electronReloadOk
        ? "enableDeviceEmulation"
        : "cdp",
  };

  console.log("SPIKE_RESULTS=" + JSON.stringify(results, null, 2));
  app.exit(0);
}

main().catch((error) => {
  console.error("SPIKE_FAILED", error && error.stack ? error.stack : error);
  app.exit(1);
});
