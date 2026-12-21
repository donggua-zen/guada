/**
 * JSONL 持久化 — 消息服务（事件溯源三事件模型）
 *
 * 实现 IMessageStore，底层由 `MessageEventLog`（默认 JsonlBackend）+ Replayer 驱动。
 * 换存储后端（数据库/HTTP）**不产生第二套实现**：seq 分配、折叠、快照、写互斥
 * 这些业务语义都留在这里，只有「介质」被端口抽象掉。
 *
 * 回放产出扁平消息 surface（MessageNode IS-A Message，即可视消息序列）：
 * - LLM 链路（缓存折叠）：applyCompressionPrune 默认 true（压缩裁剪就地应用省 token）；
 *   compaction 遮蔽前缀移除 + 摘要置消息头
 * - 读原文场景（编辑定位/搜索）：applyCompressionPrune=false（压缩裁剪不应用）
 * 前端展示不在此列：前端拉事件页后用 streamProjector 自折叠，compaction 只标记不移除消息。
 */
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  foldEvents,
  createInitialState,
  goalChangeError,
} from './replayer';
import {
  BaseEvent,
  OccupancyAnchor,
  ReplayState,
  GoalChangeData,
  GoalFoldState,
  AskAskedData,
  AskAnsweredData,
  SessionModeChangedData,
  SubAgentLinkData,
  TurnRetryData,
  ContextWindowChangedData,
  ContextStatsData,
  CompactionDegradationData,
  CompactionErrorData,
  CompactionResultData,
  ImportCompactionPoint,
  ThinkingPruneData,
  ToolImagePruneData,
  Envelope,
  StepStartData,
  StepEndData,
} from './types';
import { MESSAGE_EVENT_LOG, PendingEvent } from './event-log.port';
import type { MessageEventLog } from './event-log.port';
import { generateOrderedMessageId } from '../utils/ordered-id.util';
import { isVisionImageMediaType } from '../utils/media-type.util';
import { SYNTHETIC_TOOL_INTERRUPTED_TEXT } from '../utils/tool-pairing.util';
import { CorruptSessionLogError, GoalStateError } from './errors';
import type {
  Turn,
  Message,
  ContentBlock,
  FileRef,
  MessageSource,
} from '../types/conversation.types';
import {
  IMessageStore,
  ContextLoadParams,
  TurnFinish,
  TokenBreakdown,
} from './message-store.interface';

/** LLM 链路折叠：默认选项即 applyCompressionPrune=true（压缩裁剪就地应用） */

@Injectable()
export class JsonlMessageService implements IMessageStore {
  private readonly logger = new Logger(JsonlMessageService.name);
  /**
   * 会话回放状态缓存：TTL 超时机制（无 LRU 上限）。
   * - 访问（getState）与写入（增量 fold）即续期 lastActiveAt
   * - 超过 CACHE_TTL_MS 未活动 → 惰性过期（cacheGet 命中检查）+ 周期清扫逐出
   * - 逐出后磁盘快照每轮最新，冷加载 = 快照 + 跨卷增量，重载便宜
   * 设计取舍：活跃会话数量少（≤10），峰值重建为短暂占用，故不加数量上限（此前固定 8 的
   * LRU 会与真实活跃度脱节——冷的占坑挤掉热的导致抖动）。
   */
  private stateCache = new Map<string, { state: ReplayState; lastActiveAt: number }>();
  /**
   * 本进程内已冷加载过的会话（冷加载收口只在该进程对某会话的**首次**加载时执行）。
   * 为什么需要这个门：rebuildState 不只在进程启动时触发——stateCache 的 30 分钟 TTL
   * 过期会在进程存活期间重建，此时可能有在途回合（活跃写路径），无条件收口会把正常
   * 进行的回合误判为中断并闭合。而进程刚启动时的首次加载不存在在途回合，语义安全。
   */
  private coldLoadedSessions = new Set<string>();
  /** 缓存 TTL：30 分钟未活动即逐出（写入即续期，进行中的长对话不会误逐） */
  private static CACHE_TTL_MS = 30 * 60 * 1000;
  /** 周期清扫间隔（远小于 TTL，及时释放停更会话内存） */
  private static readonly CACHE_SWEEP_INTERVAL_MS = 60 * 1000;
  private cacheSweepTimer?: ReturnType<typeof setInterval>;
  /** ensureSession 串行化队列：同一会话的并发 ensure 排队执行，消除"检查-创建"之间的 TOCTOU 窗口 */
  private ensureChains = new Map<string, Promise<void>>();
  /**
   * 每会话写互斥队列：构建事件（不带 seq）→ 后端原子分配 seq 并落盘 →
   * 游标推进（applyToCache）必须整体原子。任何两个并发写入方
   * （如 workflow 尾事件与父循环 tool/result）若各自读游标会分配出重复 seq——
   * 重复 seq 会被加载端连续性校验判为损坏，会话永久无法加载。
   * seq 由 `MessageEventLog.appendEvents` 在介质侧原子分配，本队列保证同一会话
   * 的「构建→落盘→折叠」不交错。
   * 与 ensureChains 同款排队模式：公开写方法经 runExclusive 排队，错误仍抛给各自调用方。
   */
  private writeChains = new Map<string, Promise<unknown>>();

  constructor(
    @Inject(MESSAGE_EVENT_LOG) private readonly backend: MessageEventLog,
  ) {
    // 周期清扫过期缓存（unref：不阻止进程退出，jest/脚本可正常结束）
    this.cacheSweepTimer = setInterval(() => this.sweepExpiredCache(), JsonlMessageService.CACHE_SWEEP_INTERVAL_MS);
    this.cacheSweepTimer.unref();
  }

  /** 模块销毁时停止清扫定时器 */
  async onModuleDestroy(): Promise<void> {
    if (this.cacheSweepTimer) {
      clearInterval(this.cacheSweepTimer);
      this.cacheSweepTimer = undefined;
    }
  }

  // ─── 内部工具 ───

  /**
   * 读缓存：命中且未过期 → 续期 lastActiveAt 并返回折叠态；
   * 过期 → 删除并视为未命中（下次冷加载重建）。
   */
  private cacheGet(sessionId: string): ReplayState | undefined {
    const entry = this.stateCache.get(sessionId);
    if (entry === undefined) return undefined;
    const now = Date.now();
    if (now - entry.lastActiveAt > JsonlMessageService.CACHE_TTL_MS) {
      // 惰性过期：访问时发现超时即逐出
      this.stateCache.delete(sessionId);
      return undefined;
    }
    entry.lastActiveAt = now; // 访问续期
    return entry.state;
  }

  /**
   * 写缓存（无数量上限；TTL 由 cacheGet 惰性与周期清扫兜底）。
   */
  private cacheSet(sessionId: string, state: ReplayState): void {
    this.stateCache.set(sessionId, { state, lastActiveAt: Date.now() });
  }

  /** 周期清扫：逐出超过 TTL 未活动的会话（释放停更会话内存） */
  private sweepExpiredCache(): void {
    const ttl = JsonlMessageService.CACHE_TTL_MS;
    const now = Date.now();
    for (const [sessionId, entry] of this.stateCache) {
      if (now - entry.lastActiveAt > ttl) {
        this.stateCache.delete(sessionId);
      }
    }
  }

  /**
   * 写后增量应用:若该会话已有缓存,直接在缓存上 fold 新事件(与全量重建折叠逻辑一致),
   * 不删缓存;若当前无缓存,直接落盘即可(不建缓存,等下次读时重建)。
   * 外部修改日志文件不允许,缓存状态 = 磁盘已 fold 状态,无需对齐校验。
   */
  private applyToCache(sessionId: string, events: BaseEvent[]): void {
    const cached = this.cacheGet(sessionId);
    if (cached === undefined) return;
    foldEvents(events, cached);
  }

  private async getState(sessionId: string, force = false): Promise<ReplayState> {
    if (!force) {
      const cached = this.cacheGet(sessionId);
      if (cached !== undefined) return cached;
    }
    const state = await this.rebuildState(sessionId);
    this.cacheSet(sessionId, state);
    return state;
  }

  /**
   * 写入前置：确保回放态已就绪且「首次冷加载收口」已发生。
   *
   * 为什么写路径必须先调它：收口逻辑（`closeInterruptedTurn`）只在进程对该会话的
   * **首次** `rebuildState` 时执行。旧实现里每次写入都先 `getNextSeq()` → `getState()`，
   * 天然把这次冷加载发生在「写入之前」；seq 改由后端分配后这条隐式路径消失，
   * 若首次 `getState` 发生在「已开了回合、还没写 finish」的中间态，收口会把
   * 在途回合误判为中断并补写一条 `turn/finish(interrupted)`——历史里出现两条 finish。
   *
   * 因此所有公开写方法在构建事件前都要先 await 一次本方法（幂等、命中缓存即返回）。
   */
  private async ensureReplayReady(sessionId: string): Promise<void> {
    await this.getState(sessionId);
  }

