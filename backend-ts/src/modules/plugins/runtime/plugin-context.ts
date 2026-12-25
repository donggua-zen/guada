/**
 * 插件 v6 运行时上下文（`apply(ctx)` 里的 ctx）。
 *
 * 与旧的 per-call `PluginContext`（session/toolCallId）不同：
 * - 本对象是 per-plugin、长生命周期的；
 * - `ctx.llm`、`ctx.storage` 等与具体会话无关；
 * - 每个注册都返回 disposer，并自动挂到 EffectScope；
 * - `ctx.inject()` 等待服务就绪，`ctx.get()` 做可选探测。
 *
 * 注册走原生 PluginRegistry / PluginHttpRegistry / SettingsStorage，
 * 不依赖待删除的 v5 `PluginApiImpl`；v5 旧插件仍走自己的 onLoad(api) 路径。
 */

import { Logger } from "@nestjs/common";
import type {
  PluginManifest,
  PluginSkillDef,
  PluginJobDef,
  PluginWorkDef,
  PluginWorkSourceDef,
  PluginAgentDef,
  PluginHookDef,
  LocalCommandDef,
  ThemeRegistration,
  UiPageRegistration,
  AttachmentTypeRegistration,
  ToolHandlerDef,
  ToolKitDef,
  ToolKitHandle,
  PromptSectionDef,
  PromptTransformDef,
  RpcHandler,
  SlotRegistration,
  VisibleToAgent,
} from "../types/plugin.types";
import { PLUGIN_API_VERSION as HOST_PLUGIN_API_VERSION } from "../types/plugin.types";
import type { PluginHttpRouteDef } from "../types/plugin.types";
import { PluginRegistry } from "../registry/plugin-registry";
import { PluginAgentRegistry } from "../registry/plugin-agent.registry";
import { buildToolHandlerDef } from "./tool-def";
import { Toolkit } from "../toolkit/toolkit";
import { sanitizeRawToolSchema } from "../toolkit/schema-compat.util";
import type { PluginHttpRegistry } from "../http/plugin-http.registry";
import type { SettingsStorage } from "../../../common/utils/settings-storage.util";
import type { EventBusService } from "../../../common/events/event-bus.service";
import { DeniedLlmService, LlmService } from "../llm/llm-service";
import { EffectScope, type Disposer } from "./effect-scope";
import {
  DeniedProviderHttpService,
  ProviderHttpService,
} from "./provider-http.service";
import { ServiceRegistry } from "./service-registry";
import { SkillRegistry } from "../../skills/core/skill-registry.service";
import type { NlsService } from "../i18n/nls.service";
import type { PluginHookRegistry } from "../hooks/plugin-hook.registry";
import type { LocalSlashCommandRegistry } from "../../chat/commands/local-slash-command.registry";
import type { CommandProviderRegistry } from "../../commands/command-provider-registry.service";
import type { SpeechEngineRegistry } from "../../speech/speech-engine.registry";
import type { SpeechEngine } from "../../speech/speech-engine.types";
import { validateSpeechEngineDefinition } from "../../speech/speech-engine.types";
import type { ProviderContributionCoordinator } from "../../llm-core/provider-contribution.coordinator";
import type { ProviderTypeCard } from "../../llm-core/bundled-catalog.service";
import type {
  IProtocolAdapter,
  ProtocolCapabilities,
} from "../../llm-core/adapters/base.adapter";
import type { ProtocolAdapterContribution } from "../../llm-core/types/provider-plugin.types";
import type { TurnReminderProvider } from "../turn-reminders/turn-reminder.types";
import type { TurnReminderRegistry } from "../turn-reminders/turn-reminder.registry";
import type { ICommandProvider } from "../../commands/interfaces/command-provider.interface";
import type { WorkspaceProviderFactory } from "../../../common/workspace/workspace-provider.interface";
import {
  assertPluginHookDef,
  buildPluginSkillDefinition,
  buildPromptSectionFromContent,
  commitPluginSkill,
  normalizeProtocolAdapter,
  normalizeProviderTypeCard,
  normalizeThemeRegistration,
  registerPluginWorkSource,
  resolvePluginAgentDef,
  startPluginJob,
  startPluginWork,
  validatePluginAgentDef,
  type PluginWorkRegistryLike,
  type PluginWorkSourceRegistryLike,
} from "./registration-helpers";

export interface PluginRuntimeInfo {
  id: string;
  manifest: PluginManifest;
  dir?: string;
  dataDir: string;
}

export interface PluginConfigService {
  getData(): Promise<Record<string, any>>;
  getValue<T>(key: string, defaultValue?: T): Promise<T>;
  setValue(key: string, value: any): Promise<void>;
  deleteValue(key: string): Promise<void>;
}

export interface PluginStorageService extends PluginConfigService {
  readonly dataDir: string;
}

