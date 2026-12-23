import { Injectable, Logger, Optional } from "@nestjs/common";
import { PluginBase } from "./base-plugin";
import { PluginRegistry } from "./registry/plugin-registry";
import {
  PluginContext,
  ToolHandlerDef,
  PluginManifest,
  GlobalPluginConfig,
  GlobalPluginEntryConfig,
  RolePluginConfig,
  RolePluginEntryConfig,
  ToolKitLoadMode,
  ResolvedPluginInfo,
  PluginProviderCredentials,
} from "./types/plugin.types";
import { PluginApiImpl } from "./api/plugin-api";
import { LLMService } from "../llm-core/llm.service";
import { LlmService } from "./llm/llm-service";
import {
  PluginContextImpl,
  type PluginContext as V6PluginContext,
} from "./runtime/plugin-context";
import { PluginRuntime } from "./runtime/plugin-runtime";
import { ProviderHttpService } from "./runtime/provider-http.service";
import { ServiceRegistry } from "./runtime/service-registry";
import { SettingsStorage } from "../../common/utils/settings-storage.util";
import { EventBusService } from "../../common/events/event-bus.service";
import { SG_PLUGINS } from "../../constants/settings.constants";
import { PromptCollector } from "./prompt-collector.service";
import { ISessionContext } from "../chat/session-context";
import { CommandProviderRegistry } from "../commands/command-provider-registry.service";
import { NlsService } from "./i18n/nls.service";
import { SkillRegistry } from "../skills/core/skill-registry.service";
import { TurnReminderRegistry } from "./turn-reminders/turn-reminder.registry";
import { isToolkitAllowedByRoleConfig } from "./utils/role-toolkit-filter";
import { isVisibleToAgent } from "./utils/agent-visibility";
import { PluginAgentRegistry } from "./registry/plugin-agent.registry";
import { normalizeKitRefs } from "./registry/plugin-agent-settings";
import { ProviderContributionCoordinator } from "../llm-core/provider-contribution.coordinator";
import { ProviderFileStore } from "../llm-core/provider-file.store";
import { PluginPathsService } from "./paths/plugin-paths.service";
import { PluginHookRegistry } from "./hooks/plugin-hook.registry";
import { LocalSlashCommandRegistry } from "../chat/commands/local-slash-command.registry";
import { WorkRegistryService } from "../work/work-registry.service";
import { WorkSourceRegistry } from "../work/work-source.registry";
import type { WorkSource } from "../work/work.types";
import { PluginHttpRegistry } from "./http/plugin-http.registry";
import { PluginLlmService } from "./llm/plugin-llm.service";
import { SpeechEngineRegistry } from "../speech/speech-engine.registry";
import { ASSISTANT_AGENT_ID } from "../personal-assistant/personal-assistant.constants";
import {
  buildAssistantFixedRoleConfig,
  filterAssistantFixedResolvedPlugins,
  isAssistantFixedPluginAllowed,
} from "../personal-assistant/personal-assistant.fixed-policy";

// ──

/** 单个插件在决议过程中的中间状态（resolvePlugins 内部使用） */
type PluginResolutionState = {
  manifest: PluginManifest;
  /** 全局层结果（system/core/essential 默认启用） */
  enabled: boolean;
  /** 启停来源："default"=按 category 默认值 / "global"=全局层禁用 */
  effective: "default" | "global";
  /** 被智能体层裁剪的工具包 ID 集合 */
  deniedToolkits: Set<string>;
};

export interface PluginInstance {
  plugin: PluginBase;
  manifest: PluginManifest;
  /** 启用状态（受全局和插件自身状态影响） */
  enabled: boolean;
  /** 插件来源 */
  source?: "builtin" | "dev" | "user";
  /** 插件目录绝对路径（仅外部插件） */
  pluginPath?: string;
  /** v6：服务容器运行时（v5 插件没有） */
  runtime?: PluginRuntime;
  /** v6：当前上下文（重载/诊断用） */
  context?: V6PluginContext;
  /** v5：本次注册的命令补全提供者 id（卸载时注销） */
  commandProviderIds?: string[];
}

/**
 * 插件管理器
 *
 * 职责：
 * 1. 管理插件的加载/卸载/启用/禁用生命周期
 * 2. 两层开关决议：全局层控插件启停，智能体层只裁剪工具包（能力包）
 * 3. 聚合所有插件的工具定义和提示词
 */
@Injectable()
export class PluginManager {
  private readonly logger = new Logger(PluginManager.name);
  private instances = new Map<string, PluginInstance>();
  /** v6：全局服务容器；目前注册 host-owned 基础服务。 */
  private readonly serviceRegistry: ServiceRegistry;
  private readonly baseLlm: LlmService;
  private readonly providerHttp: ProviderHttpService;

