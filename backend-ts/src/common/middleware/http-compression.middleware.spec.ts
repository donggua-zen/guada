/**
 * HTTP 响应压缩中间件：协商、阈值、白名单与逃生口。
 *
 * 用真实 http server + 原始 http.request（不用 undici/fetch，避免它自动解压后
 * 看不到 Content-Encoding），逐条守住"能压的压、不能压的一个字节都不动"。
 */
import express from "express";
import * as http from "http";
import type { AddressInfo } from "net";
import * as zlib from "zlib";
import {
  createHttpCompression,
  type HttpCompressionOptions,
} from "./http-compression.middleware";

const BIG = {
  items: Array.from({ length: 200 }, (_, i) => ({ id: i, text: "x".repeat(40) })),
};

interface Harness {
  port: number;
  close: () => Promise<void>;
}

async function startApp(options?: HttpCompressionOptions): Promise<Harness> {
  const app = express();
  app.use(createHttpCompression(options));

  app.get("/json", (_req, res) => {
    res.json(BIG);
  });
  app.get("/small", (_req, res) => {
    res.json({ ok: true });
  });
  app.get("/sse", (_req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    // 模拟 git 提交信息等 SSE 路由：先 flushHeaders 再写事件
    res.flushHeaders();
    res.write("data: hi\n\n");
    res.end();
  });
  app.get("/pre-encoded", (_req, res) => {
    res.setHeader("Content-Type", "text/plain");
    res.setHeader("Content-Encoding", "identity");
    res.send("x".repeat(4096));
  });
  app.get("/attachment", (_req, res) => {
    res.setHeader("Content-Type", "text/plain");
    res.setHeader("Content-Disposition", "attachment; filename=a.txt");
    res.send("x".repeat(4096));
  });
  app.get("/no-compress", (_req, res) => {
    res.setHeader("Content-Type", "text/plain");
    res.setHeader("X-No-Compression", "1");
    res.send("x".repeat(4096));
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function request(
  port: number,
  path: string,
  opts: { method?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: opts.method ?? "GET",
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("http-compression 中间件", () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await startApp();
  });

  afterAll(async () => {
    await harness.close();
  });

  it("大 JSON + gzip：压缩、去掉 Content-Length、补 Vary", async () => {
    const res = await request(harness.port, "/json", {
      headers: { "accept-encoding": "gzip" },
    });

    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("gzip");
    expect(res.headers["content-length"]).toBeUndefined();
    expect(String(res.headers["vary"])).toContain("Accept-Encoding");

    const parsed = JSON.parse(zlib.gunzipSync(res.body).toString("utf8"));
    expect(parsed.items).toHaveLength(200);
    // 压缩后的字节必须明显小于原始 JSON
    expect(res.body.length).toBeLessThan(Buffer.byteLength(JSON.stringify(BIG)) / 3);
  });

  it("小响应（低于阈值）原样发送", async () => {
    const res = await request(harness.port, "/small", {
      headers: { "accept-encoding": "gzip, br" },
    });

    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(JSON.parse(res.body.toString("utf8"))).toEqual({ ok: true });
    // 未压缩时 Content-Length 必须保留（否则传输语义变了）
    expect(res.headers["content-length"]).toBe(String(res.body.length));
  });

  it("text/event-stream 原样透传（flushHeaders 分支）", async () => {
    const res = await request(harness.port, "/sse", {
      headers: { "accept-encoding": "gzip, br" },
    });

    expect(res.headers["content-type"]).toContain("text/event-stream");
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.body.toString("utf8")).toBe("data: hi\n\n");
  });

  it("已有 Content-Encoding 不二次压缩", async () => {
    const res = await request(harness.port, "/pre-encoded", {
      headers: { "accept-encoding": "gzip" },
    });

    expect(res.headers["content-encoding"]).toBe("identity");
    expect(res.body.toString("utf8")).toBe("x".repeat(4096));
  });

  it("附件下载（Content-Disposition: attachment）不压缩", async () => {
    const res = await request(harness.port, "/attachment", {
      headers: { "accept-encoding": "gzip" },
    });

    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.headers["content-disposition"]).toContain("attachment");
  });

  it("路由可用 X-No-Compression 单独跳过", async () => {
    const res = await request(harness.port, "/no-compress", {
      headers: { "accept-encoding": "gzip" },
    });

    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.body.toString("utf8")).toBe("x".repeat(4096));
  });

  it("HEAD 与 Range 请求不压缩", async () => {
    const head = await request(harness.port, "/json", {
      method: "HEAD",
      headers: { "accept-encoding": "gzip" },
    });
    expect(head.headers["content-encoding"]).toBeUndefined();

    const ranged = await request(harness.port, "/json", {
      headers: { "accept-encoding": "gzip", range: "bytes=0-99" },
    });
    expect(ranged.headers["content-encoding"]).toBeUndefined();
  });

  it("br 优先于 gzip，且可被 brotli 解出", async () => {
    const res = await request(harness.port, "/json", {
      headers: { "accept-encoding": "gzip, br" },
    });

    expect(res.headers["content-encoding"]).toBe("br");
    const parsed = JSON.parse(zlib.brotliDecompressSync(res.body).toString("utf8"));
    expect(parsed.items).toHaveLength(200);
  });

  it("不接受任何编码（gzip;q=0）时不压缩", async () => {
    const res = await request(harness.port, "/json", {
      headers: { "accept-encoding": "gzip;q=0, br;q=0" },
    });

    expect(res.headers["content-encoding"]).toBeUndefined();
  });
});