export interface PluginLoggerService {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

export interface PluginEventService {
  emit<T>(event: string, payload: T): void;
}

export interface PluginToolService {
  register(def: any): Disposer;
  registerRaw(def: ToolHandlerDef): Disposer;
  registerKit(def: ToolKitDef): ToolKitHandle;
}

export interface PluginPromptService {
  /** 兼容 PromptSectionDef 与 v5 `{content,...}` 糖（content 映射为 text）。 */
  register(def: PromptSectionDef | {
    content: string | ((ctx: any) => string | Promise<string>);
    frequency?: "STATIC" | "REGULAR" | "VOLATILE";
    description?: string;
    visibleTo?: VisibleToAgent;
  }): Disposer;
  registerSection(def: PromptSectionDef): Disposer;
  registerTransform(def: PromptTransformDef): Disposer;
}

export interface PluginSlotService {
  register(def: SlotRegistration): Disposer;
}

export interface PluginRouteService {
  register(def: PluginHttpRouteDef): Disposer;
}

export interface PluginRpcService {
  register(methods: Record<string, RpcHandler>): Disposer;
}

export interface PluginSkillService {
  register(def: PluginSkillDef): Disposer;
}

export interface PluginNlsService {
  register(locale: string, messages: Record<string, string>): Disposer;
}

export interface PluginHookService {
  register(def: PluginHookDef): Disposer;
}

export interface PluginCommandService {
  registerLocal(def: LocalCommandDef): Disposer;
  registerProvider(def: ICommandProvider): Disposer;
}

export interface PluginAgentService {
  register(def: PluginAgentDef): Disposer;
}

export interface PluginThemeService {
  register(def: ThemeRegistration): Disposer;
}

export interface PluginUiService {
  registerPage(def: UiPageRegistration): Disposer;
}

export interface PluginAttachmentService {
  register(def: AttachmentTypeRegistration): Disposer;
}

export interface PluginWorkspaceService {
  registerProvider(factory: WorkspaceProviderFactory): Disposer;
  registerConnectionType(factory: WorkspaceProviderFactory): Disposer;
}

export interface PluginSpeechService {
  register(engine: SpeechEngine): Disposer;
}

export interface PluginProviderService {
  registerType(card: ProviderTypeCard): Disposer;
  registerProtocolAdapter(def: {
    protocol: string;
    adapter: IProtocolAdapter;
    displayName?: string;
    capabilities?: ProtocolCapabilities;
  }): Disposer;
}

export interface PluginTurnReminderService {
  register(provider: TurnReminderProvider): Disposer;
}

export interface PluginJobService {
  /** 简单内存型后台任务（不绑定会话）；适合纯计算类任务。 */
  start(spec: {
    label: string;
    run: (signal: AbortSignal) => Promise<unknown>;
  }): string;
  /** 声明插件 work source（plugin:<id>:<name>），返回完整 source id。 */
  registerSource(def: PluginWorkSourceDef): string;
  /** 登记到宿主 WorkRegistry，返回 job-<uuid>；模型用 work_read/work_list/work_stop/work_send 交互。 */
  startWork(def: PluginWorkDef, sessionId?: string): string;
  /** startWork 的兼容别名（source 固定为 "job"）。 */
  startJob(def: PluginJobDef, sessionId?: string): string;
  get(
    id: string,
    sessionId?: string,
  ): { id: string; label: string; state: string; result?: unknown; error?: string } | undefined;
  cancel(id: string, sessionId?: string, reason?: string): boolean;
}

export interface PluginContext {
  readonly apiVersion: number;
  readonly plugin: PluginRuntimeInfo;
  readonly config: PluginConfigService;
  readonly storage: PluginStorageService;
  readonly logger: PluginLoggerService;
  readonly events: PluginEventService;
  readonly tools: PluginToolService;
  readonly prompts: PluginPromptService;
  readonly slots: PluginSlotService;
  readonly routes: PluginRouteService;
  readonly rpc: PluginRpcService;
  readonly skills: PluginSkillService;
  readonly nls: PluginNlsService;
  readonly hooks: PluginHookService;
  readonly commands: PluginCommandService;
  readonly agents: PluginAgentService;
  readonly themes: PluginThemeService;
  readonly ui: PluginUiService;
  readonly attachments: PluginAttachmentService;
  readonly workspaces: PluginWorkspaceService;
  readonly speech: PluginSpeechService;
  readonly providers: PluginProviderService;
  readonly turnReminders: PluginTurnReminderService;
  readonly jobs: PluginJobService;
  readonly llm: LlmService;
  /** 宿主代理的 provider HTTP：插件不接触 apiKey。 */
  readonly providerHttp: ProviderHttpService;

