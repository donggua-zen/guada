/**
 * v5 PluginApi 与 v6 PluginContext 共用的注册 helper。
 *
 * 目的是把校验 / 转换 / 提交逻辑收敛到一处，避免 v5 兼容层和 v6 上下文
 * 各自维护一份实现而漂移。
 */

import { createHash } from "crypto";
import { SkillRegistry } from "../../skills/core/skill-registry.service";
import type { SkillDefinition } from "../../skills/interfaces/skill-manifest.interface";
import type {
  PluginAgentDef,
  PluginHookDef,
  PluginJobDef,
  PluginSkillDef,
  PluginWorkDef,
  PluginWorkSourceDef,
  PromptSectionDef,
  ThemeRegistration,
  VisibleToAgent,
} from "../types/plugin.types";
import type { WorkSource } from "../../work/work.types";
import type { ProviderTypeCard } from "../../llm-core/bundled-catalog.service";
import type {
  IProtocolAdapter,
  ProtocolCapabilities,
} from "../../llm-core/adapters/base.adapter";
import type { ProtocolAdapterContribution } from "../../llm-core/types/provider-plugin.types";

/** 最小结构化工作注册表接口（便于测试 mock）。 */
export interface PluginWorkRegistryLike {
  start(input: any): { address: string };
  get?(ref: any, ownerSessionId?: string): any;
  kill?(ref: any, ownerSessionId: string, reason?: string): any;
}

export interface PluginWorkSourceRegistryLike {
  registerForPlugin(pluginId: string, input: any): { id: string };
  unregister?(id: string): unknown;
  unregisterForPlugin?(pluginId: string, name: string): boolean;
}

// ── 技能 ──

export function buildPluginSkillDefinition(
  pluginId: string,
  input: PluginSkillDef,
  toolkitId?: string,
): SkillDefinition {
  const rb = input.resourceBase;
  return {
    id: input.name.toLowerCase(),
    baseDir: "",
    basePath: "__plugin__",
    manifest: {
      name: input.name.toLowerCase(),
      description: input.description,
      ...(input.version ? { version: input.version } : {}),
      ...(input.dependencies ? { dependencies: input.dependencies } : {}),
      ...(input.author ? { author: input.author } : {}),
      ...(input.tags ? { tags: input.tags } : {}),
    },
    contentHash: createHash("sha256").update(input.content).digest("hex"),
    content: input.content,
    source: "system",
    enabled: true,
    provider: `plugin:${pluginId}`,
    ...(toolkitId ? { toolkitId } : {}),
    ...(input.visibleTo ? { visibleTo: input.visibleTo } : {}),
    ...(rb
      ? {
          resourceBase:
            rb.kind === "directory"
              ? { kind: "directory", path: rb.path }
              : rb.kind === "url"
                ? { kind: "url", url: rb.url }
                : { kind: "opaque", description: rb.description },
        }
      : {}),
  };
}

/**
 * 注册插件技能到全局 SkillRegistry。
 * SkillRegistry 未初始化时仅告警（与 v5 行为一致）。
 */
export function commitPluginSkill(
  pluginId: string,
  input: PluginSkillDef,
  toolkitId?: string,
): void {
  const registry = SkillRegistry.getInstance();
  if (!registry) {
    console.warn(
      `[plugin:${pluginId}] SkillRegistry not ready, cannot register skill: ${input.name}`,
    );
    return;
  }
  registry.register(buildPluginSkillDefinition(pluginId, input, toolkitId));
  console.log(
    `[plugin:${pluginId}] registered skill: ${input.name}${toolkitId ? ` (toolkit: ${toolkitId})` : ""}`,
  );
}

// ── 后台 work ──

/**
 * 解析插件 work source：已注册的相对名 → 直接 plugin: 字符串 → 惰性注册默认 job source。
 */
export function resolvePluginWorkSource(
  pluginId: string,
  source: string | undefined,
  workSources: PluginWorkSourceRegistryLike | undefined,
  sourceMap: Map<string, string>,
): WorkSource {
  const name = source ?? "job";
  const registered = sourceMap.get(name);
  if (registered) return registered as WorkSource;
  if (name.startsWith("plugin:")) return name as WorkSource;
  if (name === "job" && workSources) {
    const descriptor = workSources.registerForPlugin(pluginId, {
      name: "job",
      label: `plugin:${pluginId}`,
    });
    sourceMap.set("job", descriptor.id);
    return descriptor.id as WorkSource;
  }
  throw new Error(
    `plugin ${pluginId}: work source "${name}" is not registered; call registerWorkSource first`,
  );
}

