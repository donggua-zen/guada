/**
 * Work source 注册表。
 *
 * 内置 source（shell / remote-shell / transfer / subagent / session）由核心生产者
 * 注册；第三方插件只能注册 `plugin:<pluginId>:<name>` 命名空间，不能冒充内置
 * source。descriptor 是 readModel / 默认通知 / UI 分组 / 保留策略的唯一真相源，
 * WorkRegistry 不再按 source 字符串写 if/switch。
 */

import {
  WORK_READ_DEFAULT_MAX_BYTES,
  type CoreWorkSource,
  type ReadModel,
  type WorkAddressKind,
  type WorkSource,
  type WorkSourceDescriptor,
  type WorkUiGroup,
} from "./work.types";

/** transcript 类 work 的单次读取上限（独立于 shell/byte-log 的 64KB） */
const TRANSCRIPT_READ_MAX_BYTES = 128 * 1024;

export type WorkSourceErrorCode =
  | "WORK_SOURCE_UNKNOWN"
  | "WORK_SOURCE_DUPLICATE"
  | "WORK_SOURCE_RESERVED"
  | "WORK_SOURCE_INVALID"
  | "WORK_SOURCE_UNAVAILABLE";

export class WorkSourceError extends Error {
  constructor(
    readonly code: WorkSourceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "WorkSourceError";
  }
}

const CORE_SOURCES: ReadonlySet<string> = new Set<CoreWorkSource>([
  "shell",
  "remote-shell",
  "transfer",
  "subagent",
  "session",
]);

/** 内置 source 的默认描述符。 */
export const CORE_SOURCE_DESCRIPTORS: readonly WorkSourceDescriptor[] = [
  {
    id: "shell",
    label: "Shell",
    readModel: "byte-log",
    defaultNotify: true,
    uiGroup: "process",
    retention: "byte-log",
    addressKind: "job",
    capabilities: { send: true, cancel: true },
    readMaxBytes: WORK_READ_DEFAULT_MAX_BYTES,
    owner: "core",
  },
  {
    id: "remote-shell",
    label: "Remote shell",
    readModel: "byte-log",
    defaultNotify: true,
    uiGroup: "process",
    retention: "byte-log",
    addressKind: "job",
    capabilities: { send: true, cancel: true },
    readMaxBytes: WORK_READ_DEFAULT_MAX_BYTES,
    owner: "core",
  },
  {
    id: "transfer",
    label: "Transfer",
    readModel: "snapshot",
    defaultNotify: true,
    uiGroup: "process",
    retention: "transcript",
    addressKind: "job",
    capabilities: { cancel: true },
    readMaxBytes: WORK_READ_DEFAULT_MAX_BYTES,
    owner: "core",
  },
  {
    id: "subagent",
    label: "Subagent",
    readModel: "transcript",
    defaultNotify: true,
    uiGroup: "subagent",
    retention: "link",
    addressKind: "session",
    capabilities: { send: true, cancel: true },
    readMaxBytes: TRANSCRIPT_READ_MAX_BYTES,
    owner: "core",
  },
  {
    id: "session",
    label: "Delegated session",
    readModel: "transcript",
    defaultNotify: true,
    uiGroup: "session",
    retention: "link",
    addressKind: "session",
    capabilities: { send: true, cancel: true },
    readMaxBytes: TRANSCRIPT_READ_MAX_BYTES,
    owner: "core",
  },
];

const PLUGIN_SOURCE_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

export interface PluginWorkSourceInput {
  name: string;
  label: string;
  readModel?: Extract<ReadModel, "byte-log" | "snapshot">;
  defaultNotify?: boolean;
  uiGroup?: Extract<WorkUiGroup, "process" | "plugin">;
  /** 可选读取上限；实际使用时仍会被框架硬上限夹取 */
  readMaxBytes?: number;
}

export class WorkSourceRegistry {
  private readonly sources = new Map<string, WorkSourceDescriptor>();

  registerCore(descriptor: WorkSourceDescriptor): void {
    if (!CORE_SOURCES.has(descriptor.id)) {
      throw new WorkSourceError(
        "WORK_SOURCE_RESERVED",
        `core source must be one of ${[...CORE_SOURCES].join(", ")}; got ${descriptor.id}`,
      );
    }
    if (descriptor.owner !== "core") {
      throw new WorkSourceError(
        "WORK_SOURCE_INVALID",
        `core source ${descriptor.id} must be owned by core`,
      );
    }
    this.register(descriptor);
  }

