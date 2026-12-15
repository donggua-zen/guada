import { createApp } from "vue";

import App from "./App.vue";
import {
  createRouter,
  createWebHistory,
  createWebHashHistory,
} from "vue-router";
import { createPinia } from "pinia";
import { isSafeRedirectTarget, useAuthStore } from "./stores/auth";
import { useLayoutStore } from "./stores/layout";
import { NEW_SESSION_ID, ASSISTANT_SESSION_ID } from "@/constants";
import NProgress from "nprogress";

import "./tailwind.css";
import "./style.css";
// KaTeX 公式样式（含字体 @font-face）。排在 markdown.css 之前，
// 让本项目的排版规则可以覆盖 KaTeX 的默认间距。
import "katex/dist/katex.min.css";
// markdown 排版全局样式：对话流、插件文档、知识库详情等所有 v-html markdown 消费方共用。
// 必须排在 style.css 之后（token 定义在 style.css），且排在 highlight.js 主题之前，
// 与历史注入顺序一致（同优先级选择器由后者胜出，我们依赖更高优先级而非顺序，保持不动）。
import "./assets/markdown.css";
import "highlight.js/styles/foundation.css";
import "nprogress/nprogress.css";

import { apiService } from "@/services/ApiService";
import * as Vue from "vue";
import { reactive, watch } from "vue";
import "@/services/plugin-loader";
import { registerUiPrimitives } from "@/components/ui/register";
import { tooltipDirective } from "@/directives/tooltip";
import { initGlobalErrorHandler } from "@/utils/globalErrorHandler";
// 设备像素网格：CSS 需要 1/dpr 才能把卡片底边吸附到设备像素上（防输入区底部半行泄漏）
import { initDevicePixelGrid } from "@/utils/devicePixelGrid";
import { installPerfGlobal } from "@/utils/perf";
import {
  backendReady,
  backendError,
  isElectron,
} from "@/composables/useBackendStatus";
import { rememberSettingsReturnPath } from "@/composables/settingsReturn";
import { i18n } from "./locales";

// 亚像素自检（仅 dev）：控制台执行 __subpixelAudit() 扫描小数几何。
// 生产构建下 import.meta.env.DEV 被静态替换为 false，分支连同动态 import 一起被消除。
if (import.meta.env.DEV) {
  import("@/utils/devSubpixelAudit").then(({ installSubpixelAudit }) => installSubpixelAudit());
}

// 平台标记挂到 <html>：布局按平台差异处理
// （Windows 自绘按钮并入面板首行；Linux 独立标题栏；Web/Mac 沿用各自的卡片几何）
// 注意：classList.add 不接受空格分隔的多个类名（会抛 InvalidCharacterError），
// 所以多标记要用数组展开。
const platformClasses = isElectron
  ? window.electronAPI?.platform === "darwin"
    ? ["platform-mac"]
    : window.electronAPI?.platform === "linux"
      // 保留 platform-win 共享基础样式；platform-linux 区分独立标题栏布局。
      ? ["platform-win", "platform-linux"]
      : ["platform-win"]
  : ["platform-web"];
document.documentElement.classList.add(...platformClasses);

// 设备像素网格变量：挂载前写入，首帧即是吸附后的几何（避免首屏一次重排）
initDevicePixelGrid();

// 页面刷新标志：首次导航向服务端确认会话（凭 HttpOnly Cookie），后续路由切换用内存标记
let isInitialPageLoad = true;

// Electron 环境下：同步查询后端是否就绪，在 Vue 挂载前确定初始值（防刷新闪烁）。
// API 与资源都走同源相对路径（打包版由 guada-app:// 协议代理注入 Cookie），
// 前端不再需要知道后端动态端口，也不再设置 baseURL。
if (isElectron && window.electronAPI?.getBackendStatusSync) {
  const status = window.electronAPI.getBackendStatusSync();
  backendReady.value = status.ready;
}

// 配置 NProgress
NProgress.configure({
  easing: "ease-in-out",
  speed: 1000,
  showSpinner: false,
  trickle: true,
  trickleSpeed: 200,
  minimum: 0.08,
  // 在 Electron 环境下完全禁用进度条
  disabled: isElectron,
});

