import { Injectable, Logger } from "@nestjs/common";
import type {
  JobId,
  JobKind,
  JobOutputRead,
  JobReadOptions,
  JobSendResult,
  JobSnapshot,
} from "./job.types";

export interface JobRecoveryReadResult {
  output: JobOutputRead;
  job: JobSnapshot;
}

/**
 * 无状态恢复处理器：job 记录已被 TTL/进程重启清掉后，按 id 从持久事实重建读取/续聊。
 *
 * 只 subagent 有实现：id 是 `job-<subSessionId>`，子会话 JSONL/DB 行永久保留，
 * 因此“记录没了”不等于“结果没了”。其他 kind（shell/remote/workflow/scheduler）
 * 的过期结果要么进程已死、要么快照只在内存，恢复没有意义。
 *
 * 约束：
 * - 必须自行校验归属（subSession.parentId === 调用方 sessionId），否则就是跨会话
 *   读取/注入通道；
 * - read 必须是**无副作用旁路**：不得向 JobRegistry 合成记录（会占并发配额、
 *   触发快照 ticker、干扰通知去重）。
 */
export interface JobRecoveryHandler {
  /** 是否能处理该 id（只做形状判断，不查存储） */
  canRecover(id: JobId): boolean;
  read(
    id: JobId,
    sessionId: string,
    options: JobReadOptions,
  ): Promise<JobRecoveryReadResult>;
  send(id: JobId, sessionId: string, input: string): Promise<JobSendResult>;
  kill(id: JobId, sessionId: string): Promise<"requested" | "already-finished">;
  wait?(
    id: JobId,
    sessionId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<JobSnapshot>;
}

/**
 * 恢复处理器注册表（按 kind 注册，按 id 分派）。
 *
 * 由 JobsModule 提供、JobsPlugin 消费；SubAgentManager 在 onModuleInit 注册自己的
 * handler。这样 Jobs 模块不反向依赖 Chat/SubAgent 模块，避免循环依赖。
 */
@Injectable()
export class JobRecoveryService {
  private readonly logger = new Logger(JobRecoveryService.name);
  private readonly handlers = new Map<JobKind, JobRecoveryHandler>();

  register(kind: JobKind, handler: JobRecoveryHandler): void {
    this.handlers.set(kind, handler);
    this.logger.log(`作业恢复处理器已注册: kind=${kind}`);
  }

  /** 按 id 找一个能处理的 handler（形状匹配，无副作用） */
  resolve(id: JobId): JobRecoveryHandler | undefined {
    for (const handler of this.handlers.values()) {
      if (handler.canRecover(id)) return handler;
    }
    return undefined;
  }

  hasAny(): boolean {
    return this.handlers.size > 0;
  }
}
