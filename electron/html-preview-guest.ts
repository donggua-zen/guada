import { app, ipcMain, session, webContents, type WebContents } from "electron";
import { createHmac, randomBytes } from "node:crypto";
import { serveWorkspacePreview, WORKSPACE_PREVIEW_SCHEME } from "./workspace-preview";

// 不带 persist:。Storage 在本次应用运行内按「会话 + HTML 所在目录」共享，不进主应用或自动化浏览器。
export const HTML_PREVIEW_PARTITION = "guada-html-preview";
const scheme = WORKSPACE_PREVIEW_SCHEME.scheme;
const secret = randomBytes(32);
const ticketPath = /^\/api\/v1\/sessions\/([\w.-]+)\/workspace\/html-preview\/v1\.([\w-]+)\.[\w-]+\/(.+)$/;

function segments(pathname: string): string[] | null {
  try {
    const parts = pathname.split("/").map(decodeURIComponent);
    return parts.every(part => part && !part.startsWith(".") && !/[\\/:\0]/.test(part)) ? parts : null;
  } catch {
    return null;
  }
}

/** 输入限应用现有的票据 URL（Vite 下为相对地址）。guest 的地址不含票据、会话或本机目录。 */
function resolvePage(source: string) {
  const url = new URL(source, `${scheme}://app/`);
  const match = ticketPath.exec(url.pathname);
  if (url.protocol !== `${scheme}:` || url.host !== "app" || url.username || url.password || !match) return;
  const parts = segments(match[3]);
  const file = parts?.pop();
  if (!parts || !file || !/\.html?$/i.test(file)) return;
  const root = parts.join("/") || ".";
  // 这里只用声明区分存储来源，真正的签名、会话和目录权限每次仍由后端校验。
  const { scope } = JSON.parse(Buffer.from(match[2], "base64url").toString("utf8"));
  if (scope?.mode !== "desktop" || scope.root !== root || !scope.workspaceId) return;
  const id = createHmac("sha256", secret).update(JSON.stringify([match[1], scope.workspaceId, root])).digest("hex");
  const host = `dir-${id}`;
  const prefix = `${scheme}://app${url.pathname.slice(0, url.pathname.lastIndexOf("/") + 1)}`;
  const page = `${scheme}://${host}/${encodeURIComponent(file)}${url.search}${url.hash}`;
  return { host, root, prefix, page };
}

/** 主窗口里此分区只能先开空白 guest，正式导航由下方受限 IPC 发起。 */
export function protectHtmlPreviewWebviews(host: WebContents): void {
  host.on("will-attach-webview", (event, preferences, params) => {
    if (params.partition !== HTML_PREVIEW_PARTITION && preferences.partition !== HTML_PREVIEW_PARTITION) return;
    if (params.src !== "about:blank") {
      event.preventDefault();
      return;
    }
    delete params.preload;
    // 允许 target=_blank 进入下方 setWindowOpenHandler；不允许 Chromium 自行建窗。
    params.allowpopups = "true";
    delete preferences.preload;
    Object.assign(preferences, {
      nodeIntegration: false, nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false,
      sandbox: true, contextIsolation: true, webSecurity: true, webviewTag: false,
      disableDialogs: true, allowRunningInsecureContent: false,
    });
  });
}

