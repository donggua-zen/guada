import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { HttpException } from '@nestjs/common';
import express from 'express';
import { IS_PUBLIC_KEY } from '../../src/modules/auth/public.decorator';
import { PreviewTicketService } from '../../src/modules/chat/preview-ticket.service';
import { SessionsController } from '../../src/modules/chat/sessions.controller';

describe('SessionsController - HTML 预览', () => {
  const tickets = new PreviewTicketService();
  const directory = '城邦 #1/game';
  const entry = `${directory}/index.html`;
  const html = '<!doctype html><head><link rel="stylesheet" href="./town.css"></head>'
    + '<body>城邦<a href="./pages/新%20%231.HTM" target="_blank" rel="noopener">下一页</a></body>';
  const ownBase = '<head><base href="../shared/"></head>';
  const nextPage = '<head><meta http-equiv="Content-Security-Policy" content="script-src \'nonce-author\'">'
    + '<base href="../"><script nonce="author">start()</script></head>';
  const encode = (name: string) => name.split('/').map(encodeURIComponent).join('/');
  let root: string;
  let controller: SessionsController;
  let server: Server;
  let endpoint: string;
  let base: string;
  let desktopBase: string;
  let webBase: string;

  beforeAll(async () => {
    const tmp = path.resolve(__dirname, '../../tmp');
    fs.mkdirSync(tmp, { recursive: true });
    root = fs.mkdtempSync(path.join(tmp, 'html-preview-'));
    const site = path.join(root, directory);
    for (const [name, text] of Object.entries({
      'index.html': html, 'own.htm': ownBase, 'pages/新 #1.HTM': nextPage, 'town.css': 'body{color:red}',
      'town.js': 'void 0', 'map.mjs': 'export default 42', 'data.json': '{}', 'notes.txt': 'text',
      'readme.md': '# Markdown', 'video.mp4': '0123456789', 'oversize.html': '',
      'logo.svg': '<svg/>', 'data.xml': '<example/>', '.secret': 'private', '.dir/a.js': 'private',
      '../game2/secret.html': 'private', '../game2/secret.js': 'private', '../../主页 #1.HTML': html,
    })) {
      const target = path.join(site, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text);
    }
    fs.mkdirSync(path.join(site, 'folder.html'));
    fs.truncateSync(path.join(site, 'oversize.html'), 10 * 1024 * 1024 + 1);
    fs.symlinkSync(path.join(site, '../game2'), path.join(site, 'linked'), 'junction');
    fs.linkSync(path.join(site, '../game2/secret.html'), path.join(site, 'alias.html'));

    controller = new SessionsController(
      { getSessionById: async (id: string) => id === 's1' ? { id } : null } as any,
      { resolveSessionWorkspaceDir: async () => root } as any,
      {} as any, tickets, {} as any, {} as any,
    );
    const app = express();
    app.post('/workspace/preview-ticket', express.json(), async (req, res) => {
      res.json(await controller.createPreviewTicket('s1', req.body, req.headers['content-length']));
    });
    app.get('/workspace/html-preview/:ticket/*filePath', async (req, res) => {
      await controller.htmlPreview('s1', req.params.ticket, req, res);
    });
    app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
      if (err instanceof HttpException) res.sendStatus(err.getStatus());
      else next(err);
    });
    await new Promise<void>((resolve, reject) => {
      server = app.listen(0, '127.0.0.1', (err) => err ? reject(err) : resolve());
    });
    const { port } = server.address() as AddressInfo;
    endpoint = `http://127.0.0.1:${port}/workspace`;
    const address = ({ ticket }: { ticket: string }) => `${endpoint}/html-preview/${ticket}/${encode(directory)}/`;
    base = address(await controller.createPreviewTicket('s1'));
    desktopBase = address(await controller.createPreviewTicket('s1', { mode: 'desktop', path: entry }));
    webBase = address(await controller.createPreviewTicket('s1', { mode: 'web', path: entry }));
  });

  afterAll(async () => {
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('仅带票据的读取端点公开，签发仍需通过全局守卫', () => {
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, controller.htmlPreview)).toBe(true);
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, controller.createPreviewTicket)).not.toBe(true);
  });

  it('兼容空 POST，包括声明 JSON 类型但没有正文的 Markdown 请求；显式空对象不是旧用法', async () => {
    const url = `${endpoint}/preview-ticket`;
    const headers = { 'Content-Type': 'application/json' };
    for (const response of [await fetch(url, { method: 'POST' }), await fetch(url, { method: 'POST', headers })]) {
      expect(response.status).toBe(200);
      const data = await response.json() as { ticket: string; expiresAt: number };
      expect(data).toEqual({ ticket: expect.stringMatching(/^v1\.[\w-]+\.[\w-]+$/), expiresAt: expect.any(Number) });
      expect(tickets.verifyAndRead(data.ticket, 's1')).toEqual({ v: 1, sid: 's1', exp: data.expiresAt });
    }
    const invalid = await fetch(url, { method: 'POST', headers, body: '{}' });
    expect(invalid.status).toBe(400);
    await invalid.text();
  });

  it('只从实际入口推导模式和目录，允许工作区根目录、中文、空格、# 和大写后缀', async () => {
    const response = await fetch(`${endpoint}/preview-ticket`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'web', path: '主页 #1.HTML' }),
    });
    expect(response.status).toBe(200);
    const { ticket, expiresAt } = await response.json() as { ticket: string; expiresAt: number };
    expect(tickets.verifyAndRead(ticket, 's1')).toEqual({
      v: 1, sid: 's1', exp: expiresAt,
      scope: { mode: 'web', root: '.', workspaceId: expect.stringMatching(/^[\w-]+$/) },
    });
    const asset = await fetch(`${endpoint}/html-preview/${ticket}/${encode(directory)}/town.js`);
    expect(await asset.text()).toBe('void 0');
    await expect(controller.createPreviewTicket('missing', { mode: 'web', path: entry })).rejects.toMatchObject({ status: 404 });
  });

  it('拒绝缺参、错误模式、非对象以及试图直接指定根目录的请求', async () => {
    for (const body of [null, 'web', [], {}, { mode: 'web' }, { path: entry }, { mode: 'other', path: entry },
      { mode: 'web', path: [entry] }, { mode: 'desktop', path: entry, root: '.' }]) {
      await expect(controller.createPreviewTicket('s1', body as any)).rejects.toMatchObject({ status: 400 });
    }
  });

  it.each([
    '', 'site.css', 'app.vue', '/root.html', 'C:/site/index.html', 'a\\index.html', './index.html',
    'a/../index.html', 'a//index.html', '.a/index.html', 'a/.index.html', 'a/./index.html',
    'a/\0index.html', 'a/stream:x.htm', 'index.html?mode=x', 'index.html#anchor', 'a?b/index.html',
  ])('不为非规范或非 HTML 入口签发：%s', async (file) => {
    await expect(controller.createPreviewTicket('s1', { mode: 'web', path: file })).rejects.toMatchObject({ status: 400 });
  });

  it.each([
    ['missing.html', 404], ['oversize.html', 413], ['folder.html', 400], ['linked/secret.html', 403], ['alias.html', 403],
  ] as const)('签发前检查入口确实是允许读取的文件：%s', async (file, status) => {
    await expect(controller.createPreviewTicket('s1', { mode: 'desktop', path: `${directory}/${file}` }))
      .rejects.toMatchObject({ status });
  });

  it.each([['index.html', html], ['own.htm', ownBase]])('普通和桌面票据原样返回 %s，查询与请求头均不能升权', async (file, text) => {
    for (const start of [base, desktopBase]) {
      const response = await fetch(`${start}${file}?_v=1&_gd_storage=memory&mode=web`, {
        headers: { Origin: 'null', 'x-guada-preview-root': '.', 'x-guada-preview-mode': 'web' },
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(text);
      expect(response.headers.get('content-type')).toMatch(/^text\/html; charset=utf-8/i);
      expect(response.headers.get('content-security-policy')).toBe('sandbox allow-scripts');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('access-control-allow-origin')).toBeNull();
    }
  });

  it.each([
    ['index.html', html, ''], ['own.htm', ownBase, '?_gd_storage=off'], ['pages/新 #1.HTM', nextPage, '?page=2#anchor'],
  ])('Web 票据为每份 HTML 安装内存 Storage，保留作者内容和不透明源：%s', async (file, text, suffix) => {
    const response = await fetch(webBase + encode(file) + suffix, { headers: { Origin: 'null' } });
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).toContain('<script data-gd-storage="memory">');
    expect(body.replace(/<script data-gd-storage="memory">[\s\S]*?<\/script>/, '')).toBe(text);
    if (text === nextPage) {
      expect(body.indexOf('data-gd-storage')).toBeGreaterThan(body.indexOf('<base'));
      expect(body.indexOf('data-gd-storage')).toBeLessThan(body.indexOf('<script nonce="author">'));
    }
    expect(fs.readFileSync(path.join(root, directory, file), 'utf8')).toBe(text);
    expect(response.headers.get('content-length')).toBe(String(Buffer.byteLength(body)));
    expect(response.headers.get('content-type')).toMatch(/^text\/html; charset=utf-8/i);
    expect(response.headers.get('content-security-policy')).toBe('sandbox allow-scripts allow-popups');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
  });

  it.each([
    ['map.mjs', 'export default 42'], ['readme.md', '# Markdown'], ['logo.svg', '<svg/>'], ['data.xml', '<example/>'],
  ])('Web 票据不重写非 HTML 响应：%s', async (file, text) => {
    const response = await fetch(`${webBase}${file}?_gd_storage=memory`);
    expect(await response.text()).toBe(text);
    if (file.endsWith('.svg') || file.endsWith('.xml')) {
      expect(response.headers.get('content-security-policy')).toBe('sandbox allow-scripts');
    }
  });

  it('媒体仍按 Range 返回原文件片段', async () => {
    const response = await fetch(`${webBase}video.mp4`, { headers: { Range: 'bytes=1-3' } });
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 1-3/10');
    expect(await response.text()).toBe('123');
  });

  it.each([
    ['../game2/secret.js', 403], ['../game2/not-found.css', 403], ['../../主页%20%231.HTML', 403],
    ['..%2F..%2F..%2Foutside.html', 403], ['..%5Csecret.js', 403], ['pages//next.htm', 403],
    ['.secret', 403], ['%2edir/a.js', 403], ['index.html%3Aother', 403], ['%00.html', 403],
    ['linked/secret.js', 403], ['alias.html', 403], ['missing.html', 404], ['oversize.html', 413],
  ] as const)('没有桌面请求头也对两种票据的页面和子资源强制目录和大小限制：%s', async (file, status) => {
    for (const start of [webBase, desktopBase]) {
      const response = await fetch(start + file, { headers: { Origin: 'null' } });
      expect(response.status).toBe(status);
      expect(response.headers.get('access-control-allow-origin')).toBeNull();
      expect(await response.text()).not.toContain('data-gd-storage');
    }
  });

  it('签发后若入口目录被替换为链接，后续读取仍须拒绝', async () => {
    const dir = path.join(root, 'replaced');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'index.html'), html);
    const { ticket } = await controller.createPreviewTicket('s1', { mode: 'web', path: 'replaced/index.html' });
    fs.renameSync(dir, `${dir}-original`);
    fs.symlinkSync(path.join(root, directory, '../game2'), dir, 'junction');
    const response = await fetch(`${endpoint}/html-preview/${ticket}/replaced/secret.js`);
    expect(response.status).toBe(403);
    await response.text();
  });

  it('桌面根请求头只能额外收窄，不能覆盖已签目录；普通票据同样不放行链接或隐藏文件', async () => {
    for (const start of [base, desktopBase, webBase]) {
      for (const name of ['town.js', 'linked/secret.js', '.dir/a.js']) {
        const headers = name === 'town.js' ? { 'x-guada-preview-root': encodeURIComponent(`${directory}/pages`) } : {};
        const response = await fetch(start + name, { headers });
        expect(response.status).toBe(403);
        await response.text();
      }
    }
    for (const start of [desktopBase, webBase]) {
      const response = await fetch(`${start}../game2/secret.js`, { headers: { 'x-guada-preview-root': '.' } });
      expect(response.status).toBe(403);
      await response.text();
    }
    const markdownAsset = await fetch(`${base}../game2/secret.js`);
    expect(markdownAsset.status).toBe(200);
    await markdownAsset.text();
  });

  it.each([
    ['town.css', 'text/css'], ['town.js', 'application/javascript'],
    ['map.mjs', 'application/javascript'], ['data.json', 'application/json'],
  ])('票据有效时 %s 对沙箱开放无凭据读取', async (file, mime) => {
    const response = await fetch(`${webBase}${file}`, { headers: { Origin: 'null' } });
    expect(response.status).toBe(200);
    expect(await response.text()).not.toBe('');
    expect(response.headers.get('content-type')).toContain(mime);
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('access-control-allow-origin')).toBe('null');
    expect(response.headers.get('access-control-allow-credentials')).toBeNull();
    expect(response.headers.get('vary')).toContain('Origin');
  });

  it.each([
    ['town.js', 'https://example.test', 200], ['notes.txt', 'null', 200], ['missing.css', 'null', 404],
  ] as const)('不额外放行 %s / %s', async (file, origin, status) => {
    const response = await fetch(`${webBase}${file}`, { headers: { Origin: origin } });
    expect(response.status).toBe(status);
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    await response.text();
  });

  it.each(['town.js', 'index.html?_gd_storage=memory'])('无有效预览票据时不会返回 %s 或 CORS 许可', async (file) => {
    for (const ticket of ['invalid', tickets.mint('other-session').ticket]) {
      const response = await fetch(`${endpoint}/html-preview/${ticket}/${encode(directory)}/${file}`, { headers: { Origin: 'null' } });
      expect(response.status).toBe(401);
      expect(response.headers.get('access-control-allow-origin')).toBeNull();
      await response.text();
    }
  });
});
