import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import * as fs from "fs";
import * as path from "path";
import { PluginManager } from "../plugin.manager";
import { PluginMarketService } from "./market.service";
import { EventBusService } from "../../../common/events/event-bus.service";
import { isVersionNewer } from "../../../common/utils/version-compare.util";
import type { MarketPlugin } from "./market.types";

/** 自动检查间隔：6 小时 */
export const PLUGIN_UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface PluginUpdateItem {
  pluginId: string;
  name: string;
  currentVersion: string;
  latestVersion: string;
}

export interface PluginUpdatesState {
  updates: PluginUpdateItem[];
  /** 上次成功检查时间（毫秒时间戳；0 = 从未检查） */
  lastCheckedAt: number;
  checking: boolean;
  autoCheck: boolean;
  /** 最近一次检查的失败原因（成功后清空）；失败时保留上次结果 */
  error: string | null;
}

interface PersistedState {
  updates: PluginUpdateItem[];
  lastCheckedAt: number;
  autoCheck: boolean;
}

/**
 * 插件更新检查（后端为单一真相）。
 *
 * 原理：已安装插件（PluginManager 内存态） × 官网市场索引（PluginMarketService.list，
 * 前端不再拉全量分页）按 pluginId 匹配，用 isVersionNewer(latest, current) 判定可升级。
 * 非市场来源（本地 / dev / 手动 git）没有 latest.version，天然被跳过。
 *
 * 职责：
 *  - 定时：启动后 ensureFresh() + 每 6h 检查一次（后端进程活着就查，不受窗口/节流影响）
 *  - 持久化：结果与开关落盘（userData/plugin-updates.json），重启后角标不闪
 *  - 广播：检查完 eventBus.emit("plugins.updates")，由 session-events 推给所有窗口
 */
