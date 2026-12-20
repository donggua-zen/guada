/**
 * 插件市场服务：官网索引透传 + 一键安装 + 安装计数上报。
 *
 * 设计要点：
 * - 索引数据来自官网（默认 ai.dingd.cn/api/plugin-market），只做透传与缓存；
 *   官网不可达时 list/tags 返回空数据（不抛错），前端展示空态，
 *   本地插件功能不受任何影响；只有安装这类"必须拿到索引"的操作才报错；
 * - 安装不引入新分发协议：从索引取 source.install，直接走
 *   ExternalPluginLoader.installPluginJob（github:/gitee:/git: 浅克隆）；
 * - 安装源做协议白名单校验（isSafeInstallSource），索引被篡改也不会把
 *   任意 URL 送进 git clone；
 * - 安装成功后向官网上报计数，静默失败（市场统计，不阻塞用户）。
 */
import { Injectable, Logger } from "@nestjs/common";
import * as fs from "fs";
import * as path from "path";
import { fetchMarketJson, MarketFetchError } from "../../../common/http/market-http.client";
import { ExternalPluginLoader } from "../external/external-plugin-loader";
import {
  marketListUrl,
  marketDetailUrl,
  marketTagsUrl,
  marketInstallReportUrl,
  marketHostPolicy,
} from "./market-source";
import {
  isSafeInstallSource,
  type MarketListResponse,
  type MarketPlugin,
  type MarketPluginDetail,
  type MarketTag,
} from "./market.types";

/** 列表缓存秒数：索引数据变化不频繁，避免每次打开市场都打官网 */
const LIST_CACHE_MS = 60_000;

interface ListCache {
  key: string;
  at: number;
  data: MarketListResponse;
}

@Injectable()
export class PluginMarketService {
  private readonly logger = new Logger(PluginMarketService.name);
  private listCache: ListCache | null = null;
  private inFlight: { key: string; promise: Promise<MarketListResponse> } | null = null;

  constructor(private readonly externalLoader: ExternalPluginLoader) {}

  /**
   * 拉取市场列表（分页 + keyword + tag + sort），60s 内存缓存。
   * 官网不可达 → 返回空分页（不抛错），前端空态可重试。
   * sort：热度（downloads）/ 发布时间（recent）/ 名称（name）；缺省由官网默认排序决定。
   */
  async list(params: {
    page?: number;
    pageSize?: number;
    keyword?: string;
    tag?: string;
    lang?: string;
    sort?: string;
  }): Promise<MarketListResponse> {
    const page = Math.max(1, params.page ?? 1);
    const pageSize = Math.min(Math.max(1, params.pageSize ?? 12), 50);
    const keyword = (params.keyword ?? "").trim();
    const tag = (params.tag ?? "").trim();
    // 排序白名单：只透传官网认识的几种，脏值直接忽略（也不让它污染缓存 key）
    const rawSort = String(params.sort ?? "").trim();
    const sort = ["downloads", "recent", "name"].includes(rawSort) ? rawSort : "";
    // 标签是成对存储的（`安全:zh` / `Security:en`），官网按 lang 返回对应语言
    const lang = params.lang === "en" ? "en" : "zh";
    const key = JSON.stringify({ page, pageSize, keyword, tag, lang, sort });

    const now = Date.now();
    if (this.listCache && this.listCache.key === key && now - this.listCache.at < LIST_CACHE_MS) {
      return this.listCache.data;
    }
    // 只在同一查询并发时才复用 in-flight：切换排序/标签时旧请求不能顶替新结果
    if (this.inFlight && this.inFlight.key === key) return this.inFlight.promise;

    const query = new URLSearchParams({
      page: String(page),
      pageSize: String(pageSize),
      lang,
    });
    if (keyword) query.set("keyword", keyword);
    if (tag) query.set("tag", tag);
    if (sort) query.set("sort", sort);

    const promise = this.fetchJson<MarketListResponse>(`${marketListUrl()}?${query.toString()}`)
      .then((data) => {
        this.listCache = { key, at: Date.now(), data };
        return data;
      })
      .catch((err: Error) => {
        this.logger.warn(`插件市场索引不可达，返回空列表: ${err.message}`);
        return {
          items: [],
          pagination: { page, pageSize, total: 0, totalPages: 0 },
        } satisfies MarketListResponse;
      })
      .finally(() => {
        if (this.inFlight?.promise === promise) this.inFlight = null;
      });
    this.inFlight = { key, promise };
    return promise;
  }

  /** 拉取插件详情；官网不可达或 id 非法 → null */
  async detail(id: string, lang?: string): Promise<MarketPluginDetail | null> {
    if (!this.isValidMarketId(id)) return null;
    const l = lang === "en" ? "en" : "zh";
    try {
      return await this.fetchJson<MarketPluginDetail>(
        `${marketDetailUrl(id)}&lang=${l}`,
      );
    } catch {
      return null;
    }
  }

  /** 标签聚合；官网不可达 → 空数组（前端 chips 行直接隐藏） */
  async tags(lang?: string): Promise<MarketTag[]> {
    const l = lang === "en" ? "en" : "zh";
    try {
      const data = await this.fetchJson<{ tags: MarketTag[] }>(
        `${marketTagsUrl()}?lang=${l}`,
      );
      return Array.isArray(data?.tags) ? data.tags : [];
    } catch {
      return [];
    }
  }

