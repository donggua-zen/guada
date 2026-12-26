import { computed, onMounted, onUnmounted, watch } from "vue";
import { useBrowserWebviewStore, type ViewportSize } from "@/stores/browserWebview";

export interface ViewportProjectionEntry {
  windowId: string;
  size: ViewportSize;
  remote?: ViewportSize;
  sentKey?: string;
}

export interface ViewportProjectionUpdate {
  windowId: string;
  size: ViewportSize;
  key: string;
}

function sameSize(left: ViewportSize, right: ViewportSize): boolean {
  return left.width === right.width && left.height === right.height;
}

/**
 * 纯函数：从每个 window 的 effective/remote/sent 计算本轮需要发的 IPC。
 * - remote 与 effective 相同：主进程已经确认，跳过；
 * - sent 与 effective 相同：上一轮已发过，跳过；
 * - 其余才是用户/自适应变化，需要投影。
 */
export function collectViewportUpdates(
  entries: readonly ViewportProjectionEntry[],
): ViewportProjectionUpdate[] {
  const updates: ViewportProjectionUpdate[] = [];
  for (const entry of entries) {
    const key = `${entry.size.width}x${entry.size.height}`;
    if (entry.remote && sameSize(entry.remote, entry.size)) continue;
    if (entry.sentKey === key) continue;
    updates.push({ windowId: entry.windowId, size: entry.size, key });
  }
  return updates;
}

/**
 * 把 renderer 的“有效视口”投影到主进程。
 *
 * 主进程是视口权威：AI setViewportSize / toolbar 固定尺寸 / 自适应面板尺寸
 * 最终都通过这里落到 BrowserWebviewManager 的 desired state。投影只做 diff，
 * 主进程回写下发的值会记录在 store.lastRemoteViewports，命中时跳过，避免回环。
 *
 * 用 rAF 合并连续变化（面板拖拽、工具切换），每帧最多发一轮。
 */
export function useBrowserViewportProjection(): void {
  const store = useBrowserWebviewStore();
  const sent = new Map<string, string>();
  let frame = 0;
  let disposed = false;

  const signature = computed(() =>
    store.allWebviews
      .map((webview) => {
        const size = store.getViewportSize(webview.windowId);
        const remote = store.lastRemoteViewports.get(webview.windowId);
        const remoteKey = remote ? `${remote.width}x${remote.height}` : "";
        return `${webview.windowId}:${size.width}x${size.height}:${remoteKey}`;
      })
      .join("|"),
  );

  async function flush(): Promise<void> {
    frame = 0;
    if (disposed) return;
    const api = window.electronAPI;
    if (!api?.setGuestViewport) return;

    const updates = collectViewportUpdates(
      // HTML 标签的布局尺寸由 BrowserWebviewLayer 直接设置，不注册自动化窗口或 CDP 视口。
      store.allWebviews.filter(webview => !webview.html).map((webview) => ({
        windowId: webview.windowId,
        size: store.getViewportSize(webview.windowId),
        remote: store.lastRemoteViewports.get(webview.windowId),
        sentKey: sent.get(webview.windowId),
      })),
    );

    for (const update of updates) {
      const windowId = update.windowId;
      const size = update.size;
      sent.set(windowId, update.key);

      try {
        const result = await api.setGuestViewport({
          windowId,
          viewport: { width: size.width, height: size.height },
        });
        if (!result?.success) {
          throw new Error(result?.error || "setGuestViewport failed");
        }
      } catch (error) {
        sent.delete(windowId);
        const confirmed = store.lastRemoteViewports.get(windowId);
        if (confirmed) {
          // 主进程没接受这次用户/自适应变更：回到最后一次确认值，
          // 避免 UI 一直显示一个 guest 实际没有采用的尺寸。
          store.applyRemoteViewport(
            windowId,
            confirmed.width,
            confirmed.height,
            store.viewportRevisions.get(windowId),
          );
        }
        console.warn("[browser-viewport] project failed", windowId, error);
      }
    }
  }

  function schedule(): void {
    if (disposed || frame !== 0) return;
    frame = requestAnimationFrame(() => {
      void flush();
    });
  }

  const stop = watch(signature, schedule, { immediate: true });

  onMounted(() => {
    schedule();
  });

  onUnmounted(() => {
    disposed = true;
    stop();
    if (frame !== 0) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
  });
}
