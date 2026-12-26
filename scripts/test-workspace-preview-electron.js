// pnpm run test:workspace-preview:electron
// 真实 Chromium + 预览协议 + SessionsController。仅用本地临时文件，不启动业务服务或读取用户会话。
const { app, BrowserWindow, protocol, session, webContents } = require("electron");
const { HTML_PREVIEW_PARTITION, installHtmlPreviewSession, protectHtmlPreviewWebviews } = require("../electron/dist/html-preview-guest");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const { WORKSPACE_PREVIEW_SCHEME, serveWorkspacePreview } = require("../electron/dist/workspace-preview");

const tmp = path.resolve(__dirname, "../tmp");
const profile = path.join(tmp, "workspace-preview-electron");
fs.mkdirSync(profile, { recursive: true });
app.setPath("userData", profile);
app.setPath("sessionData", profile);
protocol.registerSchemesAsPrivileged([
  { scheme: "guada-app", privileges: { standard: true, secure: true, supportFetchAPI: true } },
  WORKSPACE_PREVIEW_SCHEME,
]);

// 不加载 Nest 依赖注入图；只替换会话与工作目录查询，票据签发和文件响应走生产代码。
const backend = createRequire(path.resolve(__dirname, "../backend-ts/package.json"));
backend("ts-node").register({
  project: backend.resolve("./tsconfig.json"),
  transpileOnly: true,
  compilerOptions: { emitDecoratorMetadata: false },
});
const { SessionsController } = backend("./src/modules/chat/sessions.controller.ts");
const { PreviewTicketService } = backend("./src/modules/chat/preview-ticket.service.ts");

