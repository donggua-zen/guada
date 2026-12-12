import { describe, it, expect, beforeEach, vi } from "vitest";
import { setActivePinia, createPinia } from "pinia";

/**
 * authStore 入口决策与登录方式
 *
 * 1. 免密入口决策（ensureEntry / fetchAuthStatus）
 *    覆盖修复的 bug：免密实例上查询失败曾被误判为"已设密码"而把用户踢到登录页；
 *    现在入口统一由 ensureEntry 决策，查询失败不再等于"需要登录"。
 * 2. 登录方式（authStatus.provider）：登录页与设置页据此刻画，
 *    「需要登录」不再等同于「设了密码」。
 * 3. 跳转式登录（如 OIDC）：发起时暂存 state，回来后核对再换凭据。
 */

// store 模块初始化即读 localStorage/sessionStorage，window.setInterval 也在其中，
// 必须在 import 之前把 node 环境缺失的浏览器全局桩就位。
const hoisted = vi.hoisted(() => {
  const makeStorage = () => {
    const m = new Map<string, string>();
    return {
      getItem: (k: string) => (m.has(k) ? (m.get(k) as string) : null),
      setItem: (k: string, v: string) => {
        m.set(k, String(v));
      },
      removeItem: (k: string) => {
        m.delete(k);
      },
      clear: () => {
        m.clear();
      },
    };
  };
  const g = globalThis as any;
  g.localStorage = makeStorage();
  g.sessionStorage = makeStorage();
  /** 跳转式登录会整页跳走：记下 location.assign 收到的地址 */
  const assigned: string[] = [];
  g.window = {
    setInterval: () => 0,
    clearInterval: () => {},
    location: { assign: (url: string) => assigned.push(url) },
  };
  return { assigned };
});

vi.mock("@/locales", () => ({ t: (k: string) => k }));

vi.mock("@/utils/errors", () => ({
  NetworkError: class NetworkError extends Error {},
  AuthError: class AuthError extends Error {},
  ApiError: class ApiError extends Error {},
}));

vi.mock("@/utils/errorMessage", () => ({
  getApiErrorStatus: (e: any) => e?.statusCode ?? e?.status,
  getErrorMessage: (e: any) => e?.message ?? String(e),
}));

vi.mock("@/services/ApiService", () => ({
  apiService: {
    getAuthStatus: vi.fn(),
    autoLogin: vi.fn(),
    getProfile: vi.fn(),
    login: vi.fn(),
    logout: vi.fn(),
    authorize: vi.fn(),
    completeLogin: vi.fn(),
  },
}));

import { useAuthStore, isSafeRedirectTarget } from "./auth";
import { apiService } from "@/services/ApiService";
import { NetworkError } from "@/utils/errors";

const api = apiService as any;

/** 登录类端点只返回用户视图（凭据在 HttpOnly Cookie 里） */
function loginResult(user: Record<string, unknown> = {}) {
  return {
    user: { username: "guada", passwordSet: false, ...user },
  };
}

/** 只有跳转方式的登录 provider（如企业统一登录） */
const redirectOnlyStatus = () => ({
  passwordSet: false,
  authRequired: true,
  provider: {
    id: "oidc",
    displayName: "公司 SSO",
    methods: [{ id: "oidc", kind: "redirect", label: "使用 公司 SSO 登录" }],
    managesPassword: false,
    editableProfile: false,
  },
});

const pendingRedirect = () => JSON.parse(sessionStorage.getItem("auth.redirect") ?? "null");

