import { PluginAgentDef } from "../types/plugin.types";

/**
 * 插件智能体保留前缀：普通插件注册的智能体归一化 id 形如 `plugin-<pluginId>-<id>`。
 * 用户创建的智能体不允许落在该前缀上（AgentService 创建守卫）。
 *
 * 受信内置系统插件注册的智能体不走前缀（直接使用 def.id），例如默认助手
 * `assistant-agent`。是否直接使用 id 由宿主（PluginManager）根据注册来源判定，
 * 不由插件在 PluginAgentDef 中自行声明。
 */
export const PLUGIN_AGENT_ID_PREFIX = "plugin-";

/** 插件智能体归一化 id */
export function normalizePluginAgentId(pluginId: string, id: string): string {
  return `${PLUGIN_AGENT_ID_PREFIX}${pluginId}-${id}`;
}

/** 解析插件智能体最终 id（直接 id 仅用于宿主判定的受信系统插件） */
export function resolvePluginAgentId(
  pluginId: string,
  id: string,
  directId = false,
): string {
  return directId ? id : normalizePluginAgentId(pluginId, id);
}

/** 归一化 id 是否属于某插件 */
export function isPluginAgentOf(agentId: string, pluginId: string): boolean {
  const reg = PluginAgentRegistry.findAnyById(agentId);
  if (reg) return reg.pluginId === pluginId;
  return agentId.startsWith(`plugin-${pluginId}-`);
}

/** 归一化 id 是否是任一插件智能体（含受信系统插件的固定 id） */
export function isPluginAgentId(agentId: string): boolean {
  if (typeof agentId !== "string") return false;
  if (agentId.startsWith(PLUGIN_AGENT_ID_PREFIX)) return true;
  return PluginAgentRegistry.isRegistered(agentId);
}

/**
 * 归一化 id → 插件 id（无法解析时返回 null）
 */
export function pluginIdFromAgentId(agentId: string): string | null {
  const reg = PluginAgentRegistry.findAnyById(agentId);
  if (reg) return reg.pluginId;
  if (!agentId.startsWith(PLUGIN_AGENT_ID_PREFIX)) return null;
  const rest = agentId.substring(PLUGIN_AGENT_ID_PREFIX.length);
  // 兜底仅取第一个 '-' 之前；调用方应优先用 isPluginAgentOf / 注册表反查。
  const idx = rest.indexOf("-");
  if (idx <= 0) return null;
  return rest.substring(0, idx);
}

/**
 * 插件注册智能体注册中心（v4）
 *
 * 静态单例（与 PluginRegistry 同型）：插件经 PluginApi.registerAgent 收集声明，
 * flush 时提交至此；AgentFileStore 在读取层把声明合成为虚拟智能体视图，
 * 不落盘、生命周期跟随插件（加载即出现 / 卸载或全局禁用即隐藏）。
 *
 * 刻意静态而非 Nest 注入：AgentFileStore（agents 模块）消费本注册表，
 * PluginRegistry 先例已证明静态单例可避免 plugins ↔ agents 的模块循环依赖。
 */
export interface PluginAgentRegistration {
  /** 归一化后的全局唯一 id；系统插件智能体直接使用 defId */
  agentId: string;
  /** 来源插件 */
  pluginId: string;
  /** 插件内原始 id */
  defId: string;
  /** 插件提供的定义 */
  def: PluginAgentDef;
  /**
   * 宿主判定：受信内置系统插件注册的智能体。
   * true = 固定 id、提示词锁定、能力自由配置、头像可编辑；
   * false = 普通插件智能体，保持命名空间与能力/头像锁定。
   */
  system: boolean;
}

export interface PluginAgentCommitOptions {
  /** 宿主判定是否为受信内置系统插件（不能由插件自行声明） */
  system?: boolean;
}

type AvailabilityChecker = (pluginId: string) => boolean;

export class PluginAgentRegistry {
  /** pluginId → (defId → registration)，保持插入序 */
  private static readonly agents = new Map<
    string,
    Map<string, PluginAgentRegistration>
  >();
  /** agentId → registration（快速查找 + 全局唯一性校验） */
  private static readonly byAgentId = new Map<
    string,
    PluginAgentRegistration
  >();
  /**
   * 插件全局启停查询（由 PluginManager 启动时注入，解耦依赖方向）。
   * 返回 true = 插件当前全局启用（智能体对外可见）。
   */
  private static availabilityChecker: AvailabilityChecker | null = null;

  static setAvailabilityChecker(checker: AvailabilityChecker | null): void {
    PluginAgentRegistry.availabilityChecker = checker;
  }