export function registerPluginWorkSource(
  pluginId: string,
  def: PluginWorkSourceDef,
  workSources: PluginWorkSourceRegistryLike | undefined,
  sourceMap: Map<string, string>,
): WorkSource {
  if (!workSources) {
    throw new Error(
      `plugin ${pluginId}: work sources are not available in this host build`,
    );
  }
  const descriptor = workSources.registerForPlugin(pluginId, def);
  sourceMap.set(def.name, descriptor.id);
  return descriptor.id as WorkSource;
}

export function assertPluginWorkDef(
  pluginId: string,
  def: PluginWorkDef,
): void {
  if (!def || typeof def.read !== "function" || typeof def.cancel !== "function") {
    throw new Error(
      `plugin ${pluginId}: startWork requires read and cancel functions`,
    );
  }
  if (!def.done || typeof (def.done as any).then !== "function") {
    throw new Error(`plugin ${pluginId}: startWork requires a done promise`);
  }
}

export function startPluginWork(
  pluginId: string,
  def: PluginWorkDef,
  sessionId: string | undefined,
  fallbackSessionId: string | undefined,
  workRegistry: PluginWorkRegistryLike | undefined,
  workSources: PluginWorkSourceRegistryLike | undefined,
  sourceMap: Map<string, string>,
): string {
  if (!workRegistry) {
    throw new Error(
      `plugin ${pluginId}: background work is not available in this host build`,
    );
  }
  assertPluginWorkDef(pluginId, def);
  const effectiveSession = sessionId || fallbackSessionId;
  if (!effectiveSession) {
    throw new Error(
      `plugin ${pluginId}: startWork requires a session context (sessionId)`,
    );
  }
  const snapshot = workRegistry.start({
    source: resolvePluginWorkSource(pluginId, def.source, workSources, sourceMap),
    label: def.label || `plugin:${pluginId}`,
    ownerSessionId: effectiveSession,
    logFilePath: def.logFilePath,
    notify: def.notify,
    ...(def.readModel ? { readModel: def.readModel } : {}),
    read: def.read,
    cancel: def.cancel,
    send: def.send,
    done: def.done as any,
  });
  return snapshot.address;
}

export function startPluginJob(
  pluginId: string,
  def: PluginJobDef,
  sessionId: string | undefined,
  fallbackSessionId: string | undefined,
  workRegistry: PluginWorkRegistryLike | undefined,
  workSources: PluginWorkSourceRegistryLike | undefined,
  sourceMap: Map<string, string>,
): string {
  return startPluginWork(
    pluginId,
    { ...def, source: "job" },
    sessionId,
    fallbackSessionId,
    workRegistry,
    workSources,
    sourceMap,
  );
}

// ── Prompt ──

export function buildPromptSectionFromContent(
  pluginId: string,
  def: {
    content: string | ((ctx: any) => string | Promise<string>);
    frequency?: "STATIC" | "REGULAR" | "VOLATILE";
    description?: string;
    visibleTo?: VisibleToAgent;
  },
  index: number,
): PromptSectionDef {
  const base =
    def.frequency === "STATIC"
      ? 5000
      : def.frequency === "VOLATILE"
        ? 7000
        : 6000;
  return {
    name: `${pluginId}.prompt.${index}`,
    order: base + index,
    scope: "global",
    text: def.content,
    description: def.description,
    ...(def.visibleTo ? { visibleTo: def.visibleTo } : {}),
  };
}

// ── Hook ──

const PLUGIN_HOOK_EVENTS = new Set([
  "agent.pre_step",
  "agent.request_error",
  "turn.stopping",
  "session.created",
]);

export function assertPluginHookDef(pluginId: string, def: PluginHookDef): void {
  if (!def?.event || !PLUGIN_HOOK_EVENTS.has(def.event)) {
    throw new Error(
      `plugin ${pluginId}: hook event "${def?.event}" is not open to plugins`,
    );
  }
  if (typeof def.handler !== "function") {
    throw new Error(`plugin ${pluginId}: hook "${def.event}" requires a handler`);
  }
}

// ── Agent ──