  /**
   * 把市场条目的安装源解析成「版本锁定」形式：`<base>#v<version>`。
   *
   * 规范：仓库每次发布打不可变 tag `v{manifest.version}`；市场索引只存仓库基地址
   * （不带 #ref），安装时按版本落到具体 tag —— 同一个版本永远对应同一份代码。
   * 条目没有 latest.version 时退化为原 install（不带 ref 即默认分支）。
   */
  private resolveVersionedSource(
    plugin: MarketPluginDetail,
    version?: string,
  ): { install: string; version: string | null } {
    const base = String(plugin.source.install).split("#")[0];
    const raw = String(version || plugin.latest?.version || "").trim();
    const normalized = raw.replace(/^v/i, "");
    if (!normalized) return { install: plugin.source.install, version: null };
    return { install: `${base}#v${normalized}`, version: normalized };
  }

  /**
   * 从市场一键安装：按 id 查索引 → 解析版本 tag → 复用既有安装任务。
   * 返回 jobId 供前端轮询 install-log（与手动安装一致）。
   * overwrite：同 id 已安装时覆盖安装（市场「重新安装」按钮）。
   * version：装指定版本（缺省 latest.version）。
   */
  async installFromMarket(
    id: string,
    options?: { overwrite?: boolean; useMirror?: boolean; version?: string },
  ): Promise<{ jobId: string; source: string }> {
    if (!this.isValidMarketId(id)) {
      throw new Error(`无效的插件 id: ${id}`);
    }
    const plugin = await this.detail(id);
    if (!plugin?.source?.install) {
      throw new Error(`市场索引中找不到插件或缺少安装源: ${id}`);
    }
    const { install, version } = this.resolveVersionedSource(
      plugin,
      options?.version,
    );
    if (!isSafeInstallSource(install)) {
      throw new Error(`插件 ${id} 的安装源不受支持: ${install}`);
    }
    const { jobId } = await this.externalLoader.installPluginJob(install, {
      overwrite: options?.overwrite,
      useMirror: options?.useMirror,
      expectVersion: version ?? undefined,
    });
    return { jobId, source: install };
  }

  /**
   * 市场来源插件的更新：查索引 latest.version → 装 `#v{latest}`。
   *
   * 与 updatePluginJob（读 .gd-source 重装同一个源）的区别：
   * 锁版本后 .gd-source 里是旧 tag（`#v0.1.0`），跟它走永远停在旧版；
   * 市场来源的插件应当由索引告诉客户端「最新版本是哪一版」。
   *
   * 非市场来源（local: / dev / 别的 fork）→ 返回 null，调用方走 updatePluginJob。
   */
  async updateFromMarket(
    id: string,
    options?: { useMirror?: boolean },
  ): Promise<{ jobId: string; source: string } | null> {
    if (!this.isValidMarketId(id)) return null;
    const dir = this.externalLoader.getPluginPath(id);
    if (!dir) return null;
    let recorded = "";
    try {
      recorded = (
        await fs.promises.readFile(path.join(dir, ".gd-source"), "utf-8")
      ).trim();
    } catch {
      return null;
    }
    if (!recorded) return null;

    const plugin = await this.detail(id);
    if (!plugin?.source?.install || !plugin.latest?.version) return null;
    // 只接管「同一个仓库基地址」的安装：手动装了别的 fork 的，不抢它的分发源
    if (recorded.split("#")[0] !== String(plugin.source.install).split("#")[0]) {
      return null;
    }

    return await this.installFromMarket(id, {
      overwrite: true,
      useMirror: options?.useMirror,
      version: plugin.latest.version,
    });
  }

  /** 安装成功后上报计数（fire-and-forget，静默失败） */
  reportInstall(id: string): void {
    if (!this.isValidMarketId(id)) return;
    // fetchMarketJson 只支持 GET；计数接口是 POST，目标为白名单官网域名，
    // 用原生 fetch 短超时直发，失败静默（市场统计不阻塞用户）。
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    void fetch(marketInstallReportUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
      signal: controller.signal,
    })
      .catch(() => {
        /* 计数上报失败不影响用户 */
      })
      .finally(() => clearTimeout(timer));
  }

  /** 市场服务是否可达（轻探测：tags 接口最小） */
  async ping(): Promise<{ ok: boolean }> {
    try {
      const tags = await this.tags();
      return { ok: tags.length > 0 };
    } catch {
      return { ok: false };
    }
  }

  // ------------------------------------------------------------------

  /** 市场 id 合法性：与官网收录 id 同规则 */
  private isValidMarketId(id: string): boolean {
    return typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id);
  }

  private async fetchJson<T>(url: string): Promise<T> {
    try {
      return await fetchMarketJson<T>(url, marketHostPolicy());
    } catch (err) {
      if (err instanceof MarketFetchError) {
        this.logger.warn(`插件市场请求失败 (${err.code}): ${err.message}`);
        throw new Error(`插件市场暂不可用（${err.code}）`);
      }
      throw err;
    }
  }
}

// re-export 便于 controller 引用
export type { MarketPlugin };