const routes = [
  {
    path: "/",
    component: () => import("./components/MainLayout.vue"),
    children: [
      {
        path: "",
        name: "Home",
        redirect: `/chat/${NEW_SESSION_ID}`,
      },
      {
        path: "chat/:sessionId?",
        name: "Chat",
        meta: { titleKey: "common.route.chat", requiresAuth: true },
        component: () => import("./components/chat/ChatPage.vue"),
        // 助理固定会话只走 /assistant（带通道/设置等专属操作），普通聊天路由重定向
        beforeEnter: (to) =>
          to.params.sessionId === ASSISTANT_SESSION_ID
            ? { name: "Assistant" }
            : true,
      },
      {
        // 个人助理：固定会话入口，复用 ChatPage 的聊天/工作区能力
        path: "assistant",
        name: "Assistant",
        meta: { titleKey: "common.route.assistant", requiresAuth: true },
        component: () => import("./components/assistant/AssistantPage.vue"),
        // 实验功能：实验室开关（settings 的 lab 分组）关闭时回到新建任务
        beforeEnter: () =>
          useLayoutStore().labAssistantEnabled
            ? true
            : { name: "Chat", params: { sessionId: NEW_SESSION_ID } },
      },
      {
        path: "agents/:tab?",
        name: "Agents",
        meta: { titleKey: "common.route.agents", requiresAuth: true },
        component: () => import("./components/agents/AgentsPage.vue"),
      },
      {
        path: "bots/:tab?",
        name: "Bots",
        meta: { titleKey: "common.route.bots", requiresAuth: true },
        component: () => import("./components/bot/BotCenterPage.vue"),
      },
      {
        path: "setting/:tab?",
        name: "SystemSettings",
        meta: { titleKey: "common.route.settings", requiresAuth: true },
        component: () => import("./components/setting/SystemSettings.vue"),
      },
      {
        path: "plugins/:tab?",
        name: "Plugins",
        meta: { titleKey: "common.route.plugins", requiresAuth: true },
        component: () => import("./components/plugins/PluginsPage.vue"),
      },
      {
        path: "knowledge-base/:id?",
        name: "KnowledgeBase",
        meta: { titleKey: "common.route.knowledgeBase", requiresAuth: true },
        component: () =>
          import("./components/knowledge-base/KnowledgeBasePage.vue"),
      },
      {
        path: "scheduler",
        name: "Scheduler",
        meta: { titleKey: "common.route.scheduler", requiresAuth: true },
        component: () => import("./components/scheduler/SchedulerPage.vue"),
      },
      {
        // 插件全页工作台（v3 `main` slot）：/:pluginId/:slotKey?
        path: "plugin-page/:pluginId/:slotKey?",
        name: "PluginPage",
        meta: { titleKey: "common.route.pluginPage", requiresAuth: true },
        component: () => import("./views/PluginPageView.vue"),
      },
      {
        // 模型管理已并入设置页「模型供应商」分区，此路径仅重定向兜底旧链接
        path: "models",
        redirect: "/setting/providers",
      },
    ],
  },
  {
    path: "/login",
    name: "Login",
    meta: { titleKey: "common.route.login" },
    component: () => import("./components/LoginPage.vue"),
  },
  {
    // 外部登录（如 OIDC）的回调落点：公开路由，由页面自己拿 code / state 换凭据
    path: "/auth/callback",
    name: "AuthCallback",
    meta: { titleKey: "common.route.authCallback" },
    component: () => import("./components/AuthCallback.vue"),
  },
  {
    path: "/test",
    name: "Test",
    meta: { title: "UI 测试" },
    component: () => import("./components/test/ui.vue"),
  },
  {
    path: "/forms-test",
    name: "FormsTest",
    meta: { title: "表单控件测试" },
    component: () => import("./components/test/forms.vue"),
  },
  {
    path: "/splitpanes-test",
    name: "SplitpanesTest",
    meta: { title: "Splitpanes 性能测试" },
    component: () => import("./components/test/SplitpanesPerfTest.vue"),
  },
  {
    path: "/simple-test",
    name: "SimpleTest",
    meta: { title: "简单测试" },
    component: () => import("./components/test/SimpleTest.vue"),
  },
  {
    path: "/wf-track-test",
    name: "WorkflowPhaseTrackTest",
    meta: { title: "工作流阶段站条演示" },
    component: () => import("./components/test/workflow-phase-track.vue"),
  },
  {
    path: "/input-test",
    name: "InputTest",
    meta: { title: "Contenteditable 输入测试" },
    component: () => import("./components/test/InputTest.vue"),
  },
  {
    path: "/icon-candidates",
    name: "SidebarIconCandidates",
    meta: { title: "侧边栏图标候选" },
    component: () => import("./components/test/SidebarIconCandidates.vue"),
  },
  {
    path: "/empty",
    name: "Empty",
    component: () => import("./components/BackendWaitingOverlay.vue"),
  },
];

// 根据环境动态选择路由模式
// Electron 环境使用 Hash 模式（file:// 协议不支持 History 模式）
// Web 环境使用 History 模式（URL 更美观）
const router = createRouter({
  history: isElectron ? createWebHashHistory() : createWebHistory(),
  routes,
});

