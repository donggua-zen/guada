/**
 * work store 测试（后台工作状态的唯一真相）
 *
 * 覆盖：畸形快照丢弃、同 bootId 旧 revision 不回退、
 * bootId 变化（后端重启，revision 归零）时接受更低 revision、
 * WorkSnapshot → UiJobInfo 映射、ensureLoaded 的 force / bootId / revision 合并规则。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { setActivePinia, createPinia } from "pinia";

const apiMocks = vi.hoisted(() => ({ getSessionWork: vi.fn() }));
vi.mock("@/services/ApiService", () => ({ apiService: apiMocks }));

import { useJobsStore } from "./jobs";
import type { UiWorkInfo } from "@/services/ApiService";

const work = (
  address: string,
  ownerSessionId = "s1",
  overrides: Partial<UiWorkInfo> = {},
): UiWorkInfo => ({
  address,
  addressKind: "job",
  runId: `run-${address}`,
  source: "shell",
  sourceLabel: "Shell",
  uiGroup: "process",
  readModel: "byte-log",
  ownerSessionId,
  label: address,
  status: "running",
  startedAt: 0,
  observed: false,
  noticeStatus: "none",
  reported: false,
  recovered: false,
  ...overrides,
});

const snapshot = (
  sessionId: string,
  payload: { bootId?: string; revision?: number; works?: UiWorkInfo[] },
) => ({ sessionId, payload }) as any;

describe("useJobsStore", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    apiMocks.getSessionWork.mockReset();
  });

  it("畸形 payload（缺 revision / works 非数组）直接丢弃", () => {
    const store = useJobsStore();
    store.applyWorkSnapshot(snapshot("s1", { works: [] }));
    store.applyWorkSnapshot(snapshot("s1", { revision: 3, works: "nope" as any }));

    expect(store.bySession["s1"]).toBeUndefined();
  });

  it("WorkSnapshot 映射为 UiJobInfo（address/runId/uiGroup/subject handle）", () => {
    const store = useJobsStore();
    store.applyWorkSnapshot(
      snapshot("s1", {
        bootId: "b1",
        revision: 2,
        works: [
          work("session-sub-1", "s1", {
            addressKind: "session",
            source: "subagent",
            sourceLabel: "Subagent",
            uiGroup: "subagent",
            readModel: "transcript",
            subjectSessionId: "session-sub-1",
            label: "researcher",
          }),
        ],
      }),
    );

    expect(store.bySession["s1"].jobs[0]).toMatchObject({
      id: "session-sub-1",
      address: "session-sub-1",
      runId: "run-session-sub-1",
      kind: "subagent",
      handle: "session-sub-1",
      sourceLabel: "Subagent",
      uiGroup: "subagent",
    });
  });

  it("同一 bootId 内旧 revision 不回退列表", () => {
    const store = useJobsStore();
    store.applyWorkSnapshot(
      snapshot("s1", { bootId: "b1", revision: 5, works: [work("job-a")] }),
    );
    store.applyWorkSnapshot(snapshot("s1", { bootId: "b1", revision: 4, works: [] }));

    expect(store.bySession["s1"].revision).toBe(5);
    expect(store.bySession["s1"].jobs.map((j) => j.id)).toEqual(["job-a"]);
  });

  it("bootId 变化时接受更低 revision（后端重启，revision 归零）", () => {
    const store = useJobsStore();
    store.applyWorkSnapshot(
      snapshot("s1", { bootId: "b1", revision: 9, works: [work("job-a")] }),
    );
    store.applyWorkSnapshot(snapshot("s1", { bootId: "b2", revision: 1, works: [] }));

    expect(store.bySession["s1"]).toMatchObject({ bootId: "b2", revision: 1 });
    expect(store.bySession["s1"].jobs).toEqual([]);
  });

  it("ensureLoaded：请求 /work 并映射 works", async () => {
    const store = useJobsStore();
    apiMocks.getSessionWork.mockResolvedValue({
      bootId: "b1",
      revision: 1,
      works: [work("job-a")],
    });

    await store.ensureLoaded("s1");

    expect(apiMocks.getSessionWork).toHaveBeenCalledWith("s1");
    expect(store.bySession["s1"].jobs.map((j) => j.id)).toEqual(["job-a"]);
  });

  it("ensureLoaded：非 force 且已有桶时不再请求", async () => {
    const store = useJobsStore();
    store.applyWorkSnapshot(snapshot("s1", { bootId: "b1", revision: 2, works: [] }));

    await store.ensureLoaded("s1");

    expect(apiMocks.getSessionWork).not.toHaveBeenCalled();
  });

  it("ensureLoaded：同 bootId 的更旧基线不覆盖现有快照", async () => {
    const store = useJobsStore();
    store.applyWorkSnapshot(
      snapshot("s1", { bootId: "b1", revision: 5, works: [work("job-a")] }),
    );
    apiMocks.getSessionWork.mockResolvedValue({
      bootId: "b1",
      revision: 3,
      works: [],
    });

    await store.ensureLoaded("s1", true);

    expect(store.bySession["s1"].revision).toBe(5);
    expect(store.bySession["s1"].jobs.map((j) => j.id)).toEqual(["job-a"]);
  });
});
