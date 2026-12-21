import { Injectable, Logger, NotFoundException, BadRequestException } from "@nestjs/common";
import { ID_PREFIXES, mintId } from "../../common/utils/id.util";
import { TaskStorageService } from "./task-storage.service";
import { TaskSchedulerService } from "./task-scheduler.service";
import { TaskExecutorService } from "./task-executor.service";
import { ScheduledTask } from "./types/scheduler.types";
import { CreateTaskDto } from "./dto/create-task.dto";
import { UpdateTaskDto } from "./dto/update-task.dto";

/**
 * 定时任务业务服务
 *
 * 提供任务 CRUD 和手动触发执行等高层业务操作
 */
@Injectable()
export class SchedulerService {
  private readonly logger = new Logger(SchedulerService.name);

  constructor(
    private storage: TaskStorageService,
    private taskScheduler: TaskSchedulerService,
    private executor: TaskExecutorService,
  ) {}

  /** 获取所有任务 */
  async getTasks(): Promise<ScheduledTask[]> {
    return this.storage.getAllTasks();
  }

  /** 获取单个任务详情 */
  async getTask(id: string): Promise<ScheduledTask> {
    const task = await this.storage.getTaskById(id);
    if (!task) {
      throw new NotFoundException("Task not found");
    }
    return task;
  }

  /**
   * 创建任务
   */
  async createTask(dto: CreateTaskDto): Promise<ScheduledTask> {
    // 根据调度类型验证参数
    if (dto.scheduleType === "cron") {
      if (!dto.cronExpression || !this.taskScheduler.validateCron(dto.cronExpression)) {
        throw new BadRequestException("Invalid cron expression");
      }
    } else if (dto.scheduleType === "once") {
      if (!dto.executeAt) {
        throw new BadRequestException("One-shot tasks require executeAt");
      }
      const executeTime = new Date(dto.executeAt);
      if (isNaN(executeTime.getTime()) || executeTime <= new Date()) {
        throw new BadRequestException("executeAt must be a valid future time");
      }
    } else {
      throw new BadRequestException("scheduleType must be cron or once");
    }

    const now = new Date().toISOString();
    const task: ScheduledTask = {
      id: mintId(ID_PREFIXES.task),
      name: dto.name,
      prompt: dto.prompt,
      scheduleType: dto.scheduleType,
      cronExpression: dto.cronExpression || "",
      executeAt: dto.executeAt || null,
      targetMode: dto.targetMode,
      targetSessionId: dto.targetSessionId || null,
      outputMode: dto.targetMode === "new_session" ? dto.outputMode || "independent" : undefined,
      mergedSessionId: null,
      agentId: dto.agentId || null,
      modelId: dto.modelId || null,
      settings: dto.settings || null,
      workspacePath: dto.workspacePath || null,
      attachments: dto.attachments || null,
      enabled: dto.enabled !== false,
      expiresAt: dto.expiresAt || null,
      unattended: dto.unattended ?? false,
      proactive: dto.proactive ?? false,
      executionCount: 0,
      maxRetries: dto.maxRetries ?? 0,
      retryInterval: dto.retryInterval ?? 60,
      lastRunAt: null,
      nextRunAt: null,
      createdAt: now,
      updatedAt: now,
    };

    await this.storage.createTask(task);

    // 如果启用，立即调度
    if (task.enabled) {
      this.taskScheduler.scheduleTask(task);
    }

    this.logger.log(`创建定时任务: ${task.name} (${task.scheduleType})`);
    return task;
  }

  /**
   * 更新任务
   */
  async updateTask(id: string, dto: UpdateTaskDto): Promise<ScheduledTask> {
    const task = await this.getTask(id);

    // 如果更新了调度类型或相关参数，验证有效性
    if (dto.scheduleType !== undefined || dto.cronExpression !== undefined || dto.executeAt !== undefined) {
      const newScheduleType = dto.scheduleType || task.scheduleType;
      if (newScheduleType === "cron") {
        const newCron = dto.cronExpression || task.cronExpression;
        if (!newCron || !this.taskScheduler.validateCron(newCron)) {
          throw new BadRequestException("Invalid cron expression");
        }
      } else if (newScheduleType === "once") {
        const newExecuteAt = dto.executeAt !== undefined ? dto.executeAt : task.executeAt;
        if (!newExecuteAt) {
          throw new BadRequestException("One-shot tasks require executeAt");
        }
        const executeTime = new Date(newExecuteAt);
        if (isNaN(executeTime.getTime()) || executeTime <= new Date()) {
          throw new BadRequestException("executeAt must be a valid future time");
        }
      }
    }

    const updates: Partial<ScheduledTask> = {};
    if (dto.name !== undefined) updates.name = dto.name;
    if (dto.prompt !== undefined) updates.prompt = dto.prompt;
    if (dto.scheduleType !== undefined) updates.scheduleType = dto.scheduleType;
    if (dto.cronExpression !== undefined) updates.cronExpression = dto.cronExpression;
    if (dto.executeAt !== undefined) updates.executeAt = dto.executeAt;
    if (dto.targetMode !== undefined) updates.targetMode = dto.targetMode;
    if (dto.outputMode !== undefined) updates.outputMode = dto.outputMode;
    if (dto.targetSessionId !== undefined) updates.targetSessionId = dto.targetSessionId;
    if (dto.agentId !== undefined) updates.agentId = dto.agentId;
    if (dto.modelId !== undefined) updates.modelId = dto.modelId;
    if (dto.settings !== undefined) updates.settings = dto.settings;
    if (dto.workspacePath !== undefined) updates.workspacePath = dto.workspacePath;
    if (dto.attachments !== undefined) updates.attachments = dto.attachments;
    if (dto.enabled !== undefined) updates.enabled = dto.enabled;
    if (dto.expiresAt !== undefined) updates.expiresAt = dto.expiresAt;
    if (dto.unattended !== undefined) updates.unattended = dto.unattended;
    if (dto.proactive !== undefined) updates.proactive = dto.proactive;
    if (dto.maxRetries !== undefined) updates.maxRetries = dto.maxRetries;
    if (dto.retryInterval !== undefined) updates.retryInterval = dto.retryInterval;

    const updated = await this.storage.updateTask(id, updates);
    if (!updated) {
      throw new NotFoundException("Failed to update task");
    }

    // 重新调度任务
    this.taskScheduler.rescheduleTask(updated);

    this.logger.log(`更新定时任务: ${updated.name}`);
    return updated;
  }

