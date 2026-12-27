/**
 * 全局会话事件管理 Composable
 *
 * 统一管理所有 SSE 会话事件的监听与分发：
 * - session_created / session_deleted / session_updated → 同步 sessionStore
 * - stream_started / stream_finished → 更新侧边栏 working 状态 + 队列消费
 * - sub_agent_create / sub_agent_ended → 由 ChatPage 单独监听（仅聊天页需要）
 *
 * 应在 MainLayout.vue 中调用（始终挂载，不会因路由切换而卸载）。
 */

import { computed, ref, type Ref } from "vue";
import { useRouter, useRoute } from "vue-router";
import { ASSISTANT_SESSION_ID, NEW_SESSION_ID } from "@/constants";
import { t } from "@/locales";
import { useSessionStore } from "@/stores/session";
import { useSessionGroupStore } from "@/stores/sessionGroup";
import { useAuthStore } from "@/stores/auth";
import { apiService } from "@/services/ApiService";
import { streamEventHub } from "@/services/modules/StreamEventHub";
import {
  hasCachedTurns,
  projectChunk,
  resetSessionTurnsTransientState,
} from "@/services/modules/streamProjector";
import { reconcileStoppedStream } from "@/services/modules/streamReconcile";
import { toast } from '@/components/ui/toastService';
import {
  SESSION_RESYNC_SETTLED_EVENT,
  isSessionHistoryStale,
  markSessionHistoryStale,
  type SessionResyncSettledDetail,
} from "@/utils/sessionResync";
import type { UserQueueSnapshot } from "@/types/session";
import type { NotifySound } from "./useNotificationSound";

