import { WebSocketServer, WebSocket } from "ws";
import {
  RpcClient,
  WsRpcTransport,
  isTransportError,
  RPC_ERROR_AGENT_SHUTDOWN,
  RPC_ERROR_TIMEOUT,
  RPC_ERROR_WS_CLOSED,
} from "./rpc";

/**
 * RpcClient 断线通知测试:
 * WebSocket 关闭时必须触发 onDisconnect 回调(供上层清理缓存 → 自动重建)。
 */
describe("RpcClient disconnect notification", () => {
  let server: WebSocketServer;

  beforeEach(() => {
    server = new WebSocketServer({ port: 0 });
  });

  afterEach(async () => {
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function serverUrl(): string {
    const addr = server.address() as { port: number };
    return `ws://127.0.0.1:${addr.port}`;
  }

  /** 启动一个回显 RPC server:收到 {"id","method":"ping"} → 回 {"id","result":{"pong":"ok"}} */
  function startEchoServer() {
    server.on("connection", (ws) => {
      ws.on("message", (raw) => {
        try {
          const req = JSON.parse(raw.toString());
          if (req.method === "ping") {
            ws.send(JSON.stringify({ id: req.id, result: { pong: "ok" } }));
          } else {
            ws.send(JSON.stringify({ id: req.id, error: "unknown method" }));
          }
        } catch {
          /* ignore */
        }
      });
    });
  }

  test("onDisconnect fires when server closes the connection", async () => {
    startEchoServer();
    const ws = new WebSocket(serverUrl());
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));

    const rpc = new RpcClient(new WsRpcTransport(ws));
    rpc.setConnected();

    const disconnected = jest.fn();
    rpc.onDisconnect(disconnected);

    // 正常调用可用
    const ping = await rpc.call<{ pong: string }>("ping");
    expect(ping.pong).toBe("ok");

    // 服务端主动断开 → 必须触发 onDisconnect
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => setTimeout(resolve, 100));

    expect(disconnected).toHaveBeenCalledTimes(1);
    expect(rpc.isConnected).toBe(false);
  });

  test("pending calls reject with WebSocket closed after disconnect", async () => {
    // 静默 server:收到消息但不回复,使请求一直挂起,断开时才会 reject
    server.on("connection", () => { /* ignore, no reply */ });
    const ws = new WebSocket(serverUrl());
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));

    const rpc = new RpcClient(new WsRpcTransport(ws));
    rpc.setConnected();
    rpc.onDisconnect(() => {});

    const call = rpc.call("ping");
    for (const client of server.clients) client.terminate();

    await expect(call).rejects.toMatchObject({ code: RPC_ERROR_WS_CLOSED });
  });

  test("heartbeat declares dead when no messages within deadline", async () => {
    // 静默 server:不回复心跳 ping → 超过 deadline 后应主动断开(onDisconnect 触发)
    server.on("connection", () => { /* ignore, no reply */ });
    const ws = new WebSocket(serverUrl());
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));

    const rpc = new RpcClient(new WsRpcTransport(ws), { intervalMs: 50, deadlineMs: 150 });
    rpc.setConnected();

    const disconnected = jest.fn();
    rpc.onDisconnect(disconnected);

    // 150ms 无任何消息 → 心跳检查判死 → ws.close → onDisconnect
    await new Promise<void>((resolve) => setTimeout(resolve, 400));

    expect(disconnected).toHaveBeenCalledTimes(1);
    expect(rpc.isConnected).toBe(false);
  });

  test("heartbeat keeps alive while server responds", async () => {
    // echo server 正常回复 ping → 心跳持续刷新,不判死
    startEchoServer();
    const ws = new WebSocket(serverUrl());
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));

    const rpc = new RpcClient(new WsRpcTransport(ws), { intervalMs: 50, deadlineMs: 150 });
    rpc.setConnected();

    const disconnected = jest.fn();
    rpc.onDisconnect(disconnected);

    // 持续有响应 → 超过 deadline 数倍仍不应断开
    await new Promise<void>((resolve) => setTimeout(resolve, 400));

    expect(disconnected).not.toHaveBeenCalled();
    expect(rpc.isConnected).toBe(true);
    rpc.close();
  });

  test("call rejects with timeout when response never arrives", async () => {
    // 静默 server:不响应 → 指定 timeoutMs 后应 reject(不再无限挂起)
    server.on("connection", () => { /* ignore, no reply */ });
    const ws = new WebSocket(serverUrl());
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));

    const rpc = new RpcClient(new WsRpcTransport(ws));
    rpc.setConnected();
    rpc.onDisconnect(() => {});

    const start = Date.now();
    await expect(
      rpc.call("execute", {}, undefined, 200),
    ).rejects.toMatchObject({ code: RPC_ERROR_TIMEOUT });
    const elapsed = Date.now() - start;
    expect(elapsed).toBeGreaterThanOrEqual(150);
    expect(elapsed).toBeLessThan(5000); // 不会无限挂起
  });

  test("call resolves normally before timeout", async () => {
    // echo server 正常响应 → 在超时前 resolve
    startEchoServer();
    const ws = new WebSocket(serverUrl());
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));

    const rpc = new RpcClient(new WsRpcTransport(ws));
    rpc.setConnected();
    rpc.onDisconnect(() => {});

    const result = await rpc.call<{ pong: string }>("ping", undefined, undefined, 5000);
    expect(result.pong).toBe("ok");
    rpc.close();
  });

  test("call supports custom requestId (predictable log path)", async () => {
    // 自定义 requestId:agent 端日志文件按此命名(/tmp/guada-logs/<requestId>.out),
    // abort/超时后调用方无需响应也能推算日志路径;此处验证自定义 id 不影响响应匹配
    startEchoServer();
    const ws = new WebSocket(serverUrl());
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));

    const rpc = new RpcClient(new WsRpcTransport(ws));
    rpc.setConnected();
    rpc.onDisconnect(() => {});

    const reqId = "exec-1700000000000-1234";
    const result = await rpc.call<{ pong: string }>(
      "ping",
      undefined,
      undefined,
      5000,
      reqId,
    );
    expect(result.pong).toBe("ok");
    // 自定义 id 是可预测日志路径的组成部分
    expect(reqId).toMatch(/^exec-\d+-\d+$/);
    rpc.close();
  });

  test("abort 时发送 cancel{requestId}（远端搜索取消依赖此契约）", async () => {
    // agent 侧按 requestId 取消在途 grep/glob；这里钉住「abort → cancel 帧」的协议契约。
    // 服务端只记录、不响应，保证调用停在 pending 直到 abort。
    const received: any[] = [];
    server.on("connection", (client) => {
      client.on("message", (raw) => {
        received.push(JSON.parse(raw.toString()));
      });
    });

    const ws = new WebSocket(serverUrl());
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));

    const rpc = new RpcClient(new WsRpcTransport(ws));
    rpc.setConnected();
    rpc.onDisconnect(() => {});

    const controller = new AbortController();
    const pending = rpc.call("grep", { pattern: "x" }, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const rejected = expect(pending).rejects.toMatchObject({
      name: "AbortError",
    });
    controller.abort();
    await rejected;
    // reject 先于 cancel 帧写出（onAbort 先 reject 再 transport.send）：等一帧落网
    await new Promise((resolve) => setTimeout(resolve, 20));

    const callFrame = received.find((m) => m.method === "grep");
    expect(callFrame).toBeTruthy();
    const cancelFrame = received.find((m) => m.method === "cancel");
    expect(cancelFrame).toMatchObject({
      params: { requestId: callFrame.id },
    });
    rpc.close();
  });

  test("shutdown push rejects pending calls immediately", async () => {
    // agent 进程退出前广播 shutdown → 后端应立即 reject 挂起请求(不无限等待)
    server.on("connection", (client) => {
      client.on("message", () => {
        client.send(JSON.stringify({ event: "shutdown", data: "agent shutting down" }));
      });
    });
    const ws = new WebSocket(serverUrl());
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));

    const rpc = new RpcClient(new WsRpcTransport(ws));
    rpc.setConnected();
    const disconnected = jest.fn();
    rpc.onDisconnect(disconnected);

    const start = Date.now();
    await expect(rpc.call("execute")).rejects.toMatchObject({
      code: RPC_ERROR_AGENT_SHUTDOWN,
    });
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(5000); // 立即失败,不无限挂
    expect(disconnected).toHaveBeenCalledTimes(1);
  });
});