@Injectable()
export class PluginUpdatesService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PluginUpdatesService.name);

  private updates: PluginUpdateItem[] = [];
  private lastCheckedAt = 0;
  private autoCheck = true;
  private error: string | null = null;
  private checking = false;
  private inFlight: Promise<PluginUpdatesState> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private bootTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly pluginManager: PluginManager,
    private readonly marketService: PluginMarketService,
    private readonly configService: ConfigService,
    private readonly eventBus: EventBusService,
  ) {}

  onModuleInit(): void {
    this.loadState();
    if (!this.autoCheck) return;
    // 插件由 ExternalPluginLoader.onModuleInit 扫描加载，provider 初始化顺序不保证，
    // 延后几秒再跑首次检查，避免拿到还没加载完的插件列表
    this.bootTimer = setTimeout(() => {
      this.bootTimer = null;
      this.ensureFresh();
    }, 3000);
    this.bootTimer.unref?.();
    this.restartTimer();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.bootTimer) clearTimeout(this.bootTimer);
    this.timer = null;
    this.bootTimer = null;
  }

  getState(): PluginUpdatesState {
    return {
      updates: this.updates,
      lastCheckedAt: this.lastCheckedAt,
      checking: this.checking,
      autoCheck: this.autoCheck,
      error: this.error,
    };
  }

  /** 手动/定时触发的检查；并发调用共用同一个 in-flight promise */
  check(): Promise<PluginUpdatesState> {
    if (this.inFlight) return this.inFlight;
    this.checking = true;
    this.inFlight = (async () => {
      try {
        await this.doCheck();
      } finally {
        this.checking = false;
        this.inFlight = null;
      }
      // 广播与返回值都在 checking=false 之后：否则窗口收到 checking:true 会一直显示「检查中」
      const state = this.getState();
      this.eventBus.emit("plugins.updates", state);
      return state;
    })();
    return this.inFlight;
  }

  /** 距上次成功检查超过 6h（或从未检查）才真正发起 */
  ensureFresh(): void {
    if (!this.lastCheckedAt || Date.now() - this.lastCheckedAt > PLUGIN_UPDATE_CHECK_INTERVAL_MS) {
      void this.check().catch((err) => {
        this.logger.warn(`插件更新检查失败: ${err?.message || err}`);
      });
    }
  }

  /** 切换自动检查：落盘 + 启停定时器；开启时立刻检查一次 */
  async setAutoCheck(value: boolean): Promise<PluginUpdatesState> {
    this.autoCheck = value === true;
    this.persist();
    this.restartTimer();
    if (this.autoCheck) await this.check();
    return this.getState();
  }

  // ── 内部实现 ──

  private async doCheck(): Promise<PluginUpdatesState> {
    try {
      const [installed, market] = await Promise.all([
        this.collectInstalled(),
        this.fetchAllMarket(),
      ]);
      const latestById = new Map<string, string>();
      for (const item of market) {
        const latest = item?.latest?.version;
        if (item?.id && latest) latestById.set(item.id, String(latest));
      }

      const next: PluginUpdateItem[] = [];
      for (const plugin of installed) {
        const current = plugin.version;
        const latest = latestById.get(plugin.id);
        if (!current || !latest) continue;
        if (!isVersionNewer(latest, String(current))) continue;
        next.push({
          pluginId: plugin.id,
          name: plugin.name || plugin.id,
          currentVersion: String(current),
          latestVersion: latest,
        });
      }

      this.updates = next;
      this.lastCheckedAt = Date.now();
      this.error = null;
      this.persist();
    } catch (err: any) {
      // 检查失败：保留上次结果，只记录原因（市场不可达等）
      this.error = err?.message || String(err);
    }
    return this.getState();
  }

  /** 已安装的非系统插件（getter 是 PluginManager 注册表的拷贝） */
  private async collectInstalled(): Promise<
    Array<{ id: string; name: string; version?: string }>
  > {
    const resolved = await this.pluginManager.resolvePlugins(
      undefined,
      undefined,
      true,
      null,
    );
    return resolved
      .filter((r) => r.plugin.category !== "system")
      .map((r) => ({
        id: r.plugin.id,
        name: r.plugin.name || r.plugin.id,
        version: r.plugin.version,
      }));
  }

  /** 拉市场索引全部分页（PluginMarketService 内部有 60s 缓存；空列表视为不可达） */
  private async fetchAllMarket(): Promise<MarketPlugin[]> {
    const pageSize = 50;
    const first = await this.marketService.list({ page: 1, pageSize });
    const items: MarketPlugin[] = [...(first?.items ?? [])];
    if (items.length === 0) {
      throw new Error("官网市场索引不可达");
    }
    const totalPages = Math.min(first?.pagination?.totalPages ?? 1, 20);
    for (let page = 2; page <= totalPages; page += 1) {
      const next = await this.marketService.list({ page, pageSize });
      items.push(...(next?.items ?? []));
    }
    return items;
  }

  private restartTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (!this.autoCheck) return;
    this.timer = setInterval(() => {
      void this.check().catch((err) => {
        this.logger.warn(`插件更新定时检查失败: ${err?.message || err}`);
      });
    }, PLUGIN_UPDATE_CHECK_INTERVAL_MS);
    this.timer.unref?.();
  }

  // ── 持久化（userData/plugin-updates.json） ──

  private stateFilePath(): string {
    const userDataDir =
      this.configService.get<string>("USERDATA_DIR") ||
      path.dirname(this.configService.get<string>("PLUGINS_USER_DIR") || process.cwd());
    return path.join(userDataDir, "plugin-updates.json");
  }

  private loadState(): void {
    try {
      const raw = fs.readFileSync(this.stateFilePath(), "utf-8");
      const data = JSON.parse(raw) as Partial<PersistedState>;
      if (Array.isArray(data.updates)) {
        this.updates = data.updates.filter(
          (item) => item && typeof item.pluginId === "string",
        );
      }
      if (typeof data.lastCheckedAt === "number" && Number.isFinite(data.lastCheckedAt)) {
        this.lastCheckedAt = data.lastCheckedAt;
      }
      if (typeof data.autoCheck === "boolean") {
        this.autoCheck = data.autoCheck;
      }
    } catch {
      /* 首次运行 / 文件损坏：用默认值 */
    }
  }

  private persist(): void {
    try {
      fs.writeFileSync(
        this.stateFilePath(),
        JSON.stringify(
          {
            updates: this.updates,
            lastCheckedAt: this.lastCheckedAt,
            autoCheck: this.autoCheck,
          } satisfies PersistedState,
          null,
          2,
        ),
        "utf-8",
      );
    } catch (err: any) {
      this.logger.warn(`写入 plugin-updates.json 失败: ${err?.message || err}`);
    }
  }
}
