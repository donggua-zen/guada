import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
  Res,
  Req,
  Logger,
  BadRequestException,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { Request, Response } from "express";
import * as fs from "fs";
import * as path from "path";
import { Public } from "../auth/public.decorator";
import { PluginManager } from "./plugin.manager";
import { ExternalPluginLoader } from "./external/external-plugin-loader";
import { NlsService } from "./i18n/nls.service";
import { SettingsStorage } from "../../common/utils/settings-storage.util";import { PluginRegistry } from "./registry/plugin-registry";
import { PluginAgentRegistry } from "./registry/plugin-agent.registry";
import { RolePluginConfig, PluginConfigSchema } from "./types/plugin.types";
import { normalizeConfigSchema, resolveConfigSchemaNls, withProviderOptions } from "./config-schema.util";
import { PluginHttpRegistry } from "./http/plugin-http.registry";
import { PluginHookRegistry } from "./hooks/plugin-hook.registry";
import { PluginUpdatesService } from "./market/plugin-updates.service";
import { PluginMarketService } from "./market/market.service";
import { TurnReminderRegistry } from "./turn-reminders/turn-reminder.registry";
import { LocalSlashCommandRegistry } from "../chat/commands/local-slash-command.registry";
import { SkillRegistry } from "../skills/core/skill-registry.service";
import { ProviderContributionCoordinator } from "../llm-core/provider-contribution.coordinator";
import { ProviderFileStore } from "../llm-core/provider-file.store";
import { SpeechEngineRegistry } from "../speech/speech-engine.registry";

@Controller("plugins")
export class PluginsController {
  private readonly logger = new Logger(PluginsController.name);

  constructor(
    private readonly pluginManager: PluginManager,
    private readonly externalLoader: ExternalPluginLoader,
    private readonly nlsService: NlsService,
    private readonly settingsStorage: SettingsStorage,
    private readonly httpRegistry: PluginHttpRegistry,
    private readonly hookRegistry: PluginHookRegistry,
    private readonly turnReminderRegistry: TurnReminderRegistry,
    private readonly localCommandRegistry: LocalSlashCommandRegistry,
    /** 更新检查服务（PluginMarketModule 导出；测试环境可省略） */
    @Optional()
    private readonly pluginUpdatesService?: PluginUpdatesService,
    /** 插件市场服务（市场来源插件的更新要按索引里的 latest 版本走；测试环境可省略） */
    @Optional()
    private readonly pluginMarketService?: PluginMarketService,
    /** 供应商包贡献（llm-core 提供；测试环境可省略） */
    @Optional()
    private readonly providerCoordinator?: ProviderContributionCoordinator,
    /** 供应商实例（provider 字段选项注入；测试环境可省略） */
    @Optional()
    private readonly providerStore?: ProviderFileStore,
    /** 插件语音引擎（详情页贡献展示；测试环境可省略） */
    @Optional()
    private readonly speechEngineRegistry?: SpeechEngineRegistry,
  ) {}

  /**
   * 前端语言（zh-CN/en-US）→ NLS 语言代码（zh/en）
   */
  private toNlsLocale(lang?: string): string {
    return lang === "en-US" || lang === "en" ? "en" : "zh";
  }

  /**
   * 给 provider 字段注入可用供应商选项。
   *
   * 只下发「启用且 apiUrl/apiKey 完整」的实例；插件可通过 providerTypes /
   * providerProtocols / excludeProviderTypes 进一步筛选。凭据本身不下发，
   * 插件运行时用 api.getProviderCredentials(id) 取。
   */
  private attachProviderOptions(schema: PluginConfigSchema): PluginConfigSchema {
    if (!this.providerStore) return schema;
    return withProviderOptions(
      schema,
      this.providerStore
        .listEnabledProviders()
        .filter((provider) => provider.enabled !== false),
    );
  }

