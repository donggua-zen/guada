const INITIAL_READY_GRACE_MS = 400;

export interface SessionDetailBootstrap {
  /** 首次读取最多等 ready 400ms；并发调用共用同一等待，不因路由切换重置计时。 */
  waitUntilReadyOrGrace: () => Promise<void>;
  /** 在路由/代际校验后、实际发送 HTTP 前调用；dispose 后返回 false 禁止发送。 */
  markRequestStarted: () => boolean;
  /** 每次 ready 调用；true 表示仍需刷新，不能复用 ready 前已发出的 HTTP。 */
  onReady: () => boolean;
  /** 结束等待并禁止后续发送；调用方仍负责丢弃已发出请求的过期响应。 */
  dispose: () => void;
}

/**
 * 仅合并尚未发出的首次会话详情读取，不缓存或合并 HTTP 请求。
 *
 * initialStateKey 非空只说明过去已收到过 ready，不代表当前在线：这种情况下
 * 正常读取不等待，而下一次 ready 即使 key 没变，也必须触发重连补偿。
 * 无已知 ready 时，先到 ready 才发 HTTP 可消除首屏双入口；若 grace 已到并发出
 * HTTP，则不能证明它覆盖了建连盲区，迟到的首次 ready 仍要求一次新读取。
 */
export function createSessionDetailBootstrap(
  initialStateKey: string | null,
): SessionDetailBootstrap {
  let hasKnownReady = initialStateKey !== null;
  let issuedBeforeFirstReady = false;
  let disposed = false;
  let gate: Promise<void> | null = null;
  let resolveGate: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const releaseGate = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    const resolve = resolveGate;
    resolveGate = null;
    resolve?.();
  };

  return {
    waitUntilReadyOrGrace() {
      if (hasKnownReady || disposed) return Promise.resolve();
      if (!gate) {
        gate = new Promise<void>((resolve) => {
          resolveGate = resolve;
          timer = setTimeout(releaseGate, INITIAL_READY_GRACE_MS);
        });
      }
      // 超时后保留已兑现的 gate，不让下一次读取再等 400ms。
      return gate;
    },
    markRequestStarted() {
      if (disposed) return false;
      if (!hasKnownReady) issuedBeforeFirstReady = true;
      return true;
    },
    onReady() {
      if (disposed) return false;
      const firstKnownReady = !hasKnownReady;
      hasKnownReady = true;
      releaseGate();
      return !firstKnownReady || issuedBeforeFirstReady;
    },
    dispose() {
      disposed = true;
      releaseGate();
    },
  };
}