  /**
   * 恢复路径：有快照 → 快照 + 跨卷增量（snapshotSeq+1 起）；无快照/衔接不符 → 全量重放。
   * 快照每轮结束（turn/finish 落盘后）写入，与分卷解耦：
   * - 增量可能跨多个分卷（快照 seq 落后于分卷边界时按 manifest 段范围跨卷定位）
   * - 空增量 = 快照即最新（无后续事件，直接采用快照态）
   * - 衔接校验（首条 === snapshotSeq+1）失败 → 全量回退（快照丢失/日志截断/段文件缺失兜底）
   * - 快照形状守卫：旧格式（turns 形状/非扁平面）快照 → 全量重放（数据重新转换导入，不做兼容迁移）
   * 冷加载先修复活跃段 torn 尾（坏行截断 + 合成 interrupted），保证后续增量读取 seq 连续。
   */
  private async rebuildState(sessionId: string): Promise<ReplayState> {
    // 首次加载标记必须在任何 append/fold 之前置位：收口过程中会经
    // getNextSeq → getState → rebuildState 递归回到这里，靠该标记止步（否则无限递归）。
    const firstLoadInProcess = !this.coldLoadedSessions.has(sessionId);
    this.coldLoadedSessions.add(sessionId);

    // 先修复活跃段 torn 尾（seq 缺口 → 抛 CorruptSessionLogError，fail-fast）
    await this.repairActiveSegmentIfNeeded(sessionId);

    const state = await this.readStateFromSnapshotOrReplay(sessionId);

    // 冷加载收口：事件流本身完整、但停在「回合未闭合」的干净中断点（进程被杀在两次
    // append 之间、结果批未落盘等）——此时 torn 尾修复不触发，历史会停在
    // assistant(有 tool_calls) 缺 tool 消息的形状上，此后每次请求都被上游 400。
    // 与 torn 尾修复共用收口逻辑（补齐未配对调用 + 闭合回合），修复结果落盘并反映到折叠态。
    if (firstLoadInProcess && state.currentTurnId) {
      const closeEvents = await this.closeInterruptedTurn(sessionId, state);
      if (closeEvents.length > 0) foldEvents(closeEvents, state);
    }
    return state;
  }

  /** 快照 + 跨卷增量（衔接校验失败回退全量重放） */
  private async readStateFromSnapshotOrReplay(
    sessionId: string,
  ): Promise<ReplayState> {
    // 快照是可选能力：无此能力的驱动（数据库/HTTP）直接全量重放。
    const snapshot = this.backend.snapshot
      ? await this.backend.snapshot.read(sessionId)
      : null;
    if (!snapshot) {
      const events = await this.backend.getAllEvents(sessionId);
      return foldEvents(events, createInitialState());
    }
    // 形状守卫：旧 version 快照（turns 形状）→ 回退全量重放。
    // goal 是后续新增字段：现存快照都产生于 goal 事件存在之前，缺字段天然等价
    // 「无目标」，无需 bump 快照版本、也无需回退重放。
    const snapshotState = snapshot.state as Partial<ReplayState> | null;
    if (!snapshotState || !Array.isArray(snapshotState.messages)) {
      this.logger.warn(
        `[jsonl] snapshot shape mismatch for ${sessionId} (legacy turns format), fallback full replay`,
      );
      const events = await this.backend.getAllEvents(sessionId);
      return foldEvents(events, createInitialState());
    }
    snapshotState.goal ??= null;
    snapshotState.goalFailure ??= null;
    // 快照 + 跨卷增量（首条 session/rotate 由 replayer no-op 忽略）
    const tail = await this.backend.readEvents(
      sessionId,
      snapshot.snapshotSeq + 1,
    );
    if (tail.length === 0) {
      // 快照即最新：无后续事件，直接采用快照折叠态
      return snapshotState as ReplayState;
    }
    const first = tail[0];
    if (first.seq !== snapshot.snapshotSeq + 1) {
      // 衔接校验失败（快照过期/日志被清理/段缺失）：回退全量重放
      this.logger.warn(
        `[jsonl] snapshot seq mismatch for ${sessionId} (expected ${snapshot.snapshotSeq + 1}, got ${first.seq}), fallback full replay`,
      );
      const events = await this.backend.getAllEvents(sessionId);
      return foldEvents(events, createInitialState());
    }
    return foldEvents(tail, snapshotState as ReplayState);
  }

  /**
   * 冷加载前修复活跃段 torn 尾。
   *
   * 判定（整消息粒度语义）：
   * - 坏行（JSON.parse 失败）→ 可修复：坏行前 seq 连续即无损（顺序写入），
   *   截断到最后一个完整行 + 若有未闭合回合合成 turn/finish(interrupted)
   * - seq 缺口（parse 成功但跳号）→ 抛 CorruptSessionLogError：整消息粒度下
   *   缺口 = 中间事件物理丢失，无法安全修复，拒绝加载（fail-fast）
   * 仅冷加载（无活跃写）路径调用；修复后文件干净、幂等。
   *
   * 无 `maintenance` 能力的驱动（数据库事务/HTTP 原子写入）天然不会出现 torn 尾，直接跳过。
   */
  private async repairActiveSegmentIfNeeded(sessionId: string): Promise<void> {
    const maintenance = this.backend.maintenance;
    if (!maintenance?.repair) return;

    const { events, truncateTo, gap } = await maintenance.repair(sessionId);
    if (gap) {
      const detail =
        gap.got < gap.expected
          ? `seq 重复/回退（期望 ${gap.expected}，实际 ${gap.got}）`
          : `seq 缺口（期望 ${gap.expected}，实际 ${gap.got}）`;
      throw new CorruptSessionLogError(
        `会话 ${sessionId} 日志损坏：活跃段存在${detail}。整消息粒度下 seq 不连续=数据损坏，拒绝加载。`,
        { sessionId, expectedSeq: gap.expected, gotSeq: gap.got },
      );
    }
    if (truncateTo == null) return; // 无 torn 尾

    this.logger.warn(
      `[jsonl] torn tail detected for ${sessionId}: truncating to ${truncateTo} bytes (${events.length} intact events)`,
    );

    // 1. 物理截断活跃段（同步内存 endSeq/bytes）
    const lastSeq = events.length > 0 ? events[events.length - 1].seq : -1;
    if (maintenance.truncate) {
      await maintenance.truncate(sessionId, truncateTo, lastSeq, truncateTo);
    }

    // 2. 未闭合回合 → 合成 tool 错误结果 + turn/finish(interrupted)（append 走正常写路径：落盘 + 增量 fold 缓存）
    const state = foldEvents(events, createInitialState());
    await this.closeInterruptedTurn(sessionId, state);
  }

  /**
   * 收口未闭合回合（torn 尾修复与冷加载收口共用）。
   *
   * 为未配对的 tool-call 合成显式错误结果，使恢复后的
   * transcript 配对平衡（模型看到「被中断的工具 = 错误结果」，自行决定是否只读/幂等重试），
   * 再写 turn/finish(interrupted) 闭合回合。
   *
   * 两类残骸共用本逻辑：torn 尾（事件流被截断）与干净中断点（事件流完整但停在两次
   * append 之间）——对配对与回合闭合的要求完全相同。
   *
   * seq 基准取一次后顺序递增：冷加载语义下无并发写者，与 beginTurnInternal 同款做法。
   *
   * @returns 已落盘的事件（调用方按需 fold 进自己的折叠态）
   */
  private async closeInterruptedTurn(
    sessionId: string,
    state: ReplayState,
  ): Promise<BaseEvent[]> {
    if (!state.currentTurnId) return [];
    const turnId = state.currentTurnId;

    const pending: PendingEvent[] = [];
    const currentTurnMessages = state.messages.filter((n) => n.turnId === turnId);
    if (currentTurnMessages.length > 0) {
      const paired = new Set<string>();
      for (const m of currentTurnMessages) {
        if (m.role !== 'tool') continue;
        for (const b of m.content) {
          if (b.type === 'tool-result') paired.add(b.toolCallId);
        }
      }
      for (const m of currentTurnMessages) {
        if (m.role !== 'assistant') continue;
        for (const b of m.content) {
          if (b.type !== 'tool-call' || paired.has(b.toolCallId)) continue;
          pending.push({
            type: 'tool/result',
            time: Date.now(),
            data: {
              messageId: generateOrderedMessageId('m'),
              toolCallId: b.toolCallId,
              name: b.name,
              content: SYNTHETIC_TOOL_INTERRUPTED_TEXT,
              isError: true,
              metadata: {},
            },
          });
        }
      }
    }
    pending.push({
      type: 'turn/finish',
      time: Date.now(),
      data: {
        turnId,
        finishReason: 'interrupted',
      },
    });

    // 整批一次追加：后端连续分配 seq，闭合事件与合成结果相邻落盘
    const appended = await this.appendBatch(sessionId, pending);
    this.logger.warn(
      `[jsonl] synthesized interrupted turn close for ${sessionId} turn=${turnId} ` +
        `(${appended.length - 1} synthesized tool/result, reason=interrupted)`,
    );
    return appended;
  }

  /**
   * 修复当前未闭合回合末尾的悬空 tool-call（命中「配对非法」上游错误后的自愈入口）。
   *
   * 只修**回合末条 assistant 消息**上的悬空调用，两条约束决定：
   * - 归属：消息事件按当前回合游标归入，补写的 tool/result 必须落在这个回合里才对；
   * - 相邻：事件只能追加在末尾，只有「悬空调用属于末条消息」时补写结果才紧邻调用，
   *   否则结果会隔在别的消息之后（对严格上游仍是非法形状）。
   * 已闭合回合里的悬空调用在此无法安全补写（会被折叠忽略或错归到当前回合），
   * 那类残骸由请求侧 tool-pairing.guard 在出站视图里就地补占位结果。
   *
   * @returns 补写的合成结果条数（0 = 无开放回合或无悬空调用）
   */
  async repairDanglingToolCalls(sessionId: string): Promise<number> {
    return this.runExclusive(sessionId, async () => {
      const state = await this.getState(sessionId);
      const turnId = state.currentTurnId;
      if (!turnId) return 0;
      const last = state.messages[state.messages.length - 1];
      if (!last || last.role !== 'assistant' || last.turnId !== turnId) return 0;
      // 被流恢复丢弃的 attempt 不进上下文，不能为它的残缺工具补 result
      // （否则会留下孤儿 tool 消息，出站时又要再被配对守卫删除）。
      if (last.metadata?.excludedFromContext === true) return 0;

      const paired = new Set<string>();
      const dangling: Array<{ toolCallId: string; name: string }> = [];
      for (const message of state.messages) {
        if (message.turnId !== turnId || message.role !== 'tool') continue;
        for (const block of message.content) {
          if (block.type === 'tool-result') paired.add(block.toolCallId);
        }
      }
      for (const block of last.content) {
        if (block.type !== 'tool-call' || paired.has(block.toolCallId)) continue;
        if (dangling.some((d) => d.toolCallId === block.toolCallId)) continue;
        dangling.push({ toolCallId: block.toolCallId, name: block.name });
      }
      if (dangling.length === 0) return 0;

      const events: PendingEvent[] = [];
      for (const call of dangling) {
        events.push({
          type: 'tool/result',
          time: Date.now(),
          data: {
            messageId: generateOrderedMessageId('m'),
            toolCallId: call.toolCallId,
            name: call.name,
            content: SYNTHETIC_TOOL_INTERRUPTED_TEXT,
            isError: true,
            metadata: {},
          },
        });
      }
      await this.appendBatch(sessionId, events);
      this.logger.warn(
        `[jsonl] repaired ${dangling.length} dangling tool call(s) on open turn ${turnId} of ${sessionId} ` +
          `(calls=${dangling.map((d) => d.toolCallId).join(',')})`,
      );
      return dangling.length;
    });
  }