  get<T>(name: string): T | undefined;
  inject(deps: string[], callback: (ctx: PluginContext) => void | Promise<void>): Disposer;
  effect(fn: () => void | Promise<void>, label?: string): Disposer;
  provide<T>(name: string, value: T, dispose?: Disposer): Disposer;
}

export interface PluginContextOptions {
  pluginId: string;
  pluginName: string;
  manifest: PluginManifest;
  pluginDir?: string;
  dataDir?: string;
  services: ServiceRegistry;
  effects: EffectScope;
  httpRegistry?: Pick<PluginHttpRegistry, "register" | "unregister">;
  llm?: LlmService;
  providerHttp?: ProviderHttpService;
  settingsStorage?: SettingsStorage;
  eventBus?: Pick<EventBusService, "emit">;
  logger?: Logger;
  nlsService?: Pick<NlsService, "registerBundle" | "getBundle" | "unregisterBundle">;
  workRegistry?: PluginWorkRegistryLike;
  workSources?: PluginWorkSourceRegistryLike;
  hookRegistry?: Pick<PluginHookRegistry, "register" | "unregisterEntry">;
  localCommandRegistry?: Pick<LocalSlashCommandRegistry, "register"> & {
    unregister?: (pluginId: string, name: string) => boolean;
  };
  commandRegistry?: Pick<CommandProviderRegistry, "register" | "unregister">;
  speechEngineRegistry?: Pick<
    SpeechEngineRegistry,
    "registerPluginEngine" | "removePluginEngine" | "registerPluginEngines" | "setPluginEnginesActive"
  >;
  providerCoordinator?: Pick<ProviderContributionCoordinator, "commit" | "remove">;
  turnReminderRegistry?: Pick<TurnReminderRegistry, "register"> & {
    unregister?: (pluginId: string, providerId: string) => boolean;
  };
  /** 当前插件是否启用（用于 provider/speech 等带 active 位的注册表）。 */
  isPluginEnabled?: () => boolean;
  /** 宿主判定：受信内置系统插件（固定 id / 自由能力，不由插件自报）。 */
  isSystemPlugin?: boolean;
}

export class PluginContextImpl implements PluginContext {
  readonly apiVersion: number = HOST_PLUGIN_API_VERSION;
  readonly plugin: PluginRuntimeInfo;
  readonly config: PluginConfigService;
  readonly storage: PluginStorageService;
  readonly logger: PluginLoggerService;
  readonly events: PluginEventService;
  readonly tools: PluginToolService;
  readonly prompts: PluginPromptService;
  readonly slots: PluginSlotService;
  readonly routes: PluginRouteService;
  readonly rpc: PluginRpcService;
  readonly skills: PluginSkillService;
  readonly nls: PluginNlsService;
  readonly hooks: PluginHookService;
  readonly commands: PluginCommandService;
  readonly agents: PluginAgentService;
  readonly themes: PluginThemeService;
  readonly ui: PluginUiService;
  readonly attachments: PluginAttachmentService;
  readonly workspaces: PluginWorkspaceService;
  readonly speech: PluginSpeechService;
  readonly providers: PluginProviderService;
  readonly turnReminders: PluginTurnReminderService;
  readonly jobs: PluginJobService;
  readonly llm: LlmService;
  readonly providerHttp: ProviderHttpService;

  private readonly services: ServiceRegistry;
  private readonly effects: EffectScope;
  /** 插件私有服务：storage/tools/... 每个插件实例不同，不能放进全局 registry。 */
  private readonly localServices = new Map<string, unknown>();

