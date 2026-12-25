import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { setActivePinia, createPinia } from "pinia";
import { watch, toRaw, isReactive } from "vue";
import { useSessionStore, UNGROUPED_ID } from "./session";
import { resolveProjectBucketId } from "@/utils/projectGroupBucket";
import type { UserQueueSnapshot } from "@/types/session";

/**
 * sessionStore 流状态机测试
 *
 * 覆盖:
 * - 初始 streamStatus = 'idle'
 * - setStreamStatus 各状态迁移(pending/running/completed/error)
 * - 关键设计约束:
 *   ① setStreamStatus 不同步 isStreaming(两套状态各管各的:streamStatus 是会话级
 *      统一流状态,isStreaming 由 useSessionEvents 按 stream_status_changed 实际流状态维护)
 *   ② setStreamStatus 不写侧边栏 working(由 useSessionEvents 显式管理,仅主会话)
 * - getSessionState 对同一会话幂等
 */
describe("sessionStore 流状态机", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("初始 streamStatus 为 idle,isStreaming 为 false", () => {
    const store = useSessionStore();
    const state = store.getSessionState("s1");
    expect(state.streamStatus).toBe("idle");
    expect(state.isStreaming).toBe(false);
  });

  it("getSessionState 对同一会话幂等(返回同一实例)", () => {
    const store = useSessionStore();
    expect(store.getSessionState("s1")).toBe(store.getSessionState("s1"));
  });

  it("setStreamStatus 正确迁移各状态", () => {
    const store = useSessionStore();
    store.setStreamStatus("s1", "pending");
    expect(store.getSessionState("s1").streamStatus).toBe("pending");

    store.setStreamStatus("s1", "running");
    expect(store.getSessionState("s1").streamStatus).toBe("running");

    store.setStreamStatus("s1", "completed");
    expect(store.getSessionState("s1").streamStatus).toBe("completed");

    store.setStreamStatus("s1", "error");
    expect(store.getSessionState("s1").streamStatus).toBe("error");

    // 回到 idle(如 SessionBusy 兜底)
    store.setStreamStatus("s1", "idle");
    expect(store.getSessionState("s1").streamStatus).toBe("idle");
  });

  it("设计约束①:setStreamStatus 不同步 isStreaming(两套状态各管各的)", () => {
    const store = useSessionStore();
    // 预置 isStreaming(running 时由 useSessionEvents 按实际流状态置 true)
    store.setSessionIsStreaming("s1", true);

    // 另一来源写 streamStatus=running
    store.setStreamStatus("s1", "running");
    // isStreaming 不被 setStreamStatus 改动
    expect(store.getSessionState("s1").isStreaming).toBe(true);

    // 反向:仅有 streamStatus=running 时,isStreaming 必须保持 false
    // (isStreaming 只由 setSessionIsStreaming 按后端实际状态维护)
    const store2 = useSessionStore();
    store2.setStreamStatus("s2", "running");
    expect(store2.getSessionState("s2").isStreaming).toBe(false);
  });

  it("设计约束②:setStreamStatus 不写侧边栏 working(由 useSessionEvents 显式管理)", () => {
    const store = useSessionStore();
    store.setStreamStatus("s1", "running");
    // 侧边栏 working 应为 false(未经 setSidebarFlag/syncStreamingState 显式设置)
    expect(store.getSidebarState("s1").working).toBe(false);

    // 显式设置后生效
    store.setSidebarFlag("s1", "working", true);
    expect(store.getSidebarState("s1").working).toBe(true);
  });

  it("setSessionIsStreaming 与 setStreamStatus 互不影响(职责分离)", () => {
    const store = useSessionStore();
    store.setStreamStatus("s1", "running");
    expect(store.getSessionState("s1").isStreaming).toBe(false);

    store.setSessionIsStreaming("s1", true);
    expect(store.getSessionState("s1").isStreaming).toBe(true);
    // streamStatus 保持 running,不被 setSessionIsStreaming 改动
    expect(store.getSessionState("s1").streamStatus).toBe("running");
  });

  it("peekStreamStatus 返回已缓存会话的实时状态,未缓存返回 undefined", () => {
    const store = useSessionStore();
    store.setStreamStatus("s1", "running");
    expect(store.peekStreamStatus("s1")).toBe("running");

    store.setStreamStatus("s1", "completed");
    expect(store.peekStreamStatus("s1")).toBe("completed");

    // 未缓存:undefined(调用方按 idle 处理),绝不静默创建
    expect(store.peekStreamStatus("unknown")).toBeUndefined();
  });

  it("peekStreamStatus 纯读约束:不创建缓存、不触发 LRU 淘汰(递归更新白屏回归)", () => {
    const store = useSessionStore();
    // 预置一批缓存并给探针会话打标
    for (let i = 0; i < 8; i++) {
      store.getSessionState(`fill_${i}`);
    }
    store.setStreamStatus("probe", "running");
    store.getSessionState("probe");

    // 渲染/watcher 路径高频 peek 一个未知会话:若 peek 有副作用(创建+清扫),
    // probe 会被挤出缓存,状态读取退回 idle
    for (let i = 0; i < 50; i++) {
      expect(store.peekStreamStatus(`unknown_${i}`)).toBeUndefined();
    }
    expect(store.getSessionState("probe").streamStatus).toBe("running");
  });

  it("TTL 淘汰:超过 2h 无续期的缓存被清除,running 中的流保留", () => {
    const store = useSessionStore();
    store.getSessionState("stale_1");
    store.setStreamStatus("runner_1", "running");
    store.getSessionState("runner_1");

    // 快进 3 小时清扫:stale 过期;runner 虽同样无续期但受 running 保护
    store.evictSessionStates(undefined, Date.now() + 3 * 60 * 60 * 1000);

    expect(store.peekStreamStatus("stale_1")).toBeUndefined();
    expect(store.peekStreamStatus("runner_1")).toBe("running");
  });

  it("活跃续期:2h 内有访问续期的缓存不被误删", () => {
    vi.useFakeTimers();
    try {
      const store = useSessionStore();
      vi.setSystemTime(0);
      store.getSessionState("s1");
      // 1h 后再次访问续期(模拟事件/读取不断到来)
      vi.setSystemTime(60 * 60 * 1000);
      store.getSessionState("s1");
      // 2h+1min 时清扫:距上次续期仅 1h+1min,不应被删
      vi.setSystemTime(2 * 60 * 60 * 1000 + 60 * 1000);
      store.evictSessionStates();
      expect(store.peekStreamStatus("s1")).toBe("idle");
    } finally {
      vi.useRealTimers();
    }
  });

  it("peekSessionPendingAsk 纯读约束:不创建缓存、不写响应式 Map(渲染递归白屏回归)", () => {
    const store = useSessionStore();
    store.upsertSessionPendingAsk("probe", { requestId: "req1", kind: "approval", questions: [] });

    // 侧边栏渲染路径按会话逐项 peek 未知会话:若 peek 有副作用(创建 + 清扫),
    // 会话数超 32 硬上限时会"建了又被淘汰"→ 渲染期写响应式 Map → Maximum recursive updates
    for (let i = 0; i < 50; i++) {
      expect(store.peekSessionPendingAsk(`unknown_${i}`)).toBeUndefined();
    }

    // 未缓存会话不因 peek 而诞生:缓存一旦创建,streamStatus 至少是 'idle' 而非 undefined
    expect(store.peekStreamStatus("unknown_0")).toBeUndefined();
    // 既有待批状态正常读取
    expect(store.peekSessionPendingAsk("probe")?.requestId).toBe("req1");
    store.removeSessionPendingAsk("probe", "req1");
    expect(store.peekSessionPendingAsk("probe")).toBeUndefined();
  });

  it("待答队列:并发多个 ask 按到达顺序排队,出队只摘对应那一个", () => {
    const store = useSessionStore();
    const mk = (id: string) => ({ requestId: id, kind: "approval" as const, questions: [] });
    store.upsertSessionPendingAsk("q", mk("r1"));
    store.upsertSessionPendingAsk("q", mk("r2"));
    store.upsertSessionPendingAsk("q", mk("r3"));

    // 到达顺序 = 队列顺序；队首 = 最早
    expect(store.sessionPendingAskQueue("q").map((a) => a.requestId)).toEqual(["r1", "r2", "r3"]);
    expect(store.sessionPendingAsk("q")?.requestId).toBe("r1");

    // 同 requestId 重复写入是幂等的（流帧重放/双写）
    store.upsertSessionPendingAsk("q", mk("r2"));
    expect(store.sessionPendingAskQueue("q").map((a) => a.requestId)).toEqual(["r1", "r2", "r3"]);

    // 摘中间那个：其余不受影响，队首不变
    store.removeSessionPendingAsk("q", "r2");
    expect(store.sessionPendingAskQueue("q").map((a) => a.requestId)).toEqual(["r1", "r3"]);

    // 摘队首 → 下一个成为队首
    store.removeSessionPendingAsk("q", "r1");
    expect(store.sessionPendingAsk("q")?.requestId).toBe("r3");

    store.clearSessionPendingAsks("q");
    expect(store.sessionPendingAskQueue("q")).toEqual([]);
    expect(store.peekSessionPendingAskQueue("q")).toEqual([]);
  });

  it("淘汰保护:待批(审批/询问)中的会话不被 TTL 淘汰(卡片状态丢了无法从补发重建)", () => {
    const store = useSessionStore();
    store.getSessionState("ask_1");
    store.upsertSessionPendingAsk("ask_1", { requestId: "req1", kind: "approval", questions: [] });
    store.getSessionState("stale_1");

    // 快进 3 小时清扫:stale 过期;ask_1 无续期但受待批保护
    store.evictSessionStates(undefined, Date.now() + 3 * 60 * 60 * 1000);

    expect(store.peekStreamStatus("stale_1")).toBeUndefined();
    expect(store.peekSessionPendingAsk("ask_1")?.requestId).toBe("req1");
  });

  it("硬上限兜底:灌入超过 32 个会话,running 不被淘汰,最旧非 running 被踢", () => {
    const store = useSessionStore();
    store.setStreamStatus("runner", "running");
    store.getSessionState("runner");
    for (let i = 0; i < 40; i++) {
      store.getSessionState(`flood_${i}`);
    }
    // running 保护:无论灌入多少,运行中的会话不被淘汰
    expect(store.peekStreamStatus("runner")).toBe("running");
    // 最旧的非 running 被踢,最新的保留(尺寸收敛到硬上限)
    expect(store.peekStreamStatus("flood_0")).toBeUndefined();
    expect(store.peekStreamStatus("flood_39")).toBe("idle");
  });
});