  constructor(
    private readonly settingsStorage: SettingsStorage,
    private readonly promptCollector: PromptCollector,
    private readonly commandRegistry: CommandProviderRegistry,
    private readonly nlsService: NlsService,
    private readonly eventBus: EventBusService,
    /** 每轮提醒注册表；由 PluginApi 转发给插件（测试可省略） */
    @Optional()
    private readonly turnReminderRegistry?: TurnReminderRegistry,
    /** 供应商包贡献协调器；llm-core 提供（测试可省略） */
    @Optional()
    private readonly providerCoordinator?: ProviderContributionCoordinator,
    /** v2：插件数据目录（测试可省略） */
    @Optional()
    private readonly pluginPaths?: PluginPathsService,
    /** v2：插件 Hook 注册表（测试可省略） */
    @Optional()
    private readonly hookRegistry?: PluginHookRegistry,
    /** v2：动作型本地命令注册表（测试可省略） */
    @Optional()
    private readonly localCommandRegistry?: LocalSlashCommandRegistry,
    /** v2.1：后台 work 控制面（测试可省略） */
    @Optional()
    private readonly workRegistry?: WorkRegistryService,
    /** v2.1：插件 work source 注册表（测试可省略） */
    @Optional()
    private readonly workSources?: WorkSourceRegistry,
    /** v3：插件 HTTP 路由注册表（测试可省略） */
    @Optional()
    private readonly httpRegistry?: PluginHttpRegistry,
    /** v3：插件 LLM 能力（测试可省略） */
    @Optional()
    private readonly pluginLlm?: PluginLlmService,
    /** 语音引擎注册表（speech 模块提供；测试可省略） */
    @Optional()
    private readonly speechEngineRegistry?: SpeechEngineRegistry,
    /** 供应商实例（插件凭据复用；测试可省略） */
    @Optional()
    private readonly providerStore?: ProviderFileStore,
    /** v6：底层 LLM seam；测试可省略 */
    @Optional()
    private readonly llmService?: LLMService,
  ) {
    this.serviceRegistry = new ServiceRegistry((name, error) => {
      this.logger.error(`Plugin service "${name}" failed: ${String(error)}`);
    });
    this.baseLlm = new LlmService(llmService, providerStore);
    this.serviceRegistry.register("llm", this.baseLlm);
    this.providerHttp = new ProviderHttpService(providerStore);
    this.serviceRegistry.register("providerHttp", this.providerHttp);

    // Hook 启用态由本管理器裁决（禁用插件不执行 hook，但保留注册避免抖动）
    this.hookRegistry?.setEnabledResolver((pluginId) => this.isPluginEnabled(pluginId));
    // HTTP 路由同理：禁用后请求 404，但保留注册避免反复启停抖动
    this.httpRegistry?.setEnabledResolver((pluginId) => this.isPluginEnabled(pluginId));
    // 本地命令同理：禁用后不列出、也不可执行（此前只查注册表，禁用形同虚设）
    this.localCommandRegistry?.setEnabledResolver?.((pluginId) =>
      this.isPluginEnabled(pluginId),
    );
    // v4：插件智能体的可见性跟随插件全局启停（checker 注入，避免 agents 模块反向依赖）
    PluginAgentRegistry.setAvailabilityChecker((pluginId) =>
      this.isPluginEnabled(pluginId),
    );
    // 静态注册表消费者（如 WorkspaceProviderResolver）据此过滤已禁用插件
    PluginRegistry.setEnabledResolver((pluginId) => this.isPluginEnabled(pluginId));
  }

  /** 插件凭据复用：只暴露启用且 apiUrl/apiKey 完整的实例 */
  private resolveProviderCredentials(
    providerId: string,
  ): PluginProviderCredentials | null {
    const provider = this.providerStore?.getProvider(providerId);
    if (!provider || provider.enabled === false) return null;
    const apiUrl =
      typeof provider.apiUrl === "string" ? provider.apiUrl.trim() : "";
    const apiKey =
      typeof provider.apiKey === "string" ? provider.apiKey.trim() : "";
    if (!apiUrl || !apiKey) return null;
    return {
      id: provider.id,
      name: provider.name || provider.id,
      type: provider.type,
      protocol: provider.protocol,
      apiUrl,
      apiKey,
      headers: provider.headers,
    };
  }

  // ── 生命周期 ──

  /**
   * 宿主可信分类：只有内置来源且 category=system 的插件注册智能体时才使用
   * 固定 id / 自由能力策略。外部插件加载器会强制写入 source=user/dev，
   * 不能通过 manifest 自封。
   */
  private isTrustedSystemPlugin(plugin: PluginBase): boolean {
    const source = plugin.manifest?.source;
    const builtin = !source || source === "builtin";
    return builtin && plugin.manifest?.category === "system";
  }

  /** 插件是否承载受信系统智能体（例如默认助手） */
  hasSystemAgentPlugin(pluginId: string): boolean {
    return PluginAgentRegistry.hasSystemAgent(pluginId);
  }

