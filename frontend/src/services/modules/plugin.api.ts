import type { ApiContext } from "./api-context";
import type { GuaDaSharedRuntime } from "@/types/plugin-runtime";
import type { ThemeManifest } from "@/services/theme-runtime";

/** /plugins/slots 的条目（与 stores/pluginSlots 的 SlotItem 同构） */
export interface PluginSlotItem {
  pluginId: string
  /** 组件标识：'builtin:<key>' 走内置 import map，其余按插件产物文件名解析 */
  component: string
  order: number
  mode?: string
  /** 加载策略：immediate 预载 / lazy 首次渲染加载 */
  loadMode?: "immediate" | "lazy"
  props?: Record<string, unknown>
  meta?: Record<string, unknown>
  /** 插件资源版本号，拼静态资源 URL 用 */
  rev?: string
  /** 插件 manifest 图标的 mtime rev */
  iconRev?: string
  /** 前端产物目录（相对插件根，缺省 frontend/dist） */
  assetDir?: string
}

export interface ConfigField {
  key: string;
  label: string;
  type:
    | "text"
    | "password"
    | "number"
    | "select"
    | "textarea"
    | "boolean"
    | "provider"
    | "segmented";
  required?: boolean;
  /** 缺省值（插件自定义，形状随字段类型变化） */
  default?: unknown;
  placeholder?: string;
  description?: string;
  showIf?:
    | { field: string; equals: unknown }
    | { anyOf: Array<{ field: string; equals: unknown }> };
  /** select / segmented 选项；provider 字段由宿主注入可用供应商 */
  options?: { label: string; value: unknown; baseUrl?: string }[];
  /** 文本字段占位提示来源：providerBaseUrl = 按所选供应商推导的基地址 */
  placeholderFrom?: "providerBaseUrl";
}

export interface AttachmentTypeInfo {
  id: string;
  label: string;
  icon: string;
  pluginId: string;
}

export interface AttachmentItem {
  id: string;
  name: string;
  description?: string;
  meta?: Record<string, unknown>;
}

export interface PluginAttachmentList {
  typeId: string;
  items: AttachmentItem[];
}

export interface UiPageInfo {
  id: string;
  area: string;
  group: string;
  tab: string;
  icon: string;
  component: string;
  pluginId: string;
  order: number;
}

/** 插件主题清单条目（/plugins/slots 的 themes[]，由插件 frontend/dist 下发） */
export interface PluginThemeManifest {
  id: string;
  name: string;
  primaryColor: string;
  secondaryColor: string;
  mode?: "light" | "dark" | "all";
  pluginId: string;
  /** CSS 文件名，相对插件 frontend/dist */
  cssFile: string;
  /** 亮/暗分文件（富主题） */
  cssFiles?: { light?: string; dark?: string };
  /** 富主题运行时脚本 */
  runtimeScript?: string;
  /** 富主题资源目录 */
  assetBase?: string;
  /** 富主题 body 作用域属性 */
  bodyAttribute?: string;
  /** 富主题设置项 */
  settings?: ThemeManifest["settings"];
  /** 主题预览图 */
  preview?: { light?: string; dark?: string };
  /** 是否接管背景 */
  ownsBackground?: boolean;
  /** 推荐主题 */
  recommendedThemes?: string[];
  /** 资源版本号，拼静态资源 URL 用 */
  rev?: string;
}