  /**
   * 分卷判断（由 ISessionContext.persist 调用）：活跃段超体积阈值 → 归档开新段。
   * 无 `maintenance.compact` 能力的驱动（数据库/HTTP）实现为 no-op。
   */
  async maybeSplit(sessionId: string): Promise<void> {
    return this.runExclusive(sessionId, async () => {
      await this.backend.maintenance?.compact?.(sessionId);
    });
  }

  /**
   * 每轮结束写快照：当前 LLM 折叠态 + 最新 seq（= turn/finish 落盘后的 lastProcessedSeq）。
   * 写失败仅告警（保留旧快照；manifest.snapshot 不更新），下次轮末自愈。
   * 无 `snapshot` 能力的驱动（数据库/HTTP）跳过——它们冷加载本就走全量读。
   */
  private async maybeSnapshot(sessionId: string): Promise<void> {
    const snapshot = this.backend.snapshot;
    if (!snapshot) return;
    try {
      const state = await this.getState(sessionId);
      await snapshot.write(sessionId, state.lastProcessedSeq, state);
    } catch (e: any) {
      this.logger.warn(
        `[jsonl] snapshot write failed for ${sessionId}: ${e?.message ?? e}`,
      );
    }
  }

  /**
   * 懒创建语义：会话目录不存在则创建（新会话/断点恢复前调用）。
   * 与 DB 会话元数据解耦：存储层只关心事件日志是否就绪。
   * 并发安全：同一会话的并发 ensure 排队串行执行，拿到队列后二次 hasSession 检查。
   * 否则新会话首屏并行请求会在 manifest 落盘前同时通过检查，写出两条 session/init(seq=0)，
   * 重复 seq 会被连续性校验判为缺口，会话永久无法加载。
   */
  async ensureSession(
    sessionId: string,
    meta?: { title?: string | null },
  ): Promise<void> {
    const prev = this.ensureChains.get(sessionId) ?? Promise.resolve();
    // 前序结果就地吞掉（成功/失败都不阻断本任务）；错误仍会抛给各自的调用方
    const task = prev.catch(() => {}).then(async () => {
      // 排队拿到"锁"后二次检查：前一个排队者可能刚刚创建完成
      if (await this.backend.hasSession(sessionId)) return;
      await this.backend.createSession(sessionId, meta);
    });
    const tail = task.catch(() => {});
    this.ensureChains.set(sessionId, tail);
    try {
      await task;
    } finally {
      // 仍是链尾（无新排队者）时清理条目，避免 Map 无限增长
      void tail.then(() => {
        if (this.ensureChains.get(sessionId) === tail) {
          this.ensureChains.delete(sessionId);
        }
      });
    }
  }

  /** 该会话最后一条已落盘事件的 seq（广播/增量同步去重游标） */
  async getLastProcessedSeq(sessionId: string): Promise<number> {
    const state = await this.getState(sessionId);
    return state.lastProcessedSeq;
  }

  /**
   * 当前折叠视图的最新占用锚点（provider usage / 压缩纠正值）。
   * 与 loadContext 共用同一回放态缓存；旧快照无该字段 → null（调用方回退 usage 口径）。
   */
  async getOccupancyAnchor(sessionId: string): Promise<OccupancyAnchor | null> {
    const state = await this.getState(sessionId);
    return state.occupancyAnchor ?? null;
  }

  /**
   * 会话目标折叠态：与 loadContext 共用同一回放态缓存（热路径 O(1)）。
   * 旧快照无 goal 字段 → 无目标；lastSeq 供前端防晚到响应覆盖。
   */
  async getGoalState(sessionId: string): Promise<GoalFoldState> {
    const state = await this.getState(sessionId);
    return {
      goal: state.goal ?? null,
      lastSeq: state.lastProcessedSeq,
      failure: state.goalFailure ?? null,
    };
  }

  /**
   * 追加 goal/change（**唯一事实源**）。
   *
   * CAS 门在 runExclusive 临界区内整体完成「读折叠态 → 校验期望版本 → 预检状态迁移
   * → 追加 → 增量 fold」。runExclusive 的注释明确「读取不走锁」，所以读必须放在锁内，
   * 否则两个窗口 / 异步 verifier 会各自读到旧状态再先后写入。
   *
   * 预检复用 replayer 的 goalChangeError：非法迁移绝不落盘（落盘会毒化折叠态，
   * 后续每次重放都记 goalFailure）。写失败不推进状态——日志是唯一事实源。
   */
  async appendGoalChange(
    sessionId: string,
    data: GoalChangeData,
    options?: { expectedRevision?: number; expectedGoalId?: string },
  ): Promise<{ seq: number; revision: number }> {
    return this.runExclusive(sessionId, async () => {
      const state = await this.getState(sessionId);
      if (state.goalFailure) {
        throw new GoalStateError(
          `goal state is corrupt for ${sessionId}: ${state.goalFailure}`,
          'GOAL_STATE_CORRUPT',
        );
      }
      const current = state.goal ?? null;
      const currentRevision = current?.revision ?? 0;
      if (
        options?.expectedRevision !== undefined &&
        options.expectedRevision !== currentRevision
      ) {
        throw new GoalStateError(
          `stale goal revision for ${sessionId}: expected ${options.expectedRevision}, current ${currentRevision}`,
          'GOAL_STALE_REVISION',
        );
      }
      if (
        options?.expectedGoalId !== undefined &&
        current?.goalId !== options.expectedGoalId
      ) {
        throw new GoalStateError(
          `stale goalId for ${sessionId}: expected ${options.expectedGoalId}, current ${current?.goalId ?? 'none'}`,
          'GOAL_STALE_REVISION',
        );
      }
      const error = goalChangeError(state, data);
      if (error) {
        throw new GoalStateError(
          `invalid goal change for ${sessionId}: ${error}`,
          'GOAL_INVALID_TRANSITION',
        );
      }
      const finalized = await this.append(sessionId, {
        type: 'goal/change',
        time: Date.now(),
        data: {
          operation: data.operation,
          goal: data.goal,
          ...(data.clearedGoalId === undefined ? {} : { clearedGoalId: data.clearedGoalId }),
          ...(data.reason === undefined ? {} : { reason: data.reason }),
        },
      });
      return { seq: finalized.seq, revision: data.goal?.revision ?? 0 };
    });
  }

  /**
   * 个人助理「新对话」边界。
   *
   * 在会话级写锁内追加 `assistant/segment`，由 replayer 清空模型可见态；
   * 当前段没有任何消息时直接返回 noop，避免用户连点产生一串空边界。
   */
  async startAssistantSegment(
    sessionId: string,
  ): Promise<{ seq: number; segmentId: string; noop?: boolean }> {
    return this.runExclusive(sessionId, async () => {
      await this.ensureReplayReady(sessionId);
      const state = await this.getState(sessionId);
      if (state.messages.length === 0) {
        return {
          seq: state.lastProcessedSeq,
          segmentId: '',
          noop: true,
        };
      }
      const segmentId = generateOrderedMessageId('m');
      const finalized = await this.append(sessionId, {
        type: 'assistant/segment',
        time: Date.now(),
        data: {
          segmentId,
          createdAt: new Date().toISOString(),
          mode: 'segment',
        },
      });
      return { seq: finalized.seq, segmentId };
    });
  }

