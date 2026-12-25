import { BadRequestException } from "@nestjs/common";
import { MobileAccessService } from "./mobile-access.service";
import { RelayTunnelService } from "./relay/relay-tunnel.service";
import { encryptSecret } from "../remote-workspace/secret-crypto.util";
import {
  buildPublicAccessUrl,
  normalizeMobileAccessConfig,
  type MobileAccessConfig,
} from "./mobile-access.types";

/**
 * 只测配置层纯逻辑与密码门禁：SSH 隧道本身由 ssh2 承担，不在此 mock 网络。
 */

function createService(options: {
  passwordSet?: boolean;
  stored?: Record<string, any>;
} = {}) {
  const state = {
    passwordSet: options.passwordSet ?? false,
    stored: options.stored ? JSON.parse(JSON.stringify(options.stored)) : {},
  };
  const storage = {
    getSettings: jest.fn(async () => ({ ...state.stored })),
    updateSettings: jest.fn(async (_group: string, data: Record<string, any>) => {
      state.stored = { ...data };
    }),
  };
  // 内置本地账户的替身：是否需要登录 = 是否设了密码
  const authProvider = {
    descriptor: {
      id: "local",
      displayName: "本地账户",
      methods: [],
      managesPassword: true,
      editableProfile: true,
    },
    isAuthRequired: jest.fn(async () => state.passwordSet),
    resolveAnonymous: jest.fn(async () => null),
    resolvePrincipal: jest.fn(async () => null),
  };
  const tunnel = {
    apply: jest.fn(async () => undefined),
    restart: jest.fn(async () => undefined),
    reconnect: jest.fn(async () => undefined),
    getSnapshot: jest.fn(() => ({ status: "stopped" as const, url: null, lastError: null })),
  };
  const relayTunnel = {
    apply: jest.fn(async () => undefined),
    restart: jest.fn(async () => undefined),
    getSnapshot: jest.fn(() => ({
      status: "stopped" as "stopped" | "connecting" | "connected" | "error",
      url: null as string | null,
      lastError: null as string | null,
    })),
  };
  const httpAdapterHost = {
    httpAdapter: {
      getHttpServer: () => ({ address: () => ({ port: 3000 }) }),
    },
  };
  const service = new MobileAccessService(
    storage as any,
    authProvider as any,
    tunnel as any,
    relayTunnel as any,
    httpAdapterHost as any,
  );
  return { service, storage, authProvider, tunnel, relayTunnel, state };
}

afterEach(() => {
  delete process.env.LISTEN_HOST;
});

describe("normalizeMobileAccessConfig", () => {
  it("空数据回落为全关闭的默认配置", () => {
    const config = normalizeMobileAccessConfig({});
    expect(config.lanEnabled).toBe(false);
    expect(config.publicEnabled).toBe(false);
    expect(config.ssh.port).toBe(22);
    expect(config.ssh.remotePort).toBe(8787);
    expect(config.ssh.remoteBindAddress).toBe("127.0.0.1");
    expect(config.publicMode).toBe("relay");
    expect(config.relay).toEqual({ serverUrl: "", tokenEnc: "", publicUrl: "" });
  });

  it("旧配置已填 SSH 主机但缺少 publicMode 时沿用 ssh 模式", () => {
    const config = normalizeMobileAccessConfig({ ssh: { host: "1.2.3.4" } });
    expect(config.publicMode).toBe("ssh");
  });

  it("非法端口/绑定地址回落默认值", () => {
    const config = normalizeMobileAccessConfig({
      ssh: { port: 99999, remotePort: -1, remoteBindAddress: "1.2.3.4" },
    });
    expect(config.ssh.port).toBe(22);
    expect(config.ssh.remotePort).toBe(8787);
    expect(config.ssh.remoteBindAddress).toBe("127.0.0.1");
  });
});

describe("buildPublicAccessUrl", () => {
  const base = normalizeMobileAccessConfig({}).ssh;

  it("优先使用自定义公网地址并补尾斜杠", () => {
    expect(buildPublicAccessUrl({ ...base, publicUrl: "https://guada.example.com" })).toBe(
      "https://guada.example.com/",
    );
  });

  it("未自定义时按 SSH 主机与远端端口推导", () => {
    expect(buildPublicAccessUrl({ ...base, host: "1.2.3.4", remotePort: 8787 })).toBe(
      "http://1.2.3.4:8787/",
    );
  });

  it("缺少主机时返回 null", () => {
    expect(buildPublicAccessUrl({ ...base, host: "", remotePort: 8787 })).toBeNull();
  });
});