export interface PluginApi {
  getAttachmentTypes(): Promise<AttachmentTypeInfo[]>;
  getPluginAttachments(pluginId: string): Promise<PluginAttachmentList[]>;
  getPluginUiPages(area?: string): Promise<UiPageInfo[]>;
  /** 获取所有插件的 slot 注册清单（v2 插件 UI）与插件主题清单 */
  getPluginSlots(): Promise<{
    slots: Record<string, PluginSlotItem[]>;
    themes?: PluginThemeManifest[];
    /** v2.2：皮肤注册表 */
    skins?: unknown[];
  }>;
  /** 调用插件后端 RPC 方法（args/返回值形状由插件自定义） */
  call(pluginId: string, method: string, args?: unknown): Promise<unknown>;
  /** 获取共享运行时上下文（用户/会话等基础信息，形状 = plugin-runtime.d.ts 的共享 reactive） */
  getSharedContext(): Promise<{
    user: GuaDaSharedRuntime['user'];
    session: GuaDaSharedRuntime['session'];
  }>;
  /** 插件键值存储（值形状由插件自定义，动态结构） */
  getPluginData(pluginId: string): Promise<Record<string, unknown>>;
  setPluginData(pluginId: string, key: string, value: unknown): Promise<{ success: boolean }>;
  deletePluginData(pluginId: string, key: string): Promise<{ success: boolean }>;
  /**
   * ⚠️ 已注释：与 settings.api.ts 的同名方法重复（同一端点 POST /plugins/query）。
   * ApiService.ts:326 的 Object.assign 里 pluginApi 排在 settingsApi 之后，
   * 本版本会覆盖 settings.api.ts 的带参版本（config?, lang?），
   * 导致 AgentSettingPanel / LocalTools / SearchSettings 共 4 个调用点传入的
   * config（智能体层工具包过滤）与 lang（NLS 本地化）被静默丢弃。
   * 此处让位给 settings.api.ts 的实现；测试通过后再删除本段。
   */
  // queryPlugins(): Promise<{ plugins: unknown[] }>;
  /** 从分发源安装插件（后台任务，返回 jobId，轮询 install-log 看进度）；useMirror：GitHub 源走镜像加速 */
  installPlugin(source: string, useMirror?: boolean): Promise<{ jobId: string }>;
  /** 查询安装任务日志（假终端） */
  getInstallLog(jobId: string): Promise<{
    log: string[];
    /** 结构化事件（新后端）；旧后端没有时前端回退到 log */
    events?: Array<{
      level?: 'info' | 'warn' | 'error' | 'success' | 'progress';
      text: string;
      detail?: string;
    }>;
    /** 当前安装阶段/源/进度（新后端） */
    progress?: {
      stage?: string;
      code?: string;
      attempt?: {
        index: number;
        total: number;
        kind: 'git' | 'zip';
        label: string;
        viaMirror: boolean;
        timeoutMs: number;
      };
      percent?: number;
      startedAt?: number;
      attemptStartedAt?: number;
      updatedAt?: number;
    };
    done: boolean;
    result?: {
      success: boolean;
      id?: string;
      interrupted?: boolean;
      cancelled?: boolean;
      error?: string;
    };
  }>;
  /** 取消安装任务 */
  cancelInstall(jobId: string): Promise<{ cancelled: boolean }>;
  /** 卸载插件 */
  uninstallPlugin(pluginId: string): Promise<{ success: boolean }>;
  /** 更新插件（git 分发，后台任务，返回 jobId 轮询 install-log）；useMirror：GitHub 源走镜像加速 */
  updatePlugin(pluginId: string, useMirror?: boolean): Promise<{ jobId: string; source: string }>;
  /** 插件更新检查状态（后端定时检查，前端只读） */
  getPluginUpdates(): Promise<PluginUpdatesState>;
  /** 立即检查更新（同步返回检查后的状态） */
  checkPluginUpdates(): Promise<PluginUpdatesState>;
  /** 自动检查开关（落盘在后端） */
  setPluginUpdatesPreference(autoCheck: boolean): Promise<PluginUpdatesState>;
  /** 启用/停用插件 */
  setPluginEnabled(pluginId: string, enabled: boolean): Promise<{ success: boolean }>;
  /** 批量保存插件配置（v2.1 通用配置页；只写 configSchema 声明过的字段） */
  savePluginConfig(
    pluginId: string,
    values: Record<string, unknown>,
  ): Promise<{ success: boolean; updated: string[] }>;
  /** 插件市场列表（官网索引透传，分页/keyword/tag/lang/sort） */
  fetchMarketList(params: {
    page?: number;
    pageSize?: number;
    keyword?: string;
    tag?: string;
    lang?: string;
    sort?: string;
  }): Promise<MarketListResponse>;
  /** 插件市场详情 */
  fetchMarketDetail(id: string, lang?: string): Promise<MarketPluginDetail>;
  /** 插件市场标签聚合 */
  fetchMarketTags(lang?: string): Promise<{ tags: MarketTag[] }>;
  /** 从市场一键安装（返回 jobId，复用 install-log 轮询）；overwrite：已安装时覆盖安装；useMirror：GitHub 源走镜像加速 */
  installFromMarket(
    id: string,
    options?: { overwrite?: boolean; useMirror?: boolean },
  ): Promise<{ jobId: string; source: string }>;
}