  constructor(private readonly options: PluginContextOptions) {
    this.services = options.services;
    this.effects = options.effects;
    const track = (label: string, dispose: Disposer): Disposer => {
      this.effects.add(dispose, `${options.pluginId}:${label}`);
      return dispose;
    };

    const dataDir = options.dataDir ?? "";
    this.plugin = {
      id: options.pluginId,
      manifest: options.manifest,
      dir: options.pluginDir,
      dataDir,
    };

    const dataGroup = `plugin:${options.pluginId}`;
    const settings = options.settingsStorage;
    this.storage = {
      dataDir,
      getData: async () => (settings ? settings.getSettings(dataGroup) : {}),
      getValue: async <T>(key: string, defaultValue?: T) =>
        settings
          ? settings.getSettingValue(dataGroup, key, defaultValue)
          : (defaultValue as T),
      setValue: async (key: string, value: any) => {
        await settings?.updateSettings(dataGroup, { [key]: value });
      },
      deleteValue: async (key: string) => {
        await settings?.deleteSettingValue?.(dataGroup, key);
      },
    };
    this.config = this.storage;

    const logger = options.logger ?? new Logger(`Plugin:${options.pluginId}`);
    this.logger = {
      debug: (message, ...args) => logger.debug(message, ...args),
      info: (message, ...args) => logger.log(message, ...args),
      warn: (message, ...args) => logger.warn(message, ...args),
      error: (message, ...args) => logger.error(message, ...args),
    };

    this.events = {
      emit: <T>(event: string, payload: T) => {
        options.eventBus?.emit(event, payload);
      },
    };

    const registerSkillDisposer = (
      def: PluginSkillDef,
      toolkitId?: string,
      trackEffect = true,
    ): Disposer => {
      const registry = SkillRegistry.getInstance();
      if (!registry) {
        commitPluginSkill(options.pluginId, def, toolkitId);
        return () => {};
      }
      const skillId = String(def.name).toLowerCase();
      const previous = registry.get(skillId);
      const definition = buildPluginSkillDefinition(
        options.pluginId,
        def,
        toolkitId,
      );
      registry.register(definition);
      console.log(
        `[plugin:${options.pluginId}] registered skill: ${def.name}${toolkitId ? ` (toolkit: ${toolkitId})` : ""}`,
      );
      const dispose = () => {
        const current = registry.get(skillId);
        if (
          !current ||
          current.provider !== `plugin:${options.pluginId}` ||
          current.contentHash !== definition.contentHash
        ) {
          return;
        }
        if (previous) {
          registry.register(previous);
        } else {
          registry.unregister(skillId);
        }
      };
      return trackEffect
        ? track(`skill:${skillId}${toolkitId ? `@${toolkitId}` : ""}`, dispose)
        : dispose;
    };

    const registeredKitIds = new Set<string>();
    const kitHandles = new Map<string, Toolkit>();

    this.tools = {
      register: (def: any) => {
        const entry = buildToolHandlerDef(def);
        const added = PluginRegistry.registerTool(options.pluginId, entry);
        return track(`tool:${entry.name}`, () => {
          if (added) PluginRegistry.unregisterTool(options.pluginId, entry.name);
        });
      },
      registerRaw: (def: ToolHandlerDef) => {
        if (!def?.name || typeof def.name !== "string") {
          throw new Error(
            `plugin ${options.pluginId}: registerRawTool requires a name`,
          );
        }
        const added = PluginRegistry.registerTool(options.pluginId, {
          ...def,
          parameters: sanitizeRawToolSchema(def.parameters),
        });
        return track(`raw-tool:${def.name}`, () => {
          if (added) PluginRegistry.unregisterTool(options.pluginId, def.name);
        });
      },
      registerKit: (def: ToolKitDef) => {
        if (!def?.id || typeof def.id !== "string") {
          throw new Error(
            `plugin ${options.pluginId}: registerKit requires a kit id`,
          );
        }
        const existing = kitHandles.get(def.id);
        if (existing) return existing;

        const safeDef: ToolKitDef =
          options.manifest.source && options.manifest.source !== "builtin"
            ? { ...def, governance: undefined }
            : def;

        let disposed = false;
        let promptNames: string[] = [];
        let kitSkillDisposers: Disposer[] = [];
        let toolkit: Toolkit;

        const sync = () => {
          if (disposed) return;
          const reg = toolkit.toRegistration();
          PluginRegistry.upsertToolKit(options.pluginId, reg);

          for (const name of promptNames) {
            PluginRegistry.unregisterPromptSection(
              options.pluginId,
              name,
              "global",
            );
          }
          promptNames = [];
          reg.prompts.forEach((pm, index) => {
            const base =
              pm.frequency === "STATIC"
                ? 5500
                : pm.frequency === "VOLATILE"
                  ? 7500
                  : 6500;
            const name = `${options.pluginId}.toolkit.${reg.def.id}.${index}`;
            PluginRegistry.registerPromptSection(options.pluginId, {
              name,
              order: base + index,
              scope: "global",
              toolkitId: reg.def.id,
              text: pm.handler,
              description: pm.description,
            });
            promptNames.push(name);
          });

          for (const disposeSkill of kitSkillDisposers) {
            try {
              disposeSkill();
            } catch {
              /* ignore */
            }
          }
          kitSkillDisposers = reg.skills.map((skill) =>
            registerSkillDisposer(skill, reg.def.id, false),
          );
        };

        toolkit = new Toolkit(safeDef, options.pluginId, sync);
        registeredKitIds.add(toolkit.id);
        kitHandles.set(toolkit.id, toolkit);

        const disposeKit = () => {
          if (disposed) return;
          disposed = true;
          registeredKitIds.delete(toolkit.id);
          kitHandles.delete(toolkit.id);
          PluginRegistry.unregisterToolKit(options.pluginId, toolkit.id);
          for (const name of promptNames) {
            PluginRegistry.unregisterPromptSection(
              options.pluginId,
              name,
              "global",
            );
          }
          promptNames = [];
          for (const disposeSkill of kitSkillDisposers) {
            try {
              disposeSkill();
            } catch {
              /* ignore */
            }
          }
          kitSkillDisposers = [];
        };
        track(`toolkit:${toolkit.id}`, disposeKit);

        try {
          const maybe = safeDef.onLoad?.(toolkit);
          if (maybe && typeof (maybe as any).then === "function") {
            (maybe as any).catch((err: any) =>
              this.logger.error(
                `toolkit "${toolkit.id}" onLoad failed: ${String(err)}`,
              ),
            );
          }
        } catch (err: any) {
          this.logger.error(
            `toolkit "${toolkit.id}" onLoad failed: ${String(err)}`,
          );
        }
        sync();
        return toolkit;
      },
    };

    let promptSeq = 0;
    const registerPromptSectionInternal = (
      def: PromptSectionDef,
    ): Disposer => {
      if (!def?.name || typeof def.name !== "string") {
        throw new Error(
          `plugin ${options.pluginId}: registerPromptSection requires a name`,
        );
      }
      if (def.name.startsWith("builtin.")) {
        throw new Error(
          `plugin ${options.pluginId}: prompt section name "${def.name}" uses reserved prefix "builtin."`,
        );
      }
      const scope = def.scope || "global";
      const dup = PluginRegistry.getPromptSections(options.pluginId).find(
        (x) => x.name === def.name && (x.scope || "global") === scope,
      );
      if (dup) {
        throw new Error(
          `plugin ${options.pluginId}: prompt section "${def.name}" already registered in scope "${scope}"`,
        );
      }
      const added = PluginRegistry.registerPromptSection(options.pluginId, {
        ...def,
        scope,
      });
      return track(`prompt:${def.name}`, () => {
        if (added) {
          PluginRegistry.unregisterPromptSection(
            options.pluginId,
            def.name,
            scope,
          );
        }
      });
    };

    this.prompts = {
      register: (def: any) => {
        if (
          def &&
          def.content === undefined &&
          (def.text !== undefined || def.name)
        ) {
          return registerPromptSectionInternal(def as PromptSectionDef);
        }
        const section = buildPromptSectionFromContent(
          options.pluginId,
          def,
          promptSeq++,
        );
        return registerPromptSectionInternal(section);
      },
      registerSection: (def: PromptSectionDef) =>
        registerPromptSectionInternal(def),
      registerTransform: (def: PromptTransformDef) => {
        if (!def?.id || typeof def.transform !== "function") {
          throw new Error(
            `plugin ${options.pluginId}: registerPromptTransform requires id and transform`,
          );
        }
        if (
          PluginRegistry.getPromptTransforms(options.pluginId).find(
            (x) => x.id === def.id,
          )
        ) {
          throw new Error(
            `plugin ${options.pluginId}: prompt transform "${def.id}" already registered`,
          );
        }
        const added = PluginRegistry.registerPromptTransform(
          options.pluginId,
          def,
        );
        return track(`prompt-transform:${def.id}`, () => {
          if (added) {
            PluginRegistry.unregisterPromptTransform(options.pluginId, def.id);
          }
        });
      },
    };

    this.slots = {
      register: (def: SlotRegistration) => {
        const added = PluginRegistry.registerSlot(options.pluginId, def);
        return track(`slot:${def.name}/${def.component}`, () => {
          if (added) {
            PluginRegistry.unregisterSlot(
              options.pluginId,
              def.name,
              def.component,
            );
          }
        });
      },
    };

    this.routes = {
      register: (def: PluginHttpRouteDef) => {
        options.httpRegistry?.register(options.pluginId, def);
        return track(`route:${def.method} ${def.path}`, () =>
          options.httpRegistry?.unregister(options.pluginId, def.method, def.path),
        );
      },
    };

    this.rpc = {
      register: (methods: Record<string, RpcHandler>) => {
        const keys = Object.keys(methods);
        const previous = new Map<string, RpcHandler | undefined>(
          keys.map((key) => [
            key,
            PluginRegistry.getRpcHandler(options.pluginId, key),
          ]),
        );
        PluginRegistry.registerRpc(options.pluginId, methods);
        return track(`rpc:${keys.join(",")}`, () => {
          const owned = keys.filter((key) => previous.get(key) === undefined);
          if (owned.length > 0) {
            PluginRegistry.unregisterRpc(options.pluginId, owned);
          }
          for (const key of keys) {
            const prev = previous.get(key);
            if (prev !== undefined) {
              PluginRegistry.registerRpc(options.pluginId, { [key]: prev });
            }
          }
        });
      },
    };

    this.skills = {
      register: (def: PluginSkillDef) => registerSkillDisposer(def),
    };

    this.nls = {
      register: (locale: string, messages: Record<string, string>) => {
        const nls = options.nlsService;
        if (!nls) return () => {};
        const previous = nls.getBundle(options.pluginId, locale);
        nls.registerBundle(options.pluginId, locale, messages);
        const dispose = () => {
          if (previous) {
            nls.registerBundle(options.pluginId, locale, previous);
          } else {
            nls.unregisterBundle(options.pluginId, locale);
          }
        };
        return track(`nls:${locale}`, dispose);
      },
    };

    this.hooks = {
      register: (def: PluginHookDef) => {
        assertPluginHookDef(options.pluginId, def);
        const reg = options.hookRegistry;
        if (!reg) return () => {};
        const entryId = reg.register(options.pluginId, def);
        return track(`hook:${def.event}`, () => {
          reg.unregisterEntry(options.pluginId, entryId);
        });
      },
    };

    const localCommandNames = new Set<string>();
    const commandService: PluginCommandService = {
      registerLocal: (def: LocalCommandDef) => {
        if (!def?.name || !/^[a-z][a-z0-9-]*$/.test(def.name)) {
          throw new Error(
            `plugin ${options.pluginId}: local command name must match ^[a-z][a-z0-9-]*$, got "${def?.name}"`,
          );
        }
        if (typeof def.handler !== "function") {
          throw new Error(
            `plugin ${options.pluginId}: local command "${def.name}" requires a handler`,
          );
        }
        for (const name of [def.name, ...(def.aliases || [])]) {
          if (localCommandNames.has(name)) {
            throw new Error(
              `plugin ${options.pluginId}: local command "${name}" already registered`,
            );
          }
        }
        const reg = options.localCommandRegistry;
        if (!reg) return () => {};
        reg.register(def.name, async (ctx: any) => (await def.handler(ctx)) as any, {
          description: def.description,
          pluginId: options.pluginId,
          aliases: def.aliases,
        });
        for (const name of [def.name, ...(def.aliases || [])]) {
          localCommandNames.add(name);
        }
        return track(`local-command:${def.name}`, () => {
          reg.unregister?.(options.pluginId, def.name);
          for (const name of [def.name, ...(def.aliases || [])]) {
            localCommandNames.delete(name);
          }
        });
      },
      registerProvider: (provider: ICommandProvider) => {
        const reg = options.commandRegistry;
        if (!reg) return () => {};
        reg.register(provider);
        return track(`command-provider:${provider.id}`, () => {
          reg.unregister(provider.id);
        });
      },
    };
    this.commands = commandService;

    this.agents = {
      register: (def: PluginAgentDef) => {
        const validated = validatePluginAgentDef(options.pluginId, def);
        if (
          PluginAgentRegistry.getByPlugin(options.pluginId).some(
            (item) => item.defId === def.id,
          )
        ) {
          throw new Error(
            `plugin ${options.pluginId}: agent "${def.id}" already registered`,
          );
        }
        const resolved = resolvePluginAgentDef(
          validated,
          Array.from(registeredKitIds),
        );
        PluginAgentRegistry.commit(options.pluginId, def.id, resolved, {
          system: options.isSystemPlugin === true,
        });
        return track(`agent:${def.id}`, () => {
          PluginAgentRegistry.remove(options.pluginId, def.id);
        });
      },
    };

    this.themes = {
      register: (def: ThemeRegistration) => {
        const normalized = normalizeThemeRegistration(options.pluginId, def);
        const added = PluginRegistry.registerTheme(options.pluginId, normalized);
        return track(`theme:${normalized.id}`, () => {
          if (added) PluginRegistry.unregisterTheme(options.pluginId, normalized.id);
        });
      },
    };

    this.ui = {
      registerPage: (def: UiPageRegistration) => {
        const added = PluginRegistry.registerUiPage(options.pluginId, def);
        return track(`ui-page:${def.id}`, () => {
          if (added) PluginRegistry.unregisterUiPage(options.pluginId, def.id);
        });
      },
    };

    this.attachments = {
      register: (def: AttachmentTypeRegistration) => {
        const added = PluginRegistry.registerAttachmentType(options.pluginId, def);
        return track(`attachment:${def.id}`, () => {
          if (added) {
            PluginRegistry.unregisterAttachmentType(options.pluginId, def.id);
          }
        });
      },
    };

    const registerWorkspaceFactory = (
      factory: WorkspaceProviderFactory,
    ): Disposer => {
      const added = PluginRegistry.registerWorkspaceProvider(
        options.pluginId,
        factory,
      );
      return track(`workspace:${factory.scheme}`, () => {
        if (added) {
          PluginRegistry.unregisterWorkspaceProvider(
            options.pluginId,
            factory.scheme,
          );
        }
      });
    };
    this.workspaces = {
      registerProvider: registerWorkspaceFactory,
      registerConnectionType: registerWorkspaceFactory,
    };

    this.speech = {
      register: (engine: SpeechEngine) => {
        validateSpeechEngineDefinition(engine, {
          owner: `plugin:${options.pluginId}`,
        });
        const reg = options.speechEngineRegistry;
        if (!reg) return () => {};
        const active = options.isPluginEnabled ? options.isPluginEnabled() : true;
        reg.registerPluginEngine(options.pluginId, engine, active);
        return track(`speech:${engine.id}`, () => {
          reg.removePluginEngine(options.pluginId, engine.id);
        });
      },
    };

    const providerTypes: ProviderTypeCard[] = [];
    const providerAdapters: ProtocolAdapterContribution[] = [];
    const commitProviders = () => {
      const coordinator = options.providerCoordinator;
      if (!coordinator) return;
      const active = options.isPluginEnabled ? options.isPluginEnabled() : true;
      coordinator.commit(
        options.pluginId,
        { types: [...providerTypes], adapters: [...providerAdapters] },
        active,
      );
    };
    this.providers = {
      registerType: (card: ProviderTypeCard) => {
        const normalized = normalizeProviderTypeCard(
          options.pluginId,
          card,
          providerTypes.map((item) => item.type),
        );
        providerTypes.push(normalized);
        try {
          commitProviders();
        } catch (err) {
          const idx = providerTypes.indexOf(normalized);
          if (idx >= 0) providerTypes.splice(idx, 1);
          throw err;
        }
        return track(`provider-type:${normalized.type}`, () => {
          const idx = providerTypes.indexOf(normalized);
          if (idx >= 0) providerTypes.splice(idx, 1);
          try {
            commitProviders();
          } catch (err) {
            this.logger.warn(
              `provider type dispose commit failed: ${String(err)}`,
            );
          }
        });
      },
      registerProtocolAdapter: (def: {
        protocol: string;
        adapter: IProtocolAdapter;
        displayName?: string;
        capabilities?: ProtocolCapabilities;
      }) => {
        const normalized = normalizeProtocolAdapter(
          options.pluginId,
          def,
          providerAdapters.map((item) => item.protocol),
        );
        providerAdapters.push(normalized);
        try {
          commitProviders();
        } catch (err) {
          const idx = providerAdapters.indexOf(normalized);
          if (idx >= 0) providerAdapters.splice(idx, 1);
          throw err;
        }
        return track(`provider-adapter:${normalized.protocol}`, () => {
          const idx = providerAdapters.indexOf(normalized);
          if (idx >= 0) providerAdapters.splice(idx, 1);
          try {
            commitProviders();
          } catch (err) {
            this.logger.warn(
              `provider adapter dispose commit failed: ${String(err)}`,
            );
          }
        });
      },
    };

    this.turnReminders = {
      register: (provider: TurnReminderProvider) => {
        const reg = options.turnReminderRegistry;
        if (!reg) return () => {};
        const providerId = provider?.id;
        reg.register(options.pluginId, provider);
        if (!providerId) return () => {};
        return track(`turn-reminder:${providerId}`, () => {
          reg.unregister?.(options.pluginId, providerId);
        });
      },
    };

    let jobsDisposeRegistered = false;
    const jobs = new InMemoryPluginJobService({
      pluginId: options.pluginId,
      workRegistry: options.workRegistry,
      workSources: options.workSources,
      onActivity: () => {
        if (jobsDisposeRegistered) return;
        jobsDisposeRegistered = true;
        this.effects.add(() => jobs.dispose(), `${options.pluginId}:jobs`);
      },
    });
    this.jobs = jobs;

    const permissions = options.manifest.permissions;
    const netAllowed =
      !Array.isArray(permissions) || permissions.includes("net");
    this.providerHttp = !netAllowed
      ? new DeniedProviderHttpService()
      : options.providerHttp ??
        options.services.get<ProviderHttpService>("providerHttp") ??
        new ProviderHttpService();

    const llmAllowed =
      !Array.isArray(permissions) || permissions.includes("llm");
    this.llm = !llmAllowed
      ? new DeniedLlmService()
      : options.llm ??
        new LlmService(undefined, undefined, {
          defaultPurpose: `plugin:${options.pluginId}`,
        });

    this.localServices.set("config", this.config);
    this.localServices.set("storage", this.storage);
    this.localServices.set("logger", this.logger);
    this.localServices.set("events", this.events);
    this.localServices.set("tools", this.tools);
    this.localServices.set("prompts", this.prompts);
    this.localServices.set("slots", this.slots);
    this.localServices.set("routes", this.routes);
    this.localServices.set("rpc", this.rpc);
    this.localServices.set("skills", this.skills);
    this.localServices.set("nls", this.nls);
    this.localServices.set("hooks", this.hooks);
    this.localServices.set("commands", this.commands);
    this.localServices.set("agents", this.agents);
    this.localServices.set("themes", this.themes);
    this.localServices.set("ui", this.ui);
    this.localServices.set("attachments", this.attachments);
    this.localServices.set("workspaces", this.workspaces);
    this.localServices.set("speech", this.speech);
    this.localServices.set("providers", this.providers);
    this.localServices.set("turnReminders", this.turnReminders);
    this.localServices.set("jobs", this.jobs);
    this.localServices.set("llm", this.llm);
    this.localServices.set("providerHttp", this.providerHttp);
  }

