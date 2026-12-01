const test = require("node:test");
const assert = require("node:assert/strict");
const {
  ElectronDeviceEmulationController,
  isValidViewportSize,
} = require("../electron/dist/browser-viewport-controller");

function fakeWebContents() {
  return {
    destroyed: false,
    calls: [],
    isDestroyed() {
      return this.destroyed;
    },
    enableDeviceEmulation(params) {
      this.calls.push({ type: "enable", params });
    },
    disableDeviceEmulation() {
      this.calls.push({ type: "disable" });
    },
  };
}

test("isValidViewportSize accepts boundaries and rejects invalid input", () => {
  assert.equal(isValidViewportSize({ width: 320, height: 240 }), true);
  assert.equal(isValidViewportSize({ width: 3840, height: 2160 }), true);
  assert.equal(isValidViewportSize({ width: 319, height: 600 }), false);
  assert.equal(isValidViewportSize({ width: 800, height: 239 }), false);
  assert.equal(isValidViewportSize({ width: 800.5, height: 600 }), false);
  assert.equal(isValidViewportSize(null), false);
  assert.equal(isValidViewportSize("800x600"), false);
});

test("controller applies desktop device metrics and clears them", async () => {
  const controller = new ElectronDeviceEmulationController();
  const wc = fakeWebContents();

  await controller.apply(wc, { width: 390, height: 844 });
  assert.equal(wc.calls.length, 1);
  assert.equal(wc.calls[0].type, "enable");
  assert.deepEqual(wc.calls[0].params.viewSize, { width: 390, height: 844 });
  assert.deepEqual(wc.calls[0].params.screenSize, { width: 390, height: 844 });
  assert.equal(wc.calls[0].params.screenPosition, "desktop");
  assert.equal(wc.calls[0].params.deviceScaleFactor, 0);
  assert.equal(wc.calls[0].params.scale, 1);

  await controller.clear(wc);
  assert.equal(wc.calls[1].type, "disable");

  controller.dispose(wc);
  assert.equal(wc.calls[2].type, "disable");
});

test("controller rejects destroyed webContents and dispose is safe", async () => {
  const controller = new ElectronDeviceEmulationController();
  const wc = fakeWebContents();
  wc.destroyed = true;

  await assert.rejects(
    controller.apply(wc, { width: 390, height: 844 }),
    /destroyed/,
  );
  await controller.clear(wc);
  controller.dispose(wc);
  assert.deepEqual(wc.calls, []);
});

test("BROWSER_VIEWPORT_CONTROLLER_TEST_OK", () => {
  assert.ok(true);
});
