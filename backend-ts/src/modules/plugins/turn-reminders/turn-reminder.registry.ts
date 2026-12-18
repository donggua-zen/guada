import { Injectable, Logger } from "@nestjs/common";
import type { Message } from "../../../common/types/conversation.types";
import type {
  RegisteredTurnReminderProvider,
  TurnReminderInjection,
  TurnReminderProvider,
  TurnReminderProviderInput,
} from "./turn-reminder.types";

/**
 * 每轮提醒 provider 注册表。
 *
 * 刻意不注入 PluginManager / ToolExecutor：
 * - PluginManager 需要注入本 registry 才能把能力传给 PluginApi，反向依赖会形成 provider 循环；
 * - ToolExecutor 属于 ToolsModule，而 ToolsModule 依赖 PluginsModule，反向依赖会形成模块循环。
 * 插件启用态过滤由调用方（AgentEngine）通过 `isEnabled` 回调完成。
 */
@Injectable()
export class TurnReminderRegistry {
  private readonly logger = new Logger(TurnReminderRegistry.name);
  /** key = pluginId + provider.id，重复注册时原位覆盖，保持首次注册顺序 */
  private readonly entries = new Map<string, RegisteredTurnReminderProvider>();

  register(pluginId: string, provider: TurnReminderProvider): void {
    if (!provider?.id) {
      this.logger.warn(`Plugin ${pluginId} tried to register a turn reminder provider without id`);
      return;
    }
    this.entries.set(`${pluginId}::${provider.id}`, { pluginId, provider });
  }

  /** 移除某个插件的单条 provider（v6 effect disposer 使用） */
  unregister(pluginId: string, providerId: string): boolean {
    const key = `${pluginId}::${providerId}`;
    const entry = this.entries.get(key);
    if (!entry || entry.pluginId !== pluginId) return false;
    this.entries.delete(key);
    return true;
  }

  /** 插件卸载时移除其全部 provider（禁用由调用方 isEnabled 过滤） */
  unregisterByPlugin(pluginId: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.pluginId === pluginId) this.entries.delete(key);
    }
  }

  /** 枚举某插件注册的每轮提醒 provider（详情/诊断用，不返回 build） */
  listByPlugin(pluginId: string): Array<{ id: string; order: number }> {
    const out: Array<{ id: string; order: number }> = [];
    for (const entry of this.entries.values()) {
      if (entry.pluginId !== pluginId) continue;
      out.push({ id: entry.provider.id, order: entry.provider.order ?? 0 });
    }
    return out;
  }

  /** 按 order、注册顺序执行全部 provider；单个失败只记日志，不影响其他 provider */
  async collect(
    input: TurnReminderProviderInput,
    isEnabled?: (pluginId: string) => boolean,
  ): Promise<Required<TurnReminderInjection>> {
    const persist: Message[] = [];
    const transient: Message[] = [];

    const ordered = Array.from(this.entries.values())
      .filter((entry) => !isEnabled || isEnabled(entry.pluginId))
      .sort((a, b) => (a.provider.order ?? 0) - (b.provider.order ?? 0));

    for (const { pluginId, provider } of ordered) {
      try {
        const result = await provider.build(input);
        if (result?.persist?.length) persist.push(...result.persist);
        if (result?.transient?.length) transient.push(...result.transient);
      } catch (error: any) {
        this.logger.warn(
          `Turn reminder provider ${pluginId}/${provider.id} failed: ${error?.message ?? error}`,
        );
      }
    }

    return { persist, transient };
  }
}