/**
 * 置顶（pin）在侧边栏的聚合契约：
 * 「已置顶」分区（getPinnedSessions）与分组区（getSessionsByGroup）互斥，避免同一会话出现两次。
 */
describe("sessionStore 置顶分区聚合", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  /** 造一个最小 Session（仅置顶/分组/排序相关字段） */
  const mkSession = (id: string, over: Record<string, any> = {}) =>
    ({
      id,
      title: id,
      sessionType: "web",
      lastActiveAt: "2026-01-01T00:00:00.000Z",
      ...over,
    }) as any;

  it("置顶会话从所属分组区排除（互斥，不重复展示）", () => {
    const store = useSessionStore();
    store.setSession(mkSession("a", { groupId: "g1", lastActiveAt: "2026-01-03T00:00:00.000Z" }));
    store.setSession(mkSession("b", { groupId: "g1", pinned: true, lastActiveAt: "2026-01-02T00:00:00.000Z" }));

    expect(store.getSessionsByGroup("g1").map((s) => s.id)).toEqual(["a"]);
    expect(store.getPinnedSessions().map((s) => s.id)).toEqual(["b"]);
  });

  it("未分组区同样排除置顶；getGroupTotal 同步排除", () => {
    const store = useSessionStore();
    store.setSession(mkSession("a"));
    store.setSession(mkSession("b", { pinned: true }));

    expect(store.getSessionsByGroup(null).map((s) => s.id)).toEqual(["a"]);
    expect(store.getGroupTotal(null)).toBe(1);
  });

  it("getPinnedSessions：跨分组聚合、按 lastActiveAt 降序、排除归档与子会话", () => {
    const store = useSessionStore();
    store.setSession(mkSession("p-old", { pinned: true, groupId: "g1", lastActiveAt: "2026-01-01T00:00:00.000Z" }));
    store.setSession(mkSession("p-new", { pinned: true, lastActiveAt: "2026-01-05T00:00:00.000Z" }));
    store.setSession(mkSession("p-archived", { pinned: true, archived: true, lastActiveAt: "2026-01-09T00:00:00.000Z" }));
    store.setSession(mkSession("p-sub", { pinned: true, sessionType: "sub_agent", lastActiveAt: "2026-01-09T00:00:00.000Z" }));

    expect(store.getPinnedSessions().map((s) => s.id)).toEqual(["p-new", "p-old"]);
  });

  it("setSessionPinned：本地翻转 + 立即反映到两个分区", () => {
    const store = useSessionStore();
    store.setSession(mkSession("a", { groupId: "g1" }));
    expect(store.getSessionsByGroup("g1").map((s) => s.id)).toEqual(["a"]);

    store.setSessionPinned("a", true);
    expect(store.getSession("a")!.pinned).toBe(true);
    expect(store.getSessionsByGroup("g1")).toEqual([]);
    expect(store.getPinnedSessions().map((s) => s.id)).toEqual(["a"]);

    store.setSessionPinned("a", false); // 回滚语义
    expect(store.getSessionsByGroup("g1").map((s) => s.id)).toEqual(["a"]);
    expect(store.getPinnedSessions()).toEqual([]);
  });
});

