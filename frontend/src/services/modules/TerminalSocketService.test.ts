import { describe, it, expect, beforeEach, afterEach } from "vitest";

/**
 * 终端 WS 地址解析测试。
 *
 * 凭据只走握手请求的 Cookie：URL 里不允许出现 token。
 * - 打包桌面：页面源是 `guada-app://app`，后端端口动态且只经主进程 HTTP 代理可达；
 *   WS 需要真实端口，从主进程同步 IPC 取（主进程负责注入 Cookie 并改写 Origin）。
 * - Web / 桌面开发：用页面源（Vite 代理 `ws: true`），Cookie 天然同源。
 */

/** 清掉模块级缓存：backendWsUrl 每次调用都重新解析，这里只需重建 window */
import { TerminalSocketService } from "./TerminalSocketService";

class MockWebSocket {
  static readonly OPEN = 1;
  static instances: MockWebSocket[] = [];
  url: string;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }
  send(): void {}
  close(): void {
    this.readyState = 3;
  }
}

interface WindowEnv {
  location: { protocol: string; host: string };
  electronAPI?: { getBackendStatusSync?: () => { ready: boolean; port: number | null } };
}

const globalRef = globalThis as unknown as {
  window?: WindowEnv;
  WebSocket?: unknown;
};

function setWindowEnv(opts: {
  protocol: string;
  host: string;
  port?: number | null;
}): void {
  globalRef.window = {
    location: { protocol: opts.protocol, host: opts.host },
    electronAPI:
      opts.port === undefined
        ? undefined
        : { getBackendStatusSync: () => ({ ready: true, port: opts.port ?? null }) },
  };
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe("TerminalSocketService WS 地址解析", () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    globalRef.WebSocket = MockWebSocket;
  });

  afterEach(() => {
    delete globalRef.window;
    delete globalRef.WebSocket;
  });

  it("打包桌面：用主进程同步 IPC 的动态端口", async () => {
    setWindowEnv({ protocol: "guada-app:", host: "app", port: 53211 });

    const svc = new TerminalSocketService();
    svc.connect("session-1", { cols: 80, rows: 24 });
    await flush();

    expect(MockWebSocket.instances).toHaveLength(1);
    expect(MockWebSocket.instances[0].url).toBe(
      "ws://127.0.0.1:53211/api/v1/terminal/ws?sessionId=session-1&cols=80&rows=24",
    );
    expect(MockWebSocket.instances[0].url).not.toContain("token");
    svc.disconnect();
  });

  it("Web / 桌面开发：用页面源（Vite 代理）", async () => {
    setWindowEnv({ protocol: "http:", host: "localhost:5173" });

    const svc = new TerminalSocketService();
    svc.connect("session-1");
    await flush();

    expect(MockWebSocket.instances).toHaveLength(1);
    expect(MockWebSocket.instances[0].url).toBe(
      "ws://localhost:5173/api/v1/terminal/ws?sessionId=session-1",
    );
    svc.disconnect();
  });

  it("HTTPS 部署 → wss", async () => {
    setWindowEnv({ protocol: "https:", host: "chat.example.com" });

    const svc = new TerminalSocketService();
    svc.connect("session-1");
    await flush();

    expect(MockWebSocket.instances[0].url.startsWith("wss://chat.example.com/api/v1/terminal/ws")).toBe(
      true,
    );
    svc.disconnect();
  });

  it("桌面端口未就绪时不拼空端口（重连期再解析）", async () => {
    setWindowEnv({ protocol: "guada-app:", host: "app", port: null });

    const svc = new TerminalSocketService();
    svc.connect("session-1");
    await flush();

    expect(MockWebSocket.instances).toHaveLength(1);
    expect(MockWebSocket.instances[0].url).toBe("ws://app/api/v1/terminal/ws?sessionId=session-1");
    svc.disconnect();
  });

  it("disconnect 后不再建立新连接", async () => {
    setWindowEnv({ protocol: "http:", host: "localhost:5173" });

    const svc = new TerminalSocketService();
    svc.connect("session-1");
    svc.disconnect();
    await flush();

    expect(MockWebSocket.instances).toHaveLength(1);
  });
});
