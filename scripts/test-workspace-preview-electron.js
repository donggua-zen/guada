// pnpm run test:workspace-preview:electron
// 真实 Chromium + 预览协议 + SessionsController。仅用本地临时文件，不启动业务服务或读取用户会话。
const { app, BrowserWindow, protocol } = require("electron");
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
  };
  for (const [file, contents] of Object.entries(files)) {
    const target = path.join(root, "demo", "城邦 #1", file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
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
    const { ticket } = await controller.createPreviewTicket("sample");
    const prefix = `/api/v1/sessions/sample/workspace/html-preview/${ticket}/`;
    const page = `${prefix}demo/${encodeURIComponent("城邦 #1")}/index.html?_v=1`;
    const host = (origin) => `<!doctype html><iframe sandbox="allow-scripts" src="${origin}${page}"></iframe>`;
    const site = backend("express")();
    site.get("/", (_req, res) => res.send(host("")));
    site.get(`${prefix}*filePath`, (req, res) => controller.htmlPreview("sample", ticket, req, res));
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

    win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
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