/**
 * 分组分页窗口：
 * 折叠分组时把可见数量重置回首屏条数，从而丢弃「加载更多」出来的会话；
 * 底层 sessionsMap 保留数据，重新展开后再次「加载更多」即可取回。
 */
describe("sessionStore 分组分页窗口", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  const mkSession = (id: string, over: Record<string, any> = {}) =>
    ({
      id,
      title: id,
      sessionType: "web",
      lastActiveAt: "2026-01-01T00:00:00.000Z",
      ...over,
    }) as any;

  /** 在 g1 造 count 个会话，lastActiveAt 递增（s0 最旧，s{count-1} 最新） */
  const seedGroup = (store: ReturnType<typeof useSessionStore>, count: number) => {
    for (let i = 0; i < count; i++) {
      store.setSession(
        mkSession(`s${i}`, {
          groupId: "g1",
          lastActiveAt: `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`,
        }),
      );
    }
  };

  it("getVisibleSessionsByGroup 按窗口截断，getSessionsByGroup 仍返回全部", () => {
    const store = useSessionStore();
    seedGroup(store, 5);
    store.setLoadedCount("g1", 2);

    expect(store.getVisibleSessionsByGroup("g1").map((s) => s.id)).toEqual(["s4", "s3"]);
    expect(store.getSessionsByGroup("g1")).toHaveLength(5);
  });

  it("折叠重置窗口后，加载更多的会话不再可见且仍可继续加载", () => {
    const store = useSessionStore();
    seedGroup(store, 5);
    store.setLoadedCount("g1", 5);
    store.setHasMore("g1", false);

    store.resetGroupPagination("g1", 2);

    expect(store.getVisibleSessionsByGroup("g1").map((s) => s.id)).toEqual(["s4", "s3"]);
    // 被截掉的会话还在本地，重新展开后需要「加载更多」才能取回
    expect(store.groupHasMore("g1")).toBe(true);
  });

  it("未加载更多时折叠不改变 hasMore", () => {
    const store = useSessionStore();
    seedGroup(store, 2);
    store.setLoadedCount("g1", 2);
    store.setHasMore("g1", false);

    store.resetGroupPagination("g1", 2);

    expect(store.groupHasMore("g1")).toBe(false);
    expect(store.getVisibleSessionsByGroup("g1")).toHaveLength(2);
  });

  it("目录模式桶：显式传入 hasLocalMore 才复位 hasMore（groupId 无法推断桶归属）", () => {
    const store = useSessionStore();
    // 目录桶的会话 groupId 多为 null，旧实现按 getSessionsByGroup 判断会恒为空
    for (let i = 0; i < 4; i++) {
      store.setSession(
        mkSession(`pg-${i}`, { lastActiveAt: `2026-03-0${i + 1}T00:00:00.000Z` }),
      );
    }
    store.setLoadedCount("pg-a", 4);
    store.setHasMore("pg-a", false);

    // 不传 hasLocalMore：退回手工分组语义 → 判不出桶内还有会话，hasMore 保持 false
    store.resetGroupPagination("pg-a", 2);
    expect(store.getLoadedCount("pg-a")).toBe(2);
    expect(store.groupHasMore("pg-a")).toBe(false);

    // 显式传 true：hasMore 复位，展开后可继续「加载更多」
    store.setLoadedCount("pg-a", 4);
    store.setHasMore("pg-a", false);
    store.resetGroupPagination("pg-a", 2, true);
    expect(store.getLoadedCount("pg-a")).toBe(2);
    expect(store.groupHasMore("pg-a")).toBe(true);
  });

  it("shrinkGroupWindowsTo 把所有窗口压到新档位并复位 hasMore", () => {
    const store = useSessionStore();
    seedGroup(store, 10);
    // 另一个分组也建立一个更深的窗口
    for (let i = 0; i < 8; i++) {
      store.setSession(
        mkSession(`h${i}`, {
          groupId: "g2",
          lastActiveAt: `2026-02-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`,
        }),
      );
    }
    store.setLoadedCount("g1", 10);
    store.setLoadedCount("g2", 8);
    store.setHasMore("g1", false);
    store.setHasMore("g2", false);

    store.shrinkGroupWindowsTo(5);

    expect(store.getLoadedCount("g1")).toBe(5);
    expect(store.getLoadedCount("g2")).toBe(5);
    expect(store.getVisibleSessionsByGroup("g1")).toHaveLength(5);
    expect(store.getVisibleSessionsByGroup("g2")).toHaveLength(5);
    // 被收起的会话仍在本地，hasMore 置回 true 以便重新展开
    expect(store.getSessionsByGroup("g1")).toHaveLength(10);
    expect(store.groupHasMore("g1")).toBe(true);
    expect(store.groupHasMore("g2")).toBe(true);
  });

  it("shrinkGroupWindowsTo 不放大较浅的窗口，也不动未建窗口的分组", () => {
    const store = useSessionStore();
    seedGroup(store, 3);
    store.setLoadedCount("g1", 2);
    store.setLoadedCount("g-empty", 0);

    store.shrinkGroupWindowsTo(5);

    expect(store.getLoadedCount("g1")).toBe(2);
    expect(store.getVisibleSessionsByGroup("g1")).toHaveLength(2);
    expect(store.getLoadedCount("g-empty")).toBe(0);
  });

  it("未分组使用 UNGROUPED_ID 作为分页 key", () => {
    const store = useSessionStore();
    for (let i = 0; i < 3; i++) {
      store.setSession(
        mkSession(`u${i}`, { lastActiveAt: `2026-02-0${i + 1}T00:00:00.000Z` }),
      );
    }
    store.setLoadedCount(UNGROUPED_ID, 1);

    expect(store.getVisibleSessionsByGroup(null).map((s) => s.id)).toEqual(["u2"]);
  });

  it("新插入/移入的会话会扩大窗口，避免被分页误藏", () => {
    const store = useSessionStore();
    seedGroup(store, 2);
    store.setLoadedCount("g1", 2);

    // 新会话进入已建窗口的分组 → 窗口 +1
    store.setSession(
      mkSession("s-new", { groupId: "g1", lastActiveAt: "2026-03-01T00:00:00.000Z" }),
    );
    expect(store.getVisibleSessionsByGroup("g1")).toHaveLength(3);

    // 从其他分组移入 → 目标组窗口 +1
    store.setSession(
      mkSession("s-moved", { groupId: "g2", lastActiveAt: "2026-03-02T00:00:00.000Z" }),
    );
    store.moveSession("s-moved", "g1");

    expect(store.getVisibleSessionsByGroup("g1").map((s) => s.id)).toContain("s-moved");
    expect(store.getVisibleSessionsByGroup("g1")).toHaveLength(4);
  });

  it("mergeSessionWithWindow：远端移动分组/取消置顶时扩大目标窗口", () => {
    const store = useSessionStore();
    seedGroup(store, 2);
    store.setLoadedCount("g1", 2);

    // 从 g2 移入 g1：目标窗口 +1
    store.setSession(
      mkSession("s-other", {
        groupId: "g2",
        lastActiveAt: "2026-03-01T00:00:00.000Z",
      }),
    );
    store.setLoadedCount("g2", 1);
    store.mergeSessionWithWindow({
      id: "s-other",
      groupId: "g1",
      lastActiveAt: "2026-03-02T00:00:00.000Z",
    } as any);

    expect(store.getLoadedCount("g1")).toBe(3);
    expect(store.getVisibleSessionsByGroup("g1").map((s) => s.id)).toContain("s-other");

    // 取消置顶：从「已置顶」回到分组区，目标窗口 +1
    store.setSession(mkSession("s-pinned", { groupId: "g1", pinned: true }));
    store.mergeSessionWithWindow({ id: "s-pinned", pinned: false } as any);

    expect(store.getVisibleSessionsByGroup("g1").map((s) => s.id)).toContain("s-pinned");
  });

  it("初始为空的分组后来新增会话不被截断", () => {
    const store = useSessionStore();
    store.setLoadedCount("g-empty", 0);
    store.setSession(mkSession("s1", { groupId: "g-empty" }));

    expect(store.getVisibleSessionsByGroup("g-empty").map((s) => s.id)).toEqual(["s1"]);
  });

  it("取消置顶的会话重新进入分组时扩大窗口", () => {
    const store = useSessionStore();
    seedGroup(store, 2);
    store.setSession(
      mkSession("pinned", {
        groupId: "g1",
        pinned: true,
        lastActiveAt: "2026-04-01T00:00:00.000Z",
      }),
    );
    store.setLoadedCount("g1", 2);
    expect(store.getVisibleSessionsByGroup("g1")).toHaveLength(2);

    store.setSessionPinned("pinned", false);

    expect(store.getVisibleSessionsByGroup("g1").map((s) => s.id)).toContain("pinned");
    expect(store.getVisibleSessionsByGroup("g1")).toHaveLength(3);
  });
});