  /**
   * 注册并加载一个插件实例
   */
  async registerPlugin(plugin: PluginBase, enabled?: boolean): Promise<void> {
    const id = plugin.manifest.id;
    if (this.instances.has(id)) {
      this.logger.warn(`Plugin ${id} already registered, skipping`);
      return;
    }

    // 从全局配置读取启用状态（与全局层决议 resolveGlobalLayer 共用同一解析逻辑）
    let finalEnabled: boolean;
    if (enabled !== undefined) {
      finalEnabled = enabled;
    } else {
      try {
        const globalCfg: GlobalPluginConfig =
          await this.settingsStorage.getSettings(SG_PLUGINS);
        finalEnabled = this.readGlobalEnabled(globalCfg, plugin.manifest);
      } catch {
        finalEnabled =
          plugin.manifest.category === "core" ||
          !!plugin.manifest.providerApi ||
          !!plugin.manifest.provides;
      }
    }

    // 创建 api 并调用 onLoad
    let dataDir: string | undefined;
    try {
      dataDir = this.pluginPaths?.getDataDir(id);
    } catch (err: any) {
      this.logger.warn(`Plugin ${id} data dir unavailable: ${err?.message ?? err}`);
    }

    if (this.isV6Plugin(plugin)) {
      await this.registerV6Plugin(plugin, finalEnabled, dataDir);
      return;
    }

    const trustedSystem = this.isTrustedSystemPlugin(plugin);
    const api = new PluginApiImpl(
      id,
      plugin.manifest.name,
      this.nlsService,
      this.settingsStorage,
      plugin.manifest.source,
      this.turnReminderRegistry,
      { pluginDir: plugin.manifest.pluginPath, dataDir },
      this.localCommandRegistry,
      this.hookRegistry,
      this.workRegistry,
      this.workSources,
      this.httpRegistry,
      this.pluginLlm,
      (providerId) => this.resolveProviderCredentials(providerId),
      trustedSystem,
    );
    if (plugin.onLoad) {
      let onLoadError: any = null;
      await plugin.onLoad(api).catch((err) => {
        onLoadError = err;
        this.logger.error(`Plugin ${id} onLoad failed: ${err.message}`);
      });
      // 供应商包/语音引擎包要求贡献完整：onLoad 失败意味着能力可能缺失，
      // 继续注册会留下「插件已装但引擎不可用」的半状态，直接整包失败。
      // 内置系统插件的智能体贡献同理（默认助手缺失不能静默继续）。
      if (
        onLoadError &&
        (trustedSystem ||
          plugin.manifest.providerApi ||
          plugin.manifest.provides ||
          api.getSpeechEngines().length > 0)
      ) {
        PluginRegistry.clearPlugin(id);
        PluginAgentRegistry.removeByPlugin(id);
        throw new Error(
          `Plugin ${id} onLoad failed: ${onLoadError?.message || onLoadError}`,
        );
      }
    }

    // 执行 ToolKit onLoad 回调（支持二级注册）
    for (const tk of api["_toolKits"] || []) {
      if (tk.def.onLoad) {
        try {
          await tk.def.onLoad(tk);
        } catch (err: any) {
          this.logger.error(`ToolKit ${tk.id} onLoad failed: ${err.message}`);
        }
      }
    }

    api.flush();

    // 供应商包贡献（协议适配器 / 类型卡）：app 级注册，随插件启停联动。
    // 校验失败视为整包失败：清掉已写入 PluginRegistry 的工具/提示词后抛出，
    // 避免留下「插件已装但供应商能力不可用」的半状态。
    try {
      this.commitProviderContributions(id, api, finalEnabled);
    } catch (err: any) {
      PluginRegistry.clearPlugin(id);
      PluginAgentRegistry.removeByPlugin(id);
      this.logger.error(
        `Plugin ${id} provider contribution rejected: ${err?.message || err}`,
      );
      throw err;
    }

    // 语音引擎贡献：与供应商贡献同一条提交时序，随插件启停联动。
    try {
      this.commitSpeechEngines(id, api, finalEnabled);
    } catch (err: any) {
      PluginRegistry.clearPlugin(id);
      PluginAgentRegistry.removeByPlugin(id);
      this.logger.error(
        `Plugin ${id} speech engine contribution rejected: ${err?.message || err}`,
      );
      throw err;
    }

    // 启用时调用 onStart
    if (finalEnabled && plugin.onStart) {
      await plugin.onStart().catch((err) => {
        this.logger.error(`Plugin ${id} onStart failed: ${err.message}`);
      });
    }

    const instance: PluginInstance = {
      plugin,
      manifest: plugin.manifest,
      enabled: finalEnabled,
      source: plugin.manifest.source || "builtin",
      pluginPath: plugin.manifest.pluginPath,
    };
    // 同步插件实例启用态（钩子监听器如 turn.stopping 据此自检门控）
    plugin._enabled = finalEnabled;
    this.instances.set(id, instance);

    this.logger.log(
      `Plugin registered: ${plugin.manifest.name} (${id}), tools=${PluginRegistry.getTools(id).length}, kits=${PluginRegistry.getToolKits(id).length}, enabled=${finalEnabled}`,
    );

    // 注册命令提供者
    const cmdProviders = api.getCommandProviders();
    instance.commandProviderIds = [];
    for (const cp of cmdProviders) {
      this.commandRegistry.register(cp);
      instance.commandProviderIds.push(cp.id);
    }

    // 插件集合变化 → 通知前端刷新 slot 清单
    this.eventBus.emit("plugins.changed", { pluginId: id, action: "registered" });
  }

  private isV6Plugin(plugin: PluginBase): boolean {
    const candidate = plugin as any;
    return (
      Number(plugin.manifest.apiVersion ?? 0) >= 6 &&
      typeof candidate.apply === "function"
    );
  }