describe("MobileAccessService 密码门禁", () => {
  it("未设密码时开启局域网被拒绝", async () => {
    const { service } = createService({ passwordSet: false });
    await expect(service.updateConfig({ lanEnabled: true })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it("未设密码时开启公网被拒绝", async () => {
    const { service } = createService({ passwordSet: false });
    await expect(service.updateConfig({ publicEnabled: true })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it("已设密码时允许开启，并按 LISTEN_HOST 计算 restartRequired", async () => {
    process.env.LISTEN_HOST = "127.0.0.1";
    const { service, tunnel } = createService({ passwordSet: true });
    const result = await service.updateConfig({ lanEnabled: true });
    expect(result.lanEnabled).toBe(true);
    expect(result.restartRequired).toBe(true);
    expect(tunnel.apply).toHaveBeenCalled();
  });

  it("已绑 0.0.0.0 时开启局域网不需要重启", async () => {
    process.env.LISTEN_HOST = "0.0.0.0";
    const { service } = createService({ passwordSet: true });
    const result = await service.updateConfig({ lanEnabled: true });
    expect(result.restartRequired).toBe(false);
  });

  it("外部登录方式：需要登录即视为有门禁，可开启局域网，且 passwordSet 恒为 false", async () => {
    const { service, authProvider } = createService({ passwordSet: false });
    authProvider.descriptor = { ...authProvider.descriptor, id: "oidc", managesPassword: false };
    authProvider.isAuthRequired.mockImplementation(async () => true);

    const result = await service.updateConfig({ lanEnabled: true });

    expect(result.lanEnabled).toBe(true);
    expect(result.authRequired).toBe(true);
    expect(result.passwordSet).toBe(false);
  });

  it("配置视图与状态同时给出 authRequired 与 passwordSet", async () => {
    const { service } = createService({ passwordSet: true });

    const config = await service.getConfigView();
    const status = await service.getStatus();

    expect(config).toMatchObject({ authRequired: true, passwordSet: true });
    expect(status).toMatchObject({ authRequired: true, passwordSet: true });
  });
});

describe("MobileAccessService 公网配置校验", () => {
  const validSsh = {
    host: "1.2.3.4",
    username: "root",
    authMethod: "password" as const,
    password: "secret123",
  };

  it("只要求已设密码：不再对存量密码做强度二次判断", async () => {
    const { service } = createService({ passwordSet: true });
    const result = await service.updateConfig({ publicEnabled: true, publicMode: "ssh", ssh: validSsh });
    expect(result.publicEnabled).toBe(true);
  });

  /**
   * 前端「公网访问」开关的回归用例。
   *
   * 开关必须带上表单里的 SSH 配置一起提交：只发 publicEnabled 时后端会用磁盘上
   * 的空 host 校验并返回 400（线上症状：填了服务器地址仍然保存失败，界面只显示
   * "Bad Request"）。这里锁定「开关 + 表单」这条载荷路径必须成功。
   */
  it("公网开关携带表单里的 SSH 配置时保存成功", async () => {
    const { service, state } = createService({ passwordSet: true });
    const result = await service.updateConfig({
      publicEnabled: true,
      publicMode: "ssh",
      ssh: {
        host: "1.2.3.4",
        username: "root",
        authMethod: "privateKey",
        privateKeyPath: "/home/user/.ssh/id_ed25519",
      },
    });
    expect(result.publicEnabled).toBe(true);
    expect(state.stored.ssh.host).toBe("1.2.3.4");
    expect(state.stored.ssh.privateKeyPath).toBe("/home/user/.ssh/id_ed25519");
  });

  it("只发 publicEnabled（表单未随行）时按空 host 拒绝——前端必须带 ssh 载荷", async () => {
    const { service } = createService({ passwordSet: true });
    await expect(
      service.updateConfig({ publicEnabled: true, publicMode: "ssh" }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("开启公网但缺少主机被拒绝", async () => {
    const { service } = createService({ passwordSet: true });
    await expect(
      service.updateConfig({ publicEnabled: true, publicMode: "ssh", ssh: { ...validSsh, host: "" } }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("密码认证缺少密码被拒绝", async () => {
    const { service } = createService({ passwordSet: true });
    await expect(
      service.updateConfig({
        publicEnabled: true,
        publicMode: "ssh",
        ssh: { ...validSsh, password: "" },
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("私钥认证缺少私钥路径被拒绝", async () => {
    const { service } = createService({ passwordSet: true });
    await expect(
      service.updateConfig({
        publicEnabled: true,
        publicMode: "ssh",
        ssh: { host: "1.2.3.4", username: "root", authMethod: "privateKey" },
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("自定义公网地址非 http(s) 被拒绝", async () => {
    const { service } = createService({ passwordSet: true });
    await expect(
      service.updateConfig({
        publicEnabled: true,
        publicMode: "ssh",
        ssh: { ...validSsh, publicUrl: "ftp://example.com" },
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("合法配置保存成功，且密码不回显", async () => {
    const { service, state } = createService({ passwordSet: true });
    const result = await service.updateConfig({
      publicEnabled: true,
      publicMode: "ssh",
      ssh: { ...validSsh, remotePort: 9000 },
    });
    expect(result.publicEnabled).toBe(true);
    expect(result.ssh.host).toBe("1.2.3.4");
    expect((result.ssh as any).passwordEnc).toBeUndefined();
    expect(result.hasPassword).toBe(true);
    expect(state.stored.ssh.passwordEnc).toMatch(/^enc:/);
  });

  it("留空密码表示保持原密文（不回传明文也能保存其他字段）", async () => {
    const { service, state } = createService({ passwordSet: true });
    await service.updateConfig({
      publicEnabled: true,
      publicMode: "ssh",
      ssh: { ...validSsh, remotePort: 9000 },
    });
    const encBefore = state.stored.ssh.passwordEnc;
    await service.updateConfig({
      ssh: { remotePort: 9001 },
    });
    expect(state.stored.ssh.passwordEnc).toBe(encBefore);
    expect(state.stored.ssh.remotePort).toBe(9001);
  });

  it("主机变更时自动清空旧指纹", async () => {
    const { service, state } = createService({ passwordSet: true });
    await service.updateConfig({
      ssh: {
        host: "1.2.3.4",
        username: "root",
        authMethod: "privateKey",
        privateKeyPath: "/tmp/key",
      },
    });
    // 先模拟隧道写入指纹
    state.stored.ssh.hostFingerprint = "sha256:old";
    await service.updateConfig({ ssh: { host: "5.6.7.8" } });
    expect(state.stored.ssh.hostFingerprint).toBe("");
  });
});

describe("MobileAccessService relay 代理服务配置", () => {
  const validRelay = {
    serverUrl: "https://relay.example.com",
    token: "mac-01.secret-token",
  };

  it("默认公网模式为 relay，开启时允许只带 relay 配置保存", async () => {
    const { service, relayTunnel, tunnel } = createService({ passwordSet: true });
    const result = await service.updateConfig({
      publicEnabled: true,
      relay: validRelay,
    });
    expect(result.publicEnabled).toBe(true);
    expect(result.publicMode).toBe("relay");
    expect(result.relay.serverUrl).toBe("https://relay.example.com");
    expect((result.relay as any).tokenEnc).toBeUndefined();
    expect(result.relay.hasToken).toBe(true);
    expect(relayTunnel.apply).toHaveBeenCalled();
    expect(relayTunnel.restart).not.toHaveBeenCalled();
    // SSH apply 也会被调用但会因 mode 不是 ssh 而自行停止
    expect(tunnel.apply).toHaveBeenCalled();
  });

  it("令牌只写不读：响应不含 tokenEnc，落盘为密文", async () => {
    const { service, state } = createService({ passwordSet: true });
    const result = await service.updateConfig({ relay: validRelay });
    expect((result.relay as any).tokenEnc).toBeUndefined();
    expect(result.relay.hasToken).toBe(true);
    expect(state.stored.relay.tokenEnc).toMatch(/^enc:/);
  });

  it("留空令牌表示保持原密文", async () => {
    const { service, state } = createService({ passwordSet: true });
    await service.updateConfig({ relay: validRelay });
    const encBefore = state.stored.relay.tokenEnc;
    await service.updateConfig({ relay: { serverUrl: "https://relay2.example.com" } });
    expect(state.stored.relay.tokenEnc).toBe(encBefore);
    expect(state.stored.relay.serverUrl).toBe("https://relay2.example.com");
  });

  it("开启 relay 但缺少地址或令牌被拒绝", async () => {
    const { service } = createService({ passwordSet: true });
    await expect(
      service.updateConfig({ publicEnabled: true, relay: { token: validRelay.token } }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.updateConfig({
        publicEnabled: true,
        relay: { serverUrl: validRelay.serverUrl },
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("非法 relay 地址与令牌格式被拒绝", async () => {
    const { service } = createService({ passwordSet: true });
    await expect(
      service.updateConfig({
        publicEnabled: true,
        relay: { serverUrl: "ftp://relay.example.com", token: validRelay.token },
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.updateConfig({
        relay: { serverUrl: validRelay.serverUrl, token: "invalid-token-without-dot" },
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("relay 模式下未设密码仍被门禁拒绝", async () => {
    const { service } = createService({ passwordSet: false });
    await expect(
      service.updateConfig({ publicEnabled: true, relay: validRelay }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("切换公网模式时即时应用对应隧道", async () => {
    const { service, tunnel, relayTunnel } = createService({ passwordSet: true });
    await service.updateConfig({ publicEnabled: true, relay: validRelay });
    tunnel.apply.mockClear();
    relayTunnel.apply.mockClear();
    const result = await service.updateConfig({
      publicMode: "ssh",
      ssh: {
        host: "1.2.3.4",
        username: "root",
        authMethod: "privateKey",
        privateKeyPath: "/tmp/key",
      },
    });
    expect(result.publicMode).toBe("ssh");
    expect(tunnel.apply).toHaveBeenCalled();
    expect(relayTunnel.apply).toHaveBeenCalled();
  });

  it("状态包含公网模式并使用当前模式隧道的快照", async () => {
    const { service, relayTunnel } = createService({ passwordSet: true });
    relayTunnel.getSnapshot.mockReturnValue({
      status: "connected",
      url: "https://relay.example.com/",
      lastError: null,
    });
    await service.updateConfig({ publicEnabled: true, relay: validRelay });
    const status = await service.getStatus();
    expect(status.public.mode).toBe("relay");
    expect(status.public.status).toBe("connected");
    expect(status.public.url).toBe("https://relay.example.com/");
  });

  it("配置视图同时给出 relay 地址与 hasToken（不含密文）", async () => {
    const { service } = createService({ passwordSet: true });
    await service.updateConfig({ relay: validRelay });
    const view = await service.getConfigView();
    expect(view.publicMode).toBe("relay");
    expect(view.relay).toEqual({
      serverUrl: "https://relay.example.com",
      publicUrl: "",
      hasToken: true,
    });
  });
});

describe("MobileAccessService 密码存在时禁止被清除", () => {
  it("isAnyAccessEnabled 反映任一入口开启", async () => {
    const stored: MobileAccessConfig = normalizeMobileAccessConfig({
      lanEnabled: false,
      publicEnabled: true,
      ssh: { host: "1.2.3.4" },
    });
    const { service } = createService({ passwordSet: true, stored: stored as any });
    expect(await service.isAnyAccessEnabled()).toBe(true);
  });

  it("全部关闭时允许清除密码", async () => {
    const { service } = createService({ passwordSet: true });
    expect(await service.isAnyAccessEnabled()).toBe(false);
  });
});

describe("MobileAccessService 测试 relay 连接", () => {
  it("优先使用表单令牌，留空则使用已保存令牌", async () => {
    const { service } = createService({
      passwordSet: true,
      stored: normalizeMobileAccessConfig({
        relay: { serverUrl: "https://saved-relay.example.com", tokenEnc: encryptSecret("desk-01.savedsecret") },
      }) as any,
    });
    const spy = jest
      .spyOn(RelayTunnelService, "testConnection")
      .mockResolvedValue({ ok: true, publicUrl: "https://saved-relay.example.com/?__relay_client=abc", route: "abc" });
    try {
      const result = await service.testRelay({ serverUrl: "https://input-relay.example.com", token: "" });
      expect(result.ok).toBe(true);
      expect(spy).toHaveBeenCalledWith("https://input-relay.example.com", expect.any(String));
      expect(spy.mock.calls[0][1]).toBe("desk-01.savedsecret");

      await service.testRelay({ serverUrl: "https://input-relay.example.com", token: "abc.newtoken" });
      expect(spy).toHaveBeenLastCalledWith("https://input-relay.example.com", "abc.newtoken");
    } finally {
      spy.mockRestore();
    }
  });

  it("缺少地址/令牌或未设密码时拒绝", async () => {
    const { service } = createService({ passwordSet: false });
    await expect(service.testRelay({ serverUrl: "https://r.example.com", token: "a.b" })).rejects.toBeInstanceOf(BadRequestException);
    const { service: withPass } = createService({ passwordSet: true });
    await expect(withPass.testRelay({ serverUrl: "", token: "a.b" })).rejects.toBeInstanceOf(BadRequestException);
    await expect(withPass.testRelay({ serverUrl: "https://r.example.com", token: "" })).rejects.toBeInstanceOf(BadRequestException);
  });
});