export function useSessionEvents(notifySound?: NotifySound) {
  const sessionStore = useSessionStore();
  const router = useRouter();
  const route = useRoute();
  ;

  const windowHidden = ref(false);
  /** 窗口是否聚焦（blur/focus）；与 visibility 一起决定用户是否在看 */
  const windowFocused = ref(true);
  const windowInactive = computed(
    () => windowHidden.value || !windowFocused.value,
  );
  const unsubscribers: Array<() => void> = [];

  // 当前会话 ID（从路由参数获取，与 GlobalSidebar 保持一致）
  const currentSessionId: Ref<string | undefined> = ref(undefined);

  function updateCurrentSessionId() {
    const sid = route.params.sessionId;
    const next =
      route.name === "Assistant"
        ? ASSISTANT_SESSION_ID
        : Array.isArray(sid)
          ? sid[0]
          : sid;

    // 红点语义 = 一次性通知（阅后即焚）：进入会话即视为已读，不跟踪是否真的处理了
    // （用户可能刻意忽略待答卡，持续亮红点会与真正的未读事件混淆）。
    // 集中在此处理，覆盖侧边栏点击之外的编程式导航（通知跳转等），避免"已进入会话但 unread 残留"。
    if (next) {
      sessionStore.setSidebarFlag(next, "unread", false);
      if (next === ASSISTANT_SESSION_ID) {
        void apiService.markAssistantProactiveRead().catch(() => {});
      }
    }

    currentSessionId.value = next;
  }

  // === 流状态校准（后台断线后终态事件不可补发，恢复时以服务端为准） ===
  //
  // 息屏/断网期间回合可能已结束：终态帧（stream_status_changed: completed）只在完成
  // 那一刻对在线连接广播一次，stopStream 随即删除缓冲 → 重连补发（buildCatchupEvents
  // 只重放仍在运行的流）不含已完成会话的任何帧。本地若仍自认 isStreaming=true 就会
  // 永久卡 running（补拉判断 server.isStreaming 曾因详情端点不注入该字段而永不生效）。
  //
  // 恢复策略（整页刷新等价）：
  // - 回前台(隐藏≥15s)/真实重连：当前会话仍有未闭合回合或仍在流式 → 直接强制重拉
  //   最新事件页（loadMessages 走带内快照，在飞尾部随快照下发，流式中也安全）；
  // - 对所有本地 running 会话探测 /status，服务端确认停止 → 统一收敛瞬态 + 失效历史。

  /** 每会话最后收到流帧的时间（watchdog 判静默用） */
  const lastStreamChunkAt = new Map<string, number>();
  /** watchdog 轮询间隔（仅前台运行；后台浏览器本就可能暂停 timer） */
  const STREAM_WATCHDOG_INTERVAL_MS = 10_000;
  /** 流静默超过该时长 → 主动探测一次服务端状态（LLM 长思考也可能静默，探测无害） */
  const STREAM_SILENCE_PROBE_AFTER_MS = 60_000;
  /** 同一会话两次探测的最小间隔（长思考静默期间不至于每 10s 打一次 status 接口） */
  const STREAM_PROBE_MIN_INTERVAL_MS = 60_000;
  /** 同一会话空闲状态下的校验去抖；失败/标脏会话必须允许重试，不受此门限。 */
  const FORCE_RELOAD_MIN_INTERVAL_MS = 5_000;

  let streamWatchdogTimer: ReturnType<typeof setInterval> | null = null;
  const lastProbeAt = new Map<string, number>();
  /** 页面进入隐藏的时刻（回前台据此判断"隐藏了多久"） */
  let hiddenAt: number | null = null;
  /** 每会话最后一次强制重拉时间（双触发去抖） */
  const lastForceReloadAt = new Map<string, number>();
  /** 正在补拉侧栏会话投影的 id（running 事件发现本地缺失时触发，去重并发请求） */
  const hydratingSessionIds = new Set<string>();

  /** 本地是否仍有未闭合回合（快照把 isStreaming 清掉后，回合级工作态仍在） */
  function hasOpenTurn(sessionId: string): boolean {
    const turns = sessionStore.getTurns(sessionId) ?? [];
    return turns.some((turn) => turn.state?.isWorking === true);
  }

  /**
   * 回前台/真实重连后校验当前会话历史。
   *
   * 回前台不再以“隐藏≥15s”或本地仍标记 streaming 为前提：移动端在 15s 内就可能
   * 挂起连接/丢帧，甚至根本没收到 running 帧。有缓存树时允许一次增量尾部校验；
   * 正常空闲会话 5s 去抖，失败/标脏会话可立即重试，直到加载成功清除标记。
   */
  function forceReloadCurrentSession(
    reason: string,
    options: {
      allowResumeCheck?: boolean;
      source?: string;
      startedAt?: number;
      hiddenMs?: number;
    } = {},
  ): boolean {
    const sessionId = currentSessionId.value;
    if (!sessionId) return false;
    if (!hasCachedTurns(sessionStore, sessionId)) return false;
    const state = sessionStore.getSessionState(sessionId);
    const dirty =
      isSessionHistoryStale(sessionId) || state.loaded !== true;
    const active =
      sessionStore.sessionIsStreaming(sessionId) || hasOpenTurn(sessionId);
    if (!dirty && !active && !options.allowResumeCheck) return false;
    const now = Date.now();
    if (
      !dirty &&
      now - (lastForceReloadAt.get(sessionId) ?? 0) < FORCE_RELOAD_MIN_INTERVAL_MS
    ) {
      return false;
    }
    lastForceReloadAt.set(sessionId, now);
    console.log(`[SessionEvents] 强制重拉会话历史（${reason}）: ${sessionId}`);
    // 即使 stale 仍在也要重新派发：首次 resync 可能已失败，下一触发点必须能再试。
    markSessionHistoryStale(sessionStore, sessionId, {
      reason,
      source: options.source,
      startedAt: options.startedAt ?? performance.now(),
      hiddenMs: options.hiddenMs,
    });
    return true;
  }

  async function probeStreamingSession(
    sessionId: string,
    options: { invalidateHistory?: boolean } = {},
  ): Promise<void> {
    // 触发时刻的本地状态才是"是否需要校准"的依据：await 之后它可能已被详情快照
    // 写回 false（那正是需要校准的场景），不能拿它当异步门控。
    if (!sessionStore.sessionIsStreaming(sessionId)) return;
    const epoch = sessionStore.streamEpoch(sessionId);
    lastProbeAt.set(sessionId, Date.now());
    try {
      const status = await apiService.getStreamStatus(sessionId);
      if (status?.isRunning !== false) return;
      // 探测期间开了新回合（其它窗口/队列续跑）→ 本响应已过期
      if (sessionStore.streamEpoch(sessionId) !== epoch) return;
      // 状态端点只说明流已停止；有会话快照时用持久化 closeReason 保留失败态。
      let closeReason: string | null = null;
      try {
        const session = await apiService.fetchSession(sessionId);
        if (sessionStore.streamEpoch(sessionId) !== epoch) return;
        closeReason = session?.closeReason ?? null;
      } catch {
        // status 仍是权威的运行态；详情暂时不可用时按 completed 收敛。
      }
      reconcileStoppedStream(sessionStore, sessionId, closeReason, {
        invalidateHistory: options.invalidateHistory !== false,
        source: options.invalidateHistory === false ? "probe-settled" : "probe",
      });
    } catch {
      /* 探测失败静默：下一个触发点（重连/切前台/watchdog）再试 */
    }
  }

  /** 对本地所有 running 会话校准（重连/切回前台触发，覆盖侧栏 working 残留）。 */
  function resyncStreamingSessions(skipSessionId?: string): void {
    for (const sid of sessionStore.streamingSessionIds()) {
      if (sid === skipSessionId) continue;
      void probeStreamingSession(sid);
    }
  }

  /** 一轮历史补拉 settled 后，再校准当前会话的流状态（不重复标脏）。 */
  function handleSessionResyncSettled(event: Event): void {
    const detail = (event as CustomEvent<SessionResyncSettledDetail>).detail;
    const sid = detail?.sessionId;
    if (!sid || sid !== currentSessionId.value || document.hidden) return;
    if (detail.outcome === "failed" || detail.outcome === "cancelled") return;
    void probeStreamingSession(sid, { invalidateHistory: false });
  }

  /**
   * 远端续聊事件发现本地没有该会话时，补拉一次会话投影并插入侧栏。
   *
   * 历史会话可能落在本地分页窗口之外（首屏每组 5/7/10 条，reconcile 会剪除
   * 窗口外投影）。此时 stream_status_changed 只能改已在 map 的会话的
   * lastActiveAt，无法插入；消息活动又不 bump 侧栏修订号，于是侧栏永远看不到它。
   * 这里按 id 补一次（setSession 负责扩窗与置顶排序），失败静默，交给下一次
   * running 事件 / 重连 / 周期对账。
   */
  function hydrateSidebarSession(sessionId: string): void {
    if (hydratingSessionIds.has(sessionId)) return;
    if (sessionStore.getSession(sessionId)) return;
    hydratingSessionIds.add(sessionId);
    void apiService
      .fetchSession(sessionId)
      .then((session) => {
        if (session && !sessionStore.getSession(session.id)) {
          sessionStore.setSession(session);
        }
      })
      .catch(() => {
        /* 补拉失败静默：下一次触发点再试 */
      })
      .finally(() => {
        hydratingSessionIds.delete(sessionId);
      });
  }

  /** watchdog：前台时段轮询；running 探测 + 失败/标脏会话的自动补拉重试 */
  function startStreamWatchdog() {
    if (streamWatchdogTimer) return;
    streamWatchdogTimer = setInterval(() => {
      if (document.hidden) return;
      const now = Date.now();
      for (const sid of sessionStore.streamingSessionIds()) {
        // 刚发起、从未收到帧的会话同样按静默处理：若服务端已注册流则 isRunning=true，探测无害
        if (now - (lastStreamChunkAt.get(sid) ?? 0) < STREAM_SILENCE_PROBE_AFTER_MS) {
          continue;
        }
        if (now - (lastProbeAt.get(sid) ?? 0) < STREAM_PROBE_MIN_INTERVAL_MS) {
          continue;
        }
        void probeStreamingSession(sid);
      }
      // 本地 running 已被校准清掉，但历史仍 loaded=false/stale 时，不再依赖
      // isStreaming/hadOpenTurn 触发；可见 watchdog 周期重试，成功后自然停止。
      const current = currentSessionId.value;
      if (current && hasCachedTurns(sessionStore, current)) {
        const state = sessionStore.getSessionState(current);
        const dirty =
          state.loaded !== true || isSessionHistoryStale(current);
        if (
          dirty &&
          now - (lastForceReloadAt.get(current) ?? 0) >= STREAM_WATCHDOG_INTERVAL_MS
        ) {
          forceReloadCurrentSession("watchdog: pending history retry", {
            allowResumeCheck: true,
            source: "watchdog",
            startedAt: performance.now(),
          });
        }
      }
    }, STREAM_WATCHDOG_INTERVAL_MS);
  }

  /** 回到窗口/可见：当前会话视为已读（只清当前，其他会话的未读保留） */
  function clearCurrentSessionUnread(): void {
    const sid = currentSessionId.value;
    if (!sid) return;
    sessionStore.setSidebarFlag(sid, "unread", false);
    if (sid === ASSISTANT_SESSION_ID) {
      void apiService.markAssistantProactiveRead().catch(() => {});
    }
  }

  /** 启动/重连时从后端恢复个人助理主动消息未读与已读状态 */
  async function syncAssistantProactiveUnread(): Promise<void> {
    try {
      const status = await apiService.fetchAssistantProactiveStatus();
      const viewing =
        route.name === "Assistant" && !windowInactive.value;
      if (viewing) {
        sessionStore.setSidebarFlag(ASSISTANT_SESSION_ID, "unread", false);
        if (status.unreadCount > 0) {
          void apiService.markAssistantProactiveRead().catch(() => {});
        }
      } else {
        sessionStore.setSidebarFlag(
          ASSISTANT_SESSION_ID,
          "unread",
          status.unreadCount > 0,
        );
      }
    } catch {
      // 状态恢复失败不阻塞启动/重连
    }
  }

  function handleWindowFocus(): void {
    windowFocused.value = true;
    // 回到窗口：当前会话仍在面前则视为已读
    clearCurrentSessionUnread();
  }

  function handleWindowBlur(): void {
    windowFocused.value = false;
  }

  /** 前台恢复统一入口：校验当前会话历史 + 校准本地 running 会话。 */
  function resumeForegroundWork(
    reason: string,
    meta: { source: string; startedAt: number; hiddenMs?: number },
  ): void {
    clearCurrentSessionUnread();
    const dispatched = forceReloadCurrentSession(reason, {
      allowResumeCheck: true,
      source: meta.source,
      startedAt: meta.startedAt,
      hiddenMs: meta.hiddenMs,
    });
    // 当前会话已进入 resync 时跳过同轮探针：避免探针先复位未闭合回合，
    // 导致增量校验 turn-changed-during-fetch 被迫回退整页。
    resyncStreamingSessions(dispatched ? currentSessionId.value : undefined);
  }

  function handleVisibilityChange() {
    windowHidden.value = document.hidden;
    if (document.hidden) {
      hiddenAt = Date.now();
      return;
    }
    const startedAt = performance.now();
    const hiddenFor = hiddenAt ? Date.now() - hiddenAt : 0;
    hiddenAt = null;
    // 不再用 15s / 本地 streaming 作为历史校验门限：移动端可能在更短时间内
    // 挂起 Socket 或漏收 running；有缓存树就做一次轻量尾部校验（5s 去抖）。
    resumeForegroundWork(
      `visible after ${Math.round(hiddenFor / 1000)}s hidden`,
      { source: "visible", startedAt, hiddenMs: hiddenFor },
    );
  }

  function handlePageShow(event: Event): void {
    if (document.hidden || !(event as PageTransitionEvent).persisted) return;
    windowHidden.value = false;
    resumeForegroundWork("pageshow restored from bfcache", {
      source: "pageshow",
      startedAt: performance.now(),
    });
  }

  function handleOnline(): void {
    if (document.hidden) return;
    resumeForegroundWork("network online", {
      source: "online",
      startedAt: performance.now(),
    });
  }

  function init() {
    // 初始可见性（后台启动/最小化启动时直接进隐藏态，避免误判为"正在看"）
    windowHidden.value = document.hidden === true;
    if (document.hidden === true) hiddenAt = Date.now();
    // 初始聚焦：后台启动/焦点不在本窗口时同样视为"没在看"
    windowFocused.value =
      typeof document.hasFocus === "function" ? document.hasFocus() : true;
    // 路由变化时更新当前会话 ID
    updateCurrentSessionId();
    void syncAssistantProactiveUnread();
    const stopRouteWatch = router.afterEach(() => updateCurrentSessionId());
    unsubscribers.push(stopRouteWatch);

    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("pageshow", handlePageShow);
    window.addEventListener("online", handleOnline);
    window.addEventListener(SESSION_RESYNC_SETTLED_EVENT, handleSessionResyncSettled);
    window.addEventListener("focus", handleWindowFocus);
    window.addEventListener("blur", handleWindowBlur);

    // === 接收链路常驻(与发送分离) ===
    // 应用启动即建立:唯一 receiver 常驻消费全局 SSE 所有会话事件,
    // 按 sessionId 路由 → 有缓存写缓存 / 无缓存暂存 finish 后事件。
    // 与发送链路(handleSendMessage → apiService.chat)完全独立。
    // 后端进程标识（streamBootId）：变化 = 后端重启，旧进程的内存等待表已清空。
    let lastStreamBootId: string | undefined;
    // 首次建连不做强制重拉（初始加载本身会拉页 + 消费暂存）；之后的重连才代表
    // "可能错过了一段事件"。
    let hasConnectedOnce = false;

    unsubscribers.push(
      // subscribeAll 已声明 HubStreamEvent（WireStreamEvent），chunk 按判别联合收窄
      streamEventHub.subscribeAll((chunk) => {
        const sid = chunk.sessionId;
        if (!sid) return;

        // 记录最后流帧时间（watchdog 判静默用；hub 已按 (baseSeq, chunkSeq) 元组去重）
        lastStreamChunkAt.set(sid, Date.now());

        // 后端重启：清掉上一个进程残留的待批状态（本帧若恰是 ask_requested，
        // 紧随其后的 projectChunk 会重新写入；新进程仍待批的 ask 由补发帧重建）。
        // 注意不能改成"每次建连就清"：同进程重连（网络闪断）时补发会被 hub 按
        // (baseSeq, chunkSeq) 去重丢弃，状态无法重建，清了就把仍可应答的卡片弄丢。
        if (
          chunk.streamBootId &&
          lastStreamBootId &&
          chunk.streamBootId !== lastStreamBootId
        ) {
          sessionStore.clearAllPendingAsks();
        }
        if (chunk.streamBootId) lastStreamBootId = chunk.streamBootId;

        // 压缩失败/取消：瞬态提示（成功由对话区结果卡承载，不额外打扰）
        if (chunk.type === "compression_error") {
          if (chunk.cancelled) {
            toast.info(t("chat.memo.compressCancelled"));
          } else {
            toast.error(
              t("chat.memo.compressFailedDetail", {
                message: chunk.error || chunk.message || "",
              }),
            );
          }
        }
        // live 帧只更新投影与交互状态；logSeq 是发布时的日志位置，
        // 不能证明此前的持久化领域事件均已应用。水位仅由快照或连续领域事件确认。
        projectChunk(sessionStore, sid, chunk);

        // 审批/询问到达 = 有人在等你操作：非当前会话或窗口不活跃（隐藏/失焦）时置未读。
        // 桌面任务栏红点由 useTrayStats 轮询 unread 派生（与侧边栏蓝点/待答胶囊同源）；
        // 当前会话且窗口活跃时不置——用户直接看到交互卡，不打扰。
        // 同值幂等：SSE 补发/重放重复触发无副作用。
        if (chunk.type === "ask_requested") {
          const current = sid === currentSessionId.value;
          if (!current || windowInactive.value) {
            sessionStore.setSidebarFlag(sid, "unread", true);
          }
          const type = chunk.sessionType ?? sessionStore.getSession(sid)?.sessionType;
          if (!chunk.replayed && type !== "sub_agent" && type !== "bot" && type !== "side_chat") {
            notifySound?.("ask", current, windowInactive.value);
          }
        }
      }),
    );

    // === （重）建连补拉：挂起中的交互卡 ===
    //
    // ask_requested 是流帧：页面刷新 / SSE 丢帧后前端拿不到它，而历史重放刻意不重建待答卡片
    // （无从判断该 ask 是否仍在等待）→ 卡片不回来、后端无超时 → 回合永久挂住。
    // 这里每次（重）建连直接读后端等待表补一刀。**只 upsert、不清空**：同进程重连时补发帧
    // 会被 hub 按 (baseSeq, chunkSeq) 去重丢弃，清空会把仍可应答的卡片弄丢（与 streamBootId 分支同一约束）。
    unsubscribers.push(
      apiService.onConnected?.(() => {
        const firstConnect = !hasConnectedOnce;
        hasConnectedOnce = true;
        void syncAssistantProactiveUnread();
        void apiService
          .fetchPendingAsks()
          .then((res) => {
            for (const ask of res?.pending ?? []) {
              if (!ask?.sessionId || !ask.requestId) continue;
              sessionStore.upsertSessionPendingAsk(ask.sessionId, {
                requestId: ask.requestId,
                kind: ask.kind,
                cardKind: ask.cardKind,
                title: ask.title,
                toolCallId: ask.toolCallId,
                toolName: ask.toolName,
                questions: ask.questions ?? [],
              });
              // 断线/刷新期间到达的待答卡同样要点亮红点（非当前会话或窗口不活跃）
              if (
                ask.sessionId !== currentSessionId.value ||
                windowInactive.value
              ) {
                sessionStore.setSidebarFlag(ask.sessionId, "unread", true);
              }
            }
          })
          .catch(() => {
            /* 补拉失败静默：不影响主流程，下一次建连再试 */
          });

        // 队列补偿：断线期间可能错过 queue_updated；重连后补拉当前会话。
        // 各会话计数由连接补发的 queues_snapshot 恢复。
        if (currentSessionId.value) {
          void refreshQueue(currentSessionId.value);
        }

        resyncStreamingSessions();
        // 后台隐藏时不启动历史补拉；首连不做主动历史校验，但仍允许重试当前 dirty
        // 会话（例如首屏 open 已失败）；open 在途时 ChatPanel 会合并而不是抢占。
        if (!document.hidden) {
          forceReloadCurrentSession("stream reconnect", {
            allowResumeCheck: !firstConnect,
            source: firstConnect ? "first-connect" : "reconnect",
            startedAt: performance.now(),
          });
        }
      }) ?? (() => {}),
    );

    // === 连接被判死（polyfill CLOSED，常见于 token 过期 401）===
    // 交给既有鉴权流程：401 → logout/跳登录；网络错误则保留登录态。
    // 延迟到回调里再取 store：node 单测环境没有 localStorage，避免初始化即崩。
    unsubscribers.push(
      apiService.onSessionEventsFatal(() => {
        void useAuthStore().checkAuth();
      }),
    );

    // === 会话 CRUD 事件 ===

    unsubscribers.push(
      apiService.onSessionEvent("session_created", (event) => {
        // 事件先于旧快照应用时，让在途的侧栏对账丢弃重拉
        sessionStore.bumpSidebarEventEpoch();
        if (event.source === apiService.getClientId()) return;
        const { payload } = event;
        if (
          payload?.session?.sessionType === "sub_agent" ||
          payload?.session?.sessionType === "bot" ||
          payload?.session?.sessionType === "side_chat" ||
          payload?.session?.sessionType === "assistant"
        )
          return;
        if (payload?.session) {
          const session = payload.session;
          // 其它窗口/定时任务在全新目录建会话时，后端会把写时注册的目录分组
          // 一起广播；先补进分组缓存，否则本窗口会先把会话归到「通用」桶。
          if (session.projectGroup) {
            useSessionGroupStore().upsertProjectGroup(session.projectGroup);
          }
          if (!sessionStore.getSession(session.id)) {
            sessionStore.setSession(session);
          }
        }
      }),
    );

    unsubscribers.push(
      apiService.onSessionEvent("session_deleted", (event) => {
        sessionStore.bumpSidebarEventEpoch();
        if (event.source === apiService.getClientId()) return;
        const { sessionId } = event;
        sessionStore.removeSession(sessionId);
        sessionStore.clearSidebarState(sessionId);
        // 释放该会话的去重游标与缺口标记（会话删除后不会再收到流事件）
        streamEventHub.cleanup(sessionId);

        if (currentSessionId.value === sessionId) {
          const remainingSessions = Array.from(
            sessionStore.sessionsMap.values(),
          );
          if (remainingSessions.length > 0) {
            router.replace({
              name: "Chat",
              params: { sessionId: remainingSessions[0].id },
            });
          } else {
            router.replace({
              name: "Chat",
              params: { sessionId: NEW_SESSION_ID },
            });
          }
        }
      }),
    );

    unsubscribers.push(
      apiService.onSessionEvent("session_cleared", (event) => {
        // 发起窗口已本地清空并重拉；本事件只用于其他窗口失效
        if (event.source === apiService.getClientId()) return;
        const { sessionId } = event;
        if (!sessionId) return;
        // 服务端日志已整目录删除并重建（seq 从 0 起）：清本窗口的树、事件数组、
        // 已应用水位、待答卡，再丢弃旧代次的去重游标/缺口标记。
        sessionStore.clearSessionMessages(sessionId);
        streamEventHub.cleanup(sessionId);
        // 标脏：当前会话立即触发 resync（树为空 → 直接整页重拉）；
        // 非当前会话 loaded=false，下次打开绕过缓存门禁重拉。
        markSessionHistoryStale(sessionStore, sessionId, {
          source: "session-cleared",
          reason: "session cleared",
          startedAt: performance.now(),
        });
      }),
    );

    unsubscribers.push(
      apiService.onSessionEvent("session_updated", (event) => {
        sessionStore.bumpSidebarEventEpoch();
        if (event.source === apiService.getClientId()) return;
        const { sessionId, payload } = event;
        if (
          payload?.session?.sessionType === "sub_agent" ||
          payload?.session?.sessionType === "bot" ||
          payload?.session?.sessionType === "side_chat" ||
          payload?.session?.sessionType === "assistant"
        )
          return;

        if (payload?.session) {
          const existing = sessionStore.getSession(sessionId);
          if (existing) {
            // 远端可能把会话移入新分组/取消归档/取消置顶：合并时同步扩窗，
            // 否则目标桶窗口已满时会被分页切片藏住。
            sessionStore.mergeSessionWithWindow(payload.session);
          } else {
            sessionStore.setSession(payload.session);
          }
        }

        // 只有后端明确返回了持久化值，才更新排序字段；event.timestamp 只是事件时间。
        if (payload?.session?.lastActiveAt) {
          sessionStore.updateSessionLastActiveTime(
            sessionId,
            payload.session.lastActiveAt,
          );
        }

        if (
          sessionId !== currentSessionId.value ||
          windowInactive.value
        ) {
          sessionStore.setSidebarFlag(sessionId, "unread", true);
        }
      }),
    );

    // === 个人助理主动消息 ===
    unsubscribers.push(
      apiService.onSessionEvent("assistant_proactive_message", (event) => {
        const payload = event.payload as
          | { triggerId?: string; message?: string; messageId?: string }
          | undefined;
        const current = route.name === "Assistant";
        const viewingAssistant = current && !windowInactive.value;
        if (payload?.message?.trim() && !event.payload?.replayed) {
          notifySound?.("assistant", current, windowInactive.value);
        }
        if (viewingAssistant) {
          sessionStore.setSidebarFlag(ASSISTANT_SESSION_ID, "unread", false);
          void apiService
            .markAssistantProactiveRead(payload?.messageId ?? null)
            .catch(() => {});
        } else {
          sessionStore.setSidebarFlag(ASSISTANT_SESSION_ID, "unread", true);
        }
      }),
    );

    // 定时任务可能投递到普通会话，声音只走任务自身终态，独立于系统通知权限。
    unsubscribers.push(
      apiService.onSessionEvent("scheduler_task_finished", ({ payload }) => {
        if (!payload?.taskId || payload.cancelled || payload.replayed) return;
        if (payload.status !== "completed" && payload.status !== "failed") return;
        const current = route.name === "Scheduler" ||
          (!!payload.sessionId && payload.sessionId === currentSessionId.value);
        notifySound?.("scheduler", current, windowInactive.value);
      }),
    );

    // === 用户输入队列事件（M3：服务端权威） ===
    unsubscribers.push(
      apiService.onSessionEvent("queue_updated", (event) => {
        const snapshot = event.payload as unknown as UserQueueSnapshot;
        if (snapshot?.items) {
          sessionStore.applyQueueSnapshot(event.sessionId, snapshot);
        }
      }),
    );

    unsubscribers.push(
      apiService.onSessionEvent("queues_snapshot", (event) => {
        const counts = (event.payload?.counts ?? {}) as Record<string, number>;
        sessionStore.setQueueCounts(counts);
      }),
    );

    // === 连接补发起点：缺口判定 ===
    //
    // 后端在补发前缀的第一帧（connected）里带上各活跃流 buffer 首帧的传输位置。
    // 起点 baseSeq 越过本地游标的 baseSeq = 本次补发没有覆盖我缺的那段
    // （缓冲区滚动 / cleanup 后起点前移），中间可能丢了落库事件：
    // 让当前会话改走整页重拉，由快照重新确认已应用水位。
    unsubscribers.push(
      apiService.onSessionEvent("connected", (event) => {
        const positions = event.payload?.streamPositions;
        if (!Array.isArray(positions)) return;
        streamEventHub.noteCatchupPositions(positions);
        const sid = currentSessionId.value;
        if (sid && streamEventHub.hasPendingGap(sid)) {
          markSessionHistoryStale(sessionStore, sid, {
            source: "catchup-gap",
            reason: "stream catch-up gap",
            startedAt: performance.now(),
          });
        }
      }),
    );

    // === 流式状态事件 ===

    unsubscribers.push(
      apiService.onSessionEvent("stream_status_changed", (event) => {
        const { sessionId, payload } = event;
        const status = payload?.status;
        const ownSource = event.source === apiService.getClientId();
        const sessionType = payload?.sessionType ?? payload?.session?.sessionType;
        // 辅助对话（side_chat）与子代理/Bot 同属"旁支会话"：
        // 写流状态（标签/面板据此派生运行态），但不驱动主侧栏 working/unread/托盘。
        const isSubOrBot =
          sessionType === "sub_agent" ||
          sessionType === "bot" ||
          sessionType === "side_chat" ||
          sessionType === "assistant";

        // 统一写流状态(子 Agent 也写——概览"子代理"区/侧边栏标签据此派生运行状态)
        sessionStore.setStreamStatus(
          sessionId,
          status === "running" ? "running" : status === "completed" ? "completed" : "error",
        );

        // isStreaming 由实际流状态驱动(修复:旧订阅模式曾盲置 true 且不置回,
        // 导致打开每个会话都显示流式当中):running → true,completed/error → false。
        sessionStore.setSessionIsStreaming(sessionId, status === "running");

        // 终态 + 本地仍有未闭合回合 = 终态到达但内容帧缺失（后台/断线期间完成，
        // 或连接补发重放的终态）。此时除了复位瞬态，还必须校准并失效历史触发整页重拉。
        // 正常实时终态不能用 isStreaming 判据（到达时仍为 true，会误重拉）。
        // 重连补发的墓碑(replayed)则说明该回合在断线/后台期间结束：即使本地回合态
        // 已被其他路径复位，只要仍有缓存树就必须失效历史，避免旧内容一直留在缓存。
        const replayedTerminal =
          status !== "running" && payload?.replayed === true;
        const shouldInvalidateHistory = status !== "running" && (
          hasOpenTurn(sessionId) ||
          (replayedTerminal && hasCachedTurns(sessionStore, sessionId))
        );

        // 回合级瞬态兜底复位（必须在 isSubOrBot return 之前）：流终止(completed/user_cancel/error)时,
        // 即使 turn_end 事件因连接中断丢失,也确保回合不卡在"正在流式中"。会话级 isStreaming
        // 已在上面统一复位(输入框恢复),子代理/bot 的回合级瞬态若不在此一并复位,
        // 其 TurnItem 会与输入框状态脱节——永久显示流式中、动画不消失。
        if (status !== "running") {
          if (shouldInvalidateHistory) {
            // 统一校准：瞬态/侧栏/待答卡 + 历史失效（ChatPanel 立即强制重拉）
            reconcileStoppedStream(sessionStore, sessionId, status, {
              source: replayedTerminal ? "replayed-terminal" : "stream-terminal",
            });
          } else {
            resetSessionTurnsTransientState(sessionStore, sessionId);
            // 会话级交互卡兜底：流已终止 → 不可能仍有等待中的 ask（ask 阻塞期间流保持 running），
            // 防 SSE 掉线期间错过 ask_resolved 后卡片残留。
            sessionStore.clearSessionPendingAsks(sessionId);
          }
        }

        // 子代理/机器人:tab 状态由 ChatPage watch store 派生,不处理侧边栏/队列/会话对象
        if (isSubOrBot) return;

        // 主会话的流状态变化也算侧栏代际：在途 reconcile 若在事件前发起，
        // 其快照可能没有刚写入的 lastActiveAt/isStreaming，必须丢弃重拉。
        sessionStore.bumpSidebarEventEpoch();

        // 主会话:侧边栏"工作中"(后端确认 running 才显示)
        sessionStore.setSidebarFlag(sessionId, "working", status === "running");

        // 未读：切走或窗口不活跃（隐藏/失焦）时点亮。
        // 自身流只在终态 completed/error 提醒——running 由 working 表达，
        // user_cancel 是用户主动中止，不打扰；非自身流保持 running/终态都置。
        const terminalUnread = status === "completed" || status === "error";
        const away =
          sessionId !== currentSessionId.value || windowInactive.value;
        if (away && (!ownSource || terminalUnread)) {
          sessionStore.setSidebarFlag(sessionId, "unread", true);
        }
        // 只在实时回合结束时决定是否响铃；本窗口发起的回合也要在 source 过滤前处理。
        if (terminalUnread && !replayedTerminal && payload?.kind !== "maintenance" && !payload?.scheduled) {
          notifySound?.(status, sessionId === currentSessionId.value, windowInactive.value);
        }

        // 仅使用后端刚写入 SQLite 的活跃时间，不用事件时间推导排序状态。
        if (status === "running" && payload?.lastActiveAt) {
          sessionStore.updateSessionLastActiveTime(
            sessionId,
            payload.lastActiveAt,
          );
        }

        // 忽略自身发起的流(不更新会话对象/补拉；未读已在上方按切走/隐藏 + 终态处理)
        if (ownSource) return;

        if (status === "running") {
          if (payload?.session) {
            if (sessionStore.getSession(sessionId)) {
              sessionStore.mergeSessionWithWindow(payload.session);
            } else {
              sessionStore.setSession(payload.session);
            }
          } else if (!sessionStore.getSession(sessionId)) {
            // 事件不带会话快照：本地又没加载过该历史会话 → 补拉一次并插入，
            // 否则它永远不会出现在侧栏（消息活动不 bump 修订号）。
            hydrateSidebarSession(sessionId);
          }
        }

        // 新会话对象已由后端快照合并；排序只接受明确的权威 lastActiveAt。
        if (payload?.lastActiveAt) {
          sessionStore.updateSessionLastActiveTime(
            sessionId,
            payload.lastActiveAt,
          );
        }
      }),
    );

    // 流静默 watchdog：覆盖 onConnected/visibilitychange 之外的丢终态路径
    // （如半开连接期间事件静默丢失）。探测无害化设计，详见 probeStreamingSession。
    startStreamWatchdog();
  }

  /**
   * 补拉指定会话的队列快照。
   *
   * 用于打开会话 / SSE 重连：后端不重放历史 queue_updated，
   * 错过时以本次全量快照为准（revision/epoch 会丢弃更旧的响应）。
   */
  async function refreshQueue(sessionId: string): Promise<void> {
    try {
      const snapshot = await apiService.fetchSessionQueue(sessionId);
      if (snapshot) {
        sessionStore.applyQueueSnapshot(sessionId, snapshot);
      }
    } catch {
      /* 补拉失败静默：队列事件/下一次重连会再同步 */
    }
  }

  function cleanup() {
    document.removeEventListener("visibilitychange", handleVisibilityChange);
    window.removeEventListener("pageshow", handlePageShow);
    window.removeEventListener("online", handleOnline);
    window.removeEventListener(SESSION_RESYNC_SETTLED_EVENT, handleSessionResyncSettled);
    window.removeEventListener("focus", handleWindowFocus);
    window.removeEventListener("blur", handleWindowBlur);
    if (streamWatchdogTimer) {
      clearInterval(streamWatchdogTimer);
      streamWatchdogTimer = null;
    }
    lastStreamChunkAt.clear();
    lastProbeAt.clear();
    lastForceReloadAt.clear();
    hiddenAt = null;
    for (const unsub of unsubscribers) {
      try {
        unsub();
      } catch {
        // ignore
      }
    }
    unsubscribers.length = 0;
  }

  return {
    init,
    cleanup,
    refreshQueue,
  };
}