/**
 * 错误分类(回归:远端报错曾被一律说成"未按时返回、去读日志"):
 * - agent 明确返回的业务错误(命令根本没启动,日志必然为空;可带错误码)
 * - 传输类失败(超时/断连/agent 退出:命令可能已在远端运行,输出可能落日志)
 * 判定走显式标记与错误码,不做文案匹配。
 */
describe("RpcClient error classification", () => {
  let server: WebSocketServer;

  beforeEach(() => {
    server = new WebSocketServer({ port: 0 });
  });

  afterEach(async () => {
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function serverUrl(): string {
    const addr = server.address() as { port: number };
    return `ws://127.0.0.1:${addr.port}`;
  }

  async function connectRpc(): Promise<RpcClient> {
    const ws = new WebSocket(serverUrl());
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));
    const rpc = new RpcClient(new WsRpcTransport(ws));
    rpc.setConnected();
    rpc.onDisconnect(() => {});
    return rpc;
  }

  /** 捕获 reject 的错误对象(断言 code/标记需要拿到实例) */
  async function capture(p: Promise<unknown>): Promise<any> {
    try {
      await p;
    } catch (e) {
      return e;
    }
    throw new Error("expected the call to reject");
  }

  test("agent 业务错误:保留错误码,且不标记为传输类", async () => {
    server.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const req = JSON.parse(raw.toString());
        ws.send(
          JSON.stringify({
            id: req.id,
            error: "working directory does not exist: '/home/donggua'",
            code: "invalid_cwd",
          }),
        );
      });
    });

    const rpc = await connectRpc();
    const err = await capture(rpc.call("execute", {}));

    expect(err.message).toContain("working directory does not exist");
    expect(err.code).toBe("invalid_cwd");
    // 命令未启动 → 不得被当作"可能仍在后台运行"
    expect(isTransportError(err)).toBe(false);
  });

  test("响应超时 → 传输类 + rpc_timeout", async () => {
    server.on("connection", () => {
      /* 静默:不回复 */
    });

    const rpc = await connectRpc();
    const err = await capture(rpc.call("execute", {}, undefined, 150));

    expect(err.code).toBe(RPC_ERROR_TIMEOUT);
    expect(isTransportError(err)).toBe(true);
  });

  test("连接断开 → 传输类 + ws_closed", async () => {
    server.on("connection", () => {
      /* 静默:不回复 */
    });

    const rpc = await connectRpc();
    const call = rpc.call("execute", {});
    for (const client of server.clients) client.terminate();
    const err = await capture(call);

    expect(err.code).toBe(RPC_ERROR_WS_CLOSED);
    expect(isTransportError(err)).toBe(true);
  });

  test("agent 退出(shutdown 推送) → 传输类 + agent_shutdown", async () => {
    server.on("connection", (client) => {
      client.on("message", () => {
        client.send(JSON.stringify({ event: "shutdown", data: "bye" }));
      });
    });

    const rpc = await connectRpc();
    const err = await capture(rpc.call("execute"));

    expect(err.code).toBe(RPC_ERROR_AGENT_SHUTDOWN);
    expect(isTransportError(err)).toBe(true);
  });
});

