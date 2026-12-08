/**
 * remote_transfer 的进度采样器。
 *
 * 职责：把分块循环里的 (已传字节, 总量) 采样成"进度报告"，供两条通道消费：
 * 1. 模型侧：`job_read` 每次调用重新生成 `render()`（内存文本语义，不落日志文件）；
 * 2. 前端：`snapshot()` 经 JobSnapshot.progress 走 1s 快照 ticker（进度条/速率/ETA）。
 *
 * 速率算法：窗口内 (Δbytes/Δt) 为瞬时速率（近 STALL_MS 米字，卡住能立刻反映），
 * transferred/elapsed 为均值；ETA 用瞬时速率推。样本按 SAMPLE_MIN_INTERVAL_MS 节流，
 * 避免 1MB/块的高速传输把采样数组撑爆（窗口只保留 WINDOW_MS）。
 */

import { formatBytes } from "./remote-limits";
import type { WorkProgress } from "../work/work.types";

export type TransferAction = "upload" | "download";

export type TransferState = "running" | "completed" | "failed" | "killed";

export interface TransferTaskMeta {
  action: TransferAction;
  connection: string;
  from: string;
  to: string;
  /** 总量未知时不传（上传 stat 失败/下载 start 未返回 totalBytes 的极端情形） */
  total?: number;
}

interface Sample {
  at: number;
  bytes: number;
}

/** 采样节流：250ms 内只留一条（高速链路 1MB/块约 20~60ms） */
export const TRANSFER_SAMPLE_MIN_INTERVAL_MS = 250;
/** 瞬时速率窗口 */
export const TRANSFER_SPEED_WINDOW_MS = 10_000;
/** 超过该时长没有任何新字节 → 报告停滞（心跳 180s 才判死，这期间需要给人看） */
export const TRANSFER_STALL_MS = 30_000;

export class TransferTask {
  private readonly samples: Sample[] = [];
  private transferred = 0;
  private total?: number;
  private state: TransferState = "running";
  private readonly startedAt: number;
  private finishedAt?: number;
  private lastProgressAt: number;
  private resultText?: string;
  private errorText?: string;

  constructor(
    private readonly meta: TransferTaskMeta,
    /** 采样时钟（测试可注入；默认 Date.now） */
    private readonly now: () => number = () => Date.now(),
  ) {
    // 用注入的时钟取起点：与 update/complete 同一条时间轴（字段初始化早于参数属性赋值，故放构造函数体）
    this.startedAt = now();
    this.lastProgressAt = this.startedAt;
    if (typeof meta.total === "number" && meta.total >= 0) {
      this.total = meta.total;
    }
  }

  /** 每块之后调用；transferred 单调递增，重复上报同一位置不会污染速率 */
  update(transferred: number, total?: number): void {
    if (this.state !== "running") return;
    if (typeof total === "number" && total >= 0) this.total = total;
    if (!Number.isFinite(transferred) || transferred < 0) return;
    this.transferred = transferred;
    const now = this.now();
    this.lastProgressAt = now;
    const last = this.samples[this.samples.length - 1];
    if (last && now - last.at < TRANSFER_SAMPLE_MIN_INTERVAL_MS) {
      // 节流窗口内：覆盖最后一条样本（保留最新字节数，避免速率偏慢）
      last.bytes = transferred;
      last.at = now;
      return;
    }
    this.samples.push({ at: now, bytes: transferred });
    this.pruneSamples(now);
  }

  complete(resultText: string): void {
    if (this.state !== "running") return;
    this.state = "completed";
    this.finishedAt = this.now();
    this.resultText = resultText;
    if (this.total !== undefined) this.transferred = this.total;
    this.samples.push({ at: this.finishedAt, bytes: this.transferred });
    this.pruneSamples(this.finishedAt);
  }

  fail(error: unknown): void {
    if (this.state !== "running") return;
    this.state = "failed";
    this.finishedAt = this.now();
    this.errorText = error instanceof Error ? error.message : String(error);
  }

  cancel(): void {
    if (this.state !== "running") return;
    this.state = "killed";
    this.finishedAt = this.now();
  }

  getState(): TransferState {
    return this.state;
  }

  getTransferred(): number {
    return this.transferred;
  }

  getTotal(): number | undefined {
    return this.total;
  }

  getElapsedMs(): number {
    return (this.finishedAt ?? this.now()) - this.startedAt;
  }

  /** 前端快照用：done/total + 一句摘要（速率与 ETA 由后端算，避免前端重复实现） */
  snapshot(): WorkProgress {
    const note = this.buildNote();
    return {
      done: this.transferred,
      ...(this.total !== undefined ? { total: this.total } : {}),
      ...(note ? { note } : {}),
    };
  }

