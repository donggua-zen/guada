/**
 * useBackgroundJobs 测试（输入区运行时胶囊的「后台任务」段数据）
 *
 * 覆盖：work REST 基线、会话切换、迟到响应不污染新会话、
 * work_snapshot 快照应用、uiGroup 分类过滤、kill 成功/失败、时长格式化。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { effectScope, ref } from "vue";
import { setActivePinia, createPinia } from "pinia";

const apiMocks = vi.hoisted(() => ({
  getSessionWork: vi.fn(),
  killSessionWork: vi.fn(),
  onSessionEvent: vi.fn(),
  onConnected: vi.fn(),
  capturedSnapshot: null as null | ((event: any) => void),
  capturedConnected: null as null | (() => void),
  unsubscribe: vi.fn(),
}));
vi.mock("@/services/ApiService", () => ({ apiService: apiMocks }));

const messageMocks = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("@/components/ui/toastService", () => ({ toast: messageMocks }));

const layoutMocks = vi.hoisted(() => ({ setWorkspaceVisible: vi.fn() }));
vi.mock("@/stores/layout", () => ({ useLayoutStore: () => layoutMocks }));
const tabMocks = vi.hoisted(() => ({ openProcessLogTab: vi.fn() }));
vi.mock("@/stores/tab", () => ({ useTabStore: () => tabMocks }));

import { useBackgroundJobs } from "./useBackgroundJobs";
import type { UiWorkInfo } from "@/services/ApiService";

const work = (
  address: string,
  label: string,
  startedAt = Date.now(),
  overrides: Partial<UiWorkInfo> = {},
): UiWorkInfo => ({
  address,
  addressKind: overrides.addressKind ?? "job",
  runId: `run-${address}`,
  source: overrides.source ?? "shell",
  sourceLabel: overrides.sourceLabel ?? "Shell",
  uiGroup: overrides.uiGroup ?? "process",
  readModel: overrides.readModel ?? "byte-log",
  ownerSessionId: "s",
  label,
  status: "running",
  startedAt,
  observed: false,
  noticeStatus: "none",
  reported: false,
  recovered: false,
  ...overrides,
});

const snapshot = (sessionId: string, revision: number, works: UiWorkInfo[]) => ({
  sessionId,
  payload: { revision, works },
});

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("useBackgroundJobs", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    apiMocks.getSessionWork.mockReset();
    apiMocks.killSessionWork.mockReset();
    apiMocks.onSessionEvent.mockReset();
    apiMocks.onConnected.mockReset();
    apiMocks.unsubscribe.mockReset();
    messageMocks.success.mockReset();
    messageMocks.error.mockReset();
    apiMocks.capturedSnapshot = null;
    apiMocks.capturedConnected = null;
    apiMocks.onSessionEvent.mockImplementation(
      (_type: string, cb: (e: any) => void) => {
        apiMocks.capturedSnapshot = cb;
        return apiMocks.unsubscribe;
      },
    );
    apiMocks.onConnected.mockImplementation((cb: () => void) => {
      apiMocks.capturedConnected = cb;
      return apiMocks.unsubscribe;
    });
  });

  it("初始加载 work 基线；会话切换重新拉取", async () => {
    apiMocks.getSessionWork.mockResolvedValue({
      revision: 1,
      works: [work("job-1", "npm run dev")],
    });
    const sid = ref<string | undefined>("s1");
    const scope = effectScope();
    const api = scope.run(() => useBackgroundJobs(sid))!;
    await flush();

    expect(apiMocks.getSessionWork).toHaveBeenCalledWith("s1");
    expect(api.processJobs.value.map((p) => p.id)).toEqual(["job-1"]);

    apiMocks.getSessionWork.mockResolvedValue({
      revision: 1,
      works: [work("job-2", "vite")],
    });
    sid.value = "s2";
    await flush();
    expect(apiMocks.getSessionWork).toHaveBeenLastCalledWith("s2");
    expect(api.processJobs.value.map((p) => p.id)).toEqual(["job-2"]);

    scope.stop();
    expect(apiMocks.unsubscribe).toHaveBeenCalled();
  });

  it("会话切换时在途的旧响应只写旧会话，不污染新会话", async () => {
    let resolveS1: (v: { revision: number; works: UiWorkInfo[] }) => void = () => {};
    apiMocks.getSessionWork.mockImplementation((s: string) =>
      s === "s1"
        ? new Promise<{ revision: number; works: UiWorkInfo[] }>((r) => {
            resolveS1 = r;
          })
        : Promise.resolve({ revision: 1, works: [work("job-2", "vite")] }),
    );
    const sid = ref<string | undefined>("s1");
    const scope = effectScope();
    const api = scope.run(() => useBackgroundJobs(sid))!;

    sid.value = "s2";
    await flush();
    expect(api.processJobs.value.map((p) => p.id)).toEqual(["job-2"]);

    resolveS1({ revision: 1, works: [work("job-1", "npm run dev")] });
    await flush();
    expect(api.processJobs.value.map((p) => p.id)).toEqual(["job-2"]);

    scope.stop();
  });

  it("会话切回时强制刷新基线（避免幽灵 running 进程）", async () => {
    apiMocks.getSessionWork.mockResolvedValue({
      revision: 5,
      works: [work("job-1", "npm run dev")],
    });
    const sid = ref<string | undefined>("s1");
    const scope = effectScope();
    const api = scope.run(() => useBackgroundJobs(sid))!;
    await flush();
    expect(apiMocks.getSessionWork).toHaveBeenCalledTimes(1);
    expect(api.processJobs.value.map((p) => p.id)).toEqual(["job-1"]);

    apiMocks.getSessionWork.mockResolvedValue({ revision: 9, works: [] });
    sid.value = "s2";
    await flush();
    sid.value = "s1";
    await flush();

    expect(apiMocks.getSessionWork).toHaveBeenCalledTimes(3);
    expect(api.processJobs.value).toEqual([]);

    scope.stop();
  });

  it("work_snapshot 直接应用快照，不再 REST 重拉；revision 旧快照被丢弃", async () => {
    apiMocks.getSessionWork.mockResolvedValue({ revision: 1, works: [] });
    const sid = ref<string | undefined>("s1");
    const scope = effectScope();
    const api = scope.run(() => useBackgroundJobs(sid))!;
    await flush();
    expect(apiMocks.getSessionWork).toHaveBeenCalledTimes(1);

    apiMocks.capturedSnapshot!(snapshot("s1", 2, [work("job-1", "npm run dev")]));
    await flush();
    expect(api.processJobs.value.map((p) => p.id)).toEqual(["job-1"]);

    apiMocks.capturedSnapshot!(snapshot("s1", 1, []));
    await flush();
    expect(api.processJobs.value.map((p) => p.id)).toEqual(["job-1"]);
    expect(apiMocks.getSessionWork).toHaveBeenCalledTimes(1);

    scope.stop();
  });

  it("uiGroup 分类过滤：process/session/plugin 进 processJobs，subagent 进 subagentJobs", async () => {
    apiMocks.getSessionWork.mockResolvedValue({
      revision: 1,
      works: [
        work("job-shell", "npm run dev", Date.now(), { source: "shell", uiGroup: "process" }),
        work("job-remote", "ls -la", Date.now(), {
          source: "remote-shell",
          uiGroup: "process",
        }),
        work("job-transfer", "upload big.iso", Date.now(), {
          source: "transfer",
          uiGroup: "process",
        }),
        work("session-delegated", "delegated task", Date.now(), {
          addressKind: "session",
          source: "session",
          uiGroup: "session",
          readModel: "transcript",
        }),
        work("job-plugin", "plugin task", Date.now(), {
          source: "plugin:acme:installer",
          uiGroup: "plugin",
        }),
        work("session-sub", "researcher", Date.now(), {
          addressKind: "session",
          source: "subagent",
          uiGroup: "subagent",
          readModel: "transcript",
          subjectSessionId: "session-sub",
        }),
      ],
    });
    const sid = ref<string | undefined>("s1");
    const scope = effectScope();
    const api = scope.run(() => useBackgroundJobs(sid))!;
    await flush();

    expect(api.processJobs.value.map((p) => p.id)).toEqual([
      "job-shell",
      "job-remote",
      "job-transfer",
      "session-delegated",
      "job-plugin",
    ]);
    expect(api.subagentJobs.value.map((p) => p.id)).toEqual(["session-sub"]);
    expect(api.subagentJobs.value[0]!.handle).toBe("session-sub");
    scope.stop();
  });

  it("后台子代理 work 同样可 kill（同一 kill 协议）", async () => {
    apiMocks.getSessionWork.mockResolvedValue({
      revision: 1,
      works: [
        work("session-sub", "researcher", Date.now(), {
          addressKind: "session",
          source: "subagent",
          uiGroup: "subagent",
          readModel: "transcript",
          subjectSessionId: "session-sub",
        }),
      ],
    });
    const sid = ref<string | undefined>("s1");
    const scope = effectScope();
    const api = scope.run(() => useBackgroundJobs(sid))!;
    await flush();

    apiMocks.killSessionWork.mockResolvedValue({ success: true, status: "killed" });
    await api.killJob(api.subagentJobs.value[0]!);
    expect(apiMocks.killSessionWork).toHaveBeenCalledWith("s1", "session-sub");
    expect(messageMocks.success).toHaveBeenCalledTimes(1);
    scope.stop();
  });

  it("kill 成功 → toast + 强制基线；抛错也不冒泡", async () => {
    apiMocks.getSessionWork.mockResolvedValue({
      revision: 1,
      works: [work("job-1", "npm run dev")],
    });
    const sid = ref<string | undefined>("s1");
    const scope = effectScope();
    const api = scope.run(() => useBackgroundJobs(sid))!;
    await flush();

    apiMocks.killSessionWork.mockResolvedValue({ success: true, status: "killed" });
    await api.killJob(api.processJobs.value[0]!);
    expect(apiMocks.killSessionWork).toHaveBeenCalledWith("s1", "job-1");
    expect(messageMocks.success).toHaveBeenCalledTimes(1);
    expect(apiMocks.getSessionWork).toHaveBeenCalledTimes(2);

    apiMocks.killSessionWork.mockRejectedValue(new Error("boom"));
    await expect(api.killJob(api.processJobs.value[0]!)).resolves.toBeUndefined();
    expect(messageMocks.error).toHaveBeenCalledTimes(1);

    scope.stop();
  });

  it("onConnected 触发强制基线", async () => {
    apiMocks.getSessionWork.mockResolvedValue({ revision: 1, works: [] });
    const sid = ref<string | undefined>("s1");
    const scope = effectScope();
    scope.run(() => useBackgroundJobs(sid))!;
    await flush();
    expect(apiMocks.getSessionWork).toHaveBeenCalledTimes(1);

    apiMocks.capturedConnected!();
    await flush();
    expect(apiMocks.getSessionWork).toHaveBeenCalledTimes(2);

    scope.stop();
  });

  it("elapsedParts 拆成分档数值（非法时间戳返回 null）", async () => {
    const startedAt = Date.now() - 65_400;
    apiMocks.getSessionWork.mockResolvedValue({
      revision: 1,
      works: [work("job-1", "npm run dev", startedAt)],
    });
    const sid = ref<string | undefined>("s1");
    const scope = effectScope();
    const api = scope.run(() => useBackgroundJobs(sid))!;
    await flush();

    expect(api.elapsedParts(startedAt)).toEqual({ hours: 0, minutes: 1, seconds: 5 });
    expect(api.elapsedParts(Number.NaN)).toBeNull();

    scope.stop();
  });
});