/**
 * 目录分组视图（侧栏「目录」模式）：
 * 归属键完全来自后端下发的 workspaceKey / pathKey，前端不做路径归一化；
 * 未匹配（空键、未注册目录）统一落虚拟「通用」桶。
 */
describe("sessionStore 目录分组视图", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  const mk = (id: string, over: Record<string, any> = {}) =>
    ({
      id,
      title: id,
      sessionType: "web",
      lastActiveAt: "2026-01-01T00:00:00.000Z",
      ...over,
    }) as any;

  const groups = [
    {
      id: "pg-a",
      name: "alpha",
      path: "D:\AI\alpha",
      pathKey: "d:/ai/alpha",
      sortOrder: 0,
      isOverridden: false,
      kind: "workspace",
    },
    {
      id: "__general__",
      name: "",
      path: null,
      pathKey: null,
      sortOrder: Number.MAX_SAFE_INTEGER,
      isOverridden: false,
      kind: "general",
    },
  ] as any;

  it("按 pathKey 精确分桶，按 lastActiveAt 降序，排除置顶/归档/子代理", () => {
    const store = useSessionStore();
    store.setSession(mk("a-old", { workspaceKey: "d:/ai/alpha", lastActiveAt: "2026-01-01T00:00:00.000Z" }));
    store.setSession(mk("a-new", { workspaceKey: "d:/ai/alpha", lastActiveAt: "2026-01-05T00:00:00.000Z" }));
    store.setSession(mk("a-pinned", { workspaceKey: "d:/ai/alpha", pinned: true }));
    store.setSession(mk("a-archived", { workspaceKey: "d:/ai/alpha", archived: true }));
    store.setSession(mk("a-sub", { workspaceKey: "d:/ai/alpha", sessionType: "sub_agent" }));

    expect(store.getSessionsByProjectGroup("pg-a", groups).map((s) => s.id)).toEqual([
      "a-new",
      "a-old",
    ]);
  });

  it("相同或无效活跃时间按 id 升序稳定排序", () => {
    const store = useSessionStore();
    store.setSession({ id: "b", title: "B", lastActiveAt: "2026-01-01T00:00:00Z" } as any);
    store.setSession({ id: "a", title: "A", lastActiveAt: "2026-01-01T00:00:00Z" } as any);
    store.setSession({ id: "c", title: "C", lastActiveAt: "invalid" } as any);
    store.setSession({ id: "d", title: "D", lastActiveAt: "" } as any);

    expect(store.getSessionsByGroup(null).map((session) => session.id)).toEqual([
      "a",
      "b",
      "c",
      "d",
    ]);
  });

  it("空键 / 未注册目录 / 大小写不符一律落「通用」", () => {
    const store = useSessionStore();
    store.setSession(mk("no-key"));
    store.setSession(mk("unregistered", { workspaceKey: "d:/ai/other" }));
    store.setSession(mk("wrong-case", { workspaceKey: "D:/AI/alpha" }));

    expect(
      store.getSessionsByProjectGroup("__general__", groups).map((s) => s.id).sort(),
    ).toEqual(["no-key", "unregistered", "wrong-case"]);
  });

  it("可见窗口按目录桶 id 截断", () => {
    const store = useSessionStore();
    store.setSession(mk("a1", { workspaceKey: "d:/ai/alpha", lastActiveAt: "2026-01-02T00:00:00.000Z" }));
    store.setSession(mk("a2", { workspaceKey: "d:/ai/alpha", lastActiveAt: "2026-01-01T00:00:00.000Z" }));

    expect(store.getVisibleSessionsByProjectGroup("pg-a", groups)).toHaveLength(2);
    store.setLoadedCount("pg-a", 1);
    expect(store.getVisibleSessionsByProjectGroup("pg-a", groups).map((s) => s.id)).toEqual([
      "a1",
    ]);
  });
});

