/**
 * 插件运行时服务注册表（v6）
 *
 * 服务名是插件之间的运行时契约。插件只声明 `inject: ['llm']`，
 * 不 import 具体实现；registry 负责：
 * - 按名注册/查找服务；
 * - 服务出现/消失时通知等待者；
 * - `waitFor()` 在所有依赖就绪后执行一次回调；
 * - disposer 随提供方生命周期回收。
 *
 * pending 是消费者侧的状态（见 PluginRuntime），registry 本身只保存
 * 当前可用服务。
 */

import type { Disposer } from "./effect-scope";

export type ServiceErrorHandler = (name: string, error: unknown) => void;

export interface ServiceRegistrationOptions {
  /** 提供方插件 id；host 服务可省略。 */
  owner?: string;
  /** 服务释放时执行；registry 负责调用。 */
  dispose?: Disposer;
}

interface ServiceEntry {
  name: string;
  value: unknown;
  owner?: string;
  dispose?: Disposer;
  disposed: boolean;
}

export class ServiceRegistry {
  private readonly services = new Map<string, ServiceEntry>();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly onError?: ServiceErrorHandler) {}

  /**
   * 注册一个服务；同名服务重复注册直接报错。
   * 返回的 disposer 只释放本次注册，重复调用幂等。
   */
  register<T>(name: string, value: T, options: ServiceRegistrationOptions = {}): Disposer {
    const key = normalizeName(name);
    if (this.services.has(key)) {
      throw new Error(`service "${key}" is already registered`);
    }

    const entry: ServiceEntry = {
      name: key,
      value,
      owner: options.owner,
      dispose: options.dispose,
      disposed: false,
    };
    this.services.set(key, entry);
    this.notify();

    return () => {
      if (entry.disposed) return;
      entry.disposed = true;
      if (this.services.get(key) === entry) {
        this.services.delete(key);
      }
      void this.disposeEntry(entry);
      this.notify();
    };
  }

  get<T>(name: string): T | undefined {
    return this.services.get(normalizeName(name))?.value as T | undefined;
  }

  require<T>(name: string): T {
    const key = normalizeName(name);
    const entry = this.services.get(key);
    if (!entry) {
      throw new Error(`required service "${key}" is not available`);
    }
    return entry.value as T;
  }

  has(name: string): boolean {
    return this.services.has(normalizeName(name));
  }

  list(): string[] {
    return Array.from(this.services.keys());
  }

  /**
   * 等待一组服务全部可用后执行一次 callback。
   * 返回取消函数；取消后不会再触发。
   */
  waitFor(names: string[], callback: () => void): Disposer {
    const required = Array.from(new Set(names.map(normalizeName).filter(Boolean)));
    let cancelled = false;
    let off: Disposer | undefined;

    const check = () => {
      if (cancelled) return;
      if (!required.every((name) => this.services.has(name))) return;

      cancelled = true;
      off?.();
      try {
        callback();
      } catch (error) {
        this.onError?.(required.join(","), error);
      }
    };

    off = this.onChange(check);
    check();

    return () => {
      cancelled = true;
      off?.();
    };
  }

  /** 服务集合变化通知；返回取消订阅函数。 */
  onChange(listener: () => void): Disposer {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener();
      } catch (error) {
        this.onError?.("listener", error);
      }
    }
  }

  private async disposeEntry(entry: ServiceEntry): Promise<void> {
    if (!entry.dispose) return;
    try {
      await entry.dispose();
    } catch (error) {
      this.onError?.(entry.name, error);
    }
  }
}

function normalizeName(name: string): string {
  return String(name ?? "").trim();
}
