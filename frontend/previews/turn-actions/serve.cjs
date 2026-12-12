// 仅服务当前预览目录；旧图标直接由项目已安装的 Fluent 包渲染。
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { createSSRApp, h } = require('vue');
const { renderToString } = require('vue/server-renderer');
const root = __dirname;
const port = Number(process.argv[2] || 7796);
const mapping = { copy: ['Copy16Regular', 16], regenerate: ['ArrowClockwise16Regular', 16], branch: ['BranchFork16Regular', 16], more: ['MoreHorizontal16Regular', 16], usage: ['ChartMultiple20Regular', 14], clock: ['Clock12Regular', 12], speaker: ['Speaker224Regular', 16], edit: ['Edit16Regular', 16], delete: ['Delete16Regular', 14] };
const oldIcons = Promise.all(Object.entries(mapping).map(async ([key, [name, size]]) => {
  const component = require(`@vicons/fluent/lib/${name}.js`).default;
  return [key, await renderToString(createSSRApp({ render: () => h(component, { width: size, height: size, 'aria-hidden': 'true', 'data-icon': key }) }))];
})).then(Object.fromEntries);
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
http.createServer(async (req, res) => {
  try {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (pathname === '/old-icons.json') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify(await oldIcons));
    }
    const file = path.resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
    if (!file.startsWith(root + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
    const data = await fs.promises.readFile(file);
    res.writeHead(200, { 'content-type': mime[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(data);
  } catch (error) { res.writeHead(404); res.end('Not found'); }
}).listen(port, '127.0.0.1', () => console.log(`Turn actions preview: http://127.0.0.1:${port}/`));