describe("authStore 免密入口决策", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
    sessionStorage.clear();
    // resetAllMocks：clearAllMocks 只清调用记录，mockResolvedValue 会跨用例泄漏
    vi.resetAllMocks();
    hoisted.assigned.length = 0;
  });

  it("fetchPasswordSet：未设密码返回 false", async () => {
    api.getAuthStatus.mockResolvedValue({ passwordSet: false });
    const store = useAuthStore();

    await expect(store.fetchPasswordSet()).resolves.toBe(false);
    expect(store.passwordSet).toBe(false);
  });

  it("fetchPasswordSet：查询失败重试后返回 null，且不误判为已设密码", async () => {
    api.getAuthStatus.mockRejectedValue(new Error("network down"));
    const store = useAuthStore();

    await expect(store.fetchPasswordSet()).resolves.toBeNull();
    expect(store.passwordSet).toBe(false);
    expect(api.getAuthStatus).toHaveBeenCalledTimes(3);
  });

  it("ensureEntry：免密 → 自动进入（服务端下发会话 Cookie）", async () => {
    api.getAuthStatus.mockResolvedValue({ passwordSet: false });
    api.autoLogin.mockResolvedValue(loginResult());
    const store = useAuthStore();

    await expect(store.ensureEntry()).resolves.toBe("entered");
    expect(store.isAuthenticated).toBe(true);
    expect(api.autoLogin).toHaveBeenCalledTimes(1);
  });

  it("ensureEntry：已设密码 → 走登录页，不再尝试免密", async () => {
    api.getAuthStatus.mockResolvedValue({ passwordSet: true });
    const store = useAuthStore();

    await expect(store.ensureEntry()).resolves.toBe("login");
    expect(api.autoLogin).not.toHaveBeenCalled();
  });

  it("ensureEntry：状态查询失败 + auto-login 400 → 走登录页", async () => {
    api.getAuthStatus.mockRejectedValue(new Error("down"));
    api.autoLogin.mockRejectedValue({ statusCode: 400 });
    const store = useAuthStore();

    await expect(store.ensureEntry()).resolves.toBe("login");
  });

  it("ensureEntry：状态查询失败 + 后端不可达 → unavailable（不误判为需要密码）", async () => {
    api.getAuthStatus.mockRejectedValue(new Error("down"));
    api.autoLogin.mockRejectedValue(new Error("unreachable"));
    const store = useAuthStore();

    await expect(store.ensureEntry()).resolves.toBe("unavailable");
  });

  it("ensureEntry：需要登录且 Cookie 仍有效 → 直接进入，不尝试自动进入", async () => {
    api.getAuthStatus.mockResolvedValue({ passwordSet: true, authRequired: true });
    api.getProfile.mockResolvedValue({ username: "guada", passwordSet: true });
    const store = useAuthStore();

    await expect(store.ensureEntry()).resolves.toBe("entered");

    expect(store.passwordSet).toBe(true);
    expect(api.autoLogin).not.toHaveBeenCalled();
  });

  it("ensureEntry：需要登录且没有有效会话 → 登录页", async () => {
    api.getAuthStatus.mockResolvedValue({ passwordSet: true, authRequired: true });
    api.getProfile.mockRejectedValue({ statusCode: 401 });
    const store = useAuthStore();

    await expect(store.ensureEntry()).resolves.toBe("login");
    expect(store.isAuthenticated).toBe(false);
    expect(api.autoLogin).not.toHaveBeenCalled();
  });

  it("ensureEntry：已登录但探测网络失败 → unavailable（不能冒充 entered 把用户弹回应用）", async () => {
    api.getProfile.mockResolvedValueOnce({ username: "guada", passwordSet: true });
    const store = useAuthStore();
    await store.checkAuth();
    expect(store.isAuthenticated).toBe(true);

    api.getProfile.mockRejectedValueOnce(new NetworkError("network down"));
    await expect(store.ensureEntry()).resolves.toBe("unavailable");
    // 网络错误不主动登出，保留内存登录态
    expect(store.isAuthenticated).toBe(true);
  });

  it("ensureEntry：需要登录且探测网络失败 → unavailable（不误判为登录页）", async () => {
    api.getAuthStatus.mockResolvedValue({ passwordSet: true, authRequired: true });
    api.getProfile.mockRejectedValue(new NetworkError("network down"));
    const store = useAuthStore();

    await expect(store.ensureEntry()).resolves.toBe("unavailable");
    expect(store.isAuthenticated).toBe(false);
    expect(api.autoLogin).not.toHaveBeenCalled();
  });

  it("ensureEntry：已登录进入时补查一次登录方式（刷新后设置页据此裁剪），且不阻塞进入", async () => {
    api.getAuthStatus.mockResolvedValueOnce(redirectOnlyStatus());
    api.getProfile.mockResolvedValue({ username: "alice", provider: "oidc", passwordSet: false });
    const store = useAuthStore();

    await expect(store.ensureEntry()).resolves.toBe("entered");

    // 进入时不等待这次查询；稍后状态到达，计算属性随之更新
    await vi.waitFor(() => expect(store.authStatus?.provider.id).toBe("oidc"));
    expect(store.editableProfile).toBe(false);
    expect(store.managesPassword).toBe(false);
  });

  it("ensureEntry：会话已过期 → 按免密状态重新进入（不再卡登录页）", async () => {
    api.getAuthStatus.mockResolvedValue({ passwordSet: false });
    api.autoLogin.mockResolvedValue(loginResult());
    const store = useAuthStore();

    await expect(store.ensureEntry()).resolves.toBe("entered");
    expect(store.isAuthenticated).toBe(true);
  });

  it("启动时清理旧版本遗留的 token / user（凭据只在 Cookie 里）", () => {
    localStorage.setItem("token", "legacy");
    sessionStorage.setItem("token", "legacy");
    localStorage.setItem("user", "{}");

    useAuthStore();

    expect(localStorage.getItem("token")).toBeNull();
    expect(sessionStorage.getItem("token")).toBeNull();
    expect(localStorage.getItem("user")).toBeNull();
  });
});