  /**
   * v6 插件注册路径：apply(ctx) + inject 等待 + effect 回收。
   * 与 v5 的 onLoad(api)/flush 路径分开，避免把新生命周期塞进旧 facade。
   */
  private async registerV6Plugin(
    plugin: PluginBase,
    finalEnabled: boolean,
    dataDir?: string,
  ): Promise<void> {
    const id = plugin.manifest.id;

    // v6 注册走 PluginContextImpl 的原生服务，不再构造 v5 PluginApiImpl。
    PluginRegistry.registerManifest(plugin.manifest);

    const scopedLlm = new LlmService(this.llmService, this.providerStore, {
      defaultPurpose: `plugin:${id}`,
    });

    const candidate = plugin as any;
    const staticInject = candidate.constructor?.inject;
    const runtimePlugin = {
      inject: Array.isArray(candidate.inject)
        ? [...candidate.inject]
        : Array.isArray(staticInject)
          ? [...staticInject]
          : undefined,
      apply: candidate.apply.bind(candidate),
      onStart:
        typeof candidate.onStart === "function"
          ? candidate.onStart.bind(candidate)
          : undefined,
      onStop:
        typeof candidate.onStop === "function"
          ? candidate.onStop.bind(candidate)
          : undefined,
      onUnload:
        typeof candidate.onUnload === "function"
          ? candidate.onUnload.bind(candidate)
          : undefined,
    };

    const runtime = new PluginRuntime({
      pluginId: id,
      plugin: runtimePlugin,
      services: this.serviceRegistry,
      logger: this.logger,
      createContext: (effects) =>
        new PluginContextImpl({
          pluginId: id,
          pluginName: plugin.manifest.name,
          manifest: plugin.manifest,
          pluginDir: plugin.manifest.pluginPath,
          dataDir,
          services: this.serviceRegistry,
          effects,
          httpRegistry: this.httpRegistry,
          llm: scopedLlm,
          providerHttp: this.providerHttp,
          settingsStorage: this.settingsStorage,
          eventBus: this.eventBus,
          logger: this.logger,
          nlsService: this.nlsService,
          workRegistry: this.workRegistry,
          workSources: this.workSources,
          hookRegistry: this.hookRegistry,
          localCommandRegistry: this.localCommandRegistry,
          commandRegistry: this.commandRegistry,
          speechEngineRegistry: this.speechEngineRegistry,
          providerCoordinator: this.providerCoordinator,
          turnReminderRegistry: this.turnReminderRegistry,
          isPluginEnabled: () => {
            const inst = this.instances.get(id);
            return inst ? inst.enabled : finalEnabled;
          },
          isSystemPlugin: this.isTrustedSystemPlugin(plugin),
        }),
      onContext: (ctx) => {
        const inst = this.instances.get(id);
        if (inst) inst.context = ctx;
      },
    });

    await runtime.setEnabled(finalEnabled);

    try {
      await runtime.start();
    } catch (error) {
      PluginRegistry.clearPlugin(id);
      PluginAgentRegistry.removeByPlugin(id);
      throw error;
    }

    if (runtime.getState() === "failed") {
      PluginRegistry.clearPlugin(id);
      PluginAgentRegistry.removeByPlugin(id);
      throw new Error(`Plugin ${id} failed to apply v6 context`);
    }

    // v6 首装可能是禁用态：同步一次贡献注册表的 active 位（后续启停走 setPluginEnabled）
    this.providerCoordinator?.setActive(id, finalEnabled);
    this.speechEngineRegistry?.setPluginEnginesActive(id, finalEnabled);

    plugin._enabled = finalEnabled;
    const instance: PluginInstance = {
      plugin,
      manifest: plugin.manifest,
      enabled: finalEnabled,
      source: plugin.manifest.source || "builtin",
      pluginPath: plugin.manifest.pluginPath,
      runtime,
      context: runtime.getContext(),
    };
    this.instances.set(id, instance);

    this.logger.log(
      `Plugin registered (v6): ${plugin.manifest.name} (${id}), state=${runtime.getState()}, enabled=${finalEnabled}`,
    );
    this.eventBus.emit("plugins.changed", { pluginId: id, action: "registered" });
  }

  /**
   * 把 PluginApi 收集到的供应商贡献提交到 app 级注册表。
   * 无贡献时跳过（普通工具插件零开销）。
   */
  private commitProviderContributions(
    pluginId: string,
    api: PluginApiImpl,
    enabled: boolean,
  ): void {
    if (!this.providerCoordinator) return;
    const contributions = api.getProviderContributions();
    const hasAdapters = (contributions.adapters?.length || 0) > 0;
    const hasTypes = (contributions.types?.length || 0) > 0;
    if (!hasAdapters && !hasTypes) return;
    this.providerCoordinator.commit(pluginId, contributions, enabled);
  }

  /**
   * 把 PluginApi 收集到的语音引擎提交到 speech 模块的 app 级注册表。
   * 无贡献时跳过（普通工具插件零开销）。
   */
  private commitSpeechEngines(
    pluginId: string,
    api: PluginApiImpl,
    enabled: boolean,
  ): void {
    if (!this.speechEngineRegistry) return;
    const engines = api.getSpeechEngines();
    if (!engines.length) return;
    this.speechEngineRegistry.registerPluginEngines(pluginId, engines, enabled);
  }

  /**
   * 卸载插件
   */
  async unregisterPlugin(pluginId: string): Promise<void> {
    const instance = this.instances.get(pluginId);
    if (!instance) return;

    if (this.hasSystemAgentPlugin(pluginId)) {
      this.logger.warn(
        `Refusing to unregister system agent plugin: ${pluginId}`,
      );
      return;
    }

    if (instance.runtime) {
      await instance.runtime.unload();
    } else {
      if (instance.enabled && instance.plugin.onStop) {
        await instance.plugin.onStop().catch((err) => {
          this.logger.error(`Plugin ${pluginId} onStop failed: ${err.message}`);
        });
      }

      if (instance.plugin.onUnload) {
        await instance.plugin.onUnload().catch((err) => {
          this.logger.error(`Plugin ${pluginId} onUnload failed: ${err.message}`);
        });
      }
    }
    PluginRegistry.clearPlugin(pluginId);
    for (const providerId of instance.commandProviderIds || []) {
      this.commandRegistry?.unregister?.(providerId);
    }
    PluginAgentRegistry.removeByPlugin(pluginId);
    this.providerCoordinator?.remove(pluginId);
    this.speechEngineRegistry?.removePluginEngines(pluginId);
    this.hookRegistry?.unregisterPlugin(pluginId);
    this.localCommandRegistry?.unregisterByPlugin(pluginId);
    this.turnReminderRegistry?.unregisterByPlugin(pluginId);
    this.httpRegistry?.unregisterPlugin(pluginId);
    // 已接受的插件 work 不撤销；只阻止新 start。
    this.workSources?.unregisterByPlugin(pluginId);
    // 插件注册过的技能由宿主代清：外部插件拿不到 SkillRegistry 实例，
    // 不清会留下「同 id 重新安装后旧技能复活」的幽灵能力
    // （技能可见性靠 isPluginEnabled 判定，但插件重新启用后它就又可见了）。
    try {
      SkillRegistry.getInstance()?.unregisterByProvider(`plugin:${pluginId}`);
    } catch (err: any) {
      this.logger.warn(`Skill cleanup for ${pluginId} failed: ${err?.message ?? err}`);
    }
    this.instances.delete(pluginId);
    this.logger.log(`Plugin unregistered: ${pluginId}`);
    this.eventBus.emit("plugins.changed", { pluginId, action: "unregistered" });
  }