export function validatePluginAgentDef(
  pluginId: string,
  def: PluginAgentDef,
): PluginAgentDef {
  if (!def || typeof def !== "object") {
    throw new Error(`plugin ${pluginId}: registerAgent requires a def`);
  }
  if (!def.id || typeof def.id !== "string") {
    throw new Error(`plugin ${pluginId}: registerAgent requires an id`);
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(def.id)) {
    throw new Error(
      `plugin ${pluginId}: agent id "${def.id}" must match ^[a-z0-9][a-z0-9-]*$`,
    );
  }
  if (!def.name || typeof def.name !== "string") {
    throw new Error(
      `plugin ${pluginId}: registerAgent("${def.id}") requires a name`,
    );
  }
  if (
    def.systemPrompt !== undefined &&
    typeof def.systemPrompt !== "string"
  ) {
    throw new Error(
      `plugin ${pluginId}: registerAgent("${def.id}") systemPrompt must be a string`,
    );
  }
  if (def.agents !== undefined) {
    if (!Array.isArray(def.agents)) {
      throw new Error(
        `plugin ${pluginId}: registerAgent("${def.id}") agents must be an array`,
      );
    }
    for (const raw of def.agents) {
      const ref = String(raw ?? "").trim();
      if (!ref) {
        throw new Error(
          `plugin ${pluginId}: registerAgent("${def.id}") agents contains an empty ref`,
        );
      }
      const ok = /^(generic|[A-Za-z0-9._-]+(:[a-z0-9][a-z0-9-]*)?)$/.test(ref);
      if (!ok) {
        throw new Error(
          `plugin ${pluginId}: registerAgent("${def.id}") invalid agent ref "${ref}"`,
        );
      }
    }
  }
  if (def.hidden !== undefined && typeof def.hidden !== "boolean") {
    throw new Error(
      `plugin ${pluginId}: registerAgent("${def.id}") hidden must be a boolean`,
    );
  }
  return { ...def };
}

export function resolvePluginAgentDef(
  def: PluginAgentDef,
  kitIds: string[],
): PluginAgentDef {
  return {
    ...def,
    toolkits: def.toolkits ?? kitIds,
    skills: def.skills ?? undefined,
  };
}

// ── 主题 ──

export function normalizeThemeRegistration(
  pluginId: string,
  reg: ThemeRegistration,
): ThemeRegistration {
  if (!reg?.id) {
    throw new Error(`plugin ${pluginId}: registerTheme requires an id`);
  }
  const cssFiles =
    reg.cssFiles ||
    (reg.cssFile ? { light: reg.cssFile, dark: reg.cssFile } : undefined);
  const isRich = Boolean(reg.runtimeScript || reg.assetBase);
  if (!cssFiles?.light && !cssFiles?.dark && !isRich) {
    throw new Error(
      `plugin ${pluginId}: theme "${reg.id}" must declare cssFile / cssFiles or runtimeScript`,
    );
  }
  return { ...reg, cssFiles };
}

// ── 供应商贡献 ──

export function normalizeProviderTypeCard(
  pluginId: string,
  card: ProviderTypeCard,
  existingTypes: Iterable<string>,
): ProviderTypeCard {
  const type = typeof card?.type === "string" ? card.type.trim() : "";
  if (!type) {
    throw new Error(
      `[plugin:${pluginId}] provider type card requires a non-empty type`,
    );
  }
  for (const existing of existingTypes) {
    if (existing === type) {
      throw new Error(`[plugin:${pluginId}] duplicate provider type "${type}"`);
    }
  }
  return { ...card, type };
}

export function normalizeProtocolAdapter(
  pluginId: string,
  def: {
    protocol: string;
    adapter: IProtocolAdapter;
    displayName?: string;
    capabilities?: ProtocolCapabilities;
  },
  existingProtocols: Iterable<string>,
): ProtocolAdapterContribution {
  const protocol = def?.protocol?.trim() || def?.adapter?.protocol;
  if (!protocol) {
    throw new Error(
      `[plugin:${pluginId}] protocol adapter requires a protocol`,
    );
  }
  if (!def.adapter || typeof def.adapter.chatCompletion !== "function") {
    throw new Error(
      `[plugin:${pluginId}] protocol "${protocol}" adapter must implement chatCompletion()`,
    );
  }
  if (def.adapter.protocol !== protocol) {
    throw new Error(
      `[plugin:${pluginId}] protocol "${protocol}" does not match adapter.protocol "${def.adapter.protocol}"`,
    );
  }
  for (const existing of existingProtocols) {
    if (existing === protocol) {
      throw new Error(
        `[plugin:${pluginId}] duplicate protocol "${protocol}"`,
      );
    }
  }
  return {
    protocol,
    adapter: def.adapter,
    displayName: def.displayName,
    capabilities: def.capabilities,
  };
}
