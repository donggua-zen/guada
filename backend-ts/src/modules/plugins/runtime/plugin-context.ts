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
import type { PluginManifest, PromptSectionDef, PromptTransformDef, RpcHandler, SlotRegistration } from "../types/plugin.types";
import type { PluginHttpRouteDef } from "../types/plugin.types";
import { PluginRegistry } from "../registry/plugin-registry";
import { buildToolHandlerDef } from "./tool-def";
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
}

export interface PluginPromptService {
  register(def: PromptSectionDef): Disposer;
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

export interface PluginJobService {
  start(spec: {
    label: string;
    run: (signal: AbortSignal) => Promise<unknown>;
  }): string;
  get(id: string): { id: string; label: string; state: string; result?: unknown; error?: string } | undefined;
  cancel(id: string): boolean;
}

export interface PluginContext {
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
}

export class PluginContextImpl implements PluginContext {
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

    this.tools = {
      register: (def: any) => {
        const entry = buildToolHandlerDef(def);
        PluginRegistry.registerTool(options.pluginId, entry);
        return track(`tool:${entry.name}`, () =>
          PluginRegistry.unregisterTool(options.pluginId, entry.name),
        );
      },
    };

    this.prompts = {
      register: (def: PromptSectionDef) => this.registerPromptSection(def),
      registerSection: (def: PromptSectionDef) => this.registerPromptSection(def),
      registerTransform: (def: PromptTransformDef) => {
        PluginRegistry.registerPromptTransform(options.pluginId, def);
        return track(`prompt-transform:${def.id}`, () =>
          PluginRegistry.unregisterPromptTransform(options.pluginId, def.id),
        );
      },
    };

    this.slots = {
      register: (def: SlotRegistration) => {
        PluginRegistry.registerSlot(options.pluginId, def);
        return track(`slot:${def.name}/${def.component}`, () =>
          PluginRegistry.unregisterSlot(options.pluginId, def.name, def.component),
        );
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
        PluginRegistry.registerRpc(options.pluginId, methods);
        return track(`rpc:${Object.keys(methods).join(",")}`, () =>
          PluginRegistry.unregisterRpc(options.pluginId, Object.keys(methods)),
        );
      },
    };

    this.jobs = new InMemoryPluginJobService();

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

  private registerPromptSection(def: PromptSectionDef): Disposer {
    PluginRegistry.registerPromptSection(this.options.pluginId, def);
    const dispose = () =>
      PluginRegistry.unregisterPromptSection(
        this.options.pluginId,
        def.name,
        def.scope || "global",
      );
    this.effects.add(dispose, `${this.options.pluginId}:prompt:${def.name}`);
    return dispose;
  }
}

/** 最小后台任务服务；不依赖会话。后续可替换为宿主 JobRegistry 适配器。 */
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

  start(spec: {
    label: string;
    run: (signal: AbortSignal) => Promise<unknown>;
  }): string {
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

  get(id: string) {
    const job = this.jobs.get(id);
    if (!job) return undefined;
    return {
      id: job.id,
      label: job.label,
      state: job.state,
      result: job.result,
      error: job.error,
    };
  }

  cancel(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job || job.state !== "running") return false;
    job.controller.abort();
    job.state = "cancelled";
    return true;
  }
}