describe("http-compression 大文件流式（反压回归）", () => {
  // 回归：压缩态下 res.write 的返回值来自 zip，而 pipe 等的是 res 的 'drain'。
  // 若不在 zip 排空时代发 drain，大静态文件会在第一次反压后永久挂起
  // （症状：HTML 能打开、主 JS 包一直不完成 → 页面白屏）。
  it("512KB 静态文件能完整传完并正确解压", async () => {
    const fs = await import("fs");
    const os = await import("os");
    const pathMod = await import("path");
    const dir = fs.mkdtempSync(pathMod.join(os.tmpdir(), "gd-compress-"));
    const payload = "0123456789abcdef".repeat(32 * 1024); // 512KB
    fs.writeFileSync(pathMod.join(dir, "big.txt"), payload);

    const app = express();
    app.use(createHttpCompression());
    app.use(express.static(dir, { index: false }));
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      const res = await request(port, "/big.txt", {
        headers: { "accept-encoding": "gzip" },
      });
      expect(res.status).toBe(200);
      expect(res.headers["content-encoding"]).toBe("gzip");
      const plain = zlib.gunzipSync(res.body).toString("utf8");
      expect(plain.length).toBe(payload.length);
      expect(plain).toBe(payload);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

describe("http-compression 关闭开关", () => {
  it("enabled=false 时完全旁路", async () => {
    const harness = await startApp({ enabled: false });
    try {
      const res = await request(harness.port, "/json", {
        headers: { "accept-encoding": "gzip, br" },
      });
      expect(res.headers["content-encoding"]).toBeUndefined();
      expect(JSON.parse(res.body.toString("utf8")).items).toHaveLength(200);
    } finally {
      await harness.close();
    }
  });

  it("HTTP_COMPRESSION=off 时完全旁路", async () => {
    const previous = process.env.HTTP_COMPRESSION;
    process.env.HTTP_COMPRESSION = "off";
    const harness = await startApp();
    try {
      const res = await request(harness.port, "/json", {
        headers: { "accept-encoding": "gzip" },
      });
      expect(res.headers["content-encoding"]).toBeUndefined();
    } finally {
      await harness.close();
      if (previous === undefined) delete process.env.HTTP_COMPRESSION;
      else process.env.HTTP_COMPRESSION = previous;
    }
  });
});
