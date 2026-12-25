import { Duplex } from "stream";
import WebSocket from "ws";
import {
  RelayFrameType,
  RELAY_DEFAULT_MAX_FRAME_BYTES,
  RELAY_DEFAULT_WINDOW_BYTES,
  decodeRelayFrame,
  encodeRelayDataFrame,
  encodeRelayEndFrame,
  encodeRelayResetFrame,
  encodeRelayWindowFrame,
} from "./relay-protocol";

/**
 * 桌面端流多路复用器。
 *
 * relay（Go）主动开流并发送 DATA；本端在收到未知 streamId 的首个 DATA 时创建
 * RelayStream 并交给上层（上层把它 pipe 到本地 Web 端口）。本端不主动开流。
 */

export interface RelayMuxOptions {
  initialWindowBytes?: number;
  maxStreams?: number;
  maxFrameBytes?: number;
  /** 可选：流连续无读写自动回收（默认 0 不启用，避免误杀空闲终端 WS）；单测可注入短值 */
  streamIdleTimeoutMs?: number;
  onStream: (stream: RelayStream) => void;
  onError?: (err: Error) => void;
}

export const RELAY_STREAM_IDLE_TIMEOUT_MS = 0;

interface PendingSend {
  frame: Buffer;
  resolve: () => void;
  reject: (err: Error) => void;
}

export class RelayMux {
  private readonly streams = new Map<number, RelayStream>();
  private readonly queue: PendingSend[] = [];
  private sending = false;
  private closedError: Error | null = null;
  private readonly initialWindowBytes: number;
  private readonly maxStreams: number;
  private readonly maxFrameBytes: number;

  constructor(
    private readonly ws: WebSocket,
    private readonly options: RelayMuxOptions,
  ) {
    this.initialWindowBytes = options.initialWindowBytes ?? RELAY_DEFAULT_WINDOW_BYTES;
    this.maxStreams = options.maxStreams ?? 128;
    this.maxFrameBytes = options.maxFrameBytes ?? RELAY_DEFAULT_MAX_FRAME_BYTES;
  }

  /** 把一条二进制 WS 消息（已确认 isBinary）交给 mux 分发 */
  handleBinary(buffer: Buffer): void {
    const frame = decodeRelayFrame(buffer);
    if (!frame) {
      this.options.onError?.(new Error("malformed relay frame"));
      return;
    }
    const { type, streamId, payload } = frame;
    let stream = this.streams.get(streamId);
    if (type === RelayFrameType.Data) {
      if (!stream) {
        if (payload.length === 0) return;
        if (this.streams.size >= this.maxStreams) {
          this.sendRaw(encodeRelayResetFrame(streamId, "stream limit exceeded")).catch(
            () => undefined,
          );
          return;
        }
        stream = new RelayStream(
          this,
          streamId,
          this.initialWindowBytes,
          this.maxFrameBytes,
          this.options.streamIdleTimeoutMs ?? RELAY_STREAM_IDLE_TIMEOUT_MS,
        );
        this.streams.set(streamId, stream);
        try {
          this.options.onStream(stream);
        } catch (err) {
          stream.reset(err instanceof Error ? err.message : String(err));
          return;
        }
      }
      stream.handleData(payload);
      return;
    }
    if (!stream) return;
    try {
      switch (type) {
        case RelayFrameType.End:
          stream.handleRemoteEnd();
          break;
        case RelayFrameType.Reset:
          stream.handleRemoteReset(payload.toString("utf8") || "stream reset by relay");
          break;
        case RelayFrameType.Window:
          if (payload.length >= 4) stream.handleWindow(payload.readUInt32BE(0));
          break;
        default:
          break;
      }
    } catch (err) {
      this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
      stream.reset(err instanceof Error ? err.message : String(err));
    }
  }

  sendRaw(frame: Buffer): Promise<void> {
    if (this.closedError) return Promise.reject(this.closedError);
    return new Promise<void>((resolve, reject) => {
      this.queue.push({ frame, resolve, reject });
      this.flush();
    });
  }

  removeStream(id: number): void {
    this.streams.delete(id);
  }

  destroy(reason = "tunnel closed"): void {
    if (!this.closedError) this.closedError = new Error(reason);
    while (this.queue.length > 0) {
      this.queue.shift()!.reject(this.closedError);
    }
    for (const stream of Array.from(this.streams.values())) {
      try {
        stream.destroy(this.closedError);
      } catch {
        /* ignore */
      }
    }
    this.streams.clear();
  }

  private flush(): void {
    if (this.sending || this.queue.length === 0) return;
    if (this.closedError) {
      while (this.queue.length > 0) this.queue.shift()!.reject(this.closedError);
      return;
    }
    if (this.ws.readyState !== WebSocket.OPEN) {
      this.destroy("relay websocket is not open");
      return;
    }
    this.sending = true;
    const item = this.queue.shift()!;
    try {
      this.ws.send(item.frame, { binary: true }, (err) => {
        this.sending = false;
        if (err) {
          item.reject(err instanceof Error ? err : new Error(String(err)));
        } else {
          item.resolve();
        }
        if (this.closedError) {
          while (this.queue.length > 0) this.queue.shift()!.reject(this.closedError);
        } else {
          this.flush();
        }
      });
    } catch (err) {
      this.sending = false;
      const error = err instanceof Error ? err : new Error(String(err));
      item.reject(error);
      this.flush();
    }
  }
}

/**
 * 一条逻辑流（双向原始字节管道，半关闭语义）。
 * 发送 DATA 消耗对端授予的窗口；消费（_read）后回 WINDOW。
 */
export class RelayStream extends Duplex {
  readonly id: number;
  private readonly tunnel: RelayMux;
  private readonly maxFrameBytes: number;
  private readonly idleTimeoutMs: number;
  private idleTimer: NodeJS.Timeout | null = null;