  get<T>(name: string): T | undefined {
    const key = String(name ?? "").trim();
    if (this.localServices.has(key)) {
      return this.localServices.get(key) as T;
    }
    return this.services.get<T>(key);
  }

  inject(
    deps: string[],
    callback: (ctx: PluginContext) => void | Promise<void>,
  ): Disposer {
    const run = () => {
      void Promise.resolve(callback(this)).catch((error) => {
        this.logger.error(`inject callback failed: ${String(error)}`);
      });
    };

    const missing = Array.from(
      new Set(
        deps
          .map((name) => String(name ?? "").trim())
          .filter((name) => name && !this.localServices.has(name)),
      ),
    ).filter((name) => !this.services.has(name));

    if (missing.length === 0) {
      run();
      return () => {};
    }

    return this.services.waitFor(missing, run);
  }

  effect(fn: () => void | Promise<void>, label = "effect"): Disposer {
    return this.effects.add(fn, `${this.options.pluginId}:${label}`);
  }

  provide<T>(name: string, value: T, dispose?: Disposer): Disposer {
    const off = this.services.register(name, value, {
      owner: this.options.pluginId,
      dispose,
    });
    this.effects.add(off, `${this.options.pluginId}:provide:${name}`);
    return off;
  }
}

export interface PluginJobRuntimeOptions {
  pluginId: string;
  workRegistry?: PluginWorkRegistryLike;
  workSources?: PluginWorkSourceRegistryLike;
  /** 首次使用任务/来源注册时调用，供上下文登记卸载清理。 */
  onActivity?: () => void;
}

function mapWorkSnapshot(snap: any): {
  id: string;
  label: string;
  state: string;
  result?: unknown;
} {
  return {
    id: String(snap?.address ?? snap?.id ?? ""),
    label: String(snap?.label ?? ""),
    state: String(snap?.status ?? snap?.state ?? "unknown"),
    ...(snap?.detail !== undefined
      ? { result: { detail: snap.detail, exitCode: snap.exitCode } }
      : {}),
  };
}

/**
 * 插件后台任务服务：
 * - 无会话的简单 `run(signal)` 任务留在内存；
 * - 需要模型参与（work_read/work_list/work_stop/work_send）的任务走宿主 WorkRegistry。
 */
export class InMemoryPluginJobService implements PluginJobService {
  private readonly jobs = new Map<
    string,
    {
      id: string;
      label: string;
      state: string;
      result?: unknown;
      error?: string;
      controller: AbortController;
    }
  >();
  private seq = 0;
  private readonly workSourceMap = new Map<string, string>();
  private readonly registeredSourceNames = new Set<string>();
  private readonly options: PluginJobRuntimeOptions;