// 同源相对链接仍由 Chromium 处理（包括前进、后退和页内锚点）。外链与新开页
// 由宿主创建标签，不让工作区脚本借助自动跳转直接驱动有登录态的普通浏览器。
function bindHtmlNavigation(guest: WebContents, host: string): void {
  const base = `${scheme}://${host}/`;
  const id = guest.id;
  let gestureUntil = 0;
  guest.on("before-mouse-event", (_event, mouse) => {
    if (mouse.type === "mouseUp" && mouse.button !== "right") gestureUntil = Date.now() + 1000;
  });
  guest.on("before-input-event", (_event, input) => {
    if (input.type === "keyDown" && (input.key === "Enter" || input.key === " ")) gestureUntil = Date.now() + 1000;
  });
  function forward(url: string): void {
    if (Date.now() > gestureUntil || !guest.getURL().startsWith(base)) return;
    if (!url.startsWith(base) && !/^https?:\/\//i.test(url)) return;
    gestureUntil = 0;
    guest.hostWebContents?.send("workspace-preview:link", id, url);
  }
  guest.setWindowOpenHandler(({ url }) => {
    forward(url);
    return { action: "deny" };
  });
  guest.on("will-navigate", (event, url) => {
    if (url.startsWith(base)) return;
    event.preventDefault();
    forward(url);
  });
  // 不让挂载 guest 所需的空白页成为后退目标。
  guest.once("did-navigate", () => guest.navigationHistory.clear());
}

interface DirectoryGrant {
  prefix: string;
  root: string;
  owners: Set<number>;
}

/** 仅注册在专用内存分区。默认分区的 guada-preview://app 仍然只服务原有沙箱。 */
export function installHtmlPreviewSession(
  getPort: () => number | null,
  getMainContents: () => WebContents | undefined,
): void {
  const preview = session.fromPartition(HTML_PREVIEW_PARTITION);
  const grants = new Map<string, DirectoryGrant>();
  const owners = new WeakMap<WebContents, string>();
  preview.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  preview.setPermissionCheckHandler(() => false);
  preview.on("will-download", event => event.preventDefault());
  preview.protocol.handle("file", () => Response.error());
  preview.webRequest.onBeforeRequest((details, callback) => {
    const url = new URL(details.url);
    if (url.protocol === `${scheme}:`) {
      const grant = grants.get(url.host);
      callback({ cancel: !grant || (details.webContentsId !== undefined && !grant.owners.has(details.webContentsId)) });
      return;
    }
    // 允许页面引用外部样式、脚本和图像，但不能将文件标签导航成普通浏览器或访问宿主协议。
    const remoteAsset = details.resourceType !== "mainFrame" && details.resourceType !== "subFrame"
      && /^(https?|wss?):$/.test(url.protocol);
    callback({ cancel: !(remoteAsset || details.url === "about:blank" || ["blob:", "data:"].includes(url.protocol)) });
  });
  preview.protocol.handle(scheme, async request => {
    const url = new URL(request.url);
    const grant = grants.get(url.host);
    const parts = segments(url.pathname.slice(1));
    if (!grant || !parts || url.username || url.password) return new Response(null, { status: 403 });
    if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
    // 重新编码每段，避免分隔符改变目录。查询参数只属于页面，不允许透传到后端切换预览模式。
    const upstream = new Request(grant.prefix + parts.map(encodeURIComponent).join("/"), {
      method: request.method, headers: request.headers, signal: request.signal,
    });
    const response = await serveWorkspacePreview(upstream, getPort(), grant.root);
    if (response.status >= 400 && /\.html?$/i.test(url.pathname)) return Response.error();
    return response;
  });

  ipcMain.handle("workspace-preview:load", async (event, id: number, source: string, relativeUrl?: string) => {
    const sender = event.sender;
    const guest = Number.isSafeInteger(id) ? webContents.fromId(id) : undefined;
    const trusted = sender.getURL().startsWith("guada-app://app/") ||
      (!app.isPackaged && sender.getURL().startsWith("http://localhost:5173/"));
    if (!trusted || sender !== getMainContents() || event.senderFrame !== sender.mainFrame ||
        !guest || guest.hostWebContents !== sender || guest.session !== preview || typeof source !== "string") return false;
    try {
      const target = resolvePage(source);
      if (!target) return false;
      const { host, prefix, root, page } = target;
      // 页面在子目录内导航后，刷新仍用原入口签发的票据，不改变授权根或存储来源。
      const url = new URL(relativeUrl ?? page, page);
      if (url.protocol !== `${scheme}:` || url.host !== host || url.username || url.password ||
          !segments(url.pathname.slice(1))) return false;
      const owner = owners.get(guest);
      if (owner && owner !== host) return false;
      const grant = grants.get(host) ?? { prefix, root, owners: new Set<number>() };
      grant.prefix = prefix; // 刷新取得新票据，目录来源和存储无需改变。
      if (!owner) {
        owners.set(guest, host);
        grants.set(host, grant);
        grant.owners.add(id);
        bindHtmlNavigation(guest, host);
        guest.once("destroyed", () => {
          grant.owners.delete(id);
          if (!grant.owners.size) grants.delete(host);
        });
      }
      // 对同一带 #fragment 的 URL 再次 loadURL 有时只定位锚点，根本不重新读文件。
      // 原地刷新不增加历史记录，实际加载结果由 guest 的导航/失败事件回报。
      if (owner && guest.getURL() === url.href) guest.reloadIgnoringCache();
      else await guest.loadURL(url.href);
      return true;
    } catch {
      // 错误中可能包含内部请求地址，不能把它抛给渲染端或写到日志。
      return false;
    }
  });
}