describe("authStore 登录方式（authStatus.provider）", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
    sessionStorage.clear();
    vi.resetAllMocks();
  });

  it("跳转式 provider：需要登录，不托管密码，资料不可改，只有跳转入口", async () => {
    api.getAuthStatus.mockResolvedValue(redirectOnlyStatus());
    const store = useAuthStore();

    await store.fetchAuthStatus();

    expect(store.authRequired).toBe(true);
    expect(store.managesPassword).toBe(false);
    expect(store.editableProfile).toBe(false);
    expect(store.passwordMethods).toEqual([]);
    expect(store.redirectMethods.map((m) => m.id)).toEqual(["oidc"]);
  });

  it("本地账户：托管密码、资料可改、账号密码入口；设了密码才需要登录", async () => {
    api.getAuthStatus.mockResolvedValue({
      passwordSet: false,
      authRequired: false,
      provider: {
        id: "local",
        displayName: "本地账户",
        methods: [{ id: "password", kind: "password", label: "账号密码登录" }],
        managesPassword: true,
        editableProfile: true,
      },
    });
    const store = useAuthStore();

    await store.fetchAuthStatus();

    expect(store.authRequired).toBe(false);
    expect(store.managesPassword).toBe(true);
    expect(store.editableProfile).toBe(true);
    expect(store.passwordMethods).toHaveLength(1);
    expect(store.redirectMethods).toEqual([]);
  });

  it("ensureEntry：跳转式 provider → 走登录页，不尝试自动进入", async () => {
    api.getAuthStatus.mockResolvedValue(redirectOnlyStatus());
    const store = useAuthStore();

    await expect(store.ensureEntry()).resolves.toBe("login");
    expect(api.autoLogin).not.toHaveBeenCalled();
  });

  it("状态未知时退回旧行为：是否需要登录 = 是否设了密码", async () => {
    api.getAuthStatus.mockRejectedValue(new Error("down"));
    const store = useAuthStore();

    await expect(store.fetchAuthStatus()).resolves.toBeNull();
    expect(store.authStatus).toBeNull();
    expect(store.authRequired).toBe(false);

    store.passwordSet = true;
    expect(store.authRequired).toBe(true);
  });

  it("只返回 { passwordSet } 的旧响应：按「本地账户 + 账号密码」处理", async () => {
    api.getAuthStatus.mockResolvedValue({ passwordSet: true });
    const store = useAuthStore();

    const status = await store.fetchAuthStatus();

    expect(status).toMatchObject({
      authRequired: true,
      passwordSet: true,
      provider: { id: "local", managesPassword: true, editableProfile: true },
    });
    expect(store.passwordMethods).toHaveLength(1);
  });

  it("auto-login 回 400：已知登录方式时只标记「需要登录」，不凭空断言设了密码", async () => {
    // authRequired=false 只是为了让流程走到 auto-login；随后后端用 400 推翻它
    api.getAuthStatus.mockResolvedValue({ ...redirectOnlyStatus(), authRequired: false });
    api.autoLogin.mockRejectedValue({ statusCode: 400 });
    const store = useAuthStore();
    await store.fetchAuthStatus();

    await expect(store.tryAutoLogin()).resolves.toBe(false);

    expect(store.authRequired).toBe(true);
    expect(store.passwordSet).toBe(false);
  });

  it("auto-login 回 400：连登录方式都没取到时沿用旧语义（需要登录 = 设了密码）", async () => {
    api.autoLogin.mockRejectedValue({ statusCode: 400 });
    const store = useAuthStore();

    await expect(store.tryAutoLogin()).resolves.toBe(false);

    expect(store.authRequired).toBe(true);
  });
});

