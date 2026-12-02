/// <reference types="jest" />

import type { JobSnapshot } from "./job.types";
import { mergeJobSources, orderJobsForNotice, isProcessJobKind } from "./job-notice-batch";

/** 造一个最小可用的 JobSnapshot（只填合并逻辑关心的字段） */
function job(partial: Partial<JobSnapshot> & { id: string; kind: JobSnapshot["kind"] }): JobSnapshot {
  return {
    label: partial.id,
    status: "completed",
    ...partial,
  } as JobSnapshot;
}

/**
 * 合并通知的来源标记。
 *
 * 前端只有两个 job-notice 分支（sub_agent / process_monitor），合并后仍必须落进其中之一，
 * 否则卡片渲染会退化。规则见 job-notice-batch.mergeJobSources。
 */
describe("mergeJobSources", () => {
  it("单个子代理：保留 subSessionId 与 agentName（前端可跳转）", () => {
    const merged = mergeJobSources([
      job({ id: "job-1", kind: "subagent", handle: "sess-1", label: "researcher" }),
    ]);

    expect(merged).toEqual({
      kind: "sub_agent",
      jobId: "job-1",
      subSessionId: "sess-1",
      agentName: "researcher",
    });
  });

  it("单个 shell：走 process_monitor 并保留进程 handle", () => {
    const merged = mergeJobSources([job({ id: "job-2", kind: "shell", handle: "proc-9" })]);

    expect(merged).toEqual({ kind: "process_monitor", jobId: "job-2", processId: "proc-9" });
  });

  it("多个子代理：仍是 sub_agent，但不再给单一 subSessionId（跳转有歧义）", () => {
    const merged = mergeJobSources([
      job({ id: "job-1", kind: "subagent", handle: "sess-1" }),
      job({ id: "job-2", kind: "subagent", handle: "sess-2" }),
    ]);

    expect(merged.kind).toBe("sub_agent");
    expect(merged.jobId).toBe("job-1,job-2");
    expect(merged.count).toBe(2);
    expect(merged.subSessionId).toBeUndefined();
  });

  it("混合 kind：降级为 process_monitor（通用卡能容纳任意作业）", () => {
    const merged = mergeJobSources([
      job({ id: "job-1", kind: "subagent", handle: "sess-1" }),
      job({ id: "job-2", kind: "shell", handle: "proc-9" }),
    ]);

    expect(merged.kind).toBe("process_monitor");
    expect(merged.jobId).toBe("job-1,job-2");
    expect(merged.count).toBe(2);
  });

  it("多个 shell：process_monitor + count，不带单一 processId", () => {
    const merged = mergeJobSources([
      job({ id: "job-1", kind: "shell", handle: "p1" }),
      job({ id: "job-2", kind: "shell", handle: "p2" }),
    ]);

    expect(merged.kind).toBe("process_monitor");
    expect(merged.count).toBe(2);
    expect(merged.processId).toBeUndefined();
  });

  it("空数组不抛错（防御：调用方应先判空）", () => {
    expect(() => mergeJobSources([])).not.toThrow();
    expect(mergeJobSources([]).kind).toBe("process_monitor");
  });
});

describe("orderJobsForNotice", () => {
  it("保持到达顺序，不按 kind 重排", () => {
    const jobs = [
      job({ id: "job-1", kind: "shell" }),
      job({ id: "job-2", kind: "subagent" }),
      job({ id: "job-3", kind: "workflow" }),
    ];

    expect(orderJobsForNotice(jobs).map((j) => j.id)).toEqual(["job-1", "job-2", "job-3"]);
  });

  it("返回新数组，不改动入参", () => {
    const jobs = [job({ id: "job-1", kind: "shell" })];
    const ordered = orderJobsForNotice(jobs);

    expect(ordered).not.toBe(jobs);
    expect(ordered[0]).toBe(jobs[0]);
  });
});

describe("isProcessJobKind", () => {
  it("shell / remote-shell / pty 是进程类", () => {
    expect(isProcessJobKind("shell")).toBe(true);
    expect(isProcessJobKind("remote-shell")).toBe(true);
    expect(isProcessJobKind("pty")).toBe(true);
  });

  it("subagent / workflow / scheduler 不是进程类", () => {
    expect(isProcessJobKind("subagent")).toBe(false);
    expect(isProcessJobKind("workflow")).toBe(false);
    expect(isProcessJobKind("scheduler")).toBe(false);
  });
});
