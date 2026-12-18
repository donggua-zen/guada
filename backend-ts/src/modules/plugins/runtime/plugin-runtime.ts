/**
 * v6 插件运行时：apply(ctx) + inject 等待 + effect 回收。
 *
 * 与 PluginManager 的职责边界：
 * - PluginManager 负责插件实例、启停、全局配置；
 * - PluginRuntime 负责单个 v6 插件的服务依赖与上下文生命周期。
 *
 * 服务缺失时插件停在 pending，不执行 apply；服务出现后自动激活。
 * 已激活插件依赖的服务消失时，先回收 effects，再回到 pending；
 * 服务恢复后重新 apply。
 */

import type { Logger } from "@nestjs/common";
import type { Disposer } from "./effect-scope";
import { EffectScope } from "./effect-scope";
import type { PluginContext } from "./plugin-context";
import type { ServiceRegistry } from "./service-registry";

export type PluginRuntimeState = "pending" | "active" | "failed" | "disposed";

export interface V6PluginModule {
  apply(ctx: PluginContext): void | Promise<void>;
  inject?: string[];
  onStart?(ctx: PluginContext): void | Promise<void>;
  onStop?(ctx: PluginContext): void | Promise<void>;
  onUnload?(ctx: PluginContext): void | Promise<void>;
}

export interface PluginRuntimeOptions {
  pluginId: string;
  plugin: V6PluginModule;
  services: ServiceRegistry;
  logger?: Pick<Logger, "log" | "warn" | "error">;
  /** 每次（重新）激活时创建新的 context/effect scope。 */
  createContext: (effects: EffectScope) => PluginContext;
  /** context 创建/重建后通知宿主（用于同步 PluginInstance.context）。 */
  onContext?: (context: PluginContext) => void;
}

export class PluginRuntime {
  private state: PluginRuntimeState = "pending";
  private effects: EffectScope;
  private context: PluginContext;
  private serviceSubscription?: Disposer;
  private started = false;
  private active = false;
  private enabled = true;
  private disposed = false;
  private evaluating = false;

  constructor(private readonly options: PluginRuntimeOptions) {
    this.effects = new EffectScope((label, error) => {
      this.options.logger?.error(
        `[plugin:${options.pluginId}] effect "${label}" failed: ${String(error)}`,
      );
    });
    this.context = options.createContext(this.effects);
    options.onContext?.(this.context);
  }

  getState(): PluginRuntimeState {
    return this.state;
  }

  getContext(): PluginContext {
    return this.context;
  }

  getEffectCount(): number {
    return this.effects.size;
  }

  /** 启动；依赖未满足时保持 pending。 */
  async start(): Promise<void> {
    if (this.disposed) return;
    this.serviceSubscription ??= this.options.services.onChange(() => {
      void this.evaluate();
    });
    await this.evaluate();
  }

  /**
   * 启用/禁用钩子；不重新 apply。
   *
   * pending 插件也要记录 enabled：服务稍后到达时，禁用的插件不会误触发 onStart。
   */
  async setEnabled(enabled: boolean): Promise<void> {
    if (this.disposed) return;
    if (this.enabled === enabled) return;
    this.enabled = enabled;

    if (enabled && this.state === "active" && !this.active) {
      await this.callLifecycle("onStart");
      this.active = true;
    } else if (!enabled && this.active) {
      await this.callLifecycle("onStop");
      this.active = false;
    }
  }

  /** 兼容旧调用：等价于 setEnabled(false)。 */
  async stop(): Promise<void> {
    await this.setEnabled(false);
  }

  /** 兼容旧调用：等价于 setEnabled(true)。 */
  async startActive(): Promise<void> {
    await this.setEnabled(true);
  }

  /** 卸载：停用、onUnload、回收全部 effects。 */
  async unload(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.serviceSubscription?.();
    this.serviceSubscription = undefined;

    if (this.active) {
      await this.callLifecycle("onStop");
      this.active = false;
    }
    await this.callLifecycle("onUnload");
    await this.effects.dispose();
    this.started = false;
    this.state = "disposed";
  }

  private async evaluate(): Promise<void> {
    if (this.disposed || this.evaluating) return;
    this.evaluating = true;

    try {
      const ready = this.hasInjectedServices();
      if (!ready) {
        if (this.active || this.started) {
          await this.deactivateAndReset();
        }
        this.state = "pending";
        return;
      }

      if (!this.started) {
        await this.apply();
        return;
      }

      // 服务恢复后只重新走 onStart；apply 的注册已经由 effect 回收/重建。
      if (this.enabled && !this.active && this.state === "active") {
        await this.callLifecycle("onStart");
        this.active = true;
      }
    } finally {
      this.evaluating = false;
    }
  }

  private async apply(): Promise<void> {
    try {
      await this.options.plugin.apply(this.context);
      this.started = true;
      this.state = "active";
      if (this.enabled) {
        await this.callLifecycle("onStart");
        this.active = true;
      } else {
        this.active = false;
      }
    } catch (error) {
      this.state = "failed";
      this.started = false;
      this.active = false;
      this.options.logger?.error(
        `[plugin:${this.options.pluginId}] apply failed: ${String(error)}`,
      );
      await this.effects.dispose();
      this.recreateContext();
    }
  }

  private async deactivateAndReset(): Promise<void> {
    if (this.active) {
      await this.callLifecycle("onStop");
      this.active = false;
    }
    await this.effects.dispose();
    this.started = false;
    this.state = "pending";

    // 重新 apply 时必须使用新的 effect scope，否则注册会被放进已销毁的 scope。
    this.recreateContext();
  }

  private recreateContext(): void {
    this.effects = new EffectScope((label, error) => {
      this.options.logger?.error(
        `[plugin:${this.options.pluginId}] effect "${label}" failed: ${String(error)}`,
      );
    });
    this.context = this.options.createContext(this.effects);
    this.options.onContext?.(this.context);
  }

  private hasInjectedServices(): boolean {
    const inject = Array.isArray(this.options.plugin.inject)
      ? this.options.plugin.inject
      : [];
    return inject.every((name) => {
      if (this.options.services.has(name)) return true;
      // 插件本地服务（storage/tools/skills/...）由 context 提供，不走全局 ServiceRegistry
      const ctx = this.context as any;
      return typeof ctx?.get === "function" && ctx.get(name) !== undefined;
    });
  }

  private async callLifecycle(
    name: "onStart" | "onStop" | "onUnload",
  ): Promise<void> {
    const fn = this.options.plugin[name];
    if (!fn) return;
    try {
      await fn(this.context);
    } catch (error) {
      this.options.logger?.error(
        `[plugin:${this.options.pluginId}] ${name} failed: ${String(error)}`,
      );
    }
  }
}
