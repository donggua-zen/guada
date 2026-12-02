/**
 * job 完成通知的批量合并。
 *
 * 为什么合并：一次工具边界可能同时有多个后台作业完成（并发跑的几条命令、几个子代理）。
 * 逐条注入会让模型在一条消息里处理 N 个独立请求，既拖慢回合、又让"处理完一个再处理下一个"
 * 的逻辑失效。这里把它们合成**一条消息、多个 text block**，模型一次看到全部。
 *
 * 纯函数、不依赖 registry/事件总线，方便单测。
 */
import type { JobKind, JobSnapshot } from "./job.types";

/** 合并后的消息来源：前端据此决定渲染成哪类卡片 */
export interface MergedJobSource {
  kind: "process_monitor" | "sub_agent";
  /** 代表作业 id（多作业时为按逗号连接的 id 串） */
  jobId: string;
  /** 子代理会话 id（仅全为 subagent 时存在，且只有一个） */
  subSessionId?: string;
  /** 子代理名称（同上） */
  agentName?: string;
  /** 远程进程 id（仅全为同一进程类别时存在） */
  processId?: string;
  /** 任务总数：>1 表示这是合并通知 */
  count?: number;
}

/**
 * 合并多个作业的来源标记。
 *
 * 规则：
 * - 全部是 subagent → `sub_agent`（前端渲染子代理卡 + 可跳转会话）；
 * - 其余（含混合）→ `process_monitor`（通用进程卡）。
 *
 * 为什么不保留每条的 subSessionId：合并消息只有一个 source 字段，多子代理时无法表达
 * "这一段的来源"。正文里每条通知自带 job id / 名称，足以定位；卡片分流只需知道
 * "这批里有没有子代理结果"的粗粒度信号。
 *
 * 注意 `count` 只用于**队列来源**（QueueSource 允许额外字段）；落库用的 MessageSource
 * 是闭集，多作业时只能取代表 id，因此这里同时给出 `representativeJobId`。
 */
export function mergeJobSources(jobs: readonly JobSnapshot[]): MergedJobSource {
  const allSubagent = jobs.length > 0 && jobs.every((job) => job.kind === "subagent");
  const jobId = jobs.map((job) => job.id).join(",");

  if (allSubagent && jobs.length === 1) {
    const job = jobs[0]!;
    return {
      kind: "sub_agent",
      jobId: job.id,
      ...(job.handle ? { subSessionId: job.handle, agentName: job.label } : {}),
    };
  }

  if (allSubagent) {
    // 多个子代理：保留 sub_agent 以走子代理卡，但不给单一 subSessionId（跳转有歧义）
    return { kind: "sub_agent", jobId, count: jobs.length };
  }

  const single = jobs.length === 1 ? jobs[0]! : undefined;
  return {
    kind: "process_monitor",
    jobId,
    ...(single?.handle ? { processId: single.handle } : {}),
    ...(jobs.length > 1 ? { count: jobs.length } : {}),
  };
}

/**
 * 合并顺序：保持**到达顺序**（registry 的 pending 快照顺序）。
 *
 * 不按 kind 分组：通知正文本身已经写明 "Background job X (kind: label) finished"，
 * 模型能直接看出类型；重排反而让"谁先完成"这个有用信息丢失。
 */
export function orderJobsForNotice(jobs: readonly JobSnapshot[]): JobSnapshot[] {
  return [...jobs];
}

/** 判断某个 kind 是否走字节日志（shell 系进程）——通知正文里用于措辞微调 */
export function isProcessJobKind(kind: JobKind): boolean {
  return kind === "shell" || kind === "remote-shell" || kind === "pty";
}
