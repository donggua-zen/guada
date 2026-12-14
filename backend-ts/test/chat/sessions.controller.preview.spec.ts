import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { HttpException } from '@nestjs/common';
import express from 'express';
import { PreviewTicketService } from '../../src/modules/chat/preview-ticket.service';
import { SessionsController } from '../../src/modules/chat/sessions.controller';

describe('SessionsController - HTML 预览', () => {
  const tickets = new PreviewTicketService();
  const html = '<!doctype html><head><link rel="stylesheet" href="./town.css"></head><body>城邦</body>';
  const ownBase = '<head><base href="../shared/"></head>';
  let root: string;
  let server: Server;
  let base: string;

  beforeAll(async () => {
    const tmp = path.resolve(__dirname, '../../tmp');
    fs.mkdirSync(tmp, { recursive: true });
    root = fs.mkdtempSync(path.join(tmp, 'html-preview-'));
    const site = path.join(root, '城邦 1', 'game');
    fs.mkdirSync(site, { recursive: true });
    for (const [name, text] of Object.entries({
      'index.html': html, 'own.htm': ownBase, 'town.css': 'body{color:red}',
      'town.js': 'void 0', 'map.mjs': 'export default 42', 'data.json': '{}', 'notes.txt': 'text',
    })) fs.writeFileSync(path.join(site, name), text);

    const controller = new SessionsController(
      { getSessionById: async () => ({ id: 's1' }) } as any,
      { resolveSessionWorkspaceDir: async () => root, resolveFilePath: (file: string) => path.join(root, file) } as any,
      {} as any, tickets, {} as any, {} as any,
    );
    const app = express();
    app.get('/workspace/html-preview/:ticket/*filePath', async (req, res) => {
      try {
        await controller.htmlPreview('s1', req.params.ticket, req, res);
      } catch (err) {
        if (!(err instanceof HttpException)) throw err;
        res.sendStatus(err.getStatus());
      }
    });
    await new Promise<void>((resolve, reject) => {
      server = app.listen(0, '127.0.0.1', (err) => err ? reject(err) : resolve());
    });
    const { port } = server.address() as AddressInfo;
    base = `http://127.0.0.1:${port}/workspace/html-preview/${tickets.mint('s1').ticket}/城邦%201/game/`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([['index.html', html], ['own.htm', ownBase]])('原样返回 %s，不注入或替换 base，保留沙箱', async (file, text) => {
    const response = await fetch(`${base}${file}?_v=1`, { headers: { Origin: 'null' } });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(text);
    expect(response.headers.get('content-type')).toMatch(/^text\/html; charset=utf-8/i);
    expect(response.headers.get('content-security-policy')).toBe('sandbox allow-scripts');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
  });

  it.each([
    ['town.css', 'text/css'], ['town.js', 'application/javascript'],
    ['map.mjs', 'application/javascript'], ['data.json', 'application/json'],
  ])('票据有效时 %s 对沙箱开放无凭据读取', async (file, mime) => {
    const response = await fetch(`${base}${file}`, { headers: { Origin: 'null' } });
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
    const response = await fetch(`${base}${file}`, { headers: { Origin: origin } });
    expect(response.status).toBe(status);
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    await response.text();
  });

  it('无有效预览票据时不会返回资源或 CORS 许可', async () => {
    const url = new URL('/workspace/html-preview/invalid/town.js', base);
    const response = await fetch(url, { headers: { Origin: 'null' } });
    expect(response.status).toBe(401);
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    await response.text();
  });
});