/** 一条可升级插件（后端 PluginUpdatesService 比对结果） */
export interface PluginUpdateItem {
  pluginId: string;
  name: string;
  currentVersion: string;
  latestVersion: string;
}

/** 插件更新检查状态（GET /plugins/updates） */
export interface PluginUpdatesState {
  updates: PluginUpdateItem[];
  /** 上次成功检查时间（毫秒时间戳；0 = 从未检查） */
  lastCheckedAt: number;
  checking: boolean;
  autoCheck: boolean;
  /** 最近一次检查的失败原因；失败时保留上次结果 */
  error: string | null;
}

/** 插件市场条目（官网索引序列化形态，见 docs/plugin-market/registry-guide.md） */
export interface MarketPlugin {
  id: string;
  name: string;
  description: string;
  author?: string;
  tags: string[];
  icon?: string | null;
  source: { type: string; ref?: string; install: string };
  repository?: string;
  latest?: {
    version?: string;
    apiVersion?: number;
    channel?: string;
    changelog?: string;
    publishedAt?: string;
  } | null;
  verified: boolean;
  featured: boolean;
  downloads: number;
}

export interface MarketPluginDetail extends MarketPlugin {
  screenshots: string[];
  homepage?: string;
}

export interface MarketListResponse {
  items: MarketPlugin[];
  pagination: { page: number; pageSize: number; total: number; totalPages: number };
}

export interface MarketTag {
  name: string;
  count: number;
}