  /**
   * 提交一个插件智能体声明（PluginApi.flush / PluginContext 期调用）。
   * 全局 agentId 必须唯一；同插件同 defId 的重复提交覆盖旧声明。
   */
  static commit(
    pluginId: string,
    defId: string,
    def: PluginAgentDef,
    options?: PluginAgentCommitOptions,
  ): PluginAgentRegistration {
    const system = options?.system === true;
    const agentId = resolvePluginAgentId(pluginId, defId, system);

    const occupied = PluginAgentRegistry.byAgentId.get(agentId);
    if (
      occupied &&
      !(occupied.pluginId === pluginId && occupied.defId === defId)
    ) {
      throw new Error(
        `plugin agent id "${agentId}" already registered by plugin "${occupied.pluginId}"`,
      );
    }

    let bucket = PluginAgentRegistry.agents.get(pluginId);
    if (!bucket) {
      bucket = new Map();
      PluginAgentRegistry.agents.set(pluginId, bucket);
    }
    const previous = bucket.get(defId);
    if (previous && previous.agentId !== agentId) {
      PluginAgentRegistry.byAgentId.delete(previous.agentId);
    }

    const reg: PluginAgentRegistration = {
      agentId,
      pluginId,
      defId,
      def,
      system,
    };
    bucket.set(defId, reg);
    PluginAgentRegistry.byAgentId.set(agentId, reg);
    return reg;
  }

  /** 移除某插件单条智能体声明（v6 effect disposer 使用） */
  static remove(pluginId: string, defId: string): boolean {
    const bucket = PluginAgentRegistry.agents.get(pluginId);
    if (!bucket || !bucket.has(defId)) return false;
    const reg = bucket.get(defId)!;
    bucket.delete(defId);
    if (PluginAgentRegistry.byAgentId.get(reg.agentId) === reg) {
      PluginAgentRegistry.byAgentId.delete(reg.agentId);
    }
    if (bucket.size === 0) PluginAgentRegistry.agents.delete(pluginId);
    return true;
  }

  /** 移除某插件的全部智能体声明（unregisterPlugin 生命周期清理） */
  static removeByPlugin(pluginId: string): void {
    const bucket = PluginAgentRegistry.agents.get(pluginId);
    if (bucket) {
      for (const reg of bucket.values()) {
        if (PluginAgentRegistry.byAgentId.get(reg.agentId) === reg) {
          PluginAgentRegistry.byAgentId.delete(reg.agentId);
        }
      }
    }
    PluginAgentRegistry.agents.delete(pluginId);
  }

  /**
   * 全量列出当前可见的插件智能体。
   * 插件被全局禁用（availabilityChecker 返回 false）时其智能体隐藏；
   * 未注入 checker（如单测/无 PluginManager 环境）视为全部可见。
   */
  static listVisible(): PluginAgentRegistration[] {
    const out: PluginAgentRegistration[] = [];
    for (const reg of PluginAgentRegistry.byAgentId.values()) {
      if (
        PluginAgentRegistry.availabilityChecker &&
        !PluginAgentRegistry.availabilityChecker(reg.pluginId)
      ) {
        continue;
      }
      out.push(reg);
    }
    return out;
  }

  /** 按最终 agentId 查找（跟随 listVisible 的启停语义） */
  static findVisibleById(agentId: string): PluginAgentRegistration | undefined {
    const reg = PluginAgentRegistry.byAgentId.get(agentId);
    if (!reg) return undefined;
    if (
      PluginAgentRegistry.availabilityChecker &&
      !PluginAgentRegistry.availabilityChecker(reg.pluginId)
    ) {
      return undefined;
    }
    return reg;
  }

  /** 按最终 agentId 查找（不过滤插件启停；用于写入/保护/覆盖层） */
  static findAnyById(agentId: string): PluginAgentRegistration | undefined {
    return PluginAgentRegistry.byAgentId.get(agentId);
  }

  static isRegistered(agentId: string): boolean {
    return PluginAgentRegistry.byAgentId.has(agentId);
  }

  static ownerPluginOf(agentId: string): string | null {
    return PluginAgentRegistry.byAgentId.get(agentId)?.pluginId ?? null;
  }

  /** 某插件当前生效的智能体声明（含未启停过滤，供能力合成用） */
  static getByPlugin(pluginId: string): PluginAgentRegistration[] {
    const bucket = PluginAgentRegistry.agents.get(pluginId);
    return bucket ? Array.from(bucket.values()) : [];
  }

  /** 插件是否注册了受信系统智能体（不可卸载/重载） */
  static hasSystemAgent(pluginId: string): boolean {
    const bucket = PluginAgentRegistry.agents.get(pluginId);
    if (!bucket) return false;
    for (const reg of bucket.values()) {
      if (reg.system) return true;
    }
    return false;
  }

  /** 是否已存在相同最终 id 的声明 */
  static hasAny(agentId: string): boolean {
    return PluginAgentRegistry.byAgentId.has(agentId);
  }

  /** 清空（测试用） */
  static clear(): void {
    PluginAgentRegistry.agents.clear();
    PluginAgentRegistry.byAgentId.clear();
    PluginAgentRegistry.availabilityChecker = null;
  }
}