  private sendCredit: number;
  private recvCredit: number;
  private unreportedBytes = 0;
  private creditWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  private endedLocally = false;
  private endedRemotely = false;
  private resetSent = false;
  private endCleanupTimer: NodeJS.Timeout | null = null;

  constructor(
    mux: RelayMux,
    id: number,
    initialWindowBytes: number,
    maxFrameBytes: number,
    idleTimeoutMs: number = 0,
  ) {
    super({ allowHalfOpen: true, highWaterMark: 64 * 1024 });
    this.tunnel = mux;
    this.id = id;
    this.maxFrameBytes = maxFrameBytes;
    this.idleTimeoutMs = idleTimeoutMs;
    this.touchIdleTimer();
    this.sendCredit = initialWindowBytes;
    this.recvCredit = initialWindowBytes;
    this.on("error", () => undefined);
  }

  private touchIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.idleTimeoutMs <= 0 || this.destroyed) return;
    this.idleTimer = setTimeout(() => {
      if (!this.destroyed) this.reset("stream idle timeout");
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  reset(reason = "stream reset"): void {
    this.clearIdleTimer();
    if (!this.resetSent && !this.endedRemotely) {
      this.resetSent = true;
      this.tunnel.sendRaw(encodeRelayResetFrame(this.id, reason)).catch(() => undefined);
    }
    this.rejectCreditWaiters(new Error(reason));
    if (!this.destroyed) this.destroy(new Error(reason));
  }

  override _read(_size: number): void {
    if (this.endedRemotely || this.destroyed) return;
    if (this.unreportedBytes > 0) {
      const grant = this.unreportedBytes;
      this.unreportedBytes = 0;
      this.recvCredit += grant;
      this.tunnel.sendRaw(encodeRelayWindowFrame(this.id, grant)).catch(() => undefined);
    }
  }

  override _write(
    chunk: Buffer | string,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
    this.writeAll(buffer).then(
      () => callback(),
      (err) => callback(err instanceof Error ? err : new Error(String(err))),
    );
  }

  override _final(callback: (error?: Error | null) => void): void {
    if (this.endedLocally) {
      callback();
      return;
    }
    this.endedLocally = true;
    this.tunnel
      .sendRaw(encodeRelayEndFrame(this.id))
      .then(() => {
        this.scheduleEndCleanup();
        callback();
      }, (err) => callback(err instanceof Error ? err : new Error(String(err))));
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.clearIdleTimer();
    if (this.endCleanupTimer) {
      clearTimeout(this.endCleanupTimer);
      this.endCleanupTimer = null;
    }
    this.rejectCreditWaiters(error ?? new Error("stream closed"));
    this.tunnel.removeStream(this.id);
    callback(error);
  }

  // ── 由 RelayMux 调用 ──

  handleData(data: Buffer): void {
    if (this.endedRemotely || this.destroyed) return;
    if (data.length === 0) return;
    this.touchIdleTimer();
    this.recvCredit -= data.length;
    if (this.recvCredit < 0) {
      this.reset("flow control violation");
      return;
    }
    const accepted = this.push(data);
    if (accepted) {
      // 可读缓冲未满：立即补额度；返回 false（背压）时等 _read 消费后再补
      this.recvCredit += data.length;
      this.tunnel.sendRaw(encodeRelayWindowFrame(this.id, data.length)).catch(() => undefined);
    } else {
      this.unreportedBytes += data.length;
    }
  }

  handleRemoteEnd(): void {
    if (this.endedRemotely) return;
    this.endedRemotely = true;
    this.push(null);
    this.scheduleEndCleanup();
  }

  /**
   * 双向都结束（收到对端 END + 本端也结束）后延迟一小段时间销毁流并移出流表，
   * 避免 allowHalfOpen=true 时消费方未及时 end/销毁导致流永久挂在 streams Map。
   * 只清理已确认半关闭的流，不会影响仍在传输的 WebSocket。
   */
  private scheduleEndCleanup(): void {
    if (this.endCleanupTimer) return;
    this.endCleanupTimer = setTimeout(() => {
      this.endCleanupTimer = null;
      if (!this.destroyed && this.endedRemotely && this.endedLocally) {
        this.destroy();
      }
    }, 200);
    this.endCleanupTimer.unref?.();
  }

  handleRemoteReset(reason: string): void {
    if (this.destroyed) return;
    this.endedRemotely = true;
    this.rejectCreditWaiters(new Error(reason));
    this.destroy(new Error(reason));
  }

  handleWindow(increment: number): void {
    if (increment <= 0) return;
    this.sendCredit += increment;
    if (this.sendCredit > 0) {
      const waiters = this.creditWaiters;
      this.creditWaiters = [];
      for (const waiter of waiters) waiter.resolve();
    }
  }

  private async writeAll(buffer: Buffer): Promise<void> {
    let offset = 0;
    while (offset < buffer.length) {
      if (this.destroyed || this.resetSent) throw new Error("stream closed");
      while (this.sendCredit <= 0) {
        await new Promise<void>((resolve, reject) => {
          this.creditWaiters.push({ resolve, reject });
        });
      }
      const length = Math.min(this.sendCredit, this.maxFrameBytes, buffer.length - offset);
      if (length <= 0) continue;
      await this.tunnel.sendRaw(encodeRelayDataFrame(this.id, buffer.subarray(offset, offset + length)));
      this.touchIdleTimer();
      this.sendCredit -= length;
      offset += length;
    }
  }

  private rejectCreditWaiters(error: Error): void {
    const waiters = this.creditWaiters;
    this.creditWaiters = [];
    for (const waiter of waiters) waiter.reject(error);
  }
}
