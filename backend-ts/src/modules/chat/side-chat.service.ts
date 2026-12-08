import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { SESSION_STORE_TOKEN } from "./session-store.facade";
import type { SessionStoreFacade } from "./session-store.facade";
import { SessionService } from "./session.service";
import { SessionStreamManager } from "./session-stream.manager";
import { ChatRunnerService } from "./chat-runner.service";
import { UserInputQueueService } from "./user-input-queue.service";
import { WorkRegistryService } from "../work/work-registry.service";

/**
 * 辅助对话生命周期。
 *
 * 产品定位是"即用即弃的工作面"：关闭 tab 必须终止这次运行，而不是留一个
 * 隐藏会话在后台继续跑工具/子代理。会话历史保留（不删除行），因此这里只做
 * 「停止工作 + 清队列 + 释放后台作业」，不做 JSONL/DELETE。
 */
@Injectable()
export class SideChatService {
  private readonly logger = new Logger(SideChatService.name);

  constructor(
    private readonly sessionService: SessionService,
    private readonly streamManager: SessionStreamManager,
    private readonly chatRunner: ChatRunnerService,
    private readonly userInputQueue: UserInputQueueService,
    private readonly workRegistry: WorkRegistryService,
    @Inject(SESSION_STORE_TOKEN) private readonly sessionStore: SessionStoreFacade,
  ) {}

  /**
   * 关闭辅助对话：
   * - 终止当前回合（abort，不用 stopStream：避免 isRunning 提前置 false 后
   *   允许并发新回合写同一会话；abort 让引擎自然收尾、turn/finish 正常落盘）
   * - 清空用户队列与 ChatRunner 内部队列（定时/子代理/工作流的待投递消息）
   * - 释放挂在该会话下的后台作业/后台子代理
   * - 标记 closedAt/closeReason，供未来回收；会话行与会话历史保留
   *
   * 幂等：无活跃流时仍然清理队列/作业并标记关闭。
   */
  async close(
    sessionId: string,
  ): Promise<{ success: true; stopped: boolean }> {
    const session = await this.sessionService.getSessionById(sessionId);
    if (!session) {
      throw new NotFoundException("会话不存在");
    }
    if (session.sessionType !== "side_chat") {
      throw new BadRequestException("仅辅助对话支持此关闭操作");
    }

    const stopped = this.streamManager.hasActiveStream(sessionId);

    // 先清队列再 abort：引擎收尾时 processQueue 看到空队列，不会顺手启动下一轮。
    this.chatRunner.clearSessionQueue(sessionId);
    this.userInputQueue.clearSession(sessionId);
    if (stopped) {
      this.streamManager.abortStream(sessionId);
    }

    try {
      // 后台作业按 sessionId 归属（子代理/工作流/调度器运行等）；dispose 有 2s 上限
      await this.workRegistry.disposeSession(sessionId);
    } catch (err: any) {
      this.logger.warn(
        `[side-chat] dispose jobs failed for ${sessionId}: ${err?.message ?? err}`,
      );
    }

    try {
      await this.sessionStore.update(sessionId, {
        closedAt: new Date().toISOString(),
        closeReason: "side_chat_closed",
      });
    } catch (err: any) {
      this.logger.warn(
        `[side-chat] mark closed failed for ${sessionId}: ${err?.message ?? err}`,
      );
    }

    this.logger.log(
      `Side chat closed: ${sessionId} (stopped=${stopped})`,
    );
    return { success: true, stopped };
  }
}