/**
 * 传输健壮性回归：
 * - ws 'error'（EPIPE/ECONNRESET）必须有监听，否则 EventEmitter 会抛
 *   uncaughtException，把整个后端进程带走（大文件传输中途断链的现场）；
 * - 分块传输共用同一个 AbortSignal，成功返回的每块都要移除 abort 监听，
 *   否则 1GB 传输会累积 1000+ 监听器（警告 + 闭包泄漏）。
 */
describe("RpcClient / WsRpcTransport 健壮性", () => {
  let server: WebSocketServer;

  beforeEach(() => {
    server = new WebSocketServer({ port: 0 });
  });

  afterEach(async () => {
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function serverUrl(): string {
    const addr = server.address() as { port: number };
    return `ws://127.0.0.1:${addr.port}`;
  }

  function startEchoServer() {
    server.on("connection", (ws) => {
      ws.on("message", (raw) => {
        try {
          const req = JSON.parse(raw.toString());
          ws.send(JSON.stringify({ id: req.id, result: { pong: "ok" } }));
        } catch {
          /* ignore */
        }
      });
    });
  }

  async function connectRpc(): Promise<{ rpc: RpcClient; ws: WebSocket }> {
    const ws = new WebSocket(serverUrl());
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));
    const rpc = new RpcClient(new WsRpcTransport(ws));
    rpc.setConnected();
    rpc.onDisconnect(() => {});
    return { rpc, ws };
  }

  test("ws 'error' 不抛出，按传输关闭处理（仅通知一次）", async () => {
    const ws = new WebSocket(serverUrl());
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));
    const transport = new WsRpcTransport(ws);
    const onClose = jest.fn();
    transport.onClose(onClose);

    expect(() => ws.emit("error", new Error("EPIPE"))).not.toThrow();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(transport.isOpen()).toBe(false);

    // 后续 'close' 不重复通知
    ws.emit("close");
    expect(onClose).toHaveBeenCalledTimes(1);
    ws.terminate();
  });

  test("分块调用共用 signal 时成功返回不泄漏 abort 监听", async () => {
    startEchoServer();
    const { rpc } = await connectRpc();
    const controller = new AbortController();

    for (let i = 0; i < 30; i++) {
      await rpc.call("ping", {}, controller.signal);
    }

    // Node >= 15 的 EventTarget 监听查询：成功路径必须清理干净
    const { getEventListeners } = await import("events");
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);

    rpc.close();
  });
});
