/**
 * remote_transfer 的执行器：前台阻塞 + 超时转后台（接入 job 体系）。
 *
 * 形状与 ProcessManagerService.execute() 完全对齐：
 *   启动 → 有界等待（thresholdMs）→ 超时则注册 job 并返回 backgrounded，任务不中止。
 * 差别只在"转不了后台"时的处置：shell 会 kill 进程并抛错，这里**退化为继续阻塞**——
 * 传输已经写了一部分（远端半成品 / 本地半文件），中途 kill 只会毁数据。
 *
 * 为什么用 kind=transfer + 内存文本读取：
 * - 传输没有稳定的字节日志，进度是"每次读取重新生成"，正好是 workflow/scheduler 那套语义；
 * - 因此不需要落日志文件，work_read / work_list / work_stop / 完成通知全部免费复用；
 * - getProgress 给前端 1s 快照提供百分比/速率/ETA。
 */

import * as path from "path";
import { Injectable, Logger, Optional } from "@nestjs/common";
import { WorkRegistryService } from "../work/work-registry.service";
import { sliceJobText } from "../work/work-output.util";
import type { WorkAddress, WorkOutcome } from "../work/work.types";
import { createAbortError } from "../llm-core/utils/abort-error.util";
import { RemoteAgentManager } from "./remote-workspace-agent-manager";
import { formatBytes } from "./remote-limits";
import {
  TransferTask,
  formatDuration,
  type TransferAction,
} from "./transfer-progress";

/** 默认前台等待上限：传输普遍偏长，5 分钟后再交回控制权（与 run_command 的 60s 不同） */
export const DEFAULT_TRANSFER_BACKGROUND_THRESHOLD_MS = 5 * 60 * 1000;

/** 环境变量覆盖（秒）：REMOTE_TRANSFER_BACKGROUND_SEC，0 表示不自动转后台 */
export function getTransferBackgroundThresholdMs(): number {
  const raw = process.env.REMOTE_TRANSFER_BACKGROUND_SEC;
  if (raw !== undefined && raw.trim() !== "") {
    const sec = Number(raw);
    if (Number.isFinite(sec) && sec >= 0) return Math.floor(sec) * 1000;
  }
  return DEFAULT_TRANSFER_BACKGROUND_THRESHOLD_MS;
}

export interface RemoteTransferInput {
  action: TransferAction;
  connection: string;
  localPath: string;
  remotePath: string;
  sessionId: string;
  /** 会话设置里的附件（用于校验连接绑定，与 file/shell 工具同一真相） */
  attachments: Record<string, any>;
  /** 工具调用的中止信号（用户 stop / 断线）。回合正常结束不会 abort。 */
  signal?: AbortSignal;
  /** 显式后台：跳过等待立刻返回（等价 run_command 的 background=true） */
  background?: boolean;
  /** 前台等待上限；缺省取 getTransferBackgroundThresholdMs() */
  thresholdMs?: number;
}

/**
 * 结算结果。用可选字段而不是判别式联合：本仓库 tsconfig 是 strictNullChecks:false，
 * 布尔字面量判别（ok: true | false）在关掉 strictNullChecks 时不参与收窄。
 */
interface TransferSettlement {
  ok: boolean;
  text?: string;
  error?: unknown;
}

@Injectable()
export class RemoteTransferService {
  private readonly logger = new Logger(RemoteTransferService.name);
  /** jobId → 任务，onDisposed 时清理（记录被 TTL 移除后不再持有任务对象） */
  private readonly active = new Map<WorkAddress, TransferTask>();

  constructor(
    private readonly manager: RemoteAgentManager,
    @Optional() private readonly workRegistry?: WorkRegistryService,
  ) {}