  constructor(options?: PluginJobRuntimeOptions) {
    this.options = options ?? { pluginId: "" };
  }

  start(spec: {
    label: string;
    run: (signal: AbortSignal) => Promise<unknown>;
  }): string {
    this.options.onActivity?.();
    const id = `job-${Date.now().toString(36)}-${++this.seq}`;
    const controller = new AbortController();
    const entry: {
      id: string;
      label: string;
      state: string;
      result?: unknown;
      error?: string;
      controller: AbortController;
    } = { id, label: spec.label, state: "running", controller };
    this.jobs.set(id, entry);

    void Promise.resolve()
      .then(() => spec.run(controller.signal))
      .then((result) => {
        entry.state = controller.signal.aborted ? "cancelled" : "completed";
        entry.result = result;
      })
      .catch((error) => {
        entry.state = controller.signal.aborted ? "cancelled" : "failed";
        entry.error = error instanceof Error ? error.message : String(error);
      });

    return id;
  }

  registerSource(def: PluginWorkSourceDef): string {
    this.options.onActivity?.();
    const id = registerPluginWorkSource(
      this.options.pluginId,
      def,
      this.options.workSources,
      this.workSourceMap,
    );
    this.registeredSourceNames.add(def.name);
    return id;
  }

  startWork(def: PluginWorkDef, sessionId?: string): string {
    this.options.onActivity?.();
    const sourceName = def?.source ?? "job";
    const id = startPluginWork(
      this.options.pluginId,
      def,
      sessionId,
      undefined,
      this.options.workRegistry,
      this.options.workSources,
      this.workSourceMap,
    );
    if (this.workSourceMap.has(sourceName)) {
      this.registeredSourceNames.add(sourceName);
    }
    return id;
  }