/**
 * 目录模式扩窗（回归：项目下新建会话后窗口不增长，最旧会话被挤出）。
 *
 * 写路径只有 Session（目录模式下 groupId 为 null），扩窗 key 必须经注入的桶解析器
 * 落到 ProjectGroup.id / __general__，与 loadSessions 写入、可见截断读取使用同一个 key。
 */
describe("sessionStore 目录模式扩窗", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });
  afterEach(() => {
    // 解析器是 store 级闭包变量：用例间清理，避免串味
    useSessionStore().setProjectBucketResolver(null);
  });

  const mk = (id: string, over: Record<string, any> = {}) =>
    ({
      id,
      title: id,
      sessionType: "web",
      lastActiveAt: "2026-01-01T00:00:00.000Z",
      ...over,
    }) as any;

  const groups = [
    {
      id: "pg-a",
      name: "alpha",
      path: "D:\\AI\\alpha",
      pathKey: "d:/ai/alpha",
      sortOrder: 0,
      isOverridden: false,
      kind: "workspace",
    },
    {
      id: "__general__",
      name: "",
      path: null,
      pathKey: null,
      sortOrder: Number.MAX_SAFE_INTEGER,
      isOverridden: false,
      kind: "general",
    },
  ] as any;

  it("目录模式下新建会话扩大所在目录桶窗口，最旧会话不再被挤出", () => {
    const store = useSessionStore();
    store.setProjectBucketResolver((s) => resolveProjectBucketId(s, groups));

    // 首屏：该目录桶已加载 2 条（窗口 = 2）
    store.setSession(mk("a-old", { workspaceKey: "d:/ai/alpha", lastActiveAt: "2026-01-01T00:00:00.000Z" }));
    store.setSession(mk("a-mid", { workspaceKey: "d:/ai/alpha", lastActiveAt: "2026-01-02T00:00:00.000Z" }));
    store.setLoadedCount("pg-a", 2);

    // 新建会话（创建请求只带 workspacePath，groupId 为 null）→ 桶窗口 +1
    store.setSession(
      mk("a-new", {
        workspaceKey: "d:/ai/alpha",
        lastActiveAt: "2026-01-03T00:00:00.000Z",
        updatedAt: "2026-01-03T00:00:00.000Z",
      }),
    );

    expect(store.getLoadedCount("pg-a")).toBe(3);
    expect(store.getVisibleSessionsByProjectGroup("pg-a", groups).map((s) => s.id)).toEqual([
      "a-new",
      "a-mid",
      "a-old",
    ]);
    // 手工分组语义的虚拟 key 不被误写
    expect(store.getLoadedCount(UNGROUPED_ID)).toBe(0);
  });

  it("解析器返回 null（手工分组模式）时回退 groupId 语义", () => {
    const store = useSessionStore();
    store.setProjectBucketResolver(() => null);
    store.setSession(mk("g-old", { groupId: "g1", lastActiveAt: "2026-01-01T00:00:00.000Z" }));
    store.setSession(mk("g-mid", { groupId: "g1", lastActiveAt: "2026-01-02T00:00:00.000Z" }));
    store.setLoadedCount("g1", 2);

    store.setSession(mk("g-new", { groupId: "g1", lastActiveAt: "2026-01-03T00:00:00.000Z" }));

    expect(store.getLoadedCount("g1")).toBe(3);
    expect(store.getVisibleSessionsByGroup("g1")).toHaveLength(3);
  });

  it("目录模式下改手工分组不改变桶归属，不误扩桶窗口", () => {
    const store = useSessionStore();
    store.setProjectBucketResolver((s) => resolveProjectBucketId(s, groups));
    store.setSession(mk("a1", { workspaceKey: "d:/ai/alpha", groupId: null }));
    store.setLoadedCount("pg-a", 1);

    store.moveSession("a1", "g-manual");

    // 仍在同一目录桶内可见 → 窗口不变
    expect(store.getLoadedCount("pg-a")).toBe(1);
  });

  it("清除解析器后不再扩目录桶", () => {
    const store = useSessionStore();
    store.setSession(mk("a-old", { workspaceKey: "d:/ai/alpha", lastActiveAt: "2026-01-01T00:00:00.000Z" }));
    store.setSession(mk("a-mid", { workspaceKey: "d:/ai/alpha", lastActiveAt: "2026-01-02T00:00:00.000Z" }));
    store.setLoadedCount("pg-a", 2);

    store.setProjectBucketResolver((s) => resolveProjectBucketId(s, groups));
    store.setProjectBucketResolver(null);

    store.setSession(
      mk("a-new", { workspaceKey: "d:/ai/alpha", lastActiveAt: "2026-01-03T00:00:00.000Z" }),
    );

    // 无解析器 → 回退到 UNGROUPED_ID（无窗口），目录桶保持 2
    expect(store.getLoadedCount("pg-a")).toBe(2);
  });
});