  /**
   * 重新加载插件
   */
  async reloadPlugin(pluginId: string): Promise<void> {
    const instance = this.instances.get(pluginId);
    if (!instance) {
      this.logger.warn(`Plugin ${pluginId} not found, cannot reload`);
      return;
    }
    if (this.hasSystemAgentPlugin(pluginId)) {
      throw new Error(
        `内置系统智能体所属插件「${pluginId}」不可重载`,
      );
    }

    const plugin = instance.plugin;
    const wasEnabled = instance.enabled;

    await this.unregisterPlugin(pluginId);
    await this.registerPlugin(plugin, wasEnabled);

    this.logger.log(`Plugin reloaded: ${pluginId}, enabled=${wasEnabled}`);
  }

  /**
   * 启用/禁用插件
   */
  async setPluginEnabled(pluginId: string, enabled: boolean): Promise<void> {
    const instance = this.instances.get(pluginId);
    if (!instance) return;

    if (
      (instance.manifest.category === "system" ||
        instance.manifest.essential) &&
      !enabled
    ) {
      this.logger.warn(`Cannot disable system plugin: ${pluginId}`);
      return;
    }

    try {
      await this.settingsStorage.updateSettings(SG_PLUGINS, {
        [pluginId]: { enabled },
      });
    } catch (err) {
      this.logger.error(
        `Failed to persist plugin state for ${pluginId}: ${err}`,
      );
    }

    if (instance.runtime) {
      if (enabled && !instance.enabled) {
        await instance.runtime.setEnabled(true);
        instance.enabled = true;
        instance.plugin._enabled = true;
        this.logger.log(`Plugin ${pluginId} enabled`);
      } else if (!enabled && instance.enabled) {
        this.providerCoordinator?.setActive(pluginId, false);
        await instance.runtime.setEnabled(false);
        instance.enabled = false;
        instance.plugin._enabled = false;
        this.logger.log(`Plugin ${pluginId} disabled`);
      }
    } else if (enabled && !instance.enabled) {
      if (instance.plugin.onStart) {
        await instance.plugin.onStart().catch((err) => {
          this.logger.error(
            `Plugin ${pluginId} onStart failed: ${err.message}`,
          );
        });
      }
      instance.enabled = true;
      instance.plugin._enabled = true;
      this.logger.log(`Plugin ${pluginId} enabled`);
    } else if (!enabled && instance.enabled) {
      // 先摘掉供应商能力，再执行可能耗时的 onStop，避免停用窗口内继续路由新请求
      this.providerCoordinator?.setActive(pluginId, false);
      if (instance.plugin.onStop) {
        await instance.plugin.onStop().catch((err) => {
          this.logger.error(`Plugin ${pluginId} onStop failed: ${err.message}`);
        });
      }
      instance.enabled = false;
      instance.plugin._enabled = false;
      this.logger.log(`Plugin ${pluginId} disabled`);
    }

    // 供应商包：协议路由/类型卡随插件启停即时切换（保留定义，不重新 require）
    this.providerCoordinator?.setActive(pluginId, enabled);
    // 语音引擎：停用后 catalog 不再下发、请求路由也会拒绝
    this.speechEngineRegistry?.setPluginEnginesActive(pluginId, enabled);

    // 插件启停状态变化 → 通知前端刷新 slot 清单
    this.eventBus.emit("plugins.changed", { pluginId, action: enabled ? "enabled" : "disabled" });
  }

  // ── 工具聚合 ──

  /** 检查插件是否已全局启用 */
  isPluginEnabled(pluginId: string): boolean {
    const inst = this.instances.get(pluginId);
    if (!inst) return false;
    if (inst.manifest.category === "system" || inst.manifest.essential)
      return true;
    return inst.enabled;
  }

  private isPluginAvailable(id: string): boolean {
    return this.isPluginEnabled(id);
  }

  /**
   * 获取所有已启用插件的工具定义
   */
  async getTools(
    context?: PluginContext,
    enabledPlugins?: string[],
  ): Promise<Array<{ pluginId: string; tools: ToolHandlerDef[] }>> {
    const result: Array<{ pluginId: string; tools: ToolHandlerDef[] }> = [];
    for (const [id, instance] of this.instances) {
      if (enabledPlugins && !enabledPlugins.includes(id)) continue;
      if (!this.isPluginAvailable(id)) continue;

      let tools = PluginRegistry.getTools(id);

      if (tools.length > 0) {
        result.push({ pluginId: id, tools });
      }
    }
    return result;
  }

  /** 获取指定插件的工具定义（仅用于前端列表展示） */
  getPluginTools(pluginId: string): ToolHandlerDef[] {
    return PluginRegistry.getTools(pluginId);
  }

  /**
   * 获取所有懒加载 ToolKit/ToolSet 的激活词
   */
  async getToolActivators(
    resolved: ResolvedPluginInfo[],
  ): Promise<Array<{ name: string; activator: string }>> {
    const activators: Array<{ name: string; activator: string }> = [];

    for (const rp of resolved) {
      if (!rp.enabled) continue;

      // 从 ToolKit 收集
      for (const tk of rp.enabledToolKits) {
        if (!tk.enabled) continue;
        if (tk.loadMode !== "lazy") continue;
        activators.push({
          name: tk.id,
          activator: tk.activator || `${rp.plugin.name} toolkit`,
        });
      }
    }

    return activators;
  }

  // ── 查询 ──

  getPlugin(pluginId: string): PluginInstance | undefined {
    return this.instances.get(pluginId);
  }

  /** 获取插件来源 */
  getPluginSource(pluginId: string): "builtin" | "dev" | "user" | undefined {
    return this.instances.get(pluginId)?.source;
  }

  // ==================== 统一决议层 ====================