  registerForPlugin(
    pluginId: string,
    input: PluginWorkSourceInput,
  ): WorkSourceDescriptor {
    if (!pluginId) {
      throw new WorkSourceError(
        "WORK_SOURCE_INVALID",
        "plugin id is required to register a work source",
      );
    }
    if (!PLUGIN_SOURCE_NAME_RE.test(input.name)) {
      throw new WorkSourceError(
        "WORK_SOURCE_INVALID",
        `plugin work source name must match ${PLUGIN_SOURCE_NAME_RE}`,
      );
    }
    const readModel = input.readModel ?? "byte-log";
    if (readModel !== "byte-log" && readModel !== "snapshot") {
      throw new WorkSourceError(
        "WORK_SOURCE_INVALID",
        `plugin work source "${input.name}" cannot use readModel "${readModel}" in v1`,
      );
    }
    const descriptor: WorkSourceDescriptor = {
      id: `plugin:${pluginId}:${input.name}`,
      label: input.label || input.name,
      readModel,
      defaultNotify: input.defaultNotify ?? true,
      uiGroup: input.uiGroup ?? "process",
      retention: readModel === "byte-log" ? "byte-log" : "transcript",
      addressKind: "job",
      capabilities: { cancel: true },
      ...(input.readMaxBytes !== undefined
        ? { readMaxBytes: input.readMaxBytes }
        : {}),
      owner: `plugin:${pluginId}`,
    };
    this.register(descriptor);
    return descriptor;
  }

  resolve(id: string): WorkSourceDescriptor {
    const descriptor = this.sources.get(id);
    if (!descriptor) {
      throw new WorkSourceError(
        "WORK_SOURCE_UNKNOWN",
        `work source "${id}" is not registered`,
      );
    }
    return descriptor;
  }

  has(id: string): boolean {
    return this.sources.has(id);
  }

  isCoreSource(id: string): id is CoreWorkSource {
    return CORE_SOURCES.has(id);
  }

  /** 插件卸载：阻止新 start；已接受的 run 不受影响。 */
  unregisterByPlugin(pluginId: string): number {
    const owner = `plugin:${pluginId}`;
    let removed = 0;
    for (const [id, descriptor] of this.sources) {
      if (descriptor.owner !== owner) continue;
      this.sources.delete(id);
      removed += 1;
    }
    return removed;
  }

  /** 移除单个插件 source（v6 effect disposer 使用；只允许移除本插件自己的 source）。 */
  unregisterForPlugin(pluginId: string, name: string): boolean {
    const id = `plugin:${pluginId}:${name}`;
    const descriptor = this.sources.get(id);
    if (!descriptor || descriptor.owner !== `plugin:${pluginId}`) return false;
    return this.sources.delete(id);
  }

  list(): WorkSourceDescriptor[] {
    return [...this.sources.values()];
  }

  private register(descriptor: WorkSourceDescriptor): void {
    if (this.sources.has(descriptor.id)) {
      throw new WorkSourceError(
        "WORK_SOURCE_DUPLICATE",
        `work source "${descriptor.id}" is already registered`,
      );
    }
    this.sources.set(descriptor.id, descriptor);
  }
}

/** 注册全部内置 source。由 WorkModule 在启动时调用一次。 */
export function registerCoreWorkSources(registry: WorkSourceRegistry): void {
  for (const descriptor of CORE_SOURCE_DESCRIPTORS) {
    registry.registerCore(descriptor);
  }
}

/** 插件 source 是否属于该插件（用于 startWork 的归属校验）。 */
export function isPluginSourceOwnedBy(
  descriptor: WorkSourceDescriptor,
  pluginId: string,
): boolean {
  return descriptor.owner === `plugin:${pluginId}`;
}

/** 默认插件 source：旧 startJob 映射到 plugin:<id>:job。 */
export function defaultPluginSourceId(pluginId: string): WorkSource {
  return `plugin:${pluginId}:job`;
}

export function toPluginSourceName(source: string): string | undefined {
  const match = /^plugin:[^:]+:(.+)$/.exec(source);
  return match?.[1];
}

export function normalizeAddressKind(
  kind: WorkAddressKind | undefined,
  descriptor: WorkSourceDescriptor,
): WorkAddressKind {
  return kind ?? descriptor.addressKind;
}
