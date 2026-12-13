/**
 * 插件级资源回收作用域（v6）
 *
 * 设计约定：
 * - `add()` 立即登记一个 disposer；
 * - 插件卸载时按注册的逆序执行；
 * - 单个 disposer 失败不阻断后续清理；
 * - 重复执行幂等。
 *
 * 这里刻意不依赖 NestJS / Logger，便于单测和复用。
 */

export type Disposer = () => void | Promise<void>;

export type EffectErrorHandler = (label: string, error: unknown) => void;

interface EffectEntry {
  label: string;
  dispose: Disposer;
  disposed: boolean;
}

export class EffectScope {
  private entries: EffectEntry[] = [];
  private disposed = false;

  constructor(private readonly onError?: EffectErrorHandler) {}

  /**
   * 登记一个资源回收函数。
   *
   * 如果 scope 已经销毁，会立即执行 disposer（并返回一个空操作），
   * 避免“插件卸载后异步回调才注册”造成泄漏。
   */
  add(dispose: Disposer, label = "effect"): Disposer {
    const entry: EffectEntry = { label, dispose, disposed: false };

    if (this.disposed) {
      void this.disposeEntry(entry);
      return () => {};
    }

    this.entries.push(entry);
    return () => this.disposeEntry(entry);
  }

  /** 逆序执行全部 disposer；幂等。 */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;

    const pending = this.entries.splice(0).reverse();
    for (const entry of pending) {
      await this.disposeEntry(entry);
    }
  }

  get size(): number {
    return this.entries.length;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  private async disposeEntry(entry: EffectEntry): Promise<void> {
    if (entry.disposed) return;
    entry.disposed = true;

    try {
      await entry.dispose();
    } catch (error) {
      this.onError?.(entry.label, error);
    }
  }
}