  /**
   * 删除任务
   */
  async deleteTask(id: string): Promise<void> {
    const task = await this.getTask(id);

    // 先取消调度
    this.taskScheduler.unscheduleTask(id);

    // 再删除数据
    await this.storage.deleteTask(id);

    this.logger.log(`删除定时任务: ${task.name}`);
  }

  /**
   * 切换任务启用状态
   */
  async toggleTask(id: string): Promise<ScheduledTask> {
    const task = await this.getTask(id);
    const updated = await this.storage.updateTask(id, {
      enabled: !task.enabled,
    });
    if (!updated) {
      throw new NotFoundException("Failed to update task");
    }

    // 重新调度
    this.taskScheduler.rescheduleTask(updated);

    this.logger.log(`${updated.enabled ? "启用" : "禁用"}定时任务: ${updated.name}`);
    return updated;
  }

  /**
   * 立即执行任务（手动触发，带日志与计数副作用）
   */
  async runTask(id: string): Promise<{ success: boolean; message: string }> {
    const task = await this.getTask(id);
    this.logger.log(`手动触发任务: ${task.name}`);
    await this.executor.execute(task);
    return { success: true, message: "已触发执行" };
  }

  /**
   * 测试触发任务（无任何副作用）
   *
   * 失败不重试、不自动禁用、不记录日志、不更新执行次数
   */
  async testTask(id: string): Promise<void> {
    const task = await this.getTask(id);
    this.logger.log(`测试触发任务: ${task.name}`);
    await this.executor.dryRun(task);
  }

  /**
   * 获取任务执行日志
   */
  async getTaskLogs(taskId: string): Promise<any[]> {
    await this.getTask(taskId);
    return this.storage.getLogsByTaskId(taskId);
  }

  /**
   * 获取所有任务的执行日志（游标分页）
   *
   * 游标格式：base64("startedAt_iso|log_id")，排序 startedAt DESC, id DESC
   */
  async getAllLogs(
    cursor?: string,
    limit: number = 30,
  ): Promise<{ items: any[]; hasMore: boolean; nextCursor: string | null }> {
    const tasks = await this.storage.getAllTasks();
    const taskIds = new Set(tasks.map((t) => t.id));
    let allLogs = (await this.storage.getAllLogs()).filter((l) =>
      taskIds.has(l.taskId),
    );

    // 二级排序：id DESC（getAllLogs 已按 startedAt DESC）
    allLogs.sort((a, b) => {
      const ta = new Date(a.startedAt).getTime();
      const tb = new Date(b.startedAt).getTime();
      if (tb !== ta) return tb - ta;
      return b.id.localeCompare(a.id);
    });

    // 解析游标
    let cursorTime: string | null = null;
    let cursorId: string | null = null;
    if (cursor) {
      const decoded = Buffer.from(cursor, "base64").toString("utf-8");
      const sep = decoded.lastIndexOf("|");
      if (sep > 0) {
        cursorTime = decoded.substring(0, sep);
        cursorId = decoded.substring(sep + 1);
      }
    }

    // 游标过滤
    let filtered = allLogs;
    if (cursorTime && cursorId) {
      filtered = allLogs.filter((l) => {
        if (l.startedAt !== cursorTime)
          return new Date(l.startedAt) < new Date(cursorTime);
        return l.id < cursorId;
      });
    }

    const take = limit + 1;
    const page = filtered.slice(0, take);
    const hasMore = page.length > limit;
    const items = hasMore ? page.slice(0, limit) : page;

    let nextCursor: string | null = null;
    if (hasMore && items.length > 0) {
      const last = items[items.length - 1];
      nextCursor = Buffer.from(
        `${last.startedAt}|${last.id}`,
        "utf-8",
      ).toString("base64");
    }

    return { items, hasMore, nextCursor };
  }

  /**
   * 获取预设 cron 表达式
   */
  getCronPresets() {
    return this.taskScheduler.getPresetCrons();
  }
}
