import { describe, it, expect, beforeEach, vi } from "vitest";

/**
 * 全局认证错误处理（401 → 跳登录页）
 *
 * 关键回归：整页加载时路由要等目标页组件加载完才完成首次导航，在那之前
 * router.currentRoute 一直是初始值 "/"。判断「现在在哪个页面」必须读 window.location，
 * 否则会出现两个问题：
 * - 受保护深链接的冷加载被 401 打断后，redirect 只剩 "/"，登录完回不到原页面；
 * - 外部登录的回调页被 401 打断，地址里的一次性授权码丢失，用户永远登录不上。
 */

const hoisted = vi.hoisted(() => {
  const listeners = new Map<string, Array<(event: any) => void>>();
  const g = globalThis as any;
  g.window = {
    location: { pathname: "/", search: "", hash: "" },
    addEventListener: (type: string, fn: (event: any) => void) => {
      listeners.set(type, [...(listeners.get(type) ?? []), fn]);
    },
  };
  return { listeners };
});

vi.mock("vue-router", () => ({ useRouter: () => null }));

import { initGlobalErrorHandler, triggerAuthRedirect } from "./globalErrorHandler";

/** history 模式（Web）的页面地址 */
function setPage(pathname: string, search = "") {
  (window as any).location = { pathname, search, hash: "" };
}

/** hash 模式（Electron）的页面地址 */
function setHashPage(hash: string) {
  (window as any).location = { pathname: "/index.html", search: "", hash };
}

function makeRouter(currentFullPath = "/") {
  return {
    replace: vi.fn(),
    currentRoute: { value: { fullPath: currentFullPath, name: undefined } },
  } as any;
}

describe("globalErrorHandler 认证跳转", () => {
  beforeEach(() => {
    hoisted.listeners.clear();
  });

  it("普通页面上的 401：跳登录页，并带上当前页面地址（含查询串）作为 redirect", () => {
    setPage("/chat/abc", "?tab=files");
    const router = makeRouter("/chat/abc?tab=files");

    initGlobalErrorHandler(router);
    triggerAuthRedirect();

    expect(router.replace).toHaveBeenCalledWith({
      name: "Login",
      query: { redirect: "/chat/abc?tab=files" },
    });
  });

  it("路由尚未完成首次导航：按页面地址而不是 currentRoute 的初始值判断与记录", () => {
    setPage("/chat/abc");
    const router = makeRouter("/"); // 组件代码块还在加载

    initGlobalErrorHandler(router);
    triggerAuthRedirect();

    expect(router.replace).toHaveBeenCalledWith({
      name: "Login",
      query: { redirect: "/chat/abc" },
    });
  });

  it("外部登录回调页的冷加载：不跳转（地址里的一次性授权码不能丢）", () => {
    setPage("/auth/callback", "?code=code-1&state=st-1");
    const router = makeRouter("/");
    initGlobalErrorHandler(router);

    triggerAuthRedirect();

    expect(router.replace).not.toHaveBeenCalled();
  });

  it("登录页上不再跳转（避免循环）", () => {
    setPage("/login", "?redirect=/chat/abc");
    const router = makeRouter("/login?redirect=/chat/abc");
    initGlobalErrorHandler(router);

    triggerAuthRedirect();

    expect(router.replace).not.toHaveBeenCalled();
  });

  it("路由已到登录页但地址还没提交：同样不重复跳转", () => {
    setPage("/chat/abc");
    const router = makeRouter("/login?redirect=/chat/abc");
    router.currentRoute.value.name = "Login";
    initGlobalErrorHandler(router);

    triggerAuthRedirect();

    expect(router.replace).not.toHaveBeenCalled();
  });

  it("401 连发：登录导航在途时只跳一次，settle 后可再次触发", async () => {
    setPage("/chat/abc");
    let resolveNav!: () => void;
    const navigation = new Promise<void>((resolve) => {
      resolveNav = resolve;
    });
    const router = {
      replace: vi.fn(() => navigation),
      currentRoute: { value: { fullPath: "/chat/abc", name: undefined } },
    } as any;
    initGlobalErrorHandler(router);

    triggerAuthRedirect();
    triggerAuthRedirect();
    expect(router.replace).toHaveBeenCalledTimes(1);

    resolveNav();
    await navigation;
    await Promise.resolve();

    triggerAuthRedirect();
    expect(router.replace).toHaveBeenCalledTimes(2);
  });

  it("后端等待页上不跳转（冷启动的 401 是后端未就绪所致，守卫会在就绪后处理）", () => {
    setPage("/empty", "?redirect=%2Fchat%2Fabc");
    const router = makeRouter("/empty?redirect=%2Fchat%2Fabc");
    initGlobalErrorHandler(router);

    triggerAuthRedirect();

    expect(router.replace).not.toHaveBeenCalled();
  });

  it("hash 模式（Electron）：从 hash 里取页面地址", () => {
    setHashPage("#/chat/abc?tab=files");
    const router = makeRouter("/chat/abc?tab=files");
    initGlobalErrorHandler(router);
    triggerAuthRedirect();
    expect(router.replace).toHaveBeenCalledWith({
      name: "Login",
      query: { redirect: "/chat/abc?tab=files" },
    });

    router.replace.mockClear();
    setHashPage("#/auth/callback?code=code-1&state=st-1");
    triggerAuthRedirect();
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("路由实例未初始化时不抛错", () => {
    setPage("/chat/abc");
    expect(() => triggerAuthRedirect()).not.toThrow();
  });

  it("未处理的认证错误会触发跳转并抑制默认告警；其它错误不处理", () => {
    setPage("/chat/abc");
    const router = makeRouter("/chat/abc");
    initGlobalErrorHandler(router);
    const onUnhandled = hoisted.listeners.get("unhandledrejection")!;
    expect(onUnhandled).toHaveLength(1);

    const authEvent = { reason: { isAuthError: true }, preventDefault: vi.fn() };
    onUnhandled[0](authEvent);
    expect(authEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(router.replace).toHaveBeenCalledTimes(1);

    router.replace.mockClear();
    const otherEvent = { reason: new Error("disk full"), preventDefault: vi.fn() };
    onUnhandled[0](otherEvent);
    expect(otherEvent.preventDefault).not.toHaveBeenCalled();
    expect(router.replace).not.toHaveBeenCalled();
  });
});
