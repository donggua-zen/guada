import { Injectable, Logger } from "@nestjs/common";
import { createAbortError } from "../llm-core/utils/abort-error.util";
import type {
  WorkOutputRead,
  WorkReadOptions,
  WorkSendResult,
  WorkSnapshot,
  WorkSource,
} from "./work.types";

export interface WorkRecoveryReadResult {
  output: WorkOutputRead;
  work: WorkSnapshot;
}

/**
 * 无状态恢复处理器：work 记录被 TTL/重启清掉后，按地址从持久事实重建读取/续聊。
 *
 * 本期只有 subagent 注册：地址是子会话 id，parentId 已在会话行里；read 必须是无副作用
 * 旁路（不得向 WorkRegistry 合成记录），且必须自行校验父会话归属。
 * 助手委派不注册恢复：重启后由助手重新委派，或按 session 搜索后直接 work_read/work_send。
 */
export interface WorkRecoveryHandler {
  /** 是否能处理该地址（只做形状判断，不查存储） */
  canRecover(address: string): boolean;
  read(
    address: string,
    ownerSessionId: string,
    options: WorkReadOptions,
  ): Promise<WorkRecoveryReadResult>;
  send(
    address: string,
    ownerSessionId: string,
    input: string,
    signal?: AbortSignal,
  ): Promise<WorkSendResult>;
  kill(
    address: string,
    ownerSessionId: string,
    reason?: string,
    signal?: AbortSignal,
  ): Promise<"requested" | "already-finished">;
  /** work_list 时补充"没有 live run 但仍可寻址"的会话 link */
  list?(ownerSessionId: string, signal?: AbortSignal): Promise<WorkSnapshot[]>;
}

/**
 * 恢复处理器注册表（按 source 注册，按地址分派）。
 *
 * 由 WorkModule 提供、WorkPlugin 消费；SubAgentManager 在 onModuleInit 注册自己的
 * handler。这样 Work 模块不反向依赖 SubAgent 模块，避免循环依赖。
 */
@Injectable()
export class WorkRecoveryService {
  private readonly logger = new Logger(WorkRecoveryService.name);
  private readonly handlers = new Map<WorkSource, WorkRecoveryHandler>();

  register(source: WorkSource, handler: WorkRecoveryHandler): void {
    this.handlers.set(source, handler);
    this.logger.log(`work 恢复处理器已注册: source=${source}`);
  }

  /** 按地址找一个能处理的 handler（形状匹配，无副作用） */
  resolve(address: string): WorkRecoveryHandler | undefined {
    for (const handler of this.handlers.values()) {
      if (handler.canRecover(address)) return handler;
    }
    return undefined;
  }

  /** 合并各 handler 的可寻址 link；用于 work_list 在重启后补回会话 link。 */
  async list(
    ownerSessionId: string,
    signal?: AbortSignal,
  ): Promise<WorkSnapshot[]> {
    const out: WorkSnapshot[] = [];
    for (const handler of this.handlers.values()) {
      if (!handler.list) continue;
      if (signal?.aborted) {
        throw createAbortError("work list aborted");
      }
      try {
        out.push(...(await handler.list(ownerSessionId, signal)));
      } catch (error: unknown) {
        if ((error as { name?: string })?.name === "AbortError") throw error;
        this.logger.warn(
          `work 恢复列表失败: ${String(error)}`,
        );
      }
    }
    return out;
  }

  hasAny(): boolean {
    return this.handlers.size > 0;
  }
}
