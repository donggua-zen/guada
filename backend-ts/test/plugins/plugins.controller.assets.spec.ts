import * as fs from 'fs';
import * as path from 'path';
import * as http from 'http';
import express from 'express';
import { PluginsController } from '../../src/modules/plugins/plugins.controller';

const tempRoot = path.resolve(__dirname, '../../../tmp');
let directory: string;
let server: http.Server;
let origin: string;

// 不用 fetch 发送条件请求：Node fetch 会自动追加请求 Cache-Control:no-cache，
// Express 按该请求指令强制返回 200。原生 HTTP 才能准确验证浏览器的 ETag 协商。
function conditionalGet(url: string, etag: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const request = http.get(url, { headers: { 'If-None-Match': etag } }, response => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode!, headers: response.headers, body: Buffer.concat(chunks) }));
      response.on('error', reject);
    });
    request.on('error', reject);
  });
}

beforeEach(async () => {
  fs.mkdirSync(tempRoot, { recursive: true });
  directory = fs.mkdtempSync(path.join(tempRoot, 'plugin-assets-'));
  fs.mkdirSync(path.join(directory, 'images'));
  fs.writeFileSync(path.join(directory, 'images/avatar.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const controller = new PluginsController(
    {} as any,
    { getPluginPath: () => directory } as any,
    {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
  );
  const app = express();
  // 与 main.ts 保持同样的 API 默认策略，验证静态资源只在自身端点覆盖。
  app.use('/api/v1', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.get('/api/v1/plugins/demo/assets/*path', (req, res, next) => {
    void controller.getPluginAsset('demo', req, res).catch(next);
  });
  app.get('/api/v1/json', (_req, res) => { res.json({ ok: true }); });
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No test server address');
  origin = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
});

describe('PluginsController assets 缓存', () => {
  it('公开图片覆盖 no-store，携带协商验证头并在条件请求时返回 304', async () => {
    const url = `${origin}/api/v1/plugins/demo/assets/images/avatar.png`;
    const first = await fetch(url);
    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toContain('image/png');
    expect(first.headers.get('cache-control')).toBe('public, no-cache');
    expect(first.headers.get('last-modified')).toBeTruthy();
    const etag = first.headers.get('etag');
    expect(etag).toBeTruthy();
    await first.arrayBuffer();

    const cached = await conditionalGet(url, etag!);
    expect(cached.status).toBe(304);
    expect(cached.headers['cache-control']).toBe('public, no-cache');
    expect(cached.body.length).toBe(0);
  });

  it('JSON API 和不存在的图片仍保持 no-store，不缓存错误响应', async () => {
    const json = await fetch(`${origin}/api/v1/json`);
    expect(json.status).toBe(200);
    expect(json.headers.get('cache-control')).toBe('no-store');
    await json.text();

    const missing = await fetch(`${origin}/api/v1/plugins/demo/assets/images/missing.png`);
    expect(missing.status).toBe(404);
    expect(missing.headers.get('cache-control')).toBe('no-store');
    await missing.text();
  });

  it('资源发生变化后相同 URL 不会因永久缓存而返回旧内容', async () => {
    const url = `${origin}/api/v1/plugins/demo/assets/images/avatar.png`;
    const first = await fetch(url);
    const etag = first.headers.get('etag')!;
    await first.arrayBuffer();
    const updated = Buffer.from('updated-image-with-different-size');
    fs.writeFileSync(path.join(directory, 'images/avatar.png'), updated);
    const response = await conditionalGet(url, etag);
    expect(response.status).toBe(200);
    expect(response.headers.etag).not.toBe(etag);
    expect(response.headers['cache-control']).toBe('public, no-cache');
    expect(response.body).toEqual(updated);
  });
});