  /**
   * 查询插件列表（全局/智能体通用）
   * Body: { config?: RolePluginConfig, lang?: string, includeSystem?: boolean }
   * — config：智能体层工具包配置（agent/session settings.plugins），
   *   不传则仅返回全局状态（不做智能体层工具包过滤）。
   * — includeSystem：是否返回 category=system 的系统插件。默认 false：
   *   系统插件恒启用、不可禁用，只适合插件管理页展示；智能体工具配置等
   *   消费方不应看到它们的工具包，故必须显式 opt-in。
   */
  @Public()
  @Post("query")
  async queryPlugins(
    @Body()
    body: {
      config?: RolePluginConfig;
      lang?: string;
      includeSystem?: boolean;
      /**
       * 正在编辑/查询的智能体 id（可选）。
       * 用于按 visibleTo 计算工具包/顶层工具可见性；缺省 = 无智能体上下文，
       * 限定作用域的能力一律 fail-closed。
       */
      agentId?: string | null;
    },
  ) {
    const resolved = await this.pluginManager.resolvePlugins(
      undefined,
      body?.config,
      true,
      body?.agentId ?? null,
    );
    const nlsLocale = this.toNlsLocale(body?.lang);
    const includeSystem = body?.includeSystem === true;

    // v2.1：通用配置页需要 schema + 当前值；一次性批量取，避免前端 N 次请求
    const configByPlugin = new Map<string, Record<string, any>>();
    for (const r of resolved) {
      const schema = normalizeConfigSchema(r.plugin.configSchema);
      if (schema.fields.length === 0) continue;
      try {
        const data = await this.settingsStorage.getSettings(`plugin:${r.plugin.id}`);
        configByPlugin.set(r.plugin.id, data || {});
      } catch {
        configByPlugin.set(r.plugin.id, {});
      }
    }

    return {
      plugins: resolved
        .filter((r) => includeSystem || r.plugin.category !== "system")
        .map((r) => {
          const schema = normalizeConfigSchema(r.plugin.configSchema);
          const resolvedSchema = resolveConfigSchemaNls(schema, (text) =>
            this.nlsService.resolveString(r.plugin.id, text, nlsLocale),
          );
          return {
          pluginId: r.plugin.id,
          effective: r.effective,
          name: r.plugin.id,
          displayName: this.nlsService.resolveString(r.plugin.id, r.plugin.name, nlsLocale),
          description: this.nlsService.resolveString(r.plugin.id, r.plugin.description, nlsLocale),
          category: r.plugin.category,
          // 系统必需标记：前端据此判断「不可禁用」（与 PluginManager.setPluginEnabled 一致）
          essential: r.plugin.essential,
          enabled: r.enabled,
          icon: r.plugin.icon,
          // 图标版本（文件 mtime，base36）：前端拼进 `?rev=`，替换图标后 URL 变化，
          // 绕开浏览器/Electron 磁盘缓存里按旧 URL 缓存的响应。
          iconRev: this.iconRev(r.plugin.id, r.plugin.icon),
          source: r.source || "builtin",
          version: r.plugin.version,
          author: r.plugin.author,
          // 供应商包标识（前端徽标/安装提示）
          providerApi: r.plugin.providerApi,
          provides: r.plugin.provides,
          tools: r.allTools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters as any,
            display: this.nlsService.resolveDisplay(
              r.plugin.id,
              {
                text: t.displayText,
                aggregate: t.displayAggregate,
                argsKey: t.argsKey,
                descriptionKey: t.descriptionKey,
                argsCountUnit: t.argsCountUnit,
                icon: t.icon,
                renderer: t.displayRenderer,
              },
              nlsLocale,
            ),
          })),
          toolkits: r.enabledToolKits.map((k) => ({
            id: k.id,
            name: this.nlsService.resolveString(r.plugin.id, k.name, nlsLocale),
            description: this.nlsService.resolveString(r.plugin.id, k.description || "", nlsLocale),
            loadMode: k.loadMode,
            enabled: k.enabled,
            visible: k.visible,
            toolCount: k.toolCount,
            promptCount: k.promptCount,
          })),
          // v2.1：通用插件配置页（manifest.configSchema → fields）
          configSchema:
            resolvedSchema.fields.length > 0
              ? this.attachProviderOptions(resolvedSchema)
              : undefined,
          config: configByPlugin.get(r.plugin.id),
          };
        }),
    };
  }

  /**
   * 单插件贡献概览（v4.1：插件详情弹窗）
   *
   * 汇总一个插件注册的全部能力，只返回摘要级元数据（名称/描述/数量），
   * 刻意不返回 handler / 工具 parameters / 提示词正文等大字段。
   *
   * 工具与工具包直接读 PluginRegistry（而非 resolved 视图）：后者含
   * 智能体层/visibleTo 裁剪，详情页应展示插件的真实贡献面。
   * 插件禁用后注册表仍保留贡献（PluginRegistry 只在卸载时清理），
   * 因此停用插件也能完整查看（enabled=false 由前端提示）。
   */
  @Public()
  @Get(":pluginId/contributions")
  async getPluginContributions(
    @Param("pluginId") pluginId: string,
    @Query("lang") lang?: string,
  ) {
    const resolved = await this.pluginManager.resolvePlugins(
      undefined,
      undefined,
      true,
    );
    const r = resolved.find((item) => item.plugin.id === pluginId);
    if (!r) throw new NotFoundException(`Plugin not found: ${pluginId}`);

    const locale = this.toNlsLocale(lang);
    const nls = (text: string | null | undefined) =>
      text ? this.nlsService.resolveString(pluginId, text, locale) : "";

    // ── 工具 / 工具包（注册表直读，不裁剪）──
    const kits = PluginRegistry.getToolKits(pluginId);
    const topTools = PluginRegistry.getTools(pluginId);
    const tools = [
      ...topTools.map((t) => ({
        name: t.name,
        description: nls(t.description),
        toolkitId: t.toolSet || null,
        dangerLevel: t.dangerLevel || null,
        readOnly: t.readOnly === true,
      })),
      ...kits.flatMap((k) =>
        k.tools.map((t) => ({
          name: t.name,
          description: nls(t.description),
          toolkitId: k.def.id,
          dangerLevel: t.dangerLevel || null,
          readOnly: t.readOnly === true,
        })),
      ),
    ];
    const toolkits = kits.map((k) => ({
      id: k.def.id,
      name: nls(k.def.name || k.def.id),
      description: nls(k.def.description || ""),
      loadMode: k.def.loadMode || "eager",
      toolCount: k.tools.length,
      promptCount: k.prompts.length,
    }));

    // ── 提示词 ──
    const promptSections = PluginRegistry.getPromptSections(pluginId).map(
      (s) => ({
        name: s.name,
        order: s.order ?? 1000,
        scope: s.scope || "global",
        toolkitId: s.toolkitId || null,
        description: nls(s.description || ""),
        complete: s.complete === true,
        visibleTo: s.visibleTo || null,
      }),
    );
    const promptTransforms = PluginRegistry.getPromptTransforms(pluginId).map(
      (t) => ({ id: t.id, order: t.order ?? 0 }),
    );

    // ── 技能（provider = plugin:<id>；capability pack 技能带 toolkitId）──
    const skills = (
      SkillRegistry.getInstance()?.getByProvider(`plugin:${pluginId}`) || []
    ).map((s) => ({
      id: s.id,
      name: nls(s.manifest?.name || s.id),
      description: nls(s.manifest?.description || ""),
      enabled: s.enabled !== false,
      toolkitId: s.toolkitId || null,
    }));

    // ── 智能体（虚拟注册表，含未启停过滤）──
    const agents = PluginAgentRegistry.getByPlugin(pluginId).map((a) => ({
      agentId: a.agentId,
      defId: a.defId,
      name: nls(a.def.name),
      description: nls(a.def.description || ""),
    }));

    // ── 界面贡献 ──
    const themes = PluginRegistry.getThemes(pluginId).map((t) => ({
      id: t.id,
      name: nls(t.name),
      mode: t.mode || "all",
      rich: Boolean(t.runtimeScript || t.assetBase),
      primaryColor: t.primaryColor || null,
    }));
    const slots = PluginRegistry.getSlots(pluginId).map((s) => ({
      name: s.name,
      component: s.component,
      mode: s.mode || "list",
      order: s.order ?? 100,
      label: s.meta?.label ? nls(s.meta.label) : "",
    }));
    const uiPages = PluginRegistry.getUiPages(pluginId).map((p) => ({
      id: p.id,
      area: p.area,
      group: p.group,
      tab: nls(p.tab),
      icon: p.icon,
    }));
    const attachmentTypes = PluginRegistry.getAttachmentTypes(pluginId).map(
      (a) => ({ id: a.id, label: nls(a.label), icon: a.icon }),
    );
    const workspaceProviders = PluginRegistry.getWorkspaceProviders(
      pluginId,
    ).map((w) => ({ scheme: w.scheme, label: nls(w.label) }));

    // ── 命令 / 扩展接口 ──
    const localCommands = this.localCommandRegistry.getByPlugin(pluginId).map(
      (c) => ({
        name: c.name,
        description: nls(c.description),
        aliases: c.aliases || [],
      }),
    );
    const httpRoutes = this.httpRegistry.listRoutes(pluginId);
    const rpcMethods = PluginRegistry.getRpcMethods(pluginId);
    const hooks = this.hookRegistry.listByPlugin(pluginId);
    const turnReminders = this.turnReminderRegistry.listByPlugin(pluginId);

    // ── 供应商能力（适配器实例不可序列化，显式投影）──
    const bundle = this.providerCoordinator?.getBundle(pluginId);
    const providerActive =
      this.providerCoordinator?.isActive(pluginId) ?? false;
    const providerTypes = (bundle?.types || []).map((t) => ({
      type: t.type,
      name: nls(t.name),
      protocol: t.protocol,
      modelCount: Array.isArray((t as any).models)
        ? (t as any).models.length
        : 0,
    }));
    const providerProtocols = (bundle?.adapters || []).map((a) => ({
      protocol: a.protocol,
      displayName: nls(a.displayName || a.protocol),
      capabilities: a.capabilities || null,
      active: providerActive,
    }));

    // ── 语音引擎（TTS / ASR）──
    const speechEngines = (
      this.speechEngineRegistry?.listByPlugin(pluginId) ?? []
    ).map((entry) => ({
      id: entry.engine.id,
      name: nls(entry.engine.name),
      description: nls(entry.engine.description || ""),
      asr: Boolean(entry.engine.capabilities.asr),
      tts: Boolean(entry.engine.capabilities.tts),
      active: entry.active,
    }));

    const contributions = {
      tools,
      toolkits,
      promptSections,
      promptTransforms,
      skills,
      agents,
      themes,
      slots,
      uiPages,
      attachmentTypes,
      workspaceProviders,
      localCommands,
      httpRoutes,
      rpcMethods,
      hooks,
      turnReminders,
      providerTypes,
      providerProtocols,
      speechEngines,
    };
    const counts = Object.fromEntries(
      Object.entries(contributions).map(([k, v]) => [k, v.length]),
    );

    return {
      pluginId,
      enabled: r.enabled,
      manifest: {
        name: pluginId,
        displayName: nls(r.plugin.name),
        description: nls(r.plugin.description),
        version: r.plugin.version,
        author: r.plugin.author,
        category: r.plugin.category,
        essential: r.plugin.essential === true,
        source: r.source || r.plugin.source || "builtin",
        icon: r.plugin.icon,
        iconRev: this.iconRev(pluginId, r.plugin.icon),
        providerApi: r.plugin.providerApi,
        provides: r.plugin.provides,
        permissions: r.plugin.permissions || [],
        dependencies: r.plugin.dependencies || [],
        apiVersion: r.plugin.apiVersion,
      },
      counts,
      contributions,
    };
  }

  /**
   * 获取工具展示文案注册表（扁平 name→display）
   *
   * 前端启动时调用，返回所有插件的工具展示文案（已按当前 locale 解析 %key% 引用）。
   */
  @Public()
  @Get("tool-displays")
  async getToolDisplays(@Query("lang") lang?: string) {
    const resolved = await this.pluginManager.resolvePlugins(undefined, undefined, true);
    const nlsLocale = this.toNlsLocale(lang);
    const result: Record<string, any> = {};

    for (const r of resolved) {
      for (const t of r.allTools) {
    result[t.name] = this.nlsService.resolveDisplay(
      r.plugin.id,
      {
        text: t.displayText,
        aggregate: t.displayAggregate,
        argsKey: t.argsKey,
        descriptionKey: t.descriptionKey,
        argsCountUnit: t.argsCountUnit,
        icon: t.icon,
        renderer: t.displayRenderer,
      },
      nlsLocale,
    );
      }
    }

    // legacy：remote_read/write/edit/grep/bash 已合并进标准 file/shell 工具
    // （workspace 参数路由），不再注册；此处保留展示映射，
    // 使历史会话中持久化的 remote_* 工具调用块仍按原样渲染。
    // NLS 键保留在 remote-workspace 语言包中；插件未加载时回退原始 %key% 字符串。
    const legacyRemoteTools: Record<
      string,
      { argsKey: string; icon: string; hasAggregate: boolean; renderer?: any }
    > = {
      remote_read: { argsKey: "file_path", icon: "read", hasAggregate: false },
      remote_write: {
        argsKey: "file_path",
        icon: "write",
        hasAggregate: false,
        renderer: { kind: "content", fields: { file: "file_path", content: "content" } },
      },
      remote_edit: {
        argsKey: "file_path",
        icon: "edit",
        hasAggregate: false,
        renderer: { kind: "diff", fields: { file: "file_path", oldValue: "old_text", newValue: "new_text" } },
      },
      remote_grep: { argsKey: "pattern", icon: "search", hasAggregate: true },
      remote_bash: {
        argsKey: "command",
        icon: "terminal",
        hasAggregate: true,
        renderer: { kind: "terminal", fields: { command: "command" } },
      },
    };
    for (const [name, meta] of Object.entries(legacyRemoteTools)) {
      if (result[name]) continue; // 仍在注册（如回滚/过渡期）时以实际注册为准
      const display: Record<string, any> = {
        text: {
          executing: `%${name}.executing%`,
          completed: `%${name}.completed%`,
        },
        argsKey: meta.argsKey,
        icon: meta.icon,
      };
      if (meta.hasAggregate) {
        display.aggregate = {
          executing: `%${name}.aggregate.executing%`,
          completed: `%${name}.aggregate.completed%`,
        };
      }
      if (meta.renderer) {
        display.renderer = meta.renderer;
      }
      result[name] = this.nlsService.resolveDisplay(
        "remote-workspace",
        display,
        nlsLocale,
      );
    }

    // 记忆工具（v1.5 起取消：长期记忆改由文件工具维护 MEMORY.md 索引 + 明细文件，
    // 不再有专用工具）。此处保留展示映射，使历史会话中持久化的 memory 工具调用块
    // 仍按原样渲染；NLS 键保留在 memory 语言包中（插件仍加载，故可解析）。
    if (!result["memory"]) {
      result["memory"] = this.nlsService.resolveDisplay(
        "memory",
        {
          text: {
            executing: "%memory.executing%",
            completed: "%memory.completed%",
          },
          aggregate: {
            executing: "%memory.aggregate.executing%",
            completed: "%memory.aggregate.completed%",
          },
          argsKey: "action",
          icon: "generic",
        },
        nlsLocale,
      );
    }

    // 看图入口统一为 image_view（image_recognize 是纯文本模型专用的识别工具，已并入，
    // 不再注册）。此处保留展示映射，使历史会话中持久化的 image_recognize 工具调用块
    // 仍按原样渲染；NLS 键保留在 image_recognition 语言包中（插件仍加载，故可解析）。
    if (!result["image_recognize"]) {
      result["image_recognize"] = this.nlsService.resolveDisplay(
        "image_recognition",
        {
          text: {
            executing: "%image_recognize.executing%",
            completed: "%image_recognize.completed%",
          },
          aggregate: {
            executing: "%image_recognize.aggregate.executing%",
            completed: "%image_recognize.aggregate.completed%",
          },
          argsKey: "image_path",
          icon: "vision",
        },
        nlsLocale,
      );
    }

    return result;
  }

  /**
   * 获取全局插件列表（旧接口，保留兼容）
   */
  @Public()
  @Get("global")
  async getGlobalPlugins() {
    return this.queryPlugins({});
  }

  /**
   * 插件更新检查结果（后端是单一真相：结果 / 上次检查时间 / 自动检查开关）。
   *
   * 检查由 PluginUpdatesService 在进程内定时跑（启动 + 每 6h），
   * 前端只读这份状态渲染「可升级」列表与侧栏角标，不再拉全量市场分页。
   * 检查完成会经 session-events 广播 `plugin_updates` 给所有窗口。
   */
  @Get("updates")
  async getPluginUpdates() {
    return (
      this.pluginUpdatesService?.getState() ?? {
        updates: [],
        lastCheckedAt: 0,
        checking: false,
        autoCheck: true,
        error: null,
      }
    );
  }

  /** 立即检查更新（同步返回检查后的状态；并发调用共用同一次检查） */
  @Post("updates/check")
  async checkPluginUpdates() {
    if (!this.pluginUpdatesService) {
      throw new BadRequestException("插件更新服务不可用");
    }
    return await this.pluginUpdatesService.check();
  }

  /** 自动检查开关（落盘在后端，重启后保持） */
  @Put("updates/preference")
  async setPluginUpdatesPreference(@Body() body: { autoCheck?: boolean }) {
    if (!this.pluginUpdatesService) {
      throw new BadRequestException("插件更新服务不可用");
    }
    return await this.pluginUpdatesService.setAutoCheck(body?.autoCheck === true);
  }

  /**
   * 图标端点允许的扩展名：只出图片，避免把插件目录/静态目录里的任意文件当图标暴露。
   */
  private static readonly ICON_EXTENSIONS = new Set([
    ".svg",
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
  ]);

  /**
   * 获取插件图标
   *
   * 解析顺序：
   * - `data:` / `http(s):`：直接 302，由浏览器自行加载
   * - 相对路径：外部插件相对插件目录；内置插件（无插件目录）相对 STATIC_DIR
   */
  @Public()
  @Get(":pluginId/icon")
  async getPluginIcon(
    @Param("pluginId") pluginId: string,
    @Query("rev") rev: string | undefined,
    @Res() res: Response,
  ) {
    const instance = this.pluginManager.getPlugin(pluginId);
    const icon = instance?.manifest.icon;

    if (!icon) {
      return res.status(404).send("No icon");
    }

    // data URI 直接返回
    if (icon.startsWith("data:")) {
      return res.redirect(icon);
    }

    // http URL 重定向
    if (icon.startsWith("http")) {
      return res.redirect(icon);
    }

    const resolved = this.resolveIconPath(pluginId, icon);
    if (resolved.error === "invalid-type") {
      return res.status(403).send("Invalid icon type");
    }
    if (resolved.error === "denied") {
      return res.status(403).send("Access denied");
    }
    const iconPath = resolved.path!;
    if (!fs.existsSync(iconPath)) {
      return res.status(404).send("Icon file not found");
    }

    return res
      .type(this.assetContentType(iconPath))
      // 带 `?rev=` 的 URL 由前端按文件 mtime 生成，内容变更即换 URL，
      // 因此可以长缓存；无 rev 的请求（旧客户端/直接访问）退回协商缓存。
      .setHeader(
        "Cache-Control",
        rev ? "public, max-age=31536000, immutable" : "public, no-cache",
      )
      // dotfiles: "allow" 与 assets 端点一致：dev 插件目录可能位于点目录下
      .sendFile(iconPath, { dotfiles: "allow" }, (err) => {
        if (err && !res.headersSent) {
          const status =
            (err as any).status ||
            ((err as any).code === "ENOENT" ? 404 : undefined);
          if (status === 404) {
            res.status(404).send("Icon file not found");
          } else {
            this.logger.error(`sendFile failed: ${iconPath}: ${err.message}`);
            res.status(500).send("Icon read failed");
          }
        }
      });
  }

  /**
   * 更新全局插件状态
   * 请求体：{ pluginId: string, enabled: boolean }
   */
  @Put("global")
  async updateGlobalPluginStatus(@Body() data: { pluginId: string; enabled: boolean }) {
    const { pluginId, enabled } = data;

    // 持久化 + 运行时同步（PluginManager 内部处理）
    await this.pluginManager.setPluginEnabled(pluginId, enabled);

    return { success: true, pluginId, enabled };
  }

  /**
   * 重新扫描插件目录（修复：改动目录后无需重启后端）
   *
   * 前端「刷新」此前只重拉 /plugins/query（读内存注册表），而目录扫描只在
   * 后端启动时发生一次，于是手工拷进 plugins/ 的插件永远看不到。
   * 本接口把磁盘状态同步到运行态：新增加载、指纹变化的卸载重载、目录消失的注销。
   */
  @Post("rescan")
  async rescanPlugins() {
    return await this.externalLoader.rescanExternalPlugins();
  }

  /**
   * 重新加载插件（触发 onUnload -> onLoad 重新注册工具）
   * 外部插件优先使用 ExternalPluginLoader 的重载逻辑
   */
  @Post("reload/:pluginId")
  async reloadPlugin(@Param("pluginId") pluginId: string) {
    if (this.pluginManager.hasSystemAgentPlugin(pluginId)) {
      throw new BadRequestException(
        "Cannot reload built-in system agent plugin",
      );
    }
    const source = this.pluginManager.getPluginSource(pluginId);
    if (source === "dev" || source === "user") {
      await this.externalLoader.reloadExternalPlugin(pluginId);
    } else {
      await this.pluginManager.reloadPlugin(pluginId);
    }
    return { success: true, pluginId };
  }

  /**
   * 卸载外部插件
   */
  @Delete(":pluginId")
  async uninstallPlugin(@Param("pluginId") pluginId: string) {
    const source = this.pluginManager.getPluginSource(pluginId);
    if (!source || source === "builtin") {
      throw new BadRequestException("Cannot uninstall built-in plugin");
    }
    await this.externalLoader.uninstallPlugin(pluginId);
    return { success: true, pluginId };
  }

  /**
   * 从分发源安装外部插件（后台任务，返回 jobId；前端轮询 install-log 显示进度）
   * source: github:owner/repo[#ref] / gitee:owner/repo[#ref] / git:https://...[#ref] / local:path
   * useMirror: GitHub 源是否走镜像加速（前端「使用镜像」开关，缺省开启；非 GitHub 源自动忽略）
   */
  @Post("install")
  async installPlugin(@Body() body: { source: string; useMirror?: boolean }) {
    if (!body?.source) throw new BadRequestException("source is required");
    return await this.externalLoader.installPluginJob(body.source, {
      useMirror: body.useMirror !== false,
    });
  }

  /** 查询安装任务日志（假终端轮询） */
  @Get("install-log/:jobId")
  async getInstallLog(@Param("jobId") jobId: string) {
    const state = await this.externalLoader.getInstallLog(jobId);
    if (!state) throw new NotFoundException("安装任务不存在或已过期");
    return state;
  }

  /** 取消安装任务（窗口关闭/组件卸载时调用） */
  @Post("install-cancel/:jobId")
  async cancelInstall(@Param("jobId") jobId: string) {
    return await this.externalLoader.cancelInstall(jobId);
  }

  /**
   * 更新已安装的外部插件
   * 后台任务：返回 jobId，前端轮询 install-log（与安装同一套进度终端）
   *
   * 市场来源的插件由索引决定「最新版本」：解析成 `#v{latest.version}` 再装
   * （锁版本后 .gd-source 指向旧 tag，跟它走会永远停在旧版）。
   * 非市场来源（local: / dev / 别的 fork）仍按 .gd-source 重装。
   */
  @Post(":pluginId/update")
  async updatePlugin(
    @Param("pluginId") pluginId: string,
    @Body() body?: { useMirror?: boolean },
  ): Promise<{ jobId: string; source: string }> {
    const useMirror = body?.useMirror !== false;
    const fromMarket = await this.pluginMarketService?.updateFromMarket(pluginId, {
      useMirror,
    });
    if (fromMarket) return fromMarket;
    return await this.externalLoader.updatePluginJob(pluginId, { useMirror });
  }

  // ── Plugin Data API: 插件数据自治 ──

  /**
   * 获取插件的全部数据
   */
  @Get(":pluginId/data")
  async getPluginData(@Param("pluginId") pluginId: string) {
    return this.settingsStorage.getSettings(`plugin:${pluginId}`);
  }

  /**
   * 写入插件数据的单个 key
   */
  @Put(":pluginId/data/:key")
  async setPluginData(
    @Param("pluginId") pluginId: string,
    @Param("key") key: string,
    @Body() body: { value: any },
  ) {
    await this.settingsStorage.updateSettings(`plugin:${pluginId}`, {
      [key]: body.value,
    });
    return { success: true };
  }

  /**
   * 批量写入插件配置（v2.1 通用配置页）
   *
   * 一次提交整个配置对象，避免逐字段写入导致的半更新。
   * 只写入 manifest.configSchema 声明过的字段（白名单），未知键忽略。
   */
  @Put(":pluginId/config")
  async setPluginConfig(
    @Param("pluginId") pluginId: string,
    @Body() body: { values?: Record<string, any> },
  ) {
    const resolved = await this.pluginManager.resolvePlugins(undefined, undefined, true);
    const target = resolved.find((r) => r.plugin.id === pluginId);
    if (!target) throw new NotFoundException(`plugin ${pluginId} not found`);

    const schema = normalizeConfigSchema(target.plugin.configSchema);
    // v3：主题设置与插件配置共用同一份数据；允许键 = manifest 字段 ∪ 该插件主题的 settings
    const themeKeys = PluginRegistry.getThemes(pluginId).flatMap((theme) =>
      (theme.settings || []).map((field) => field.key),
    );
    const allowed = new Set([...schema.fields.map((field) => field.key), ...themeKeys]);
    if (allowed.size === 0) {
      throw new BadRequestException(`plugin ${pluginId} declares no configSchema`);
    }
    const values = body?.values && typeof body.values === "object" ? body.values : {};
    const patch: Record<string, any> = {};
    for (const [key, value] of Object.entries(values)) {
      if (!allowed.has(key)) continue;
      patch[key] = value;
    }
    if (Object.keys(patch).length === 0) {
      throw new BadRequestException("no known config keys provided");
    }
    await this.settingsStorage.updateSettings(`plugin:${pluginId}`, patch);
    return { success: true, pluginId, updated: Object.keys(patch) };
  }

  /**
   * 删除插件数据的单个 key
   */
  @Delete(":pluginId/data/:key")
  async deletePluginData(
    @Param("pluginId") pluginId: string,
    @Param("key") key: string,
  ) {
    await this.settingsStorage.deleteSettingValue(`plugin:${pluginId}`, key);
    return { success: true };
  }

  // ── Slot 注册表 API（v2 插件 UI）──

  /**
   * 获取所有已启用插件的 slot 注册清单（按 slot 名归并，已排序）
   * 同时返回插件主题注册表（themes），前端据此注册可选项
   */
  @Public()
  @Get("slots")
  async getSlots(@Query("lang") lang?: string) {
    const resolved = await this.pluginManager.resolvePlugins(undefined, undefined, true);
    const nlsLocale = this.toNlsLocale(lang);
    const result: Record<string, Array<Record<string, any>>> = {};
    const themes: Array<Record<string, any>> = [];
    const skins: Array<Record<string, any>> = [];
    for (const r of resolved) {
      if (!r.enabled) continue;
      const pluginPath = this.externalLoader.getPluginPath(r.plugin.id);
      const assetDir = this.resolveFrontendAssetDir(r.plugin.entries?.frontend);
      const devAssets =
        Boolean(process.env.PLUGINS_DEV_DIR) || process.env.NODE_ENV === "development";
      const pluginRev = pluginPath
        ? this.assetRev(pluginPath, {
            version: r.plugin.version,
            assetDir,
            dev: devAssets,
          })
        : r.plugin.version || "1.0.0";
      for (const slot of PluginRegistry.getSlots(r.plugin.id)) {
        if (!result[slot.name]) result[slot.name] = [];
        result[slot.name].push({
          pluginId: r.plugin.id,
          component: slot.component,
          mode: slot.mode || "list",
          order: slot.order ?? 100,
          loadMode: slot.loadMode || "lazy",
          props: slot.props || {},
          meta: slot.meta
            ? {
                label: this.nlsService.resolveString(r.plugin.id, slot.meta.label || "", nlsLocale),
                icon: slot.meta.icon,
                group: slot.meta.group,
                iconSvg: slot.meta.iconSvg ? this.sanitizeIconSvg(slot.meta.iconSvg) : undefined,
              }
            : undefined,
          rev: pluginRev,
          iconRev: this.iconRev(r.plugin.id, r.plugin.icon),
          // 前端产物目录：manifest.entries.frontend 优先，缺省 frontend/dist。
          // 历史上前端硬编码 frontend/dist，该字段写了不生效；现在下发给前端用于拼 URL。
          assetDir,
        });
      }
      // 插件主题注册表（v3：主题 = 皮肤；CSS/脚本/资源均走 assets 端点）
      for (const theme of PluginRegistry.getThemes(r.plugin.id)) {
        const rich = Boolean(theme.runtimeScript || theme.assetBase);
        themes.push({
          pluginId: r.plugin.id,
          id: theme.id,
          name: theme.nameKey
            ? this.nlsService.resolveString(r.plugin.id, theme.nameKey, nlsLocale)
            : theme.name,
          primaryColor: theme.primaryColor,
          secondaryColor: theme.secondaryColor,
          mode: theme.mode || "all",
          cssFile: theme.cssFile,
          cssFiles: theme.cssFiles,
          // 富主题字段（原「皮肤」）
          rich,
          runtimeScript: theme.runtimeScript,
          assetBase: theme.assetBase,
          bodyAttribute: rich
            ? theme.bodyAttribute ||
              `data-gd-theme-${theme.id.replace(/[^A-Za-z0-9]+/g, "-")}`
            : undefined,
          settings: theme.settings
            ? resolveConfigSchemaNls({ fields: theme.settings }, (text) =>
                this.nlsService.resolveString(r.plugin.id, text, nlsLocale),
              ).fields
            : undefined,
          preview: theme.preview,
          ownsBackground: theme.ownsBackground,
          recommendedThemes: theme.recommendedThemes,
          rev: pluginRev,
        });
        // 兼容字段：富主题同时出现在 skins 里（旧前端仍可读）
        if (rich) {
          skins.push({ ...themes[themes.length - 1] });
        }
      }
    }
    for (const name of Object.keys(result)) {
      result[name].sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
    }
    return { slots: result, themes, skins };
  }

  /**
   * 插件资产静态服务（slot 组件产物 / 插件主题 CSS / 字体等）
   *
   * 契约（2026-09-02 修订，方案 A）：
   * - 基路径 = 插件扫描时记录的真实目录（getPluginPath），不硬编码 frontend/dist；
   *   assetPath 为「相对插件根」的受约束子路径（如 frontend/dist/x.css、themes/famicom.css）
   * - 安全：解码后的 assetPath 走字符白名单正则——仅 [A-Za-z0-9_-] 与单层 `/`，
   *   不含 `.` / `..` / `\` / 空段 → join 后物理上无法目录穿越；
   *   另加 resolve 后前缀校验作为纵深防御
   * - 扩展名白名单覆盖 css/js/字体/图片，插件可自包含分发资源
   */
  @Public()
  @Get(":pluginId/assets/*path")
  async getPluginAsset(
    @Param("pluginId") pluginId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    // 路由使用 path-to-regexp v8 要求的命名通配语法（assets/*path），
    // 避免 Nest 启动时对裸 "*" 报 Unsupported route path 警告。
    // 路径仍从 originalUrl 手动截取：不同 Nest/Express 版本对多段通配的
    // 参数捕获行为不一致（@Param 可能得到逗号拼接值），截取更稳定。
    const marker = `/plugins/${pluginId}/assets/`;
    const idx = req.originalUrl.indexOf(marker);
    if (idx < 0) return res.status(404).send("Not found");
    let assetPath: string;
    try {
      assetPath = decodeURIComponent(
        req.originalUrl.slice(idx + marker.length).split("?")[0] || "",
      );
    } catch {
      return res.status(400).send("Bad path encoding");
    }
    // 白名单（解码后执行）：字符集无 '.'，'..' 不可能构造
    if (
      !/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\.(css|js|mjs|json|woff2|woff|ttf|otf|png|jpg|jpeg|gif|svg|webp)$/.test(
        assetPath,
      )
    ) {
      return res.status(403).send("Invalid asset path");
    }
    // 基路径：外部插件 = 扫描记录的真实目录；内置插件（无插件目录）回落
    // STATIC_DIR（与 resolveIconPath 同规则）——内置插件 registerAgent 的
    // avatar 相对 STATIC_DIR 出图
    const base = path.resolve(
      this.externalLoader.getPluginPath(pluginId) ||
        process.env.STATIC_DIR ||
        path.join(__dirname, "..", "..", "..", "static"),
    );
    const filePath = path.resolve(base, assetPath);
    if (filePath !== base && !filePath.startsWith(base + path.sep)) {
      return res.status(403).send("Access denied");
    }
    if (!fs.existsSync(filePath)) return res.status(404).send("Asset not found");
    // sendFile 异步错误处理：existsSync 通过后仍可能失败（竞态/权限/点目录等），
    // 统一回 404，避免 500 噪音。
    // dotfiles: "allow" —— Express send 默认 ignore 点开头段，会拒绝位于点目录
    //（如用户插件目录 .guada-dev）下的插件资产，必须放行。
    // API 前缀默认 no-store，但这里返回的是公开静态资源而非 JSON API。
    // 未带内容版本的地址必须重新验证，保留 ETag / Last-Modified 以复用图片内容；
    // 不能用 immutable，否则插件更新或头像替换后仍会长期显示旧图。
    res.setHeader("Cache-Control", "public, no-cache");
    return res
      .type(this.assetContentType(assetPath))
      .sendFile(filePath, { dotfiles: "allow" }, (err) => {
        if (err && !res.headersSent) {
          const status = (err as any).status || ((err as any).code === "ENOENT" ? 404 : undefined);
          if (status === 404) {
            res.status(404).send("Asset not found");
          } else {
            this.logger.error(`sendFile failed: ${filePath}: ${err.message}`);
            res.status(500).send("Asset read failed");
          }
        }
      });
  }

  /** 按扩展名映射 Content-Type */
  private assetContentType(file: string): string {
    const ext = file.slice(file.lastIndexOf("."));
    const map: Record<string, string> = {
      ".css": "text/css",
      ".js": "application/javascript",
      ".mjs": "application/javascript",
      ".json": "application/json",
      ".woff2": "font/woff2",
      ".woff": "font/woff",
      ".ttf": "font/ttf",
      ".otf": "font/otf",
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".gif": "image/gif",
      ".svg": "image/svg+xml",
      ".webp": "image/webp",
    };
    return map[ext] || "application/octet-stream";
  }

  /**
   * 插件 RPC：插件 UI 调用插件后端的业务方法
   * Body: { args?: any, sessionId?, workspaceId? }
   */
  @Post(":pluginId/rpc/:method")
  async callPluginRpc(
    @Param("pluginId") pluginId: string,
    @Param("method") method: string,
    @Body() body: { args?: any; sessionId?: string; workspaceId?: string },
    @Req() req: any,
  ) {
    if (!/^[a-z][a-zA-Z0-9_]*$/.test(method)) {
      throw new BadRequestException("Invalid rpc method name");
    }
    // 插件禁用后其能力应整体下线。工具/提示词/技能/HTTP 路由都由各自 resolver 跟随启停，
    // 但 RPC 此前只查注册表（注册项在禁用后仍保留），导致「已禁用的插件还能被调用」。
    const rpcInstance = this.pluginManager.getPlugin(pluginId);
    if (!rpcInstance) {
      throw new NotFoundException(`plugin ${pluginId} not found`);
    }
    if (!this.pluginManager.isPluginEnabled(pluginId)) {
      throw new NotFoundException(`plugin ${pluginId} is disabled`);
    }
    const handler = PluginRegistry.getRpcHandler(pluginId, method);
    if (!handler) {
      throw new BadRequestException(`rpc method ${pluginId}.${method} not found`);
    }
    try {
      return await handler(body?.args, {
        sessionId: body?.sessionId,
        workspaceId: body?.workspaceId,
      });
    } catch (e: any) {
      this.logger.error(`Plugin rpc ${pluginId}.${method} failed: ${e.message}`);
      throw new BadRequestException(e.message || "rpc failed");
    }
  }

  /**
   * 内联侧栏图标：只接受插件在 registerSlot.meta.iconSvg 里提供的 SVG 字符串。
   * 不走 /icon HTTP 请求，颜色由 currentColor 跟随导航项状态。
   */
  private sanitizeIconSvg(raw?: string): string | undefined {
    if (!raw || typeof raw !== "string") return undefined;
    const value = raw.trim();
    if (!/^<svg[\s>]/i.test(value) || value.length > 16384) return undefined;
    const cleaned = value
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, "")
      .replace(/<(use|image|feImage|iframe|object|embed)\b[^>]*>/gi, "")
      .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
      .replace(/\s(?:href|xlink:href)\s*=\s*("|')\s*javascript:[^"']*\1/gi, "")
      .replace(/javascript:/gi, "");
    return cleaned.startsWith("<svg") ? cleaned : undefined;
  }

  /**
   * 图标文件路径解析（getPluginIcon 与 iconRev 共用，避免两处基目录规则漂移）。
   *
   * 基目录：外部插件 = 扫描记录的真实目录；内置插件无插件目录，回落 STATIC_DIR
   * （与 main.ts 的静态目录解析保持一致）。
   * TODO(plugins): 内置插件图标目前集中放在 static/images/plugins/<id>.svg。
   * 后期目标是为每个内置插件提供独立资源目录 resources/plugins/<id>/assets/，
   * 与外部插件共用同一套 icon 解析语义（见 docs/technical-debt.md）。
   */
  private resolveIconPath(
    pluginId: string,
    icon: string,
  ): { path?: string; error?: "invalid-type" | "denied" } {
    const ext = path.extname(icon).toLowerCase();
    if (!PluginsController.ICON_EXTENSIONS.has(ext)) {
      return { error: "invalid-type" };
    }
    const base = path.resolve(
      this.externalLoader.getPluginPath(pluginId) ||
        process.env.STATIC_DIR ||
        path.join(__dirname, "..", "..", "..", "static"),
    );
    // 纵深防御：解析后必须仍在基目录内
    const iconPath = path.resolve(base, icon);
    if (iconPath !== base && !iconPath.startsWith(base + path.sep)) {
      return { error: "denied" };
    }
    return { path: iconPath };
  }

  /**
   * 图标版本号（文件 mtime，base36）。前端拼进 `?rev=`：
   * 替换图标文件后 URL 变化，绕开浏览器/Electron 按旧 URL 缓存的长 max-age 响应。
   */
  private iconRev(pluginId: string, icon?: string): string {
    if (!icon) return "";
    const resolved = this.resolveIconPath(pluginId, icon);
    if (!resolved.path) return "";
    try {
      return Math.round(fs.statSync(resolved.path).mtimeMs).toString(36);
    } catch {
      return "";
    }
  }

  /**
   * 归一化前端产物目录（manifest.entries.frontend）。
   *
   * 只接受「相对插件根的安全子路径」：禁止绝对路径、`..` 上跳、反斜杠与协议前缀。
   * 非法或缺失时回退到约定的 `frontend/dist`，保证旧插件行为不变。
   */
  private resolveFrontendAssetDir(raw?: string): string {
    const DEFAULT = "frontend/dist";
    if (!raw || typeof raw !== "string") return DEFAULT;
    const value = raw.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (!value) return DEFAULT;
    // 绝对路径 / 协议 / 上跳一律拒绝
    if (
      value.startsWith("/") ||
      /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value) ||
      value.split("/").some((seg) => seg === ".." || seg === ".")
    ) {
      this.logger.warn(
        `manifest.entries.frontend 不是安全的相对路径，已回退 ${DEFAULT}: ${raw}`,
      );
      return DEFAULT;
    }
    // 与 assets 端点白名单保持一致：仅 [A-Za-z0-9_-] 段
    if (!/^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/.test(value)) {
      this.logger.warn(
        `manifest.entries.frontend 含非法字符，已回退 ${DEFAULT}: ${raw}`,
      );
      return DEFAULT;
    }
    return value;
  }

  /**
   * 前端资源 rev：
   * - 非开发模式只认 manifest.version，避免重新打包导致无意义缓存失效；
   * - 开发模式优先读构建产物 dist/build.json 的 buildId，每次构建变化；
   * - 没有 build.json 时回退 manifest.version；
   * - 不再递归扫描整个插件目录（node_modules / .git / test 会拖慢 slots 接口）。
   */
  private assetRev(
    pluginPath: string,
    options: { version?: string; assetDir?: string; dev?: boolean } = {},
  ): string {
    const version = String(options.version || "1.0.0");
    if (!options.dev) return version;
    try {
      const dir = path.resolve(pluginPath, options.assetDir || "frontend/dist");
      const raw = JSON.parse(
        fs.readFileSync(path.join(dir, "build.json"), "utf8"),
      );
      const buildId = String(raw?.buildId || "").trim();
      if (buildId) return `${version}-${buildId}`;
    } catch {
      // 旧产物没有 build.json：回退版本号
    }
    return version;
  }

  // ── Attachment Types API ──

  /**
   * 获取所有注册的附件类型
   */
  @Public()
  @Get("attachment-types")
  async getAttachmentTypes(@Query("lang") lang?: string) {
    const resolved = await this.pluginManager.resolvePlugins(undefined, undefined, true);
    const nlsLocale = this.toNlsLocale(lang);
    const result: Array<{ id: string; label: string; icon: string; pluginId: string }> = [];
    for (const r of resolved) {
      if (!r.enabled) continue;
      for (const att of r.attachmentTypes) {
        result.push({
          id: att.id,
          label: this.nlsService.resolveString(r.plugin.id, att.label, nlsLocale),
          icon: att.icon,
          pluginId: r.plugin.id,
        });
      }
    }
    return result;
  }

  /**
   * 获取插件可用的附件项列表
   */
  @Public()
  @Get(":pluginId/attachments")
  async getPluginAttachments(@Param("pluginId") pluginId: string) {
    const resolved = await this.pluginManager.resolvePlugins(undefined, undefined, true);
    const r = resolved.find((x) => x.plugin.id === pluginId);
    if (!r || !r.enabled) return [];
    const result: any[] = [];
    for (const att of r.attachmentTypes) {
      try {
        const items = await att.list();
        result.push({ typeId: att.id, items });
      } catch (err: any) {
        this.logger.error(`Failed to list attachments for ${att.id}: ${err.message}`);
        result.push({ typeId: att.id, items: [] });
      }
    }
    return result;
  }

  // ── UI Pages API ──

  /**
   * 获取所有注册的 UI 页面
   */
  @Public()
  @Get("ui-pages")
  async getUiPages(@Query("area") area?: string, @Query("lang") lang?: string) {
    const resolved = await this.pluginManager.resolvePlugins(undefined, undefined, true);
    const nlsLocale = this.toNlsLocale(lang);
    const result: Array<{
      id: string;
      area: string;
      group: string;
      tab: string;
      icon: string;
      component: string;
      pluginId: string;
      order: number;
    }> = [];
    for (const r of resolved) {
      if (!r.enabled) continue;
      for (const page of r.uiPages) {
        if (area && page.area !== area) continue;
        result.push({
          id: page.id,
          area: page.area,
          group: this.nlsService.resolveString(r.plugin.id, page.group, nlsLocale),
          tab: this.nlsService.resolveString(r.plugin.id, page.tab, nlsLocale),
          icon: page.icon,
          component: page.component,
          pluginId: r.plugin.id,
          order: page.order || 100,
        });
      }
    }
    return result.sort((a, b) => a.order - b.order);
  }

  /**
   * 获取插件前端组件源码
   */
  @Public()
  @Get(":pluginId/ui/:component")
  async getPluginUiComponent(
    @Param("pluginId") pluginId: string,
    @Param("component") component: string,
    @Res() res: Response,
  ) {
    // 安全校验：component 只能是文件名，不能包含路径分隔符
    if (component.includes("/") || component.includes("\\") || component.includes("..")) {
      return res.status(403).send("Invalid component path");
    }

    const pluginPath = this.externalLoader.getPluginPath(pluginId);
    if (!pluginPath) {
      return res.status(404).send("Plugin directory not found");
    }

    const frontendDir = path.join(pluginPath, "frontend");
    // Try .vue first (dev mode), then .js (precompiled)
    const vuePath = path.join(frontendDir, component.endsWith(".vue") ? component : component + ".vue");
    const jsPath = path.join(frontendDir, "dist", component.endsWith(".js") ? component : component + ".js");

    let filePath: string | null = null;
    let contentType = "text/plain";

    if (fs.existsSync(vuePath)) {
      filePath = vuePath;
      contentType = "text/plain";
    } else if (fs.existsSync(jsPath)) {
      filePath = jsPath;
      contentType = "application/javascript";
    }

    if (!filePath) {
      return res.status(404).send("Component not found");
    }

    // 路径遍历防护
    if (!filePath.startsWith(frontendDir + path.sep) && filePath !== frontendDir && !filePath.startsWith(path.join(frontendDir, "dist") + path.sep)) {
      return res.status(403).send("Access denied");
    }

    return res.type(contentType).sendFile(filePath);
  }
}
