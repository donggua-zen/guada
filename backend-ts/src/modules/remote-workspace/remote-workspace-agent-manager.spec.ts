import { WebSocketServer, WebSocket } from "ws";
import { RemoteAgent, RemoteAgentManager } from "./remote-workspace-agent-manager";
import { RpcClient, WsRpcTransport } from "./rpc";

/**
 * 断线自动恢复测试:
 * 1. 首次 getAgent 建立连接(cache 写入);
 * 2. 服务端断开 → onDisconnect 触发 → manager 自动清理 cache;
 * 3. 再次 getAgent 必须重新建立连接(自动恢复),而非复用死连接。
 */
describe("RemoteAgentManager auto-reconnect on disconnect", () => {
  let server: WebSocketServer;
  let service: any;
  let manager: RemoteAgentManager;
  let deployAndConnectMock: jest.Mock;

  const conns = [
    {
      id: "c1",
      name: "conn1",
      config: { host: "x", port: 22, username: "root", authMethod: "password", path: "/tmp" },
    },
  ];

  beforeEach(() => {
    server = new WebSocketServer({ port: 0 });
    server.on("connection", (ws) => {
      ws.on("message", (raw) => {
        try {
          const req = JSON.parse(raw.toString());
          if (req.method === "ping") {
            ws.send(JSON.stringify({ id: req.id, result: { pong: "ok" } }));
          }
        } catch {
          /* ignore */
        }
      });
    });

    service = { getConnections: jest.fn().mockResolvedValue(conns) };
    manager = new RemoteAgentManager(service);

    // 替换 deployAndConnect:每次调用都建立一条真实 WS 连接(模拟新建 agent)
    deployAndConnectMock = jest.fn(async () => {
      const addr = server.address() as { port: number };
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}`);
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", (e) => reject(e));
      });
      const rpc = new RpcClient(new WsRpcTransport(ws));
      rpc.setConnected();
      return { rpc, ws, sshClient: null as any };
    });
    (manager as any).deployAndConnect = deployAndConnectMock;
  });

  afterEach(async () => {
    manager.dispose();
    for (const c of server.clients) c.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    jest.restoreAllMocks();
  });

  function attachments() {
    return { "ssh-connection": ["c1"] };
  }

  test("first getAgent establishes connection", async () => {
    const agent = await manager.getAgent("conn1", "sessA", attachments());
    expect(deployAndConnectMock).toHaveBeenCalledTimes(1);
    // 连接可用
    const rpc: any = (agent as any).rpc;
    const result = await rpc.call("ping");
    expect(result.pong).toBe("ok");
  });

  test("same session+connection concurrent getAgent deploys once (single-flight)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowDeploy = jest.fn(async () => {
      await gate;
      const addr = server.address() as { port: number };
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}`);
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", (e) => reject(e));
      });
      const rpc = new RpcClient(new WsRpcTransport(ws));
      rpc.setConnected();
      return {
        rpc,
        ws,
        sshClient: null as any,
        isOpen: () => true,
        dispose: () => ws.close(),
        version: "test",
      };
    });
    (manager as any).deployAndConnect = slowDeploy;

    const first = manager.getAgent("conn1", "sessA", attachments());
    const second = manager.getAgent("conn1", "sessA", attachments());
    release();
    const [a, b] = await Promise.all([first, second]);

    // 并发 cache miss 只能建一条连接，否则后写缓存会覆盖先建的那条（泄漏）
    expect(slowDeploy).toHaveBeenCalledTimes(1);
    expect((a as any).rpc).toBe((b as any).rpc);
  });

  test("connect failure clears inflight so the next call can retry", async () => {
    const failing = jest.fn(async () => {
      throw new Error("deploy boom");
    });
    (manager as any).deployAndConnect = failing;

    await expect(
      manager.getAgent("conn1", "sessA", attachments()),
    ).rejects.toThrow("deploy boom");
    await expect(
      manager.getAgent("conn1", "sessA", attachments()),
    ).rejects.toThrow("deploy boom");
    expect(failing).toHaveBeenCalledTimes(2);
  });

  test("disconnect removes cache and next getAgent reconnects", async () => {    await manager.getAgent("conn1", "sessA", attachments());
    expect(deployAndConnectMock).toHaveBeenCalledTimes(1);

    // 服务端断开所有连接
    for (const c of server.clients) c.terminate();
    await new Promise<void>((resolve) => setTimeout(resolve, 200));

    // 再次调用:必须重建(自动恢复),而非复用死连接
    const agent2 = await manager.getAgent("conn1", "sessA", attachments());
    expect(deployAndConnectMock).toHaveBeenCalledTimes(2);
    const rpc2: any = (agent2 as any).rpc;
    const result = await rpc2.call("ping");
    expect(result.pong).toBe("ok");
  });
});