  /**
   * 每会话写互斥：任务排队串行执行（仅覆盖写入路径）。
   * 读取（getState/getLastProcessedSeq/事件页）不走锁——它们只读缓存/磁盘，
   * 与游标推进无竞争。锁内禁止再调用公开写方法（会排队死锁），
   * 内部只允许调用 getNextSeq/append/appendEvents 等无锁私有原语。
   */
  private runExclusive<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.writeChains.get(sessionId) ?? Promise.resolve();
    // 前序结果就地吞掉（成功/失败都不阻断本任务）；错误仍会抛给各自的调用方
    const tail = prev.then(task, task);
    // 链上传播的是吞错版本，Map 里只保留尾指针；仍是链尾时清理条目避免 Map 无限增长
    const stored = tail.then(
      () => {},
      () => {},
    );
    this.writeChains.set(sessionId, stored);
    void stored.then(() => {
      if (this.writeChains.get(sessionId) === stored) {
        this.writeChains.delete(sessionId);
      }
    });
    return tail;
  }

  /**
   * 无锁私有原语：仅限 runExclusive 持有者的内部路径或冷加载修复路径
   * （repairActiveSegmentIfNeeded，无并发写窗口）调用，公开入口一律经 runExclusive。
   */
  private async append(sessionId: string, event: PendingEvent): Promise<BaseEvent> {
    const [finalized] = await this.backend.appendEvents(sessionId, [event]);
    this.applyToCache(sessionId, [finalized]);
    return finalized;
  }

  /** 批量追加：一次分配 seq、一次落盘、一次折叠 */
  private async appendBatch(
    sessionId: string,
    events: PendingEvent[],
  ): Promise<BaseEvent[]> {
    if (events.length === 0) return [];
    const finalized = await this.backend.appendEvents(sessionId, events);
    this.applyToCache(sessionId, finalized);
    return finalized;
  }

  // ─── 读取 ───

  /**
   * 加载 LLM 上下文（Message[]，adapter 输入）。
   * 折叠态即可视消息序列（MessageNode IS-A Message，S0 起无投影过滤）。
   */
  async loadContext(params: ContextLoadParams): Promise<Message[]> {
    const { sessionId } = params;
    const state = await this.getState(sessionId);

    const messages = state.messages;

    if (params.maxMessages && messages.length > params.maxMessages) {
      return messages.slice(-params.maxMessages);
    }
    return messages;
  }

  // ─── 写入 ───

  /**
   * 开回合:写 turn/start(先于 user/message,回合定界)。
   * 整轮次重答(replaceTurnId):先 turn/delete 遮蔽旧轮次,再开新回合。
   * 事件实时落盘(append)。
   * @returns 回合 turnId + 写入后版本号（写入时确定，见接口版本号契约）
   */
  async beginTurn(
    sessionId: string,
    options?: {
      replaceTurnId?: string;
      preGenTurnId?: string;
      modelName?: string;
    },
  ): Promise<{ turnId: string; revision: number }> {
    return this.runExclusive(sessionId, () => this.beginTurnInternal(sessionId, options));
  }

  private async beginTurnInternal(
    sessionId: string,
    options?: {
      replaceTurnId?: string;
      preGenTurnId?: string;
      modelName?: string;
    },
  ): Promise<{ turnId: string; revision: number }> {
    await this.ensureReplayReady(sessionId);
    // turnId 与主路径（agent-engine 的 preGenAssistantId）同基座：m_<ULID> 有序 id
    const turnId = generateOrderedMessageId('m');

    const events: PendingEvent[] = [];
    // 整轮次重答：先删除旧轮次（按回合 id 遮蔽），再开新回合。
    // seq 由后端按批连续分配，两事件必相邻，不会出现回合开头永久缺格的旧缺陷。
    if (options?.replaceTurnId) {
      events.push({
        type: 'turn/delete',
        time: Date.now(),
        data: { turnId: options.replaceTurnId },
      });
    }
    events.push({
      type: 'turn/start',
      time: Date.now(),
      data: {
        turnId,
        kind: 'turn',
        // 随事件自包含的回合模型名：历史页重建在途回合时即可显示模型，
        // 不必等 turn/finish（旧事件无此字段，折叠逻辑按需读取，向后兼容）
        ...(options?.modelName ? { modelName: options.modelName } : {}),
      },
    });

    const finalized = await this.appendBatch(sessionId, events);
    return { turnId, revision: finalized[finalized.length - 1].seq };
  }

  /**
   * 追加用户消息:写 user/message(后于 turn/start,归属由当前回合括号界定)。
   * 事件实时落盘,返回用户消息(三层 Message,供广播 user_message 事件与内存历史)。
   *
   * P6：事件格式统一为 blocks——content/files 参数在写入层转换为 ContentBlock[]，
   * 事件 data 只落 blocks（旧 content/files 格式彻底废弃，读取端 fail-fast）。
   */
  async addUserMessage(
    sessionId: string,
    content: string,
    files: FileRef[] = [],
    options?: {
      metadata?: Record<string, any>;
      /** 原生内容块（结构化入站消息；存在时直接采用，否则由 content/files 合成） */
      blocks?: import('../types/conversation.types').ContentBlock[];
      /** 注入块（system 提示 / KB 引用等消息伴随信息）：追加在统一 blocks 尾部，
       *  落库为同一条消息——LLM 按块文本处理，前端按块标记特殊渲染/跳过 */
      injectedBlocks?: import('../types/conversation.types').ContentBlock[];
      /** 显式消息来源（队列投递写入；缺省折叠时按 kind 推导） */
      source?: import('../types/conversation.types').MessageSource;
    },
  ): Promise<{ messageId: string; userMessage: Message; revision: number }> {
    return this.runExclusive(sessionId, () =>
      this.addUserMessageInternal(sessionId, content, files, options),
    );
  }

  private async addUserMessageInternal(
    sessionId: string,
    content: string,
    files: FileRef[] = [],
    options?: {
      metadata?: Record<string, any>;
      blocks?: import('../types/conversation.types').ContentBlock[];
      injectedBlocks?: import('../types/conversation.types').ContentBlock[];
      source?: import('../types/conversation.types').MessageSource;
    },
  ): Promise<{ messageId: string; userMessage: Message; revision: number }> {
    await this.ensureReplayReady(sessionId);
    const messageId = generateOrderedMessageId('m');
    // 统一 blocks：显式 blocks 优先，否则 content（→text 块）+ files（→image/file 块）合成；
    // 注入块一律追加在尾部（novel 区，KV 前缀零损失）
    const blocks: import('../types/conversation.types').ContentBlock[] = options?.blocks
      ? [...options.blocks]
      : (() => {
          const out: import('../types/conversation.types').ContentBlock[] = [];
          if (content) {
            out.push({ type: 'text', text: content });
          }
          for (const f of files) {
            const ref: FileRef = {
              mediaType: f.mediaType,
              bytes: f.bytes,
              name: f.name,
              url: f.url,
              previewUrl: f.previewUrl,
              // 模型可见的路径提示（原始本机路径）：不是读字节的锚点，缺省即回落 url 解析
              originalPath: f.originalPath,
              // fileExtension / refType 是附件契约的一部分：丢了它们，重放后的历史消息
              // 既无法回显格式，也无法把工作目录相对引用桥接回绝对路径。
              ...(f.fileExtension ? { fileExtension: f.fileExtension } : {}),
              ...(f.refType ? { refType: f.refType } : {}),
            };
            out.push({
              type: isVisionImageMediaType(f.mediaType) ? 'image' : 'file',
              attachment: ref,
            });
          }
          return out;
        })();
    if (options?.injectedBlocks?.length) {
      blocks.push(...options.injectedBlocks);
    }
    const events: PendingEvent[] = [
      {
        type: 'user/message',
        time: Date.now(),
        data: {
          messageId,
          blocks,
          ...(options?.source ? { source: options.source } : {}),
          kind: 'user',
          metadata: { ...options?.metadata },
        },
      },
    ];
    const finalized = await this.appendBatch(sessionId, events);

    // 返回三层 user 消息(供广播 user_message 事件)与写入后版本号
    const state = await this.getState(sessionId);
    const userMessage =
      state.messages.find((n) => n.id === messageId) ??
      ({
        id: messageId,
        role: 'user',
        kind: 'user',
        source: { kind: 'user' },
        metadata: options?.metadata ?? {},
        content: blocks,
      } as unknown as Message);
    return {
      messageId,
      userMessage,
      revision: finalized[finalized.length - 1].seq,
    };
  }


  /**
   * 追加一次 LLM 调用/注入（Message[]，三层模型）。
   * 每个 Message（一次调用/注入）按 role/kind 分派为三个新事件：
   *   - source.tool            → tool/result（工具结果）
   *   - role='assistant'       → assistant/message（助手回答）
   *   - role='user' kind=user  → user/message（真实用户）
   *   - role='user' kind=model → user/message（注入，metadata.hidden）
   * 返回本次实际折叠出的权威节点（fold 后对象：contentId 等块级字段已归一，file 块已追加，
   * createdAt 为事件时间），供会话层 O(k) 增量更新快照——不可使用入参 Message（与折叠结果不等价）。
   */
  async appendMessages(
    sessionId: string,
    messages: Message[],
  ): Promise<{ added: Message[]; revision: number }> {
    return this.runExclusive(sessionId, () => this.appendMessagesInternal(sessionId, messages));
  }

  private async appendMessagesInternal(
    sessionId: string,
    messages: Message[],
  ): Promise<{ added: Message[]; revision: number }> {
    await this.ensureReplayReady(sessionId);
    if (!messages || messages.length === 0) {
      return { added: [], revision: await this.getLastProcessedSeq(sessionId) };
    }
    const events: PendingEvent[] = [];

    for (const message of messages) {
      const messageId = message.id || generateOrderedMessageId('m');
      const isTool = message.source.kind === 'tool';
      const tr = message.content.find(
        (b): b is Extract<ContentBlock, { type: 'tool-result' }> => b.type === 'tool-result',
      );
      // 附件元数据内嵌于 content 块（self-contained），不再平铺 files 字段重复存储

      // 工具结果 → tool/result（归属由当前回合括号界定，不带 turnId）
      if (isTool) {
        events.push({
          type: 'tool/result',
          time: Date.now(),
          data: {
            messageId,
            toolCallId: (message.source as Extract<MessageSource, { kind: 'tool' }>).toolCallId,
            name: tr?.name,
            content: tr?.content ?? messageToEventContent(message.content),
            isError: tr?.isError,
            // 工具产出的图片引用与 name/toolCallId 同条落库：归属可直接追溯，
            // 请求侧再派生为独立 user 消息（存储层不拆分）
            images: tr?.images,
            files: tr?.files,
            // UI 渲染元数据（不进 LLM 上下文），随事件持久化供前端回放重建卡片
            meta: tr?.meta,
            metadata: message.metadata,
          },
        });
        continue;
      }

      // 助手消息 → assistant/message（归属由当前回合括号界定，不带 turnId）
      // content 原生存储 ContentBlock[]，与内存结构一致零转换
      if (message.role === 'assistant') {
        events.push({
          type: 'assistant/message',
          time: Date.now(),
          data: {
            messageId,
            content: message.content,
            metadata: message.metadata,
          },
        });
        continue;
      }

      // 用户消息（真实用户 kind=user / 注入 kind=model）→ user/message（归属由当前回合括号界定，不带 turnId）
      // P6：content 原生存 ContentBlock[]（与 assistant/message 一致），不再平铺 content/files
      events.push({
        type: 'user/message',
        time: Date.now(),
        data: {
          messageId,
          kind: message.kind,
          blocks: message.content,
          metadata: message.metadata,
          // 显式来源（结构化入站消息）：工具边界注入的作业完成通知是 role='user' 但
          // source.kind='sub_agent'/'process_monitor'，与 addUserMessage 的 options.source
          // 同一契约（replayer 的 userMessageFromData 本就是 data.source ?? 推导）。
          // 不写会让冷回放把通知退化成普通用户消息，前端识别不出 job-notice 卡。
          // 真实用户（kind='user'）不写，避免每条输入多一个冗余字段。
          ...(message.source && message.source.kind !== 'user'
            ? { source: message.source }
            : {}),
        },
      });
    }

    if (events.length === 0) {
      return { added: [], revision: await this.getLastProcessedSeq(sessionId) };
    }
    const finalized = await this.appendBatch(sessionId, events);
    // S1'：返回本次实际折叠出的节点（seq >= 本批首条 seq，从尾部回扫，O(k)）。
    // 用 seq 判定而非按条数取尾部：可容忍 fold 时跳过的事件（如回合未开的 user/message）。
    // revision 由写入时确定（本批次最后事件的 seq），不做事后查询（版本号契约）。
    const startSeq = finalized[0].seq;
    const state = await this.getState(sessionId);
    const out: Message[] = [];
    for (let i = state.messages.length - 1; i >= 0; i--) {
      if (state.messages[i].seq < startSeq) break;
      out.unshift(state.messages[i]);
    }
    return { added: out, revision: finalized[finalized.length - 1].seq };
  }

  /**
   * 最终化轮次：追加 turn/finish 事件落盘（usage / finishReason / 耗时）。
   * 重放时由 replayer 合并进 Turn 外壳 metadata，重启不丢失。
   */
  async finalizeTurn(
    sessionId: string,
    turnId: string,
    durationMs: number,
    finish: TurnFinish,
  ): Promise<number> {
    return this.runExclusive(sessionId, () =>
      this.finalizeTurnInternal(sessionId, turnId, durationMs, finish),
    );
  }

  private async finalizeTurnInternal(
    sessionId: string,
    turnId: string,
    durationMs: number,
    finish: TurnFinish,
  ): Promise<number> {
    await this.ensureReplayReady(sessionId);
    const finalized = await this.append(sessionId, {
      type: 'turn/finish',
      time: Date.now(),
      data: {
        turnId,
        finishReason: finish.finishReason,
        totalDurationMs: durationMs,
        ...(finish.errorDetail !== undefined ? { errorDetail: finish.errorDetail } : {}),
        ...(finish.modelName !== undefined ? { modelName: finish.modelName } : {}),
      },
    });

    // 每轮结束立即写快照（与分卷解耦）：冷加载 = 快照 + seq 增量。
    // 必须位于 turn/finish 落盘之后——快照永不超前于日志。
    await this.maybeSnapshot(sessionId);
    return finalized.seq;
  }

  /**
   * 删除本轮对话（带 sessionId）：按回合 id 遮蔽整个轮次（用户 + 助手一并隐藏）。
   * append-only：追加 turn/delete 事件，重放时遮蔽。
   */
  async deleteTurn(sessionId: string, turnId: string): Promise<void> {
    return this.runExclusive(sessionId, async () => {
      // 冷加载守卫：重启后首个写若是 deleteTurn，torn 尾未修复时追加会拼接半行
      // （行损坏 + 字节偏移不可信）；与其它写方法一致先走恢复/修复路径
      await this.ensureReplayReady(sessionId);
      await this.append(sessionId, {
        type: 'turn/delete',
        time: Date.now(),
        data: { turnId },
      });
      this.logger.log(`[jsonl] deleted turn ${turnId} in session ${sessionId}`);
    });
  }

  /**
   * 清空会话全部轮次：直接删除整个会话目录（事件溯源下无 delete 事件可重放）。
   * 下次 getState 时若目录不存在会得到空状态。
   */
  async clearSessionTurns(sessionId: string): Promise<void> {
    // 与写入互斥排队：等待在途写完成后整体删除目录，避免删除后仍有尾随 append
    return this.runExclusive(sessionId, async () => {
      this.stateCache.delete(sessionId);
      await this.backend.deleteSession(sessionId);
      this.logger.log(`[jsonl] cleared session turns by removing dir: ${sessionId}`);
    });
  }

  /**
   * 批量导入回合（Turn[] → 事件写入：turn/start 首回合 + 按 role/kind 分派三事件）。
   * @param opts.effectiveContextWindow 会话模型的有效上下文窗口——传入时 turn/finish 携带
   *   上下文占用锚点（重建/导入路径无 tokenMeter，usedTokens 取回合 usage 的 provider 报告值
   *   = 该请求完整 prompt + 本轮输出，与运行时 getTokenCount 口径一致）
   */
  async importTurns(
    sessionId: string,
    turns: Turn[],
    opts?: { effectiveContextWindow?: number; compactions?: ImportCompactionPoint[] },
  ): Promise<{ imported: number }> {
    return this.runExclusive(sessionId, () =>
      this.importTurnsInternal(sessionId, turns, opts),
    );
  }

  private async importTurnsInternal(
    sessionId: string,
    turns: Turn[],
    opts?: { effectiveContextWindow?: number; compactions?: ImportCompactionPoint[] },
  ): Promise<{ imported: number }> {
    let count = 0;
    // 累计 surface 启发式（字符/4，与 TokenMeter 文本估算同口径）——无 provider usage 时的回退锚点
    let surfaceTokens = 0;
    /** 最后一个回合的占用值（provider 真值优先，回退 surface 启发式）——循环结束后写统一 context/stats */
    let lastImportUsedTokens: number | undefined;
    // 建壳查重走完整事件流（读盘）：收集全部 turn/start 的 turnId（含空回合）
    const events = await this.backend.getAllEvents(sessionId);
    const existingTurnIds = new Set<string>();
    for (const e of events) {
      if (e.type === 'turn/start') existingTurnIds.add((e.data as { turnId: string }).turnId);
    }

    // 外部来源的压缩点：按 beforeTurnIndex 排序后，在对应回合写入前插入
    // compaction/start → summary → end 三事件（appendBatch 保序）。
    // shadowedCount 由调用方按折叠视图语义算好（见 ImportCompactionPoint）。
    const compactions = [...(opts?.compactions ?? [])]
      .filter((c) => c.shadowedCount > 0 && !!c.summary)
      .sort((a, b) => a.beforeTurnIndex - b.beforeTurnIndex);
    let compactionCursor = 0;
    const takeCompactionsUpTo = (turnIndex: number): PendingEvent[] => {
      const batch: PendingEvent[] = [];
      while (
        compactionCursor < compactions.length &&
        compactions[compactionCursor].beforeTurnIndex <= turnIndex
      ) {
        const c = compactions[compactionCursor];
        compactionCursor += 1;
        const summaryMessageId = c.summaryMessageId ?? generateOrderedMessageId('c');
        const time = c.time ?? Date.now();
        batch.push({ type: 'compaction/start', time, data: {} });
        batch.push({
          type: 'compaction/summary',
          time,
          data: {
            ...(c.shadowedEndId ? { shadowedEndId: c.shadowedEndId } : {}),
            shadowedCount: c.shadowedCount,
            summary: c.summary,
            summaryMessageId,
          },
        });
        batch.push({ type: 'compaction/end', time, data: {} });
      }
      return batch;
    };

    for (let turnIndex = 0; turnIndex < turns.length; turnIndex++) {
      const turn = turns[turnIndex];
      // 先落压缩括号（顺序：压缩点 → 其后的回合）
      const compactionBatch = takeCompactionsUpTo(turnIndex);
      if (compactionBatch.length > 0) {
        await this.appendBatch(sessionId, compactionBatch);
      }
      const turnId = turn.id || generateOrderedMessageId('m');
      // 原始时间保留（导入/重建路径传 turn.createdAt / message.createdAt）：
      // 缺省回退 Date.now()，运行时路径行为不变
      const turnTime = turn.createdAt ?? Date.now();
      // 本回合要写的全部事件先攒齐，最后一次性追加（后端按批连续分配 seq，
      // 避免逐条往返——HTTP 驱动下逐条 append 会是每事件一次网络请求）
      const turnEvents: PendingEvent[] = [];
      // 建首回合外壳（若无）
      if (!existingTurnIds.has(turnId)) {
        turnEvents.push({
          type: 'turn/start',
          time: turnTime,
          data: {
            turnId,
            kind: 'turn',
            metadata: turn.metadata,
          },
        });
      }
      // 写消息（一次调用/注入，按 role/kind 分派三事件；消息挂到本回合）
      for (const message of turn.messages) {
        const messageTime = message.createdAt ?? turnTime;
        surfaceTokens += estimateMessageTokens(message);
        const isTool = message.source.kind === 'tool';
        const tr = message.content.find(
          (b): b is Extract<ContentBlock, { type: 'tool-result' }> => b.type === 'tool-result',
        );
        if (isTool) {
          turnEvents.push({
            type: 'tool/result',
            time: messageTime,
            data: {
              messageId: message.id || generateOrderedMessageId('m'),
              toolCallId: (message.source as Extract<MessageSource, { kind: 'tool' }>).toolCallId,
              name: tr?.name,
              content: tr?.content ?? messageToEventContent(message.content),
              isError: tr?.isError,
              images: tr?.images,
              files: tr?.files,
              metadata: message.metadata ?? {},
            },
          });
        } else if (message.role === 'assistant') {
          turnEvents.push({
            type: 'assistant/message',
            time: messageTime,
            data: {
              messageId: message.id || generateOrderedMessageId('m'),
              content: message.content,
              metadata: message.metadata ?? {},
            },
          });
        } else {
          turnEvents.push({
            type: 'user/message',
            time: messageTime,
            data: {
              messageId: message.id || generateOrderedMessageId('m'),
              kind: message.kind,
              // P6：重建/导入路径同样输出原生 blocks（统一格式）
              blocks: message.content,
              metadata: message.metadata ?? {},
              // 与 appendMessages 同一契约：显式来源（非人类输入）随事件落盘，
              // 否则导入后的通知/注入消息在冷回放时丢失 source.kind，前端无法分流形态。
              ...(message.source && message.source.kind !== 'user'
                ? { source: message.source }
                : {}),
            },
          });
        }
        count++;
      }
      // 完成信息（耗时/finishReason/modelName）——每回合必写（对齐运行时 finalizeTurn）。
      // Token 字段收敛：usage 聚合/占用快照不再落 turn/finish；provider usage 仍在
      // assistant 消息 metadata 上（占用锚点的 usage 路径可用）。
      // 占用锚点改由循环结束后的统一 context/stats 承载（usedTokens 仍按原口径计算，
      // 仅为锚点保留：provider 报告值优先，缺省回退累计 surface 启发式）。
      const usage = (
        [...turn.messages].reverse().find((m) => m.role === 'assistant')?.metadata
          ?.usage ?? turn.metadata?.usage
      ) as
        | { promptTokens?: number; completionTokens?: number; totalTokens?: number }
        | undefined;
      const usedTokens = usage &&
        (usage.promptTokens || usage.completionTokens || usage.totalTokens)
        ? Math.max(
            0,
            usage.totalTokens ??
              (usage.promptTokens ?? 0) + (usage.completionTokens ?? 0),
          )
        : surfaceTokens;
      turnEvents.push({
        type: 'turn/finish',
        time: (turn.metadata?.finishedAt as number | undefined) ?? Date.now(),
        data: {
          turnId,
          finishReason: turn.metadata?.finishReason as string | undefined,
          totalDurationMs: turn.metadata?.totalDurationMs as number | undefined,
          modelName: turn.metadata?.modelName as string | undefined,
        },
      });
      await this.appendBatch(sessionId, turnEvents);
      lastImportUsedTokens = usedTokens;
    }
    // 末尾压缩点（beforeTurnIndex >= turns.length，如"压缩后没有再说话"）：全部回合之后落括号
    const trailingCompactions = takeCompactionsUpTo(Number.MAX_SAFE_INTEGER);
    if (trailingCompactions.length > 0) {
      await this.appendBatch(sessionId, trailingCompactions);
    }
    // 导入路径占用锚点：导入无逐请求 context/stats，回合级 usedTokens（provider 真值优先，
    // 回退 surface 启发式）收敛为一条 context/stats——环形指示器冷启动的唯一锚点载体。
    // 不带 heuristicTokens（不构成后端计算锚点；导入消息自带 metadata.usage，usage 锚点路径可用）。
    if (lastImportUsedTokens !== undefined) {
      await this.appendBatch(sessionId, [
        {
          type: 'context/stats',
          time: Date.now(),
          data: {
            turnId: 'import',
            usedTokens: lastImportUsedTokens,
            ...(opts?.effectiveContextWindow !== undefined
              ? { effectiveContextWindow: opts.effectiveContextWindow }
              : {}),
          },
        },
      ]);
    }
    return { imported: count };
  }

  // ─── 分支/克隆（原始事件迁移）───

  /** 全量领域事件（seq 序原样，不折叠）：分支/克隆等迁移路径的读取入口 */
  async getAllEvents(sessionId: string): Promise<BaseEvent[]> {
    return this.backend.getAllEvents(sessionId);
  }

  /**
   * 批量导入原始事件（分支/克隆路径）：事件原样重放写入（type/data/time 保留，仅重编 seq）。
   * 与 importTurns（Turn[] → 三事件合成）互补：压缩、遮蔽、命令/提问事件卡片等
   * 非回合事件原样保留，回放后与源会话对应时刻的状态一致。
   * 调用方须先 ensureSession（session/init seq=0 已写入），本方法从下一空闲 seq 起重编。
   */
  async importEvents(
    sessionId: string,
    events: BaseEvent[],
  ): Promise<{ imported: number }> {
    if (!events || events.length === 0) return { imported: 0 };
    return this.runExclusive(sessionId, async () => {
      // 分批落盘：单批有界，避免超大前缀一次性 stringify 占内存；事件保留原 time（分支历史时间戳不变）
      const BATCH = 500;
      let startSeq = -1;
      let endSeq = -1;
      for (let i = 0; i < events.length; i += BATCH) {
        const batch = events
          .slice(i, i + BATCH)
          .map((e) => ({ type: e.type, time: e.time, data: e.data }));
        const finalized = await this.appendBatch(sessionId, batch);
        if (startSeq < 0) startSeq = finalized[0].seq;
        endSeq = finalized[finalized.length - 1].seq;
      }
      await this.maybeSnapshot(sessionId);
      this.logger.log(
        `[jsonl] imported ${events.length} events into ${sessionId} (seq ${startSeq}..${endSeq})`,
      );
      return { imported: events.length };
    });
  }

  // ─── 压缩占位（后续接入 compression-engine）───

  /** 追加一级压缩（裁剪）事件：只裁剪 tool 内容，不改可见性。@returns 写入后版本号（revision） */
  async appendPrune(sessionId: string, data: {
    messageId: string;
    newContent: string;
    prunedBytes?: number;
    strategy?: string;
    prunedTokens?: number;
  }): Promise<number> {
    return this.runExclusive(sessionId, () => this.appendPruneInternal(sessionId, data));
  }

  private async appendPruneInternal(sessionId: string, data: {
    messageId: string;
    newContent: string;
    prunedBytes?: number;
    strategy?: string;
    prunedTokens?: number;
  }): Promise<number> {
    await this.ensureReplayReady(sessionId);
    const finalized = await this.append(sessionId, {
      type: 'message/prune',
      time: Date.now(),
      data: {
        messageId: data.messageId,
        newContent: data.newContent,
        prunedBytes: data.prunedBytes ?? 0,
        strategy: data.strategy ?? 'head_tail_500',
        ...data.prunedTokens === undefined ? {} : { prunedTokens: data.prunedTokens },
      },
    });
    return finalized.seq;
  }

  /** 思考剥离分界：一次操作写一条事件（分界线消息 id + 前缀整段剥离）。 */
  async appendThinkingPrune(
    sessionId: string,
    data: ThinkingPruneData,
  ): Promise<number> {
    return this.runExclusive(sessionId, async () => {
      await this.ensureReplayReady(sessionId);
      const finalized = await this.append(sessionId, {
        type: 'thinking/prune',
        time: Date.now(),
        data: {
          throughMessageId: data.throughMessageId,
          ...(data.throughTurnId === undefined
            ? {}
            : { throughTurnId: data.throughTurnId }),
          strippedTurns: data.strippedTurns,
          strippedMessages: data.strippedMessages,
          prunedBytes: data.prunedBytes,
          ...(data.prunedTokens === undefined
            ? {}
            : { prunedTokens: data.prunedTokens }),
        },
      });
      return finalized.seq;
    });
  }

  /** 工具截图批量移出请求上下文：一次操作写一条事件（前缀分界 keepFromSeq）。 */
  async appendToolImagePrune(
    sessionId: string,
    data: ToolImagePruneData,
  ): Promise<number> {
    return this.runExclusive(sessionId, async () => {
      const finalized = await this.append(sessionId, {
        type: 'tool_image/prune',
        time: Date.now(),
        data: {
          keepTurns: data.keepTurns,
          keepFromSeq: data.keepFromSeq,
          ...(data.boundaryMessageId === undefined
            ? {}
            : { boundaryMessageId: data.boundaryMessageId }),
          imageCount: data.imageCount,
          prunedBytes: data.prunedBytes,
          prunedTokens: data.prunedTokens,
        },
      });
      return finalized.seq;
    });
  }

  /** 压缩失败：一次操作写一条独立事件（仅审计/UI，不改消息视图）。 */
  async appendCompactionError(
    sessionId: string,
    data: CompactionErrorData,
  ): Promise<number> {
    return this.runExclusive(sessionId, async () => {
      await this.ensureReplayReady(sessionId);
      const finalized = await this.append(sessionId, {
        type: 'compaction/error',
        time: Date.now(),
        data: {
          errorKind: data.errorKind,
          error: data.error,
          trigger: data.trigger,
          tier: data.tier,
          ...(data.status === undefined ? {} : { status: data.status }),
          ...(data.retryAfterMs === undefined
            ? {}
            : { retryAfterMs: data.retryAfterMs }),
        },
      });
      return finalized.seq;
    });
  }

  /** 压缩运行结果：一次操作写一条独立事件（仅审计/UI，不改消息视图）。 */
  async appendCompactionResult(
    sessionId: string,
    data: CompactionResultData,
  ): Promise<number> {
    return this.runExclusive(sessionId, async () => {
      await this.ensureReplayReady(sessionId);
      const finalized = await this.append(sessionId, {
        type: 'compaction/result',
        time: Date.now(),
        data: {
          reason: data.reason,
          tier: data.tier,
          pruneEvents: data.pruneEvents,
          thinkingStrippedCount: data.thinkingStrippedCount,
          compacted: data.compacted,
          ...(data.skipReason === undefined ? {} : { skipReason: data.skipReason }),
          ...(data.degraded === undefined ? {} : { degraded: data.degraded }),
        },
      });
      return finalized.seq;
    });
  }

  /** 追加命令执行括号事件(command/run + command/done,事件类消息)。
   *  当前项目尚无命令来源,此方法为预留写入点;有来源后调用即可落库。 */
  async appendCommand(sessionId: string, data: {
    commandId: string;
    name: string;
    args?: unknown;
    result?: { kind: 'success' | 'error' | 'rejected'; text?: string };
  }): Promise<void> {
    return this.runExclusive(sessionId, () => this.appendCommandInternal(sessionId, data));
  }

  private async appendCommandInternal(sessionId: string, data: {
    commandId: string;
    name: string;
    args?: unknown;
    result?: { kind: 'success' | 'error' | 'rejected'; text?: string };
  }): Promise<void> {
    const base = { commandId: data.commandId, name: data.name };
    const events: PendingEvent[] = [
      {
        type: 'command/run',
        time: Date.now(),
        data: {
          ...base,
          ...data.args === undefined ? {} : { args: data.args },
        },
      },
    ];
    if (data.result !== undefined) {
      events.push({
        type: 'command/done',
        time: Date.now(),
        data: {
          ...base,
          kind: data.result.kind,
          ...data.result.text === undefined ? {} : { text: data.result.text },
        },
      });
    }
    await this.appendBatch(sessionId, events);
  }

  /** 追加交互请求事件（ask/asked，统一 Ask 审计；无超时语义） */
  async appendAskAsked(sessionId: string, data: AskAskedData): Promise<void> {
    return this.runExclusive(sessionId, () => this.appendAskAskedInternal(sessionId, data));
  }

  private async appendAskAskedInternal(sessionId: string, data: AskAskedData): Promise<void> {
    await this.append(sessionId, {
      type: 'ask/asked',
      time: Date.now(),
      data: {
        requestId: data.requestId,
        kind: data.kind,
        ...data.cardKind === undefined ? {} : { cardKind: data.cardKind },
        ...data.title === undefined ? {} : { title: data.title },
        questions: data.questions,
      },
    });
  }

  /** 追加交互应答事件（ask/answered；每次 asked 必有 answered，取消时标 cancelled） */
  async appendAskAnswered(sessionId: string, data: AskAnsweredData): Promise<void> {
    return this.runExclusive(sessionId, () => this.appendAskAnsweredInternal(sessionId, data));
  }

  private async appendAskAnsweredInternal(sessionId: string, data: AskAnsweredData): Promise<void> {
    await this.append(sessionId, {
      type: 'ask/answered',
      time: Date.now(),
      data: {
        requestId: data.requestId,
        ...data.answers === undefined ? {} : { answers: data.answers },
        ...data.cancelled === undefined ? {} : { cancelled: data.cancelled },
      },
    });
  }

  /** 追加会话模式变更事件（session/mode_changed，审计；事实源仍是 session.settings） */
  async appendSessionModeChanged(
    sessionId: string,
    data: SessionModeChangedData,
  ): Promise<void> {
    return this.runExclusive(sessionId, () => this.appendSessionModeChangedInternal(sessionId, data));
  }

  private async appendSessionModeChangedInternal(
    sessionId: string,
    data: SessionModeChangedData,
  ): Promise<void> {
    await this.append(sessionId, {
      type: 'session/mode_changed',
      time: Date.now(),
      data: {
        planEnabled: data.planEnabled,
        previousPlanEnabled: data.previousPlanEnabled,
        sandboxMode: data.sandboxMode,
        source: data.source,
        ...(data.toolCallId === undefined ? {} : { toolCallId: data.toolCallId }),
      },
    });
  }

  /**
   * 追加子代理关联事件（sub_agent/link）：工具调用 → 子会话的一次性事实源。
   *
   * 必须在对应的 `subagent_link` 流帧**之前**调用：流帧的 logSeq 取"发布时刻的日志尾"，
   * 先落库才能让该帧的水位覆盖自身，客户端的补发/去重才自洽。
   */
  async appendSubAgentLink(
    sessionId: string,
    data: SubAgentLinkData,
  ): Promise<number> {
    return this.runExclusive(sessionId, () =>
      this.appendSubAgentLinkInternal(sessionId, data),
    );
  }

  private async appendSubAgentLinkInternal(
    sessionId: string,
    data: SubAgentLinkData,
  ): Promise<number> {
    const finalized = await this.append(sessionId, {
      type: 'sub_agent/link',
      time: Date.now(),
      data: {
        toolCallId: data.toolCallId,
        subSessionId: data.subSessionId,
        ...(data.name === undefined ? {} : { name: data.name }),
      },
    });
    return finalized.seq;
  }

  /**
   * 追加轮次重试事件（turn/retry）：重试徽标/原因/次数对用户可见，刷新后靠它重建。
   * 由 `publishStream` 在发布 retry 流帧之前调用（保证 logSeq 覆盖自身）。
   */
  async appendTurnRetry(
    sessionId: string,
    data: TurnRetryData,
  ): Promise<number> {
    return this.runExclusive(sessionId, async () => {
      const finalized = await this.append(sessionId, {
        type: 'turn/retry',
        time: Date.now(),
        data: {
          turnId: data.turnId,
          retryReason: data.retryReason,
          retryAttempt: data.retryAttempt,
          retryMaxAttempts: data.retryMaxAttempts,
          retryDelayMs: data.retryDelayMs,
          ...(data.messageId === undefined ? {} : { messageId: data.messageId }),
          ...(data.retrySource === undefined ? {} : { retrySource: data.retrySource }),
          ...(data.anchorId === undefined ? {} : { anchorId: data.anchorId }),
          ...(data.failedRequestId === undefined
            ? {}
            : { failedRequestId: data.failedRequestId }),
          ...(data.message === undefined ? {} : { message: data.message }),
        },
      });
      return finalized.seq;
    });
  }

  /**
   * 追加上下文窗口变化提示（context/window_changed）：对话流提示卡刷新后仍在。
   * 由 `publishStream` 在发布同名流帧之前调用。
   */
  async appendContextWindowChanged(
    sessionId: string,
    data: ContextWindowChangedData,
  ): Promise<number> {
    return this.runExclusive(sessionId, async () => {
      const finalized = await this.append(sessionId, {
        type: 'context/window_changed',
        time: Date.now(),
        data: {
          reason: data.reason,
          ...(data.previousModelId === undefined
            ? {}
            : { previousModelId: data.previousModelId }),
          ...(data.previousModelName === undefined
            ? {}
            : { previousModelName: data.previousModelName }),
          ...(data.modelId === undefined ? {} : { modelId: data.modelId }),
          ...(data.modelName === undefined ? {} : { modelName: data.modelName }),
          ...(data.previousEffectiveContextWindow === undefined
            ? {}
            : { previousEffectiveContextWindow: data.previousEffectiveContextWindow }),
          ...(data.effectiveContextWindow === undefined
            ? {}
            : { effectiveContextWindow: data.effectiveContextWindow }),
          ...(data.totalContextWindow === undefined
            ? {}
            : { totalContextWindow: data.totalContextWindow }),
          ...(data.outputReserveTokens === undefined
            ? {}
            : { outputReserveTokens: data.outputReserveTokens }),
          ...(data.usedTokens === undefined ? {} : { usedTokens: data.usedTokens }),
          ...(data.triggerRatio === undefined
            ? {}
            : { triggerRatio: data.triggerRatio }),
          ...(data.willAutoCompact === undefined
            ? {}
            : { willAutoCompact: data.willAutoCompact }),
          ...(data.overWindow === undefined ? {} : { overWindow: data.overWindow }),
        },
      });
      return finalized.seq;
    });
  }

  // ─── 轨迹（envelope + step 括号；log-only）───

  /** 当前生效 envelope（回放态折叠；无 envelope 事件返回 null）。会话层去重缓存播种用。 */
  async getEnvelope(sessionId: string): Promise<Envelope | null> {
    const state = await this.getState(sessionId);
    return state.envelope ?? null;
  }

  /**
   * envelope 事件：请求侧快照（system + tools + model/provider）。
   * 去重由调用方负责（写入方比对缓存，变更才调用本方法——与 request/header 的
   * headerEquals 结构去重同语义）；本方法只负责落盘。
   */
  async appendEnvelope(sessionId: string, data: Envelope): Promise<number> {
    return this.runExclusive(sessionId, async () => {
      const finalized = await this.append(sessionId, {
        type: 'envelope',
        time: Date.now(),
        data: { ...data } as Record<string, unknown>,
      });
      return finalized.seq;
    });
  }

  /** step/start：开一次模型调用括号（log-only，不参与消息 surface 折叠）。 */
  async appendStepStart(sessionId: string, data: StepStartData): Promise<number> {
    return this.runExclusive(sessionId, async () => {
      const finalized = await this.append(sessionId, {
        type: 'step/start',
        time: Date.now(),
        data: { ...data } as Record<string, unknown>,
      });
      return finalized.seq;
    });
  }

  /** step/end：收调用括号（log-only；与 step/start 配对，失败/中止也必须落 error 语义收口）。 */
  async appendStepEnd(sessionId: string, data: StepEndData): Promise<number> {
    return this.runExclusive(sessionId, async () => {
      const finalized = await this.append(sessionId, {
        type: 'step/end',
        time: Date.now(),
        data: { ...data } as Record<string, unknown>,
      });
      return finalized.seq;
    });
  }

  /** 追加二级压缩（摘要）括号事件 + 分卷（遮蔽为头部连续前缀，按分界点消息 id + 条数记录）。
   *  @returns 摘要消息 id + 写入后版本号 + 折叠后的摘要节点（S1' 模式，供会话层快照播种） */
  async appendCompact(sessionId: string, data: {
    /** 遮蔽末位（分界点）消息 id——前端标记"已压缩"的唯一依据 */
    shadowedEndId: string;
    shadowedCount: number;
    summary: string;
    summaryMessageId?: string;
    mode?: string;
    /** 摘要输入降级统计（剥离/丢弃过内容时写入 compaction/summary） */
    degraded?: CompactionDegradationData;
    usage?: import('../types/stream-chunk.types').StreamUsage;
    /** 压缩后完整请求 token（会话层结算；compaction/end 携带，前端上下文占用锚点） */
    usedTokens?: number;
    /** 与 usedTokens 配套的启发式总量（占用锚点增量口径基准；缺省则不作锚点） */
    heuristicTokens?: number;
    /** 有效上下文窗口（压缩有效窗口；与 usedTokens 配套） */
    effectiveContextWindow?: number;
    /** 输入 + 输出共享总窗口（与 usedTokens 配套；旧数据缺省） */
    totalContextWindow?: number;
    /** 压缩决策扣掉的输出预留（0..21K；旧数据缺省） */
    outputReserveTokens?: number;
    /** 可见视图消息数（与 usedTokens 配套） */
    messageCount?: number;
    /** 细分 token（与 usedTokens 配套） */
    breakdown?: TokenBreakdown;
    /** 压缩前实测占用（压缩历史 before/after 对比） */
    beforeTokens?: number;
  }): Promise<{ summaryMessageId: string; endSeq: number; summaryNode: Message | null }> {
    return this.runExclusive(sessionId, () => this.appendCompactInternal(sessionId, data));
  }

  private async appendCompactInternal(sessionId: string, data: {
    /** 遮蔽末位（分界点）消息 id——前端标记"已压缩"的唯一依据 */
    shadowedEndId: string;
    shadowedCount: number;
    summary: string;
    summaryMessageId?: string;
    mode?: string;
    /** 摘要输入降级统计（剥离/丢弃过内容时写入 compaction/summary） */
    degraded?: CompactionDegradationData;
    usage?: import('../types/stream-chunk.types').StreamUsage;
    /** 压缩后完整请求 token（会话层结算；compaction/end 携带，前端上下文占用锚点） */
    usedTokens?: number;
    /** 与 usedTokens 配套的启发式总量（占用锚点增量口径基准；缺省则不作锚点） */
    heuristicTokens?: number;
    /** 有效上下文窗口（压缩有效窗口；与 usedTokens 配套） */
    effectiveContextWindow?: number;
    /** 输入 + 输出共享总窗口（与 usedTokens 配套；旧数据缺省） */
    totalContextWindow?: number;
    /** 压缩决策扣掉的输出预留（0..21K；旧数据缺省） */
    outputReserveTokens?: number;
    /** 可见视图消息数（与 usedTokens 配套） */
    messageCount?: number;
    /** 细分 token（与 usedTokens 配套） */
    breakdown?: TokenBreakdown;
    /** 压缩前实测占用（压缩历史 before/after 对比） */
    beforeTokens?: number;
  }): Promise<{ summaryMessageId: string; endSeq: number; summaryNode: Message | null }> {
    const summaryMessageId =
      data.summaryMessageId ?? generateOrderedMessageId('c');
    const events: PendingEvent[] = [
      {
        type: 'compaction/start',
        time: Date.now(),
        data: { sourceCommandId: data.mode },
      },
      {
        type: 'compaction/summary',
        time: Date.now(),
        data: {
          shadowedEndId: data.shadowedEndId,
          shadowedCount: data.shadowedCount,
          summary: data.summary,
          summaryMessageId,
          ...data.degraded === undefined ? {} : { degraded: data.degraded },
          ...data.usage === undefined ? {} : { usage: data.usage },
        },
      },
      {
        type: 'compaction/end',
        time: Date.now(),
        data: {
          sourceCommandId: data.mode,
          ...data.usedTokens === undefined ? {} : { usedTokens: data.usedTokens },
          ...data.heuristicTokens === undefined
            ? {}
            : { heuristicTokens: data.heuristicTokens },
          ...data.effectiveContextWindow === undefined
            ? {}
            : { effectiveContextWindow: data.effectiveContextWindow },
          ...data.totalContextWindow === undefined
            ? {}
            : { totalContextWindow: data.totalContextWindow },
          ...data.outputReserveTokens === undefined
            ? {}
            : { outputReserveTokens: data.outputReserveTokens },
          ...data.messageCount === undefined ? {} : { messageCount: data.messageCount },
          ...data.breakdown === undefined ? {} : { breakdown: data.breakdown },
          ...data.beforeTokens === undefined ? {} : { beforeTokens: data.beforeTokens },
        },
      },
    ];
    const finalized = await this.appendBatch(sessionId, events);
    // 返回折叠后的摘要节点（与 appendMessages 返回权威节点一致），供会话层快照播种
    const state = await this.getState(sessionId);
    const summaryNode = state.messages.find((n) => n.id === summaryMessageId) ?? null;
    return {
      summaryMessageId,
      endSeq: finalized[finalized.length - 1].seq,
      summaryNode,
    };
  }

  /** 纯裁剪（无括号）压缩路径的上下文占用锚点：写一条独立 compaction/end（无 start/summary）。
   *  replayer 对无 start 的 end 无害（仅清 openCompactionSeq）；前端忽略 compaction/end。
   *  @returns 写入后版本号 */
  async recordContextAnchor(
    sessionId: string,
    data: {
      usedTokens: number;
      /** 与 usedTokens 配套的启发式总量（占用锚点增量口径基准；缺省则不作锚点） */
      heuristicTokens?: number;
      effectiveContextWindow: number;
      /** 输入 + 输出共享总窗口（旧数据缺省） */
      totalContextWindow?: number;
      /** 压缩决策扣掉的输出预留（0..21K；旧数据缺省） */
      outputReserveTokens?: number;
      messageCount?: number;
      breakdown?: TokenBreakdown;
      beforeTokens?: number;
    },
  ): Promise<number> {
    return this.runExclusive(sessionId, () => this.recordContextAnchorInternal(sessionId, data));
  }

  private async recordContextAnchorInternal(
    sessionId: string,
    data: {
      usedTokens: number;
      /** 与 usedTokens 配套的启发式总量（占用锚点增量口径基准；缺省则不作锚点） */
      heuristicTokens?: number;
      effectiveContextWindow: number;
      /** 输入 + 输出共享总窗口（旧数据缺省） */
      totalContextWindow?: number;
      /** 压缩决策扣掉的输出预留（0..21K；旧数据缺省） */
      outputReserveTokens?: number;
      messageCount?: number;
      breakdown?: TokenBreakdown;
      beforeTokens?: number;
    },
  ): Promise<number> {
    await this.ensureReplayReady(sessionId);
    const finalized = await this.append(sessionId, {
      type: 'compaction/end',
      time: Date.now(),
      data: {
        usedTokens: data.usedTokens,
        ...data.heuristicTokens === undefined
          ? {}
          : { heuristicTokens: data.heuristicTokens },
        effectiveContextWindow: data.effectiveContextWindow,
        ...data.totalContextWindow === undefined
          ? {}
          : { totalContextWindow: data.totalContextWindow },
        ...data.outputReserveTokens === undefined
          ? {}
          : { outputReserveTokens: data.outputReserveTokens },
        ...data.messageCount === undefined ? {} : { messageCount: data.messageCount },
        ...data.breakdown === undefined ? {} : { breakdown: data.breakdown },
        ...data.beforeTokens === undefined ? {} : { beforeTokens: data.beforeTokens },
      },
    });
    return finalized.seq;
  }

  /**
   * 小轮次上下文占用锚点：写一条 context/stats。
   *
   * 每次 LLM 请求（及工具结果批）落库后写入；不触发快照，避免每请求一次快照写。
   * 与 turn/finish 不同，它不依赖回合正常结束——流式中意外退出后，
   * 冷启动扫描事件页仍能恢复到最后一个完成的小轮次。
   */
  async appendContextStats(
    sessionId: string,
    data: ContextStatsData,
  ): Promise<number> {
    return this.runExclusive(sessionId, async () => {
      const finalized = await this.append(sessionId, {
        type: 'context/stats',
        time: Date.now(),
        data: {
          turnId: data.turnId,
          usedTokens: data.usedTokens,
          effectiveContextWindow: data.effectiveContextWindow,
          ...(data.totalContextWindow === undefined
            ? {}
            : { totalContextWindow: data.totalContextWindow }),
          ...(data.outputReserveTokens === undefined
            ? {}
            : { outputReserveTokens: data.outputReserveTokens }),
          ...(data.messageCount === undefined
            ? {}
            : { messageCount: data.messageCount }),
          ...(data.breakdown === undefined
            ? {}
            : { breakdown: data.breakdown }),
          ...(data.request === undefined ? {} : { request: data.request }),
          ...(data.heuristicTokens === undefined
            ? {}
            : { heuristicTokens: data.heuristicTokens }),
          ...(data.beforeTokens === undefined
            ? {}
            : { beforeTokens: data.beforeTokens }),
        },
      });
      return finalized.seq;
    });
  }
}