router.beforeEach(async (to, from, next) => {
  // 后端未就绪时重定向到加载页，保存原始目标
  if (!backendReady.value) {
    if (to.path !== "/empty") {
      return next({ path: "/empty", query: { redirect: to.fullPath } });
    }
    return next();
  }

  // 后端就绪后若还在加载页，跳回原始目标（preview 模式除外）
  if (to.path === "/empty") {
    if (to.query.preview) {
      return next();
    }
    const target = to.query.redirect || "/";
    return next(target);
  }

  // 仅在非 Electron 环境下显示进度条
  if (!isElectron) {
    NProgress.start();
  }

  console.log("Navigating to:", to.path);

  const authStore = useAuthStore();

  // 3. 正常的鉴权逻辑
  if (to.meta.requiresAuth) {
    // 首次导航：统一入口决策（向服务端确认 Cookie 会话，或按免密状态自动进入 / 转登录页）
    if (isInitialPageLoad) {
      isInitialPageLoad = false;
      const entry = await authStore.ensureEntry();
      if (entry === "login") {
        return next("/login");
      }
      // 'entered' 正常进入；'unavailable'（后端暂不可达）也放行，
      // 由页面内请求自行报连接错误——绝不因查询失败误判为"需要密码"。
      return next();
    }

    // 后续路由切换：只读内存里的进入标记，不重复调用 API
    // 会话过期由页面内具体 API 请求自行验证（401 会统一触发跳转）
    if (!authStore.isAuthenticated) {
      return next("/login");
    }
  }

  // 免密模式的反向守卫：已免密则不允许停留在登录页，自动进入并重定向。
  // 这同时兜住 401 全局跳转与"退出登录"落入 /login 的情况，避免被锁在门外。
  if (to.name === "Login") {
    // 已知需要登录且内存里没有有效会话（典型：刚被 401 踢过来）：直接展示登录页，
    // 不再探测。否则弱网下每个 401 都要等一轮 15s×3 的 status/profile 请求，
    // 用户看到的就是"刷新了 N 久才回到登录页"。
    const knownLoggedOut =
      !authStore.isAuthenticated && authStore.authStatus?.authRequired === true;

    if (!knownLoggedOut) {
      const entry = await authStore.ensureEntry();
      // 只有真正确认进入才反向跳回；'unavailable'（探测无法判断）必须留在登录页，
      // 否则会和 401 跳转形成"应用 ⇄ 登录页"的死循环。
      if (entry === "entered" && authStore.isAuthenticated) {
        isInitialPageLoad = false;
        const rawTarget = to.query.redirect;
        const target =
          typeof rawTarget === "string" &&
          isSafeRedirectTarget(rawTarget) &&
          rawTarget !== "/empty"
            ? rawTarget
            : "/";
        return next(target);
      }
    }
  }

  next();
});

// 「返回应用」不接受这些来源：设置页自身、登录/加载页，以及只做重定向的旧入口
const NON_RETURNABLE_ROUTE_NAMES = new Set([
  "SystemSettings",
  "Login",
  "Empty",
  "Home",
]);
const NON_RETURNABLE_PATHS = new Set(["/models"]);

// 全局后置守卫
router.afterEach((to, from) => {
  // 仅在非 Electron 环境下结束进度条
  if (!isElectron) {
    NProgress.done();
  }

  // 记录进入设置页前所在的应用内路由（会话/Tab/查询参数），
  // 供「返回应用」原样恢复，而不是固定落到新建会话页。
  if (
    to.name === "SystemSettings" &&
    from.name &&
    !NON_RETURNABLE_ROUTE_NAMES.has(from.name) &&
    !NON_RETURNABLE_PATHS.has(from.path)
  ) {
    rememberSettingsReturnPath(from.fullPath);
  }
});

// 懒加载 chunk 失败时 afterEach 不会触发，进度条会一直卡在顶部
router.onError(() => {
  if (!isElectron) {
    NProgress.done();
  }
});