  /**
   * 统一决议（V3）：给定上下文，返回所有插件的启用状态 + 可用工具 + 工具包信息
   *
   * 两层开关语义（配置与解析已彻底分离）：
   * - 全局层（GlobalPluginConfig，持久化于 SG_PLUGINS/plugins_config）：
   *   仅控制插件级启停（entry.enabled），由 resolveGlobalLayer 独立解析；
   *   enabled=true 与 enabled=false 均生效（默认关闭的 user/extended 插件可被显式启用）
   * - 智能体层（RolePluginConfig，即 agent/session settings.plugins）：
   *   仅裁剪工具包（toolkits_filter/deny/allow），由 applyRoleLayer 独立消费；
   *   不消费 entry.enabled，旧智能体数据中的插件级开关被直接忽略
   * - 二级过滤：全局关闭的插件其工具包对智能体层不可见——applyRoleLayer
   *   直接跳过未启用插件，智能体层对它们的 allow/deny 均不生效
   *
   * 这是 PluginManager 对外唯一决议入口。
   * ToolExecutor / PromptCollector 等消费方通过 ResolvedPluginInfo 使用结果。
   */
  async resolvePlugins(
    session?: ISessionContext,
    roleCfg?: RolePluginConfig,
    skipHandler = false,
    /**
     * 可见性判定用的智能体 id 覆盖（无 session 的查询路径用）。
     * 例如智能体设置页的 /plugins/query：没有会话，但必须按「正在编辑的智能体」
     * 解析 visibleTo，否则插件专属能力会被错误地放大/隐藏。
     */
    visibilityAgentId?: string | null,
  ): Promise<ResolvedPluginInfo[]> {
    const agentId =
      visibilityAgentId !== undefined
        ? visibilityAgentId
        : (session?.agentId ?? null);
    const isAssistantFixedAgent = agentId === ASSISTANT_AGENT_ID;
    // 全局层 → 智能体层：两个配置各自独立解析，互不耦合
    const stateMap = await this.resolveGlobalLayer();
    let effectiveRoleCfg = roleCfg;
    if (isAssistantFixedAgent) {
      // 豆豆固定策略：宿主代码白名单压过全局启停/role/visibleTo/essential/self。
      for (const [id, state] of stateMap) {
        state.deniedToolkits.clear();
        state.enabled = isAssistantFixedPluginAllowed(id);
        state.effective = "default";
      }
      effectiveRoleCfg = buildAssistantFixedRoleConfig();
    } else {
      this.applyRoleLayer(stateMap, roleCfg);
      this.applyVisibilityLayer(stateMap, agentId);
      this.applyLockedKitLayer(stateMap, agentId);
    }
    const kitAvailability = this.buildKitAvailability(
      stateMap,
      effectiveRoleCfg,
    );

    let result: ResolvedPluginInfo[] = [];
    for (const [, state] of stateMap) {
      result.push(
        await this.buildPluginResult(
          state,
          skipHandler,
          session,
          effectiveRoleCfg,
          kitAvailability,
          agentId,
        ),
      );
    }
    if (isAssistantFixedAgent) {
      result = filterAssistantFixedResolvedPlugins(result);
    }
    return result;
  }

  /**
   * 锁定常开层（v4.1）：插件智能体绑定的工具包豁免一切智能体层裁剪。
   *
   * 在 roleLayer（消费侧收窄）与 visibilityLayer（生产侧收窄）之后执行：
   * agentId 命中插件智能体时，把其绑定工具包从 deniedToolkits 移除——
   * 用户的 `__strategy: "deny_nonsystem"` / 白名单 / 黑名单都压不过绑定声明，
   * 语义镜像 essential 插件的"工具包不可被任何方式拒绝"。
   *
   * 自治理（governance:"self"）包不在此豁免：mcp/skill/sub_agent 的可见性
   * 由各自 handler 按 roleCfg 裁决，store 层合成 settings 已重申其门控。
   */
  private applyLockedKitLayer(
    stateMap: Map<string, PluginResolutionState>,
    agentId: string | null | undefined,
  ): void {
    if (!agentId) return;
    const reg = PluginAgentRegistry.findVisibleById(agentId);
    if (!reg) return;
    const lockedRefs = normalizeKitRefs(reg);
    if (lockedRefs.length === 0) return;

    for (const { pluginId, kitId } of lockedRefs) {
      const state = stateMap.get(pluginId);
      if (!state || !state.enabled) continue; // 全局禁用：能力面整体消失
      const kitReg = PluginRegistry.getToolKits(pluginId).find(
        (k) => k.def.id === kitId,
      );
      if (!kitReg || kitReg.def.governance === "self") continue;
      state.deniedToolkits.delete(kitId);
    }
  }