  /** 模型 job_read 正文：每次调用重新生成，永远是最新态 */
  render(): string {
    const { action, connection, from, to } = this.meta;
    const lines: string[] = [
      `remote_transfer ${action} [${this.state}]`,
      `connection: ${connection}`,
      `from: ${from}`,
      `to:   ${to}`,
    ];

    const totalText = this.total !== undefined ? formatBytes(this.total) : "unknown";
    const percent = this.percent();
    lines.push(
      `progress: ${formatBytes(this.transferred)} / ${totalText}` +
        (percent !== null ? ` (${percent.toFixed(1)}%)` : ""),
    );

    const elapsed = formatDuration(this.getElapsedMs());
    const speed = this.speedBytesPerSec();
    const avg = this.averageBytesPerSec();
    const speedText =
      speed !== null && speed > 0
        ? `${formatBytes(speed)}/s`
        : speed === 0
          ? "0B/s"
          : "n/a";
    const avgText =
      avg !== null && avg > 0 ? `${formatBytes(avg)}/s` : "n/a";
    const eta = this.etaMs();
    const etaText = eta !== null ? ` | eta: ~${formatDuration(eta)}` : "";
    lines.push(`elapsed: ${elapsed} | speed: ${speedText} (avg ${avgText})${etaText}`);

    if (this.total !== undefined && this.total > 0) {
      const chunkBytes = 1024 * 1024;
      const doneChunks = Math.ceil(this.transferred / chunkBytes);
      const totalChunks = Math.ceil(this.total / chunkBytes);
      lines.push(`chunks: ${doneChunks} / ${totalChunks} (1MB each)`);
    }

    const stallMs = this.stallMs();
    if (stallMs !== null) {
      lines.push(
        `no progress for ${formatDuration(stallMs)} (link may be stalled; last successful chunk at ${formatDuration(
          this.lastProgressAt - this.startedAt,
        )})`,
      );
    }

    if (this.state === "completed" && this.resultText) {
      lines.push(`result: ${this.resultText}`);
    } else if (this.state === "failed") {
      lines.push(`error: ${this.errorText ?? "transfer failed"}`);
    } else if (this.state === "killed") {
      lines.push(
        `result: aborted after ${formatBytes(this.transferred)}` +
          (this.total !== undefined ? ` of ${formatBytes(this.total)}` : ""),
      );
    }

    return lines.join("\n");
  }

  /** 前端一行摘要：41% · 17.3MB/s · ETA 00:01:42（终态换成 done in / failed / aborted） */
  private buildNote(): string | undefined {
    const parts: string[] = [];
    const percent = this.percent();
    if (percent !== null) parts.push(`${percent.toFixed(0)}%`);

    if (this.state === "running") {
      const speed = this.speedBytesPerSec();
      if (speed !== null && speed > 0) parts.push(`${formatBytes(speed)}/s`);
      const eta = this.etaMs();
      if (eta !== null) parts.push(`ETA ${formatDuration(eta)}`);
    } else if (this.state === "completed") {
      parts.push(`done in ${formatDuration(this.getElapsedMs())}`);
    } else if (this.state === "failed") {
      parts.push("failed");
    } else {
      parts.push("aborted");
    }
    return parts.length > 0 ? parts.join(" · ") : undefined;
  }

  private percent(): number | null {
    if (this.total === undefined || this.total <= 0) return null;
    return Math.min(100, (this.transferred / this.total) * 100);
  }

  /** 窗口内瞬时速率；样本不足时退化为均值 */
  private speedBytesPerSec(): number | null {
    if (this.samples.length < 2) return this.averageBytesPerSec();
    const last = this.samples[this.samples.length - 1];
    const now = this.state === "running" ? this.now() : (this.finishedAt ?? this.now());
    this.pruneSamples(now);
    const first = this.samples[0];
    const dt = (last.at - first.at) / 1000;
    if (dt <= 0) return null;
    return (last.bytes - first.bytes) / dt;
  }

  private averageBytesPerSec(): number | null {
    const elapsedSec = this.getElapsedMs() / 1000;
    if (elapsedSec <= 0) return null;
    return this.transferred / elapsedSec;
  }

  private etaMs(): number | null {
    if (this.state !== "running") return null;
    if (this.total === undefined) return null;
    const remaining = this.total - this.transferred;
    if (remaining <= 0) return 0;
    const speed = this.speedBytesPerSec();
    if (!speed || speed <= 0) return null;
    return (remaining / speed) * 1000;
  }

  private stallMs(): number | null {
    if (this.state !== "running") return null;
    const idle = this.now() - this.lastProgressAt;
    return idle >= TRANSFER_STALL_MS ? idle : null;
  }

  /** 其它传输（同会话并发）不互相影响；这里只按任务自己的窗口裁剪 */
  private pruneSamples(now: number): void {
    const cutoff = now - TRANSFER_SPEED_WINDOW_MS;
    while (this.samples.length > 2 && this.samples[0].at < cutoff) {
      this.samples.shift();
    }
  }
}

/** 00:12 / 01:02:03（小时位只在需要时出现） */
export function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}