const app = createApp(App);
// 性能统计（默认关闭）：?perf=1 / localStorage['gd:perf']='1' / 控制台 __gdPerf.enable()
installPerfGlobal();
// Vue 组件阶段 measure（<TurnItem> mount/render/patch）默认关闭：
// 每个组件都会生成 mark/measure，31 回合列表实测让 session.listMount 从 ~0.87s 涨到 ~2.79s。
// 需要归因时：localStorage['gd:vue-perf']='1' + 刷新；用完 removeItem 后刷新。
const vuePerfEnabled = (() => {
  try {
    return localStorage.getItem("gd:vue-perf") === "1";
  } catch {
    return false;
  }
})();
if (vuePerfEnabled) app.config.performance = true;
// ── 插件运行时共享环境（__GuaDaShared__）──
// runtime：响应式共享数据（用户/会话/语言/主题），插件 UI 可响应式读取
// i18n：插件语言包注册表（{ zh, en } 字典）
window.__GuaDaShared__ = {
  // 共享依赖：主应用同一个 Vue 实例（插件产物从这里取，不 import）。
  // element-plus 已于 2026-11 整体卸载（依赖、样式、组件零残留），
  // 插件产物请改用 Gd* 组件，不要再从本对象读取 element-plus。
  vue: Vue,
  runtime: reactive({
    user: undefined,
    session: { id: undefined, workspaceId: undefined, workspaceName: undefined },
    locale: localStorage.getItem("app-language") || "zh-CN",
    theme: "dark",
    dev: import.meta.env.DEV,
  }),
  i18n: {
    dictionaries: new Map(),
    register(pluginId, messages) {
      this.dictionaries.set(pluginId, messages);
      return () => this.dictionaries.delete(pluginId);
    },
    t(pluginId, key, params) {
      const dict = this.dictionaries.get(pluginId);
      const lang = window.__GuaDaShared__?.runtime?.locale;
      const table = (dict && (dict[lang] || dict.en)) || {};
      let text = table[key] ?? key;
      if (params) for (const [k, v] of Object.entries(params)) text = text.replace(`{${k}}`, v);
      return text;
    },
  },
  // apiService 实例（含 _request 和所有领域 API 方法）
  pluginApi: apiService,
};
const pinia = createPinia();

app.use(pinia);
app.use(router);
app.use(i18n);
// 插件 UI 原语全局注册：让插件产物运行时能 resolveComponent('GdXxx')
registerUiPrimitives(app);
// 轻量 tooltip 指令：直接挂到真实元素，不产生 wrapper；复用 components/ui/tooltip.ts 单例
app.directive("tooltip", tooltipDirective);

// 用户信息同步到插件运行时（__GuaDaShared__.runtime.user），登录/登出自动更新
const authStore = useAuthStore(pinia);
watch(
  () => authStore.user,
  (user) => {
    window.__GuaDaShared__.runtime.user = user;
  },
  { immediate: true },
);

// 初始化全局错误处理器（在 router 挂载后）
initGlobalErrorHandler(router);

// 启动设置（browser / appearance / pet / lab）由 MainLayout 挂载时的
// layoutStore.loadBootSettings() 一次取回。Electron 冷启动时页面停在 /empty，
// 后端就绪后主界面才挂载，天然满足「后端就绪后再发请求」。

// 后端未就绪时才注册异步等待（已就绪说明是刷新场景，无需再监听）
if (isElectron && !backendReady.value && window.electronAPI?.waitBackendReady) {
  // 超时保护：60 秒后显示错误
  const timeoutId = setTimeout(() => {
    if (!backendReady.value) {
      backendError.value = "后端启动超时，请检查后端进程或重启应用";
    }
  }, 60000);

  window.electronAPI.waitBackendReady().then(async (data) => {
    clearTimeout(timeoutId);
    if (backendError.value) return; // 已显示超时错误，不再覆盖
    if (data.port) {
      console.log(` 后端已就绪，端口: ${data.port}`);
      // API 走同源相对路径（桌面由 guada-app:// 协议代理），无需设置 baseURL
      await ensureThemeReady();
      backendReady.value = true;
      // 如果当前在加载页，跳回原始目标
      if (router.currentRoute.value.path === "/empty") {
        const redirect = router.currentRoute.value.query.redirect || "/";
        router.replace(typeof redirect === "string" ? redirect : "/");
      }
    } else {
      console.error("❌ 后端启动失败:", data.error);
      backendError.value = data.error || "后端启动失败";
    }
  });
}

// ── 主题就绪前置（防首帧主题闪烁）──
// 挂载前预取插件 slots+themes 清单，将插件主题注册进响应式注册表；
// useTheme 顶层 applyThemePreset 对持久化的插件主题 id 会先置 pending，
// 清单到达后由 themeRegistryVersion watch 自动补应用。
// 冷启动（后端未就绪）时 init 失败被内部 catch 吞掉，用户停留在品牌加载页
// （/empty）；后端就绪后由 waitBackendReady 回调（上方 333-358）在跳回
// 主页面之前 await 本函数补拉清单，首帧仍为正确主题。
const ensureThemeReady = async () => {
  try {
    const { usePluginSlots } = await import("@/stores/pluginSlots");
    // 弱网/回前台时 /plugins/slots 可能挂到全局 60s，不能让它一直挡着首屏。
    // 超时后先挂载，清单到达时 themeRegistryVersion watch 会补应用。
    await Promise.race([
      usePluginSlots(pinia).init(),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
  } catch (e) {
    console.warn("[theme] plugin slots init failed, degrade to default theme", e);
  }
};

if (isElectron) {
  ensureThemeReady().then(() => {
    app.mount("#app");
  });
} else {
  // Web 模式：同样在挂载前注册插件主题（后端未就绪时 init 失败被内部 catch，
  // 主题由 useTheme 运行时补应用），不阻塞首屏
  ensureThemeReady().then(() => {
    app.mount("#app");
  });
}