  /**
   * 构建全量工具包可用性快照（"pluginId:kitId" → 是否可用），
   * 供 requiresAnyKits 依赖判定消费。
   *
   * 可用 = ① 所属插件全局启用（两层状态此时已对全部插件算完）
   *      + ② 工具包未被智能体层拒；自治理（governance:"self"）工具包
   *        不参与 applyRoleLayer，改按其自有条目用 isToolkitAllowedByRoleConfig 裁决
   *        （与各自 handler 的判定语义一致）。
   * 刻意静态：不执行依赖包的 handler，预览/无 session 路径同样可判定。
   */
  private buildKitAvailability(
    stateMap: Map<string, PluginResolutionState>,
    roleCfg: RolePluginConfig | undefined,
  ): Map<string, boolean> {
    const availability = new Map<string, boolean>();
    for (const [id, state] of stateMap) {
      for (const kitReg of PluginRegistry.getToolKits(id)) {
        const allowed =
          kitReg.def.governance === "self"
            ? isToolkitAllowedByRoleConfig(
                roleCfg?.[id],
                kitReg.def.id,
              )
            : !state.deniedToolkits.has(kitReg.def.id);
        availability.set(`${id}:${kitReg.def.id}`, state.enabled && allowed);
      }
    }
    return availability;
  }
  /**
   * 从全局配置读取单个插件的启停状态（registerPlugin 与 resolveGlobalLayer 共用，
   * 保证启动装载与运行时决议对同一份持久化配置的解读一致）
   *
   * 兼容两种持久化形态：
   * - 旧格式：布尔直存（true/false）
   * - 新格式：{ enabled: boolean }
   */
  private readGlobalEnabled(
    globalCfg: GlobalPluginConfig,
    manifest: PluginManifest,
  ): boolean {
    if (manifest.essential || manifest.category === "system") return true;
    // 供应商包默认启用：安装即生效（类型卡/协议可用），用户显式禁用仍以持久化配置为准。
    // 代码包在装载阶段已经 require，禁用只影响能力可见性，不改变执行面。
    const defaultEnabled =
      manifest.category === "core" ||
      !!manifest.providerApi ||
      !!manifest.provides;
    // 持久化可能是遗留的布尔直存或新格式对象，先按 unknown 收窄再判断
    const pluginVal: unknown = globalCfg[manifest.id];
    if (pluginVal === true || pluginVal === false) {
      return pluginVal;
    }
    if (pluginVal && typeof pluginVal === "object" && "enabled" in pluginVal) {
      return (pluginVal as GlobalPluginEntryConfig).enabled !== false;
    }
    return defaultEnabled;
  }

  /**
   * 全局层决议：只读 SG_PLUGINS（plugins_config），决定每个插件的启停。
   * 不消费任何智能体配置；显式配置过的插件标记 effective='global'。
   */
  private async resolveGlobalLayer(): Promise<
    Map<string, PluginResolutionState>
  > {
    const rawGlobal = await this.settingsStorage.getSettings(SG_PLUGINS);
    // 只读拷贝：不变异持久化的全局配置
    const globalCfg: GlobalPluginConfig = { ...(rawGlobal || {}) };

    const stateMap = new Map<string, PluginResolutionState>();
    for (const [id, instance] of this.instances) {
      const isEssential = instance.manifest.essential === true;
      stateMap.set(id, {
        manifest: instance.manifest,
        enabled: this.readGlobalEnabled(globalCfg, instance.manifest),
        // 显式写入过全局配置的插件标记为全局层决策；essential 恒为默认
        effective:
          !isEssential && globalCfg[id] !== undefined ? "global" : "default",
        deniedToolkits: new Set(),
      });
    }
    return stateMap;
  }

  /**
   * 智能体层决议：只消费智能体配置（agent/session settings.plugins），
   * 在全局已启用的插件范围内裁剪工具包，不触碰插件启停。
   *
   * - __strategy="deny_nonsystem"：拒绝所有非受保护插件的全部工具包（"全部禁用"）
   * - __default=false：白名单模式（未显式允许的工具包默认拒绝）
   * - 全局关闭的插件直接跳过——智能体层对它们的 allow/deny 均不生效（二级过滤）
   * - essential 插件的工具包不可被任何方式拒绝（如 universal_tools 的 lazy_tools 元能力）；
   *   system 分类插件（mcp/skill/sub_agent）的插件本体不可禁用，但工具包可按智能体裁剪
   * - 智能体层条目中遗留的 enabled 字段被显式忽略（智能体层不再控制插件启停）
   */
  private applyRoleLayer(
    stateMap: Map<string, PluginResolutionState>,
    roleCfg: RolePluginConfig | undefined,
  ): void {
    if (!roleCfg) return;

    const denyAllKits = roleCfg.__strategy === "deny_nonsystem";
    const roleDefault = roleCfg.__default ?? true;

    for (const [id, state] of stateMap) {
      if (!state.enabled) continue; // 全局已禁用 → 没有可裁剪的能力
      if (state.manifest.essential) continue; // 受保护插件，工具包不可裁剪

      const kits = PluginRegistry.getToolKits(id);
      if (kits.length === 0) continue;

      const denyAllOfPlugin = () => {
        for (const k of kits) state.deniedToolkits.add(k.def.id);
      };

      if (denyAllKits) {
        denyAllOfPlugin();
        continue;
      }

      const entry = roleCfg[id];
      if (!entry || typeof entry !== "object") {
        // 白名单模式下未显式配置的插件 → 全部工具包默认拒绝
        if (!roleDefault) denyAllOfPlugin();
        continue;
      }

      const e = entry as RolePluginEntryConfig;
      if (e.toolkits_filter === "deny_all") {
        // 全部禁用：压过两个列表（列表原样保留在配置里，供解除时恢复）
        denyAllOfPlugin();
      } else if (e.toolkits_filter === "allow") {
        // 白名单：先全拒，再放行显式允许的
        denyAllOfPlugin();
        for (const a of e.toolkits_allow || []) {
          state.deniedToolkits.delete(a);
        }
      } else {
        // 黑名单（默认）：累加拒绝列表
        for (const d of e.toolkits_deny || []) {
          state.deniedToolkits.add(d);
        }
      }
    }
  }

  /**
   * 作用域层决议（v4）：插件注册侧声明的 visibleTo。
   *
   * 与 applyRoleLayer 的方向相反——roleLayer 是消费侧收窄（智能体配置裁插件能力），
   * 本层是生产侧收窄（插件声明能力只给谁用）。在 roleLayer 之后执行并追加拒绝，
   * 压过白名单 allow：智能体配置不能把限定作用域的工具包"复活"。
   *
   * 自治理（governance:"self"）工具包不适用：它们的可见性由各自 handler 裁决
   * （本期限定外部插件不可声明 governance，内建包不声明 visibleTo）。
   */
  private applyVisibilityLayer(
    stateMap: Map<string, PluginResolutionState>,
    agentId: string | null | undefined,
  ): void {
    for (const [id, state] of stateMap) {
      if (!state.enabled) continue;
      for (const kitReg of PluginRegistry.getToolKits(id)) {
        if (kitReg.def.governance === "self") continue;
        if (
          !isVisibleToAgent(kitReg.def.visibleTo, id, agentId) &&
          !state.deniedToolkits.has(kitReg.def.id)
        ) {
          state.deniedToolkits.add(kitReg.def.id);
        }
      }
    }
  }