function writeSite(root) {
  const files = {
    "index.html": `<!doctype html><link rel="stylesheet" href="./town.css" crossorigin>
      <body><img src="./images/map.svg"><script src="./town.js"></script>
      <script type="module" src="./scripts/start.js"></script></body>`,
    "town.css": "body { --town: loaded; }",
    "town.js": "document.body.dataset.classic = 'executed'",
    "scripts/start.js": `import { label } from '../lib/label.mjs';
      window.result = fetch('./town.json').then(r => r.json()).then(data => label + data.id);`,
    "lib/label.mjs": "export const label = 'town-';",
    "town.json": '{"id":42}',
    "images/map.svg": '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="8"></svg>',
    "storage.html": `<!doctype html><script>
      document.title = [typeof localStorage, typeof sessionStorage].join(':');
    </script><a href="./other/page.htm?id=7#detail">next</a>`,
    "other/page.htm": `<!doctype html><title>other</title><div id="detail">detail</div>
      <script>document.body.dataset.storage=typeof sessionStorage</script>`,
  };
  for (const [file, contents] of Object.entries(files)) {
    const target = path.join(root, "demo", "城邦 #1", file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
  }
}

async function followLocalLink(contents) {
  const done = new Promise(resolve => contents.once('did-finish-load', resolve));
  // 模拟用户点链接；无手势的脚本重定向可能被 Chromium 从后退栈中跳过。
  await contents.executeJavaScript(`document.querySelector('a').click();true`, true);
  await done;
  assert.equal(await contents.executeJavaScript('location.search + location.hash'), '?id=7#detail');
  assert.equal(await contents.executeJavaScript('document.body.dataset.storage'), 'object');
}

async function checkStorage(host, page, webPage, subPage) {
  const storagePage = page.replace('index.html', 'storage.html');
  const attach = async () => {
    const id = await host.executeJavaScript(`new Promise(resolve => {
      const tag = document.createElement('webview');
      tag.setAttribute('partition', '${HTML_PREVIEW_PARTITION}');
      tag.addEventListener('dom-ready', () => resolve(tag.getWebContentsId()), {once:true});
      tag.src = 'about:blank';
      document.body.append(tag);
    })`);
    return webContents.fromId(id);
  };
  const open = (guest, source) => host.executeJavaScript(
    `window.electronAPI.loadWorkspaceHtmlPreview(${guest.id}, ${JSON.stringify(source)})`);
  const read = `([localStorage.getItem('test'), sessionStorage.getItem('test')])`;
  const put = `localStorage.setItem('test','local');sessionStorage.setItem('test','tab');true`;
  await host.executeJavaScript(`localStorage.setItem('test','host');true`);
  const a = await attach();
  const b = await attach();
  assert.notEqual(a.session, host.session);
  assert.notEqual(a.session, session.fromPartition('persist:browser_shared'));
  assert.equal(a.session.isPersistent(), false);
  assert.equal(await open(a, 'https://example.invalid'), false);
  assert.equal(await open(a, `guada-preview://app${page}`), true);
  assert(!a.getURL().includes('html-preview/'));
  const origin = await a.executeJavaScript('self.origin');
  assert.match(origin, /^guada-preview:\/\/dir-[a-f0-9]+$/);
  const resources = await a.executeJavaScript(`(async () => [
    getComputedStyle(document.body).getPropertyValue('--town').trim(), document.body.dataset.classic,
    await window.result, document.images[0].naturalWidth, typeof window.electronAPI, typeof require,
    Storage.prototype.getItem.call(localStorage, 'test'), Storage.prototype.getItem.call(sessionStorage, 'test'),
  ])()`);
  assert.deepEqual(resources, ['loaded','executed','town-42',12,'undefined','undefined',null,null]);
  await a.executeJavaScript(put);
  assert.equal(await open(a, page.replace('_v=1','_v=2')), true); // Vite 相对 URL、保留原 guest
  assert.deepEqual(await a.executeJavaScript(read), ['local','tab']);
  assert.equal(await open(b, storagePage), true);
  assert.equal(await b.executeJavaScript('document.title'), 'object:object');
  assert.deepEqual(await b.executeJavaScript(read), ['local',null]);
  assert.equal(b.navigationHistory.canGoBack(), false);
  await followLocalLink(b);
  assert.equal(b.navigationHistory.canGoBack(), true);
  assert.deepEqual(await b.executeJavaScript(read), ['local',null]);
  // 带片段的 URL 不能只发生同文档锚点跳转；模拟编辑后重新签发并刷新当前子页面。
  await b.executeJavaScript(`document.title = 'edited in memory'; true`);
  const refreshed = new Promise(resolve => b.once('did-finish-load', resolve));
  assert.equal(await host.executeJavaScript(
    `window.electronAPI.loadWorkspaceHtmlPreview(${b.id}, ${JSON.stringify(storagePage)}, '/other/page.htm?id=7#detail')`), true);
  await refreshed;
  assert.equal(await b.executeJavaScript('document.title'), 'other');
  assert.equal(await b.executeJavaScript('location.search + location.hash'), '?id=7#detail');
  const back = new Promise(resolve => b.once('did-finish-load', resolve));
  b.navigationHistory.goBack();
  await back;
  assert.equal(await b.executeJavaScript('document.title'), 'object:object');
  assert.equal(b.navigationHistory.canGoForward(), true);
  assert.equal(await host.executeJavaScript(
    `window.electronAPI.loadWorkspaceHtmlPreview(${b.id}, ${JSON.stringify(storagePage)}, 'file:///not-allowed')`), false);
  const other = await attach();
  assert.equal(await open(a, webPage), false); // Web 票据不能用于原生存储分区
  assert.equal(await open(a, subPage), false); // 已有 guest 不得切换授权目录
  assert.equal(await open(other, subPage), true);
  assert.notEqual(await other.executeJavaScript('self.origin'), origin);
  assert.deepEqual(await other.executeJavaScript(read), [null,null]);
  assert.equal(await host.executeJavaScript(`localStorage.getItem('test')`), 'host');
  console.log('[preview] desktop guest: native Storage, permissions, per-directory origin, reload, assets OK');

  // 原有默认分区的 iframe 仍隔离；显式开启 Web 兼容模式后，首个业务脚本即可读写。
  await host.executeJavaScript(`new Promise(resolve => {
    const iframe=document.querySelector('iframe');
    iframe.onload=()=>resolve(true);
    iframe.src = ${JSON.stringify('guada-preview://app' + webPage)};
  })`);
  const [frame] = host.mainFrame.frames;
  assert.equal(await frame.executeJavaScript('self.origin'), 'null');
  assert.equal(await frame.executeJavaScript('document.title'), 'object:object');
  assert.deepEqual(await frame.executeJavaScript(read), [null,null]);
  await frame.executeJavaScript(put);
  assert.deepEqual(await frame.executeJavaScript(read), ['local','tab']);
  assert.equal(await frame.executeJavaScript(`(() => {try { return parent.localStorage.test } catch(e) {return e.name} })()`), 'SecurityError');
  console.log('[preview] sandboxed document: temporary Storage, parent isolation OK');
}

async function checkWebTab(address) {
  // Web 分支使用浏览器顶层文档，不能靠应用 iframe 的属性保证隔离。
  const tab = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  try {
    await tab.loadURL(address);
    const wc = tab.webContents;
    assert.deepEqual(await wc.executeJavaScript(`localStorage.test='temporary';[self===top, self.origin, typeof window.electronAPI]`), [true,'null','undefined']);
    await followLocalLink(wc);
    assert.deepEqual(await wc.executeJavaScript(`[self.origin, localStorage.getItem('test')]`), ['null',null]);
    console.log('[preview] Web top-level: sandbox + temporary Storage on both pages OK');
  } finally {
    tab.destroy();
  }
}

async function main() {
  await app.whenReady();
  const root = fs.mkdtempSync(path.join(tmp, "preview-site-"));
  let server, win;
  try {
    writeSite(root);
    const tickets = new PreviewTicketService();
    const controller = new SessionsController(
      { getSessionById: async () => ({ id: "sample" }) },
      { resolveSessionWorkspaceDir: async () => root, resolveFilePath: (file) => path.join(root, file) },
      null, tickets, null, null,
    );
    const base = '/api/v1/sessions/sample/workspace/html-preview/';
    const address = async (mode, file) => {
      const entry = `demo/城邦 #1/${file}`;
      const { ticket } = await controller.createPreviewTicket('sample', mode && { mode, path: entry });
      return `${base}${ticket}/${entry.split('/').map(encodeURIComponent).join('/')}?_v=1`;
    };
    const page = await address(undefined, 'index.html');
    const desktopPage = await address('desktop', 'index.html');
    const subPage = await address('desktop', 'other/page.htm');
    const webPage = await address('web', 'storage.html');
    const host = (origin) => `<!doctype html><iframe sandbox="allow-scripts" src="${origin}${page}"></iframe>`;
    const site = backend("express")();
    site.get("/", (_req, res) => res.send(host("")));
    site.get(`${base}:ticket/*filePath`, (req, res) => controller.htmlPreview('sample', req.params.ticket, req, res));
    await new Promise((resolve, reject) => {
      server = site.listen(0, "127.0.0.1", (err) => err ? reject(err) : resolve());
    });
    const { port } = server.address();
    protocol.handle("guada-app", () => new Response(host("guada-preview://app"), {
      headers: { "Content-Type": "text/html" },
    }));
    protocol.handle(WORKSPACE_PREVIEW_SCHEME.scheme, (req) => serveWorkspacePreview(req, port));
    assert.equal((await serveWorkspacePreview(new Request("guada-preview://app/"), port)).status, 404);
    assert.equal((await serveWorkspacePreview(new Request(`guada-preview://app${page}`, { method: "POST" }), port)).status, 405);

    installHtmlPreviewSession(() => port, () => win?.webContents);
    win = new BrowserWindow({ show: false, webPreferences: {
      sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: true,
      preload: path.resolve(__dirname, '../electron/dist/preload.js'),
    } });
    protectHtmlPreviewWebviews(win.webContents);
    for (const origin of ["guada-app://app", `http://127.0.0.1:${port}`]) {
      await win.loadURL(`${origin}/`);
      const [frame] = win.webContents.mainFrame.frames;
      const result = await frame.executeJavaScript(`(async () => ({
        origin: self.origin,
        css: getComputedStyle(document.body).getPropertyValue('--town').trim(),
        classic: document.body.dataset.classic,
        moduleAndJson: await window.result,
        image: document.images[0]?.naturalWidth,
      }))()`);
      assert.deepEqual(result, { origin: "null", css: "loaded", classic: "executed", moduleAndJson: "town-42", image: 12 });
      console.log(`[preview] ${origin} OK`, result);
      if (origin === 'guada-app://app') await checkStorage(win.webContents, desktopPage, webPage, subPage);
      else await checkWebTab(origin + webPage);
    }
  } finally {
    win?.destroy();
    server?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().then(() => app.exit(0), (error) => {
  console.error(error);
  app.exit(1);
});