/**
 * 命令失败文案分类(回归:远端报错曾被一律说成"未按时返回 + 去读日志",
 * 导致"工作目录不存在"被误读为"sh 缺失/超时")。
 * agent 明确拒绝 → 直接呈现原因;只有传输类失败才用"未按时返回"。
 */
describe("RemoteAgent.execute error wording", () => {
  let server: WebSocketServer;
  let manager: RemoteAgentManager;

  const conns = [
    {
      id: "c1",
      name: "conn1",
      config: { host: "x", port: 22, username: "root", authMethod: "password", path: "/home/donggua" },
    },
  ];

  beforeEach(() => {
    server = new WebSocketServer({ port: 0 });
    const service = { getConnections: jest.fn().mockResolvedValue(conns) };
    manager = new RemoteAgentManager(service as any);
    (manager as any).deployAndConnect = jest.fn(async () => {
      const addr = server.address() as { port: number };
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}`);
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", (e) => reject(e));
      });
      const rpc = new RpcClient(new WsRpcTransport(ws));
      rpc.setConnected();
      return { rpc, ws, sshClient: null as any };
    });
  });

  afterEach(async () => {
    manager.dispose();
    for (const c of server.clients) c.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    jest.restoreAllMocks();
  });

  test("agent 明确拒绝(带错误码) → 直接呈现原因,不提示读日志", async () => {
    server.on("connection", (ws) => {
      ws.on("message", (raw) => {
        try {
          const req = JSON.parse(raw.toString());
          ws.send(
            JSON.stringify({
              id: req.id,
              error: "working directory does not exist: '/home/donggua'",
              code: "invalid_cwd",
            }),
          );
        } catch {
          /* ignore */
        }
      });
    });

    const agent = await manager.getAgent("conn1", "sessA", { "ssh-connection": ["c1"] });
    const text = await agent.execute("echo hi");

    expect(text).toContain("Remote command failed");
    expect(text).toContain("working directory does not exist");
    expect(text).not.toContain("did not return in time");
  });

  test.each([
    ["/tmp/guada-logs/p1.out", "Use read"],
    [undefined, "use run_command"],
  ])("后台命令按需查询进度，日志路径 %s", async (logFile, expected) => {
    const agent = new RemoteAgent({} as RpcClient, {});
    jest.spyOn(agent, "executeRaw").mockResolvedValue({
      kind: "backgrounded", output: "", exitCode: null, uptimeMs: 60000, logFile,
    });
    const text = await agent.execute("echo hi");
    expect(text).toContain(expected);
    expect(text).toContain("Space out checks");
    expect(text).not.toMatch(/tail -f|remote_bash|remote_read/);
  });

  test("传输类失败(断连) → 保留\"未按时返回\"提示", async () => {
    server.on("connection", () => {
      /* 静默:不回复,靠断连触发 */
    });

    const agent = await manager.getAgent("conn1", "sessA", { "ssh-connection": ["c1"] });
    const call = agent.execute("echo hi");
    for (const c of server.clients) c.terminate();
    const text = await call;

    expect(text).toContain("did not return in time");
  });
});

/**
 * 远程 sudo askpass：agent push 按 execId 路由回发起 execute 的工具回调。
 * 密码只经 askpassRespond 回传，未命中/回调失败一律 fail-closed。
 */
describe("RemoteAgent sudo askpass dispatch", () => {
  function makeManager() {
    return new RemoteAgentManager({ getConnections: jest.fn() } as any);
  }

  test("按 execId 路由回调并把密码回传 askpassRespond", async () => {
    const manager = makeManager();
    const rpc = { call: jest.fn().mockResolvedValue({ status: "ok" }) };
    const handler = jest.fn().mockResolvedValue("pw-1");
    const handlers = new Map([["exec-1", handler]]);

    await (manager as any).dispatchAskpass(rpc, handlers, {
      requestId: "ask-1",
      execId: "exec-1",
      prompt: "[sudo] password for donggua:",
    });

    expect(handler).toHaveBeenCalledWith("[sudo] password for donggua:");
    expect(rpc.call).toHaveBeenCalledWith(
      "askpassRespond",
      { requestId: "ask-1", password: "pw-1" },
      undefined,
      15000,
    );
    manager.dispose();
  });

  test("未知 execId → fail-closed 拒绝（不建卡、不回密码）", async () => {
    const manager = makeManager();
    const rpc = { call: jest.fn().mockResolvedValue({ status: "ok" }) };

    await (manager as any).dispatchAskpass(rpc, new Map(), {
      requestId: "ask-2",
      execId: "exec-missing",
      prompt: "Password:",
    });

    expect(rpc.call).toHaveBeenCalledWith(
      "askpassRespond",
      {
        requestId: "ask-2",
        denied: true,
        error: expect.any(String),
      },
      undefined,
      15000,
    );
    manager.dispose();
  });

  test("回调返回 null 或抛错 → 拒绝（命令侧 sudo 失败，不中断 execute RPC）", async () => {
    const manager = makeManager();
    const rpc = { call: jest.fn().mockResolvedValue({ status: "ok" }) };

    await (manager as any).dispatchAskpass(
      rpc,
      new Map([["exec-null", jest.fn().mockResolvedValue(null)]]),
      { requestId: "ask-3", execId: "exec-null" },
    );
    await (manager as any).dispatchAskpass(
      rpc,
      new Map([["exec-throw", jest.fn().mockRejectedValue(new Error("denied"))]]),
      { requestId: "ask-4", execId: "exec-throw" },
    );

    expect(rpc.call).toHaveBeenNthCalledWith(
      1,
      "askpassRespond",
      { requestId: "ask-3", denied: true, error: expect.any(String) },
      undefined,
      15000,
    );
    expect(rpc.call).toHaveBeenNthCalledWith(
      2,
      "askpassRespond",
      { requestId: "ask-4", denied: true, error: expect.any(String) },
      undefined,
      15000,
    );
    manager.dispose();
  });

  test("executeRaw 用唯一 reqId 登记回调，前台完成后注销", async () => {
    const handlers = new Map<string, (prompt: string) => Promise<string | null>>();
    let seenReqId = "";
    const rpc = {
      call: jest.fn(async (_method: string, _params: any, _signal: any, _timeout: number, reqId: string) => {
        seenReqId = reqId;
        // 回调必须在 execute 请求发出时已登记（agent 可能立即触发 sudo）
        expect(handlers.has(reqId)).toBe(true);
        return { kind: "completed", output: "uid=0", exitCode: 0, uptimeMs: 1 };
      }),
    };
    const agent = new RemoteAgent(rpc as any, { path: "/" }, "0.8.0", handlers);

    const result = await agent.executeRaw("sudo id", { onAskpass: async () => "pw" });

    expect(result.kind).toBe("completed");
    expect(seenReqId).toMatch(/^exec-\d+-[0-9a-f]{12}$/);
    expect(handlers.has(seenReqId)).toBe(false);
  });

  test("后台命令保留回调（响应之后仍可能触发 sudo）", async () => {
    jest.useFakeTimers();
    try {
      const handlers = new Map<string, (prompt: string) => Promise<string | null>>();
      let seenReqId = "";
      const rpc = {
        call: jest.fn(async (_m: string, _p: any, _s: any, _t: number, reqId: string) => {
          seenReqId = reqId;
          return { kind: "backgrounded", output: "", exitCode: null, uptimeMs: 1, processId: "p1" };
        }),
      };
      const agent = new RemoteAgent(rpc as any, { path: "/" }, "0.8.0", handlers);

      await agent.executeRaw("sudo long-job", { background: true, onAskpass: async () => "pw" });

      expect(handlers.has(seenReqId)).toBe(true);
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });
});
