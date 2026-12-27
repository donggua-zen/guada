import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { applySidebarSnapshot } from "@/services/modules/sidebarSnapshot";
import type { Session } from "@/types/session";
import { applySessionDetailSnapshot } from "@/utils/sessionDetailSnapshot";
import { useSessionStore } from "./session";

function snapshot(title: string, titleRevision?: number, fields: Partial<Session> = {}): Session {
  return {
    id: "s1",
    title,
    ...(titleRevision === undefined ? {} : { data: { titleRevision } }),
    ...fields,
  } as Session;
}

describe("会话标题版本", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("自动标题后两次手动改名：PUT 逆序返回只采纳最新版，不改其他字段", () => {
    const store = useSessionStore();
    store.setSession(snapshot("占位"));
    store.mergeSession(snapshot("自动标题", 1, { data: { titleRevision: 1, extra: true }, modelId: "m1" }));
    expect(store.getSession("s1")?.title).toBe("自动标题");

    store.updateSessionTitle("s1", "第二次", 3);
    store.updateSessionTitle("s1", "第一次", 2);
    store.updateSessionTitle("s1", "无版本旧响应");
    expect(store.getSession("s1")).toMatchObject({
      title: "第二次", data: { titleRevision: 3, extra: true }, modelId: "m1",
    });
  });

  it.each(["setSession", "setChatSidebar", "mergeSession", "mergeSessionWithWindow"] as const)(
    "%s：迟到的旧快照仍更新非标题字段，不修改入参",
    (method) => {
      const store = useSessionStore();
      store.setSession(snapshot("手动标题", 2));
      const stale = snapshot("自动标题", 1, {
        data: { titleRevision: 1, extra: "other" }, modelId: "m2", groupId: "g2",
      });
      if (method === "setChatSidebar") store.setChatSidebar([stale]);
      else store[method](stale);

      expect(store.getSession("s1")).toMatchObject({
        title: "手动标题", data: { titleRevision: 2, extra: "other" }, modelId: "m2", groupId: "g2",
      });
      expect(stale).toMatchObject({ title: "自动标题", data: { titleRevision: 1 } });
    },
  );

  it("running 局部投影、空 data、版本 0 和无版本 patch 均不能降级标题", () => {
    const store = useSessionStore();
    store.setSession(snapshot("已改名", 2));
    store.mergeSessionWithWindow(snapshot("running", undefined, { isStreaming: true }));
    expect(store.getSession("s1")).toMatchObject({ title: "已改名", data: { titleRevision: 2 }, isStreaming: true });
    store.mergeSession(snapshot("旧配置", undefined, { data: null }));
    store.setSession(snapshot("占位", 0));
    store.patchSession("s1", { title: "旧值", modelId: "m3" });
    expect(store.getSession("s1")).toMatchObject({ title: "已改名", data: { titleRevision: 2 }, modelId: "m3" });
  });

  it("不同会话独立比较版本；旧会话未收到正版本前保留原有更新行为", () => {
    const store = useSessionStore();
    store.setSession(snapshot("会话一", 9));
    store.setSession(snapshot("占位", 0, { id: "s2" }));
    store.updateSessionTitle("s2", "兼容旧响应");
    expect(store.getSession("s2")?.title).toBe("兼容旧响应");
    store.mergeSessionWithWindow(snapshot("会话二", 1, { id: "s2" }));
    expect(store.getSession("s2")).toMatchObject({ title: "会话二", data: { titleRevision: 1 } });
    expect(store.getSession("s1")).toMatchObject({ title: "会话一", data: { titleRevision: 9 } });
  });

  it.each(["侧栏", "详情"])("%s：同名新版也要推进版本，阻止中间版本迟到覆盖", (source) => {
    const store = useSessionStore();
    store.setSession(snapshot("同名", 1));
    const newer = snapshot("同名", 3);
    if (source === "侧栏") {
      applySidebarSnapshot(
        { sessionStore: store, sessionGroupStore: { setGroups: vi.fn(), setProjectGroups: vi.fn() } },
        { mode: "group", groups: [], buckets: [{ bucketId: "g1", items: [newer], hasMore: false }], pinned: [] },
      );
    } else {
      applySessionDetailSnapshot(store, newer);
    }
    store.mergeSession(snapshot("中间版本", 2));
    expect(store.getSession("s1")).toMatchObject({ title: "同名", data: { titleRevision: 3 } });
  });
});