describe("isSafeRedirectTarget（登录后跳回的目标）", () => {
  it.each(["/chat/abc", "/setting/security", "/?x=1"])("接受站内路径 %s", (target) => {
    expect(isSafeRedirectTarget(target)).toBe(true);
  });

  it.each([
    ["//evil.example.com/"],
    ["/\\evil.example.com"],
    ["https://evil.example.com/"],
    ["chat/abc"],
    [""],
    [null],
    [undefined],
  ])("拒绝 %s", (target) => {
    expect(isSafeRedirectTarget(target)).toBe(false);
  });
});

describe("authStore 跳转式登录", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
    sessionStorage.clear();
    // resetAllMocks：clearAllMocks 只清调用记录，mockResolvedValue 会跨用例泄漏
    vi.resetAllMocks();
    hoisted.assigned.length = 0;
  });

  it("loginWithRedirect：记下 state 与跳回目标后整页跳转", async () => {
    api.authorize.mockResolvedValue({
      authorizeUrl: "https://idp.example.com/authorize?state=st-1",
      state: "st-1",
    });
    const store = useAuthStore();

    await store.loginWithRedirect("oidc", "/chat/abc");

    expect(api.authorize).toHaveBeenCalledWith("oidc");
    expect(hoisted.assigned).toEqual(["https://idp.example.com/authorize?state=st-1"]);
    expect(pendingRedirect()).toEqual({ methodId: "oidc", state: "st-1", redirectAfter: "/chat/abc" });
  });

  it("loginWithRedirect：跳回目标不是站内路径时退回首页", async () => {
    api.authorize.mockResolvedValue({ authorizeUrl: "https://idp.example.com/a", state: "st-1" });
    const store = useAuthStore();

    await store.loginWithRedirect("oidc", "//evil.example.com/");

    expect(pendingRedirect().redirectAfter).toBe("/");
  });

  it("completeRedirectLogin：state 对得上 → 换会话、清掉暂存、返回跳回目标", async () => {
    sessionStorage.setItem(
      "auth.redirect",
      JSON.stringify({ methodId: "oidc", state: "st-1", redirectAfter: "/chat/abc" }),
    );
    api.completeLogin.mockResolvedValue(
      loginResult({ username: "alice", provider: "oidc" }),
    );
    const store = useAuthStore();

    await expect(store.completeRedirectLogin("code", "st-1")).resolves.toBe("/chat/abc");

    expect(api.completeLogin).toHaveBeenCalledWith("oidc", "code", "st-1");
    expect(store.isAuthenticated).toBe(true);
    // 浏览器侧不保存任何凭据
    expect(sessionStorage.getItem("token")).toBeNull();
    expect(localStorage.getItem("token")).toBeNull();
    expect(pendingRedirect()).toBeNull();
  });

  it("completeRedirectLogin：state 对不上 → 拒绝，不换凭据，并清掉暂存", async () => {
    sessionStorage.setItem(
      "auth.redirect",
      JSON.stringify({ methodId: "oidc", state: "st-1", redirectAfter: "/" }),
    );
    const store = useAuthStore();

    await expect(store.completeRedirectLogin("code", "forged")).rejects.toThrow("ui.login.redirectStateMismatch");

    expect(api.completeLogin).not.toHaveBeenCalled();
    expect(store.isAuthenticated).toBe(false);
    expect(pendingRedirect()).toBeNull();
  });

  it("completeRedirectLogin：暂存丢失（回调落在了别的标签页）→ 拒绝", async () => {
    const store = useAuthStore();

    await expect(store.completeRedirectLogin("code", "st-1")).rejects.toThrow();
    expect(api.completeLogin).not.toHaveBeenCalled();
  });

  it("logout 清掉跳转暂存并调用服务端清除 Cookie", async () => {
    sessionStorage.setItem("auth.redirect", "{}");
    api.logout.mockResolvedValue({ success: true });
    const store = useAuthStore();

    await store.logout();

    expect(api.logout).toHaveBeenCalledTimes(1);
    expect(pendingRedirect()).toBeNull();
    expect(store.isAuthenticated).toBe(false);
  });
});