/** 队列快照投影（M3：服务端权威） */
describe("sessionStore 队列快照投影", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  function snapshot(overrides: Partial<UserQueueSnapshot> = {}): UserQueueSnapshot {
    return {
      sessionId: "s1",
      epoch: "epoch-1",
      revision: 1,
      paused: null,
      promotionId: null,
      isProcessing: false,
      items: [
        {
          id: "a",
          content: "A",
          files: [],
          status: "queued",
          createdAt: "2026-10-25T00:00:00.000Z",
        },
        {
          id: "b",
          content: "B",
          files: [],
          status: "running",
          createdAt: "2026-10-25T00:00:01.000Z",
        },
      ],
      ...overrides,
    };
  }

  it("应用快照：整块替换并映射 UI 视图（createdAt → 毫秒）", () => {
    const store = useSessionStore();
    expect(store.applyQueueSnapshot("s1", snapshot())).toBe(true);

    const queue = store.getMessageQueue("s1");
    expect(queue.map((m) => m.content)).toEqual(["A", "B"]);
    expect(queue.map((m) => m.status)).toEqual(["queued", "running"]);
    expect(queue[0].createdAt).toBe(Date.parse("2026-10-25T00:00:00.000Z"));
    expect(store.peekQueueLength("s1")).toBe(2);
    expect(store.peekQueueCount("s1")).toBe(2);
  });

  it("revision 旧快照丢弃；epoch 变化后重新接受", () => {
    const store = useSessionStore();
    expect(store.applyQueueSnapshot("s1", snapshot({ revision: 5 }))).toBe(true);
    // 旧 revision 丢弃
    expect(
      store.applyQueueSnapshot(
        "s1",
        snapshot({
          revision: 4,
          items: [
            {
              id: "old",
              content: "OLD",
              files: [],
              status: "queued",
              createdAt: "2026-10-25T00:00:00.000Z",
            },
          ],
        }),
      ),
    ).toBe(false);
    expect(store.getMessageQueue("s1")[0].content).toBe("A");

    // 后端重启（epoch 变化）：revision 归零也要接受
    expect(
      store.applyQueueSnapshot(
        "s1",
        snapshot({
          epoch: "epoch-2",
          revision: 1,
          items: [
            {
              id: "c",
              content: "C",
              files: [],
              status: "queued",
              createdAt: "2026-10-25T00:00:02.000Z",
            },
          ],
        }),
      ),
    ).toBe(true);
    expect(store.getMessageQueue("s1").map((m) => m.content)).toEqual(["C"]);
  });

  it("暂停原因、promotion、失败原因透传", () => {
    const store = useSessionStore();
    store.applyQueueSnapshot(
      "s1",
      snapshot({
        paused: { reason: "stopped", at: "2026-10-25T00:00:00.000Z" },
        promotionId: "b",
        items: [
          {
            id: "b",
            content: "B",
            files: [],
            status: "failed",
            error: "boom",
            createdAt: "2026-10-25T00:00:00.000Z",
          },
        ],
      }),
    );

    expect(store.queuePauseReason("s1")).toBe("stopped");
    expect(store.queuePromotionId("s1")).toBe("b");
    expect(store.getMessageQueue("s1")[0]).toMatchObject({
      status: "failed",
      error: "boom",
    });
  });

  it("计数快照整体替换；removeSession 清理计数", () => {
    const store = useSessionStore();
    store.setQueueCounts({ s1: 2, s2: 1 });
    expect(store.peekQueueCount("s1")).toBe(2);
    expect(store.peekQueueCount("s2")).toBe(1);

    // 未列出的会话即无排队
    store.setQueueCounts({ s1: 3 });
    expect(store.peekQueueCount("s2")).toBe(0);

    store.removeSession("s1");
    expect(store.peekQueueCount("s1")).toBe(0);
  });

  it("getMessageQueue 对未缓存会话返回空数组且不创建缓存", () => {
    const store = useSessionStore();
    expect(store.getMessageQueue("missing")).toEqual([]);
    expect(store.peekStreamStatus("missing")).toBeUndefined();
  });
});

/**
 * 输入区配置的本地发布入口：patchSession / patchSessionSettings。
 *
 * 约束：
 * - patchSession 只写显式出现的键，null 是合法值（清空 modelId）；
 * - patchSessionSettings 浅合并，嵌套对象（attachments）整体替换以表达删除；
 * - 未缓存会话静默 no-op（父组件可能在详情加载完成前调用）。
 */
