const { ipcRenderer } = require("electron");

const states = new Map();

function styleFor(windowId) {
  if (!states.has(windowId)) {
    states.set(windowId, { visible: true, renderable: false });
  }
  return states.get(windowId);
}

function applyVisibility(element, windowId) {
  const state = styleFor(windowId);
  if (state.renderable) {
    element.style.visibility = "visible";
    element.style.opacity = "0.001";
    element.style.zIndex = "-1";
    element.style.pointerEvents = "none";
    return;
  }
  element.style.visibility = state.visible ? "visible" : "hidden";
  element.style.opacity = "";
  element.style.zIndex = "";
  element.style.pointerEvents = "";
}

function applyViewport(element, width, height) {
  element.style.width = `${width}px`;
  element.style.height = `${height}px`;
}

function record(type, data) {
  window.__viewportEvents = window.__viewportEvents || [];
  window.__viewportEvents.push({ type, ...data });
}

ipcRenderer.on("browser:create-webview", (_event, data) => {
  const webview = document.createElement("webview");
  webview.id = data.windowId;
  webview.setAttribute("partition", data.partition);
  if (data.preloadUrl) webview.setAttribute("preload", data.preloadUrl);
  webview.setAttribute("src", data.url);
  const viewport = data.viewport || { width: 1280, height: 720 };
  applyViewport(webview, viewport.width, viewport.height);
  applyVisibility(webview, data.windowId);
  document.body.appendChild(webview);
  record("create", { windowId: data.windowId, viewport });
});

ipcRenderer.on("browser:set-webview-viewport", (_event, data) => {
  const webview = document.getElementById(data.windowId);
  if (webview) applyViewport(webview, data.width, data.height);
  record("viewport", data);
});

ipcRenderer.on("browser:set-webview-visibility", (_event, data) => {
  const state = styleFor(data.windowId);
  state.visible = !!data.visible;
  const webview = document.getElementById(data.windowId);
  if (webview) applyVisibility(webview, data.windowId);
  record("visibility", data);
});

ipcRenderer.on("browser:set-webview-renderable", (_event, data) => {
  const state = styleFor(data.windowId);
  state.renderable = !!data.renderable;
  const webview = document.getElementById(data.windowId);
  if (webview) applyVisibility(webview, data.windowId);
  record("renderable", data);
});

ipcRenderer.on("browser:destroy-webview", (_event, data) => {
  states.delete(data.windowId);
  document.getElementById(data.windowId)?.remove();
  record("destroy", data);
});