  /**
   * 执行一次传输，返回给模型的文本。
   * 完成 → 原样返回 "Uploaded/Downloaded: ..."（与改造前完全一致）；
   * 超过阈值 → 返回带 job id 的 backgrounded 文案，传输在后台继续。
   */
  async run(input: RemoteTransferInput): Promise<string> {
    // 连接解析/部署仍在等待窗口内（失败立刻抛，行为不变）
    const agent = await this.manager.getAgent(
      input.connection,
      input.sessionId,
      input.attachments,
    );

    const task = new TransferTask({
      action: input.action,
      connection: input.connection,
      from: input.action === "upload" ? input.localPath : input.remotePath,
      to: input.action === "upload" ? input.remotePath : input.localPath,
    });

    // 内部控制器：外部 abort（工具信号）与 job cancel 都汇到这一条，分块 RPC 只认它
    const controller = new AbortController();
    const forwardAbort = () => controller.abort();
    if (input.signal) {
      if (input.signal.aborted) controller.abort();
      else input.signal.addEventListener("abort", forwardAbort, { once: true });
    }

    let outcome: WorkOutcome | undefined;
    let resolveDone!: (outcome: WorkOutcome) => void;
    const done = new Promise<WorkOutcome>((resolve) => {
      resolveDone = resolve;
    });
    const settle = (next: WorkOutcome): void => {
      if (outcome !== undefined) return; // 只结算一次（Abort 与成功可能同拍到达）
      outcome = next;
      resolveDone(next);
    };

    // settled 永不 reject：转后台后没人 await，reject 会变成 unhandledRejection
    const settled: Promise<TransferSettlement> = (async (): Promise<TransferSettlement> => {
      try {
        const text =
          input.action === "upload"
            ? await agent.upload(
                input.localPath,
                input.remotePath,
                controller.signal,
                (transferred, total) => task.update(transferred, total),
              )
            : await agent.download(
                input.remotePath,
                input.localPath,
                controller.signal,
                (transferred, total) => task.update(transferred, total),
              );
        task.complete(text);
        settle({ status: "completed", output: text, exitCode: 0 });
        return { ok: true, text };
      } catch (error: any) {
        const aborted = controller.signal.aborted || error?.name === "AbortError";
        if (aborted) task.cancel();
        else task.fail(error);
        const detail = error?.message || String(error);
        settle(
          aborted
            ? { status: "killed", detail: `transfer aborted: ${detail}` }
            : { status: "failed", detail },
        );
        return { ok: false, error };
      }
    })();

    try {
      // 显式后台：跳过等待，直接注册
      if (input.background) {
        const jobId = this.promote(input, task, controller, done);
        if (jobId) return this.describeBackground(jobId, task, "moved to background");
        // 没有 job 体系：退化为阻塞（宁可不返回，也不能把任务丢在空中）。
        // 必须 await：否则 finally 会先移除 abort 转发，传输仍在跑却再也收不到取消。
        return await this.awaitForeground(settled);
      }

      const thresholdMs = input.thresholdMs ?? getTransferBackgroundThresholdMs();
      // 同上：await 才能保证 abort 转发存活到传输真正结束
      if (thresholdMs <= 0) return await this.awaitForeground(settled);

      let timer: NodeJS.Timeout | undefined;
      let timedOut = false;
      const timeout$ = new Promise<TransferSettlement>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve({ ok: false });
        }, thresholdMs);
        // 不因这个计时器拖住进程退出（后台任务本是长生命周期，但别让它成为唯一理由）
        timer.unref?.();
      });

      const raced = await Promise.race([settled, timeout$]);
      if (timer) clearTimeout(timer);

      if (!timedOut) {
        if (raced.ok) return raced.text as string;
        throw raced.error;
      }

      // 竞态兜底：超时同拍内已经传完 → 直接回前台结果，不建一条立刻结算的 job
      if (outcome !== undefined) {
        if (outcome.status === "completed" && outcome.output) return outcome.output;
        const late = await settled;
        if (late.ok) return late.text;
        throw late.error;
      }

      const jobId = this.promote(input, task, controller, done);
      if (jobId) {
        return this.describeBackground(
          jobId,
          task,
          `exceeded ${formatDuration(thresholdMs)}, switched to background`,
        );
      }

      // 注册失败（无 registry / 并发配额满）：退化为继续阻塞，不毁掉传输
      this.logger.warn(
        `remote_transfer ${input.action} could not be backgrounded; continuing in foreground`,
      );
      // 同上：前台继续阻塞期间，用户取消必须仍能转发到内部 controller
      return await this.awaitForeground(settled);
    } finally {
      input.signal?.removeEventListener("abort", forwardAbort);
    }
  }

  private async awaitForeground(settled: Promise<TransferSettlement>): Promise<string> {
    const result = await settled;
    if (result.ok) return result.text;
    throw result.error;
  }

  /** 注册 transfer job；失败返回 undefined（调用方退化处理） */
  private promote(
    input: RemoteTransferInput,
    task: TransferTask,
    controller: AbortController,
    done: Promise<WorkOutcome>,
  ): WorkAddress | undefined {
    const registry = this.workRegistry;
    if (!registry) return undefined;

    const name =
      input.action === "upload"
        ? path.basename(input.localPath)
        : path.posix.basename(input.remotePath);

    try {
      let address = "";
      const snapshot = registry.start({
        source: "transfer",
        label: `remote_transfer ${input.action} ${name} → ${input.connection}`,
        ownerSessionId: input.sessionId,
        handle: input.connection,
        notify: true,
        read: async (opts) => {
          if (opts.signal?.aborted) {
            throw createAbortError("work read aborted");
          }
          return sliceJobText(task.render(), opts);
        },
        cancel: () => {
          task.cancel();
          controller.abort();
        },
        getProgress: () => task.snapshot(),
        onDisposed: () => {
          if (address) this.active.delete(address);
        },
        done,
      });
      address = snapshot.address;
      this.active.set(address, task);
      return address;
    } catch (error: any) {
      this.logger.warn(
        `remote_transfer job registration failed (${input.sessionId}): ${error?.message ?? error}`,
      );
      return undefined;
    }
  }

  private describeBackground(
    jobId: WorkAddress,
    task: TransferTask,
    reason: string,
  ): string {
    const total = task.getTotal();
    const transferred = task.getTransferred();
    const percent =
      total && total > 0 ? ` (${((transferred / total) * 100).toFixed(0)}%)` : "";
    const progress = `Progress: ${formatBytes(transferred)}${total ? ` / ${formatBytes(total)}` : ""}${percent}.`;
    return (
      `[Transfer ${reason}. Work address: ${jobId}, uptime: ${formatDuration(task.getElapsedMs())}. ` +
      `${progress} Use work_read ("${jobId}") for live percent/speed/ETA, or work_stop to abort. ` +
      `The transfer keeps running after this turn ends; do not re-run it.]`
    );
  }
}