export const pluginApi: PluginApi = {
  async getAttachmentTypes(this: ApiContext) {
    return await this._request("/plugins/attachment-types");
  },

  async getPluginAttachments(this: ApiContext, pluginId: string) {
    return await this._request(`/plugins/${pluginId}/attachments`);
  },

  async getPluginUiPages(this: ApiContext, area?: string) {
    const q = area ? `?area=${area}` : "";
    return await this._request(`/plugins/ui-pages${q}`);
  },
  async getPluginSlots(this: ApiContext) {
    return await this._request<{
      slots: Record<string, PluginSlotItem[]>;
      themes?: PluginThemeManifest[];
      skins?: unknown[];
    }>("/plugins/slots");
  },

  async call(this: ApiContext, pluginId: string, method: string, args?: unknown) {
    const sessionId = window.__GuaDaShared__?.runtime?.session?.id;
    const workspaceId = window.__GuaDaShared__?.runtime?.session?.workspaceId;
    return await this._request<unknown>(`/plugins/${pluginId}/rpc/${method}`, {
      method: "POST",
      data: { args, sessionId, workspaceId },
    });
  },

  async getSharedContext(this: ApiContext) {
    return {
      user: window.__GuaDaShared__?.runtime?.user,
      session: window.__GuaDaShared__?.runtime?.session,
    };
  },

  async getPluginData(this: ApiContext, pluginId: string) {
    return await this._request<Record<string, unknown>>(`/plugins/${pluginId}/data`);
  },

  async setPluginData(this: ApiContext, pluginId: string, key: string, value: unknown) {
    return await this._request<{ success: boolean }>(`/plugins/${pluginId}/data/${key}`, {
      method: "PUT",
      data: { value },
    });
  },

  async deletePluginData(this: ApiContext, pluginId: string, key: string) {
    return await this._request(`/plugins/${pluginId}/data/${key}`, {
      method: "DELETE",
    });
  },

  // ⚠️ 已注释：重复实现，与接口声明同步停用（原因见 PluginApi.queryPlugins 上方说明）。
  // 实际生效的是 settings.api.ts 的 queryPlugins(config?, lang?)。测试通过后再删除本段。
  // async queryPlugins(this: ApiContext) {
  //   return await this._request("/plugins/query", { method: "POST", data: {} });
  // },

  async installPlugin(this: ApiContext, source: string, useMirror = true) {
    return await this._request("/plugins/install", {
      method: "POST",
      data: { source, useMirror },
    });
  },

  async getInstallLog(this: ApiContext, jobId: string) {
    return await this._request(`/plugins/install-log/${jobId}`);
  },

  async cancelInstall(this: ApiContext, jobId: string) {
    return await this._request(`/plugins/install-cancel/${jobId}`, { method: "POST" });
  },

  async uninstallPlugin(this: ApiContext, pluginId: string) {
    return await this._request(`/plugins/${pluginId}`, { method: "DELETE" });
  },

  async updatePlugin(this: ApiContext, pluginId: string, useMirror = true) {
    return await this._request<{ jobId: string; source: string }>(
      `/plugins/${pluginId}/update`,
      {
        method: "POST",
        data: { useMirror },
      },
    );
  },

  async getPluginUpdates(this: ApiContext) {
    return await this._request<PluginUpdatesState>("/plugins/updates");
  },

  async checkPluginUpdates(this: ApiContext) {
    return await this._request<PluginUpdatesState>("/plugins/updates/check", {
      method: "POST",
      data: {},
    });
  },

  async setPluginUpdatesPreference(this: ApiContext, autoCheck: boolean) {
    return await this._request<PluginUpdatesState>("/plugins/updates/preference", {
      method: "PUT",
      data: { autoCheck },
    });
  },

  async setPluginEnabled(this: ApiContext, pluginId: string, enabled: boolean) {
    return await this._request<{ success: boolean }>("/plugins/global", {
      method: "PUT",
      data: { pluginId, enabled },
    });
  },

  async savePluginConfig(this: ApiContext, pluginId: string, values: Record<string, unknown>) {
    return await this._request<{ success: boolean; updated: string[] }>(
      `/plugins/${pluginId}/config`,
      { method: "PUT", data: { values } },
    );
  },

  async fetchMarketList(this: ApiContext, params) {
    const q = new URLSearchParams();
    if (params.page) q.set("page", String(params.page));
    if (params.pageSize) q.set("pageSize", String(params.pageSize));
    if (params.keyword) q.set("keyword", params.keyword);
    if (params.tag) q.set("tag", params.tag);
    if (params.lang) q.set("lang", params.lang);
    if (params.sort) q.set("sort", params.sort);
    return await this._request<MarketListResponse>(`/plugins/market/list?${q.toString()}`);
  },

  async fetchMarketDetail(this: ApiContext, id: string, lang?: string) {
    const suffix = lang ? `&lang=${encodeURIComponent(lang)}` : "";
    return await this._request<MarketPluginDetail>(
      `/plugins/market/detail?id=${encodeURIComponent(id)}${suffix}`,
    );
  },

  async fetchMarketTags(this: ApiContext, lang?: string) {
    const suffix = lang ? `?lang=${encodeURIComponent(lang)}` : "";
    return await this._request<{ tags: MarketTag[] }>(`/plugins/market/tags${suffix}`);
  },

  async installFromMarket(
    this: ApiContext,
    id: string,
    options?: { overwrite?: boolean; useMirror?: boolean },
  ) {
    return await this._request<{ jobId: string; source: string }>(
      `/plugins/market/install/${encodeURIComponent(id)}`,
      {
        method: "POST",
        data: {
          overwrite: options?.overwrite === true,
          useMirror: options?.useMirror !== false,
        },
      },
    );
  },
};