// ─── 工具函数 ───

/**
 * 消息 token 启发式估算（字符/4，与 TokenMeter 文本估算同口径）。
 * importTurns 用于累计 surface 锚点（无 provider usage 时的回退）。
 */
function estimateMessageTokens(message: Message): number {
  let total = 0;
  for (const b of message.content) {
    if (b.type === 'text') total += Math.ceil(b.text.length / 4);
    if (b.type === 'tool-result') {
      total += Math.ceil(b.content.length / 4);
      // 工具结果内嵌媒体与 image 块同口径（统一按 1500 估算）
      total +=
        ((b.images?.length ?? 0) + (b.files?.length ?? 0)) * 1500;
    }
    if (b.type === 'tool-call') total += Math.ceil(b.arguments.length / 4);
    if (b.type === 'reasoning') total += Math.ceil(b.summary.length / 4);
  }
  return total;
}

/**
 * 将 ContentBlock[] 序列化为事件存储的 content 字符串。
 * 事件格式保持兼容（content 为字符串），块的细节在回放时由 replayer 重建为三层。
 */
function messageToEventContent(content: ContentBlock[]): string {
  const text = content
    .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
    .map(b => b.text)
    .join('');
  if (text) return text;
  // 无 text 块（纯 tool-result / image / file）→ 输出 JSON 占位，回放按 role/source 恢复
  const toolResult = content.find(
    (b): b is Extract<ContentBlock, { type: 'tool-result' }> => b.type === 'tool-result',
  );
  if (toolResult) return toolResult.content;
  const image = content.find(
    (b): b is Extract<ContentBlock, { type: 'image' }> => b.type === 'image',
  );
  if (image) {
    // 兜底序列化只落引用；历史会话可能残留 data: URL（旧版物化降级形态），
    // 新写入已禁止内联 base64，这里继续屏蔽避免回放时把整图 base64 带进存储文本。
    const url = image.attachment.url ?? '';
    return url.startsWith('data:') ? '[inline image unavailable]' : url;
  }
  const file = content.find(
    (b): b is Extract<ContentBlock, { type: 'file' }> => b.type === 'file',
  );
  if (file) return file.attachment.url ?? '';
  return '';
}
