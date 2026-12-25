import { generateUuid } from "@/utils/uuid";
import {
  createSessionSnapshotAbortError,
  SessionEventsConnectionError,
  SNAPSHOT_TIMEOUT_MS,
  type SessionEventsService,
} from "./SessionEventsService";
import type { SessionSnapshotPayload } from "./sessionSnapshot";

export interface SessionSnapshotRequestOptions {
  turns?: number;
  beforeSeq?: number;
  signal?: AbortSignal;
}

type SnapshotTransport = Pick<
  SessionEventsService,
  "waitUntilConnected" | "requestOpen"
>;

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createSessionSnapshotAbortError();
}

/**
 * 快照屏障属于单条 WS。仅物理连接换代/发送失败可在下一代上重发一次，
 * 每次使用新 requestId；服务端 error、ack 拒绝、普通超时和显式 disconnect 均原样抛出。
 * 独立于 ApiService 的大依赖图，便于针对重试边界做确定性测试。
 */
export async function requestSessionSnapshotWithRetry(
  transport: SnapshotTransport,
  sessionId: string,
  options: SessionSnapshotRequestOptions = {},
  timeoutMs = SNAPSHOT_TIMEOUT_MS,
): Promise<SessionSnapshotPayload> {
  const { signal } = options;
  for (let attempt = 0; ; attempt += 1) {
    throwIfAborted(signal);
    // 首次保留原来的短暂建连等待；重试需覆盖已有的最长 30s 重连退避。
    // 这只是等 ready 的上限，不缩短每次 open 的 60s 读页等待。
    await transport.waitUntilConnected(attempt === 0 ? undefined : timeoutMs, signal);
    throwIfAborted(signal);
    try {
      const snapshot = await transport.requestOpen(sessionId, {
        ...options,
        requestId: generateUuid(),
      }, timeoutMs);
      // 已收到帧到调用方续体执行之间也可能切走，不应再应用这一页。
      throwIfAborted(signal);
      return snapshot as SessionSnapshotPayload;
    } catch (error) {
      throwIfAborted(signal);
      if (attempt >= 1 || !(error instanceof SessionEventsConnectionError)) {
        throw error;
      }
    }
  }
}
