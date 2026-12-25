import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import { WebSocketServer, type WebSocket } from "ws";
import { RelayTunnelService } from "./relay-tunnel.service";
import { normalizeMobileAccessConfig } from "../mobile-access.types";
import { encryptSecret } from "../../remote-workspace/secret-crypto.util";
import {
  RelayFrameType,
  decodeRelayFrame,
  encodeRelayDataFrame,
  parseRelayControlMessage,
} from "./relay-protocol";

let identityHome = "";

beforeAll(() => {
  identityHome = fs.mkdtempSync(path.join(os.tmpdir(), "guada-relay-identity-test-"));
  process.env.SETTINGS_DIR = identityHome;
});

afterAll(() => {
  delete process.env.SETTINGS_DIR;
  fs.rmSync(identityHome, { recursive: true, force: true });
});

function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error(`timeout waiting for ${label}`));
      setTimeout(tick, 20);
    };
    tick();
  });
}

interface FakeRelay {
  port: number;
  authHeaders: Array<string | undefined>;
  receivedFrames: Array<{ type: RelayFrameType; streamId: number; payload: Buffer }>;
  responseText: () => string;
  endedStreams: Set<number>;
  close: () => Promise<void>;
}

async function startFakeRelay(options: { reject?: boolean } = {}): Promise<FakeRelay> {
  const authHeaders: Array<string | undefined> = [];
  const receivedFrames: FakeRelay["receivedFrames"] = [];
  const endedStreams = new Set<number>();
  const sockets = new Set<WebSocket>();
  const wss = new WebSocketServer({ port: 0, path: "/__relay/tunnel" });
  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
  const address = wss.address();
  const port = typeof address === "object" && address ? address.port : 0;

  wss.on("connection", (ws, req) => {
    sockets.add(ws);
    authHeaders.push(req.headers.authorization);
    ws.on("close", () => sockets.delete(ws));
    ws.on("message", (data, isBinary) => {
      if (!isBinary) {
        const msg = parseRelayControlMessage(data.toString("utf8"));
        if (msg?.type === "hello") {
          if (options.reject) {
            ws.send(
              JSON.stringify({
                type: "error",
                code: "unauthorized",
                message: "客户端令牌无效",
              }),
            );
            ws.close(4401, "unauthorized");
            return;
          }
          ws.send(
            JSON.stringify({
              type: "welcome",
              protocolVersion: 1,
              clientId: "mac-01",
              publicUrl: "https://relay.example.test/",
              heartbeatIntervalMs: 15000,
              maxStreams: 16,
              streamWindowBytes: 64 * 1024,
            }),
          );
          // 模拟 relay 转发一条浏览器 HTTP 请求（原始字节经由隧道流发送）
          setTimeout(() => {
            if (ws.readyState !== 1) return;
            const rawRequest =
              "GET /hello HTTP/1.1\r\n" +
              "Host: relay.example.test\r\n" +
              "Connection: close\r\n" +
              "\r\n";
            ws.send(encodeRelayDataFrame(1, Buffer.from(rawRequest)), { binary: true });
          }, 50);
        }
        return;
      }
      const frame = decodeRelayFrame(Buffer.isBuffer(data) ? data : Buffer.from(data as any));
      if (!frame) return;
      receivedFrames.push(frame);
      if (frame.type === RelayFrameType.End) {
        endedStreams.add(frame.streamId);
      }
    });
  });

  return {
    port,
    authHeaders,
    receivedFrames,
    responseText: () =>
      Buffer.concat(
        receivedFrames
          .filter((f) => f.type === RelayFrameType.Data && f.streamId === 1)
          .map((f) => f.payload),
      ).toString("utf8"),
    endedStreams,
    close: () =>
      new Promise<void>((resolve) => {
        for (const ws of sockets) ws.terminate();
        wss.close(() => resolve());
      }),
  };
}

function startLocalBackend(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.setHeader("X-Local", "yes");
    res.end("hello-from-local");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as { port: number };
      resolve({
        port: address.port,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

describe("RelayTunnelService", () => {
  it("握手鉴权、连接 relay 并透传原始 HTTP 流", async () => {
    const relay = await startFakeRelay();
    const backend = await startLocalBackend();
    const service = new RelayTunnelService({
      httpAdapter: {
        getHttpServer: () => ({ address: () => ({ port: backend.port }) }),
      },
    } as any);
    const token = "mac-01.secret-token";
    const config = normalizeMobileAccessConfig({
      lanEnabled: false,
      publicEnabled: true,
      publicMode: "relay",
      relay: {
        serverUrl: `http://127.0.0.1:${relay.port}`,
        tokenEnc: encryptSecret(token),
        publicUrl: "",
      },
    });
    try {
      await service.apply(config);
      await waitFor(() => service.getSnapshot().status === "connected", 3000, "connected");
      expect(service.getSnapshot().url).toBe("https://relay.example.test/");
      expect(relay.authHeaders[0]).toBe(`Bearer ${token}`);

      await waitFor(
        () => relay.endedStreams.has(1) && relay.responseText().includes("hello-from-local"),
        3000,
        "tunneled HTTP response",
      );
      const text = relay.responseText();
      expect(text).toMatch(/HTTP\/1\.1 200 OK/);
      expect(text.toLowerCase()).toContain("x-local: yes");
      expect(text).toContain("hello-from-local");
    } finally {
      await service.stop();
      await service.onModuleDestroy();
      await relay.close();
      await backend.close();
    }
  });

  it("服务端拒绝令牌时进入永久错误状态且不触发重连", async () => {
    const relay = await startFakeRelay({ reject: true });
    const backend = await startLocalBackend();
    const service = new RelayTunnelService({
      httpAdapter: {
        getHttpServer: () => ({ address: () => ({ port: backend.port }) }),
      },
    } as any);
    const config = normalizeMobileAccessConfig({
      publicEnabled: true,
      publicMode: "relay",
      relay: {
        serverUrl: `http://127.0.0.1:${relay.port}`,
        tokenEnc: encryptSecret("mac-01.bad-secret"),
        publicUrl: "",
      },
    });
    try {
      await service.apply(config);
      await waitFor(() => service.getSnapshot().status === "error", 3000, "rejected");
      expect(service.getSnapshot().lastError).toContain("客户端令牌无效");
      await new Promise((resolve) => setTimeout(resolve, 200));
      // 永久失败不应退避重连
      expect(relay.authHeaders.length).toBe(1);
      expect(service.getSnapshot().url).toBe(`http://127.0.0.1:${relay.port}/`);
    } finally {
      await service.stop();
      await service.onModuleDestroy();
      await relay.close();
      await backend.close();
    }
  });

  it("非 relay 模式 apply 时保持停止", async () => {
    const service = new RelayTunnelService({
      httpAdapter: {
        getHttpServer: () => ({ address: () => ({ port: 1 }) }),
      },
    } as any);
    const config = normalizeMobileAccessConfig({
      publicEnabled: true,
      publicMode: "ssh",
      ssh: { host: "1.2.3.4", username: "root", privateKeyPath: "/tmp/key" },
    });
    await service.apply(config);
    expect(service.getSnapshot().status).toBe("stopped");
    await service.onModuleDestroy();
  });
});