describe("sessionStore 会话配置 patch", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  const makeSession = (patch: Record<string, unknown> = {}): any => ({
    id: "s1",
    title: "t",
    agent: { id: "a1" },
    agentId: "a1",
    modelId: "m1",
    settings: {
      thinkingEffort: "high",
      attachments: { remote: ["r1", "r2"] },
    },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...patch,
  });

  it("patchSession 增量写入模型/智能体等顶层字段", () => {
    const store = useSessionStore();
    store.setSession(makeSession());

    store.patchSession("s1", { modelId: "m2", agentId: "a2" });

    expect(store.getSession("s1")!.modelId).toBe("m2");
    expect(store.getSession("s1")!.agentId).toBe("a2");
  });

  it("patchSession 允许用 null 清空 modelId，忽略 undefined", () => {
    const store = useSessionStore();
    store.setSession(makeSession());

    store.patchSession("s1", { modelId: null, title: undefined });

    expect(store.getSession("s1")!.modelId).toBeNull();
    expect(store.getSession("s1")!.title).toBe("t");
  });

  it("patchSessionSettings 浅合并，嵌套对象整体替换", () => {
    const store = useSessionStore();
    store.setSession(makeSession());

    store.patchSessionSettings("s1", {
      thinkingEffort: "low",
      attachments: { remote: ["r2"] },
    });

    const settings = store.getSession("s1")!.settings;
    expect(settings.thinkingEffort).toBe("low");
    expect(settings.attachments).toEqual({ remote: ["r2"] });
  });

  it("mergeSession 合并服务端快照并保留前端注入字段", () => {
    const store = useSessionStore();
    store.setSession(makeSession({ isStreaming: true }));

    store.mergeSession(makeSession({ modelId: "m2", title: "remote" }));

    expect(store.getSession("s1")!.isStreaming).toBe(true);
    expect(store.getSession("s1")!.modelId).toBe("m2");
    expect(store.getSession("s1")!.title).toBe("remote");
  });

  it("mergeSession 对未缓存会话回退为插入", () => {
    const store = useSessionStore();
    store.mergeSession(makeSession({ id: "s9" }));
    expect(store.getSession("s9")!.id).toBe("s9");
  });

  it("未缓存会话调用 patch 为静默 no-op", () => {
    const store = useSessionStore();
    expect(() => {
      store.patchSession("missing", { modelId: "m2" });
      store.patchSessionSettings("missing", { thinkingEffort: "low" });
    }).not.toThrow();
    expect(store.getSession("missing")).toBeUndefined();
  });
});

describe("sessionStore 已应用水位", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("setAppliedSeq 只增不减（并发路径的乱序保护）", () => {
    const store = useSessionStore();
    expect(store.getAppliedSeq("s1")).toBeUndefined();

    store.setAppliedSeq("s1", 10);
    store.setAppliedSeq("s1", 7);
    expect(store.getAppliedSeq("s1")).toBe(10);

    store.setAppliedSeq("s1", -1);
    store.setAppliedSeq("s1", Number.NaN);
    expect(store.getAppliedSeq("s1")).toBe(10);
  });

  it("resetAppliedSeq 可升可降（整页重建后允许下调）", () => {
    const store = useSessionStore();
    store.setAppliedSeq("s1", 57);

    store.resetAppliedSeq("s1", 3);
    expect(store.getAppliedSeq("s1")).toBe(3);

    store.resetAppliedSeq("s1", 80);
    expect(store.getAppliedSeq("s1")).toBe(80);
  });

  it("resetAppliedSeq 传空日志页尾/非法值 → 清空水位", () => {
    const store = useSessionStore();

    store.setAppliedSeq("s1", 57);
    store.resetAppliedSeq("s1", -1);
    expect(store.getAppliedSeq("s1")).toBeUndefined();

    store.setAppliedSeq("s1", 57);
    store.resetAppliedSeq("s1", undefined);
    expect(store.getAppliedSeq("s1")).toBeUndefined();

    store.setAppliedSeq("s1", 57);
    store.resetAppliedSeq("s1", Number.NaN);
    expect(store.getAppliedSeq("s1")).toBeUndefined();
  });

  it("clearSessionMessages 同时复位水位与回合树", () => {
    const store = useSessionStore();
    const state = store.getSessionState("s1");
    state.turns = [{ id: "t1" } as any];
    state.eventLog = [{ seq: 1, type: "turn/start" } as any];
    store.setAppliedSeq("s1", 42);

    store.clearSessionMessages("s1");

    expect(store.getSessionState("s1").turns).toHaveLength(0);
    expect(store.getSessionState("s1").eventLog).toHaveLength(0);
    expect(store.getAppliedSeq("s1")).toBeUndefined();
  });
});

describe("sessionStore 侧栏快照剪除", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  function addSession(store: ReturnType<typeof useSessionStore>, id: string, patch: Record<string, unknown> = {}) {
    store.sessionsMap.set(id, {
      id,
      title: id,
      groupId: null,
      pinned: false,
      archived: false,
      sessionType: "web",
      ...patch,
    } as any);
  }

  it("只剪除不在快照且没有工作态的侧栏投影；当前/bot/子代理/工作中/流式中保留", () => {
    const store = useSessionStore();
    addSession(store, "keep");
    addSession(store, "active");
    addSession(store, "working");
    addSession(store, "streaming");
    store.setSessionIsStreaming("streaming", true);
    addSession(store, "unread");
    addSession(store, "plain");
    addSession(store, "bot", { sessionType: "bot" });
    addSession(store, "sub", { sessionType: "sub_agent" });
    store.setSidebarFlag("working", "working", true);
    store.setSidebarFlag("unread", "unread", true);

    const removed = store.dropSidebarSessions(new Set(["keep"]), "active");

    expect(removed.sort()).toEqual(["plain", "unread"]);
    expect([...store.sessionsMap.keys()].sort()).toEqual([
      "active",
      "bot",
      "keep",
      "streaming",
      "sub",
      "working",
    ]);
    // 侧栏角标只清被剪除的会话
    expect(store.getSidebarState("working").working).toBe(true);
    expect(store.getSidebarState("unread").unread).toBe(false);
  });

  it("clearPinnedExcept 以服务端清单为准，只清掉不再置顶的标记", () => {
    const store = useSessionStore();
    addSession(store, "a", { pinned: true });
    addSession(store, "b", { pinned: true });
    addSession(store, "c", { pinned: false });

    store.clearPinnedExcept(new Set(["a", "c"]));

    expect(store.sessionsMap.get("a")?.pinned).toBe(true);
    expect(store.sessionsMap.get("b")?.pinned).toBe(false);
    expect(store.sessionsMap.get("c")?.pinned).toBe(false);
  });
});