  /**
   * 根据插件状态构建 ResolvedPluginInfo
   *
   * enabledToolKits 返回全部工具包：被智能体层裁剪的以 enabled=false 标记，
   * 且不解析其 handler（loadMode/activator 取注册默认值），其工具与提示词
   * 均不进入运行时。
   */
  private async buildPluginResult(
    state: PluginResolutionState,
    skipHandler: boolean,
    session?: ISessionContext,
    roleCfg?: RolePluginConfig,
    kitAvailability?: Map<string, boolean>,
    /** 可见性判定用智能体 id（由 resolvePlugins 统一计算） */
    visibilityAgentId: string | null = session?.agentId ?? null,
  ): Promise<ResolvedPluginInfo> {
    const manifest = state.manifest;
    const allTools = [
      ...PluginRegistry.getTools(manifest.id),
      ...PluginRegistry.getToolKits(manifest.id).flatMap((k) => k.tools),
    ];

    if (!state.enabled) {
      return {
        enabled: false,
        effective: state.effective,
        plugin: manifest,
        enabledTools: [],
        allTools,
        enabledToolKits: PluginRegistry.getToolKits(manifest.id).map((k) => ({
          id: k.def.id,
          name: k.def.name || k.def.id,
          description: k.def.description,
          loadMode: k.def.loadMode || "eager",
          activator: k.def.activator,
          enabled: false,
          // 运行时可见性（与 enabled 解耦）：插件专属能力在无会话/其他智能体下
          // 仍应让消费方知道"这个包存在但我不该看见"，设置页据此直接隐藏。
          visible:
            k.def.governance === "self" ||
            isVisibleToAgent(k.def.visibleTo, manifest.id, visibilityAgentId),
          toolCount: k.tools.length,
          promptCount: k.prompts.length,
        })),
        workspaceProviders: PluginRegistry.getWorkspaceProviders(manifest.id),        attachmentTypes: PluginRegistry.getAttachmentTypes(manifest.id),
        uiPages: PluginRegistry.getUiPages(manifest.id),
        source: manifest.source,
        pluginPath: manifest.pluginPath,
      };
    }

    const enabledTools: ToolHandlerDef[] = [
      ...PluginRegistry.getTools(manifest.id),
    ].filter(
      // v4：顶层工具的作用域声明——其他智能体/无智能体上下文时不可见。
      // findTool 执行侧同样从 enabledTools 查找，自然 fail-closed。
      (t) => isVisibleToAgent(t.visibleTo, manifest.id, visibilityAgentId),
    );
    const enabledToolKits: ResolvedPluginInfo["enabledToolKits"] = [];

    for (const kitReg of PluginRegistry.getToolKits(manifest.id)) {
      // 自治理工具包不参与智能体层过滤：applyRoleLayer 写入的 deniedToolkits 对其无效。
      // 这是 handler 必然被执行的前提——被 deny 的工具包会跳过 handler 直接取静态默认值。
      const isSelfGoverned = kitReg.def.governance === "self";
      // 可见性（visibleTo）与消费侧 enabled 解耦：设置页需要区分
      // 「被当前智能体配置关掉」（仍展示、可重新打开）和
      // 「本来就不属于这个智能体」（直接隐藏，不允许通过配置复活）。
      const visible =
        isSelfGoverned ||
        isVisibleToAgent(kitReg.def.visibleTo, manifest.id, visibilityAgentId);
      const denied =
        !isSelfGoverned && state.deniedToolkits.has(kitReg.def.id);
      // requiresAnyKits 依赖判定（OR 语义）：声明的生产者工具包全部不可用时整包隐藏。
      // enabled 保持 true——配置层并未拒绝本包，只是"依赖缺失"；loadMode=none
      // 让工具不进 enabledTools、提示词不进 PromptCollector，等价于"从未注册"。
      const depsUnmet =
        !!kitReg.def.requiresAnyKits?.length &&
        !kitReg.def.requiresAnyKits.some((dep) => kitAvailability?.get(dep));
      let loadMode: ToolKitLoadMode = kitReg.def.loadMode || "eager";
      let activator = kitReg.def.activator;

      if (depsUnmet) {
        loadMode = "none";
      } else if (!denied) {
        try {
          if (kitReg.def.handler && !skipHandler && session) {
            const runtime = await kitReg.def.handler({
              session,
              pluginsConfig: roleCfg,
            } as PluginContext);
            if (runtime) {
              loadMode = (runtime.loadMode as ToolKitLoadMode) ?? loadMode;
              activator = runtime.activator ?? activator;
            }
          }
        } catch {}

        // eager 工具包的工具直接进入启用列表
        if (loadMode === "eager") {
          enabledTools.push(...kitReg.tools);
        }
      }

      enabledToolKits.push({
        id: kitReg.def.id,
        name: kitReg.def.name || kitReg.def.id,
        description: kitReg.def.description,
        loadMode,
        activator,
        enabled: !denied,
        visible,
        toolCount: kitReg.tools.length,
        promptCount: kitReg.prompts.length,
      });
    }

    return {
      enabled: true,
      effective: state.effective,
      plugin: manifest,
      enabledTools,
      allTools,
      enabledToolKits,
      workspaceProviders: PluginRegistry.getWorkspaceProviders(manifest.id),
      attachmentTypes: PluginRegistry.getAttachmentTypes(manifest.id),
      uiPages: PluginRegistry.getUiPages(manifest.id),
      source: manifest.source,
      pluginPath: manifest.pluginPath,
    };
  }
}