  startJob(def: PluginJobDef, sessionId?: string): string {
    this.options.onActivity?.();
    const id = startPluginJob(
      this.options.pluginId,
      def,
      sessionId,
      undefined,
      this.options.workRegistry,
      this.options.workSources,
      this.workSourceMap,
    );
    if (this.workSourceMap.has("job")) {
      this.registeredSourceNames.add("job");
    }
    return id;
  }

  get(id: string, sessionId?: string) {
    const job = this.jobs.get(id);
    if (job) {
      return {
        id: job.id,
        label: job.label,
        state: job.state,
        result: job.result,
        error: job.error,
      };
    }
    if (sessionId && this.options.workRegistry?.get) {
      const snap = this.options.workRegistry.get(id, sessionId);
      return snap ? mapWorkSnapshot(snap) : undefined;
    }
    return undefined;
  }

  cancel(id: string, sessionId?: string, reason?: string): boolean {
    const job = this.jobs.get(id);
    if (job) {
      if (job.state !== "running") return false;
      job.controller.abort();
      job.state = "cancelled";
      return true;
    }
    if (sessionId && this.options.workRegistry?.kill) {
      try {
        const result = this.options.workRegistry.kill(id, sessionId, reason);
        return result === "requested";
      } catch {
        return false;
      }
    }
    return false;
  }

  /** effect 回收：中止运行中的内存型任务并移除本插件 work source（已接受的 WorkRegistry work 不撤销）。 */
  dispose(): void {
    for (const job of this.jobs.values()) {
      if (job.state !== "running") continue;
      job.controller.abort();
      job.state = "cancelled";
    }
    if (this.options.workSources?.unregisterForPlugin) {
      for (const name of this.registeredSourceNames) {
        this.options.workSources.unregisterForPlugin(
          this.options.pluginId,
          name,
        );
      }
    }
    this.registeredSourceNames.clear();
    this.workSourceMap.clear();
  }
}