describe("sessionStore commitSessionProjection 单次提交", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("plain 草稿一次提交：turns/eventLog 各只触发一次 watch，读回为响应式且 raw 身份不变", () => {
    const store = useSessionStore();
    store.getSessionState("s1");
    const plainTurn = {
      id: "t1",
      kind: "turn",
      metadata: {},
      visible: true,
      messages: [],
    };
    const plainLog = [{ type: "turn/start", seq: 1 }];
    let turnsTriggers = 0;
    let logTriggers = 0;
    const stopTurns = watch(
      () => store.getSessionState("s1").turns,
      () => { turnsTriggers += 1; },
      { flush: "sync", deep: true },
    );
    const stopLog = watch(
      () => store.getSessionState("s1").eventLog,
      () => { logTriggers += 1; },
      { flush: "sync", deep: true },
    );

    store.commitSessionProjection("s1", {
      turns: [plainTurn as any],
      eventLog: plainLog as any,
    });
    stopTurns();
    stopLog();

    expect(turnsTriggers).toBe(1);
    expect(logTriggers).toBe(1);
    const readTurns = store.getTurns("s1");
    expect(isReactive(readTurns)).toBe(true);
    expect(isReactive(store.getSessionState("s1").turns[0])).toBe(true);
    // 提交的是普通草稿对象：读回是响应式代理，raw 身份仍是原草稿
    expect(toRaw(store.getSessionState("s1").turns[0])).toBe(plainTurn);
    expect(toRaw(readTurns[0])).toBe(plainTurn);
    expect(store.getSessionState("s1").eventLog).toHaveLength(1);
  });

  it("appliedSeq 的 max / reset 语义与 setAppliedSeq / resetAppliedSeq 一致", () => {
    const store = useSessionStore();
    store.setAppliedSeq("s1", 10);

    store.commitSessionProjection("s1", { appliedSeq: { mode: "max", value: 7 } });
    expect(store.getAppliedSeq("s1")).toBe(10); // max：不回退
    store.commitSessionProjection("s1", { appliedSeq: { mode: "max", value: 12 } });
    expect(store.getAppliedSeq("s1")).toBe(12);
    store.commitSessionProjection("s1", { appliedSeq: { mode: "max", value: -1 } });
    store.commitSessionProjection("s1", { appliedSeq: { mode: "max", value: Number.NaN } });
    expect(store.getAppliedSeq("s1")).toBe(12); // 非法值忽略

    store.commitSessionProjection("s1", { appliedSeq: { mode: "reset", value: 4 } });
    expect(store.getAppliedSeq("s1")).toBe(4); // reset：可下调
    store.commitSessionProjection("s1", { appliedSeq: { mode: "reset", value: 80 } });
    expect(store.getAppliedSeq("s1")).toBe(80); // reset：可上调
    store.commitSessionProjection("s1", { appliedSeq: { mode: "reset", value: -1 } });
    expect(store.getAppliedSeq("s1")).toBeUndefined(); // 空日志页尾 → 清空水位
    store.setAppliedSeq("s1", 8);
    store.commitSessionProjection("s1", { appliedSeq: { mode: "reset" } });
    expect(store.getAppliedSeq("s1")).toBeUndefined();
  });

  it("按 'in' 区分清空/未提供：缺省键保持原值，显式 undefined 才清空", () => {
    const store = useSessionStore();
    store.upsertSessionPendingAsk("s1", {
      requestId: "r1",
      kind: "ask",
      questions: [],
    });
    store.upsertSubAgentLink("s1", "c1", { subSessionId: "sub-1" });
    const pendingRef = store.getSessionState("s1").pendingAsks;
    const linksRef = store.getSessionState("s1").subAgentLinks;

    // 只提交 turns：未提供的 pendingAsks / subAgentLinks 不动（同一引用）
    store.commitSessionProjection("s1", { turns: [] });
    expect(store.getSessionState("s1").pendingAsks).toBe(pendingRef);
    expect(store.getSessionState("s1").subAgentLinks).toBe(linksRef);

    // 显式 undefined → 清空
    store.commitSessionProjection("s1", {
      pendingAsks: undefined,
      subAgentLinks: undefined,
    });
    expect(store.getSessionState("s1").pendingAsks).toBeUndefined();
    expect(store.getSessionState("s1").subAgentLinks).toBeUndefined();
  });

  it("planEnabled 同步 sessionsMap 的 Session.settings（事实源）", () => {
    const store = useSessionStore();
    store.setSession({
      id: "s1",
      title: "S",
      settings: {},
      createdAt: "",
      updatedAt: "",
    } as any);

    store.commitSessionProjection("s1", { planEnabled: true });
    expect(store.getSessionState("s1").planEnabled).toBe(true);
    expect(store.getSession("s1")!.settings.planEnabled).toBe(true);

    store.commitSessionProjection("s1", { planEnabled: false });
    expect(store.getSessionState("s1").planEnabled).toBe(false);
    expect(store.getSession("s1")!.settings.planEnabled).toBe(false);
  });

  it("loaded/turnsHasMore/pageCursor/isCompressing 一次写入；lastUpdated 仅显式提供时更新", () => {
    const store = useSessionStore();
    const state = store.getSessionState("s1");
    const initialLastUpdated = state.lastUpdated;

    store.commitSessionProjection("s1", { loaded: true });
    expect(store.getSessionState("s1").loaded).toBe(true);
    expect(store.getSessionState("s1").lastUpdated).toBe(initialLastUpdated);

    store.commitSessionProjection("s1", {
      turnsHasMore: false,
      pageCursor: null,
      isCompressing: true,
      lastUpdated: 123456,
    });
    const after = store.getSessionState("s1");
    expect(after.turnsHasMore).toBe(false);
    expect(after.pageCursor).toBeNull();
    expect(after.isCompressing).toBe(true);
    expect(after.lastUpdated).toBe(123456);
  });

  it("turns 单次数组赋值：整数组替换而非逐次 splice（watch 只触发一次）", () => {
    const store = useSessionStore();
    store.getSessionState("s1");
    let triggers = 0;
    const stop = watch(
      () => store.getSessionState("s1").turns,
      () => { triggers += 1; },
      { flush: "sync", deep: true },
    );
    const rawTurns = [
      { id: "t1", kind: "turn", metadata: {}, visible: true, messages: [] },
      { id: "t2", kind: "turn", metadata: {}, visible: true, messages: [] },
    ];
    store.commitSessionProjection("s1", { turns: rawTurns as any });
    stop();

    expect(triggers).toBe(1);
    expect(store.getTurns("s1")).toHaveLength(2);
    expect(toRaw(store.getTurns("s1"))).toBe(rawTurns);
  });
});
