import { beforeEach, describe, expect, it, vi } from "vitest";
import { setActivePinia, createPinia } from "pinia";
import { useSessionStore } from "@/stores/session";
import { SESSION_RESYNC_EVENT, clearSessionHistoryStale } from "@/utils/sessionResync";
import type { Turn } from "@/types/message";
import { applySessionDetailSnapshot } from "./sessionDetailSnapshot";

const resyncs: string[] = [];

beforeEach(() => {
  setActivePinia(createPinia());
  clearSessionHistoryStale("s1");
  resyncs.length = 0;
  vi.stubGlobal("window", new EventTarget());
  window.addEventListener(SESSION_RESYNC_EVENT, (event) => {
    resyncs.push((event as CustomEvent<{ sessionId: string }>).detail.sessionId);
  });
});

describe("applySessionDetailSnapshot", () => {
  it("详情字段完全相同跳过 merge，但仍用请求时 epoch 校准 running→stopped 并触发补拉", () => {
    const store = useSessionStore();
    store.setSession({ id: "s1", title: "同详情" } as any);
    const existing = store.getSession("s1")!;
    store.setTurns("s1", [
      { id: "t1", state: { isWorking: true }, messages: [] } as unknown as Turn,
    ]);
    store.getSessionState("s1").loaded = true;
    store.setSessionIsStreaming("s1", true);
    const epochAtRequest = store.streamEpoch("s1");
    const mergeSpy = vi.spyOn(store, "mergeSession");

    // 详情字段与 store 中现有对象完全一致；旧实现会在此提前 return 跳过校准。
    applySessionDetailSnapshot(
      store,
      { ...existing } as any,
      new Map([["s1", epochAtRequest]]),
    );

    expect(mergeSpy).not.toHaveBeenCalled();
    expect(store.sessionIsStreaming("s1")).toBe(false);
    expect(store.getSessionState("s1").loaded).toBe(false);
    expect(resyncs).toEqual(["s1"]);
  });

  it("请求发出后开了新回合（epoch 变化）→ 不覆盖新回合状态", () => {
    const store = useSessionStore();
    store.setSession({ id: "s1", title: "同详情" } as any);
    const existing = store.getSession("s1")!;
    store.setSessionIsStreaming("s1", true); // epoch 1
    const epochAtRequest = store.streamEpoch("s1");
    store.setSessionIsStreaming("s1", false);
    store.setSessionIsStreaming("s1", true); // epoch 2

    applySessionDetailSnapshot(
      store,
      { ...existing } as any,
      new Map([["s1", epochAtRequest]]),
    );

    expect(store.sessionIsStreaming("s1")).toBe(true);
    expect(resyncs).toEqual([]);
  });
});
