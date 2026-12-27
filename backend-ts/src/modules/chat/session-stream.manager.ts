import { Injectable, Logger } from "@nestjs/common";
import { Subject } from "rxjs";
import { WireStreamEvent } from "./types/event-chunk.types";
import { APP_BOOT_ID } from "../../common/utils/boot-id.util";

/**
 * 流式事件
 */
export type StreamEvent = WireStreamEvent;

/**
 * 流订阅者
 */
interface StreamSubscriber {
  id: string;
  subject: Subject<WireStreamEvent>;
  connectedAt: Date;
}

/**
 * 在飞块的绝对态累积记录（补发/尾部的数据源；不落库、不进 eventBuffer）。
 *
 * 与 delta 的区别：delta 是"增量历史"，本记录是"该块此刻的完整内容"。
 * 应用语义是覆盖（幂等），因此帧数 = 在飞块数，与 token 数无关。
 */
interface BlockStateRecord {
  turnId: string;
  messageId: string;
  index: number;
  blockType: "text" | "reasoning" | "tool";
  /** text / reasoning 的当前全文 */
  text?: string;
  /** tool：调用 id / 名称 / 绝对参数 */
  toolCallId?: string;
  name?: string;
  arguments?: string;
  /** 已收到 block_end：之后的迟到 delta 一律忽略（block_end 是权威值）；
   *  随绝对态帧下发，客户端据此区分"仍在输出的块"与"已结束的块"。 */
  completed: boolean;
  /** 块首见时间（block_start 打点；首个增量先到时取其到达时间）：未完成帧据此给出已输出时长 */
  startedAt: number;
}

/** 块记录键：同一消息内按 blockIndex 唯一 */
function blockStateKey(messageId: string, index: number): string {
  return `${messageId}\u0000${index}`;
}

/**
 * 实时增量合并窗口（毫秒）。
 *
 * 目的：把逐核 delta 攒成一个时间窗再出帧，帧数从"token 数"降到"窗口数"。
 * 取值 30ms：约 33 帧/秒的出帧上限，肉眼仍是"逐段出现"；
 * 首字延迟不受影响——`block_start`、`block_end` 等非增量帧永远立即出帧，
 * 只有正文首片最多延后一个窗口。
 */
const DELTA_FLUSH_MS = 30;

/** 窗口内单会话合并体积上限：超过立即出帧，避免单帧过大 */
const DELTA_MERGE_MAX_BYTES = 256 * 1024;

/** 可合并的增量帧（内容只增不减，拼接语义） */
function isMergeableDelta(type: StreamEvent["type"]): boolean {
  return (
    type === "text_delta" ||
    type === "reasoning_delta" ||
    type === "tool_call_delta"
  );
}

/** 增量帧的内容体积（字节）：用于单帧上限判断 */
function deltaContentBytes(event: StreamEvent): number {
  const anyEvent = event as { text?: string; argumentsDelta?: string };
  const payload = anyEvent.text ?? anyEvent.argumentsDelta ?? "";
  return Buffer.byteLength(payload, "utf8");
}

/**
 * 合并两片增量：内容拼接，身份字段取首个非空，logSeq 取最新。
 *
 * 只动传输层的帧，不改落库内容（落库仍由 BlockAssembler 逐片累积）。
 */
function mergeDelta(prev: StreamEvent, next: StreamEvent): StreamEvent {
  const prevAny = prev as {
    toolCallId?: string;
    name?: string;
    argumentsDelta?: string;
    text?: string;
    logSeq?: number;
  };
  const nextAny = next as {
    toolCallId?: string;
    name?: string;
    argumentsDelta?: string;
    text?: string;
    logSeq?: number;
  };
  const logSeq = nextAny.logSeq ?? prevAny.logSeq;
  if (next.type === "tool_call_delta") {
    return {
      ...prev,
      ...(prevAny.toolCallId || nextAny.toolCallId
        ? { toolCallId: prevAny.toolCallId || nextAny.toolCallId }
        : {}),
      ...(prevAny.name || nextAny.name ? { name: prevAny.name || nextAny.name } : {}),
      argumentsDelta: `${prevAny.argumentsDelta ?? ""}${nextAny.argumentsDelta ?? ""}`,
      ...(logSeq === undefined ? {} : { logSeq }),
    } as StreamEvent;
  }
  return {
    ...prev,
    text: `${prevAny.text ?? ""}${nextAny.text ?? ""}`,
    ...(logSeq === undefined ? {} : { logSeq }),
  } as StreamEvent;
}

/**
 * 活跃流任务
 */
interface ActiveStream {
  sessionId: string;
  abortController: AbortController;
  subscribers: Map<string, StreamSubscriber>;
  eventBuffer: StreamEvent[];
  /** 在飞块的绝对态（key = messageId\0index） */
  blockStates: Map<string, BlockStateRecord>;
  /** 块首见时间（block_start 打点，key 同 blockStates）：首个增量晚于开块时，已耗时仍从开块起算 */
  blockStartedAt: Map<string, number>;
  /**
   * 实时增量合并窗口：key = `type\0messageId\0index`，值为已拼接的帧。
   * 窗口到期（或遇到非增量帧 / 超过体积上限）时统一出帧。
   */
  pendingDeltas: Map<string, StreamEvent>;
  /** 窗口内已累计的内容字节（触发提前出帧） */
  pendingBytes: number;
  pendingTimer: NodeJS.Timeout | null;
  /** 最近一次窗口出帧时间（诊断用） */
  lastFlushAt?: number;
  maxBufferSize: number;
  isRunning: boolean;
  startedAt: Date;
  /** 服务端持久化的 lastActiveAt，供 SSE 重连补发保持排序事实一致 */
  lastActiveAt?: string | null;
  /** 停止原因，由 stopStream 设置，subscribe 的 complete 回调通过闭包读取 */
  stopReason?: "user_cancel" | "completed" | "error";
  /** 流类型：chat=对话回合；maintenance=维护任务（手动压缩等伪流，buffer 无回合历史） */
  kind: "chat" | "maintenance";
  /**
   * 会话类型（web/bot/sub_agent/team）。
   *
   * 随流记录携带而不是按 sessionId 现查：SSE 连接补发必须在订阅发生的**同步栈**内
   * 完成（见 SessionEventsService 的 defer+concat 说明），而元信息端口是 async 的。
   */
  sessionType: string;
}

/**
 * 会话流管理器
 *
 * 职责：
 * - 管理每个会话的活跃流式任务生命周期
 * - 支持多客户端订阅同一会话的流式输出
 * - 维护事件缓冲区，使新加入的客户端能够追赶上当前进度
 * - 将流式输出与单个客户端连接解耦，实现刷新不中断
 * - 唯一发布点（publish）：一次调用完成 eventBuffer 缓存 + 进程内订阅者扇出
 *   + SSE 直投（经 streamRelay 回调推给 SessionEventsService，避免循环依赖）
 */
@Injectable()
export class SessionStreamManager {
  private readonly logger = new Logger(SessionStreamManager.name);
  private readonly activeStreams = new Map<string, ActiveStream>();
  /** 会话 → 回合占位 token（覆盖准备/执行/收尾，比流更长；见 beginTurn） */
  private readonly turnTokens = new Map<string, object>();
  /** 会话 → 删除封闭到期定时器（删除中/刚删除的短窗口内拒绝启动） */
  private readonly closingSessions = new Map<string, NodeJS.Timeout>();
  /** 删除封闭的保留时长：挡住删除后迟到的 preloadedSession 启动 */
  private static readonly CLOSING_TTL_MS = 60_000;
  private readonly DEFAULT_MAX_BUFFER_SIZE = 2000;
  /**
   * 进程启动标识：随每条事件下发（streamBootId）。进程重启后传输位置重置
   * （chunkSeq 从 1 起），前端幂等游标据此识别"位置已重置"，
   * 避免把新进程的首批事件误判为重复。取值来自全局 APP_BOOT_ID（与 jobs 快照同一真相）。
   */
  private readonly bootId = APP_BOOT_ID;
  /**
   * 每会话传输位置（publish 唯一盖戳点）：`{ base: 落库区间, ord: 区间内帧序号 }`。
   *
   * - 不随 ActiveStream 销毁重置：回合结束 stopStream 后下一回合继续在上一位置之上递增，
   *   否则新回合首帧会与前端旧游标冲突而被判为重复。
   * - `base` 前进（有新事件落库）时 `ord` 归零；`base` 必须单调——publishStream 先
   *   await 存储读、并发缓存重建可能让 logSeq 乱序，回退帧沿用当前 base 并递增 ord
   *   （只影响区间标注，不影响帧的顺序与去重）。
   * - 仅按会话累积，无清理钩子（量级与会话数同阶）。
   */
  private readonly chunkPosBySession = new Map<
    string,
    { base: number; ord: number }
  >();
  /**
   * 每会话最后已入库 seq 的保守下界（publish 时取 max(logSeq)）。
   *
   * logSeq 是发布时刻的入库游标（只会低估不会高估），供终态墓碑携带，作为
   * "客户端可能缺到哪"的下界；与 chunkPosBySession 同策略不随 stopStream 清理。
   */
  private readonly lastPersistedSeqBySession = new Map<string, number>();

  /**
   * SSE 直投回调（SessionEventsService 启动时注入）
   *
   * 经回调而非构造器注入：SessionEventsService 已依赖本服务（连接补发读 eventBuffer），
   * 反向构造器注入会成环；回调保持 publish 同步调用链，事件顺序不因 relay 而变。
   */
  private streamRelay?: (sessionId: string, event: StreamEvent) => void;

  /**
   * 注册 SSE 直投回调
   */
  setStreamRelay(fn: (sessionId: string, event: StreamEvent) => void): void {
    this.streamRelay = fn;
  }

  /**
   * 启动新的流式任务
   *
   * @param sessionId 会话 ID
   * @param abortController 用于中止底层 LLM 请求的控制器
   * @param kind 流类型：chat=对话回合（默认）；maintenance=维护任务（手动压缩等伪流，
   *             占用会话互斥但不产生回合内容，buffer 无历史——前端据此决定是否跳过事件页拉取）
   * @returns 是否成功启动（如果同一会话已有活跃流则返回 false）
   */
  startStream(
    sessionId: string,
    abortController: AbortController,
    kind: "chat" | "maintenance" = "chat",
    /** 会话类型（web/bot/sub_agent/team）；缺省按 web（补发 running 状态用） */
    sessionType: string = "web",
    /** 已写入会话元数据的活跃时间 */
    lastActiveAt?: string | null,
  ): boolean {
    if (this.activeStreams.has(sessionId)) {
      const existing = this.activeStreams.get(sessionId)!;
      if (existing.isRunning) {
        this.logger.warn(
          `Stream already running for session ${sessionId}, refusing to start new one`,
        );
        return false;
      }
    }

    const stream: ActiveStream = {
      sessionId,
      abortController,
      subscribers: new Map(),
      eventBuffer: [],
      blockStates: new Map(),
      blockStartedAt: new Map(),
      pendingDeltas: new Map(),
      pendingBytes: 0,
      pendingTimer: null,
      maxBufferSize: this.DEFAULT_MAX_BUFFER_SIZE,
      isRunning: true,
      startedAt: new Date(),
      lastActiveAt,
      kind,
      sessionType,
    };

    this.activeStreams.set(sessionId, stream);
    this.logger.log(`Stream started for session ${sessionId}`);
    return true;
  }

  /**
   * 订阅已存在的流（内部订阅：事件实时经 subject 转发，无游标补发——
   * 增量续传由 SSE 全局广播 + 前端 StreamEventHub((baseSeq, chunkSeq) 元组去重) 承担）
   *
   * @param sessionId 会话 ID
   * @param subscriberId 订阅者唯一标识
   * @returns 可观察的 Subject，如果流不存在或未运行则返回 null
   */
  subscribe(
    sessionId: string,
    subscriberId: string,
    onEvent: (data: WireStreamEvent) => void,
    onComplete: (reason: string) => void,
    onError: (err: any) => void,
  ): (() => void) | null {
    const stream = this.activeStreams.get(sessionId);
    if (!stream || !stream.isRunning) {
      return null;
    }

    const subject = new Subject<WireStreamEvent>();
    const subscriber: StreamSubscriber = {
      id: subscriberId,
      subject,
      connectedAt: new Date(),
    };

    stream.subscribers.set(subscriberId, subscriber);

    // 建立订阅，将事件转发到调用方提供的回调
    const subscription = subject.subscribe({
      next: (event) => onEvent(event),
      complete: () => {
        const stream = this.activeStreams.get(sessionId);
        onComplete(stream?.stopReason || "completed");
      },
      error: onError,
    });

    // 内部订阅者在流启动前注册，buffer 为空；订阅后事件经 subject 实时转发
    // （历史补发走 SSE 连接补发 → StreamEventHub 邮箱，不在此处重放）
    this.logger.debug(`Subscriber ${subscriberId} joined stream ${sessionId}`);

    // 返回取消订阅的清理函数
    return () => {
      subscription.unsubscribe();
      this.unsubscribe(sessionId, subscriberId);
    };
  }

  /**
   * 发布流式事件（唯一发布入口）
   *
   * 一次调用完成三件事：eventBuffer 缓存（供 SSE 连接补发）、进程内订阅者实时扇出、
   * 经 relay 直投该用户全部 SSE 客户端，调用方无需再单独广播。
   *
   * 收到 finish 事件时，自动聚合该 content 的所有 chunk，
   * 将连续的 text/think 事件合并为单个事件，减少新订阅者的事件数量。
   *
   * @param sessionId 会话 ID
   * @param event 流式事件（logSeq 由生产者赋值——"先入库后发事件"契约；baseSeq 由本方法推得）
   */
  publish(sessionId: string, event: StreamEvent): void {
    const stream = this.activeStreams.get(sessionId);
    if (!stream || !stream.isRunning) {
      return;
    }

    // 真实落库游标（生产者赋值、未钳制）：到达即记账。
    // 必须在入窗口之前更新——`getLastPersistedSeq` 是终态墓碑/诊断的读口，
    // 不能因为 30ms 的合并窗口而延后（否则停流瞬间读到的水位是旧值）。
    const arrivedLogSeq =
      typeof event.logSeq === "number" && Number.isFinite(event.logSeq)
        ? event.logSeq
        : undefined;
    if (arrivedLogSeq !== undefined) {
      const prev = this.lastPersistedSeqBySession.get(sessionId);
      if (prev === undefined || arrivedLogSeq > prev) {
        this.lastPersistedSeqBySession.set(sessionId, arrivedLogSeq);
      }
    }

    // 顺序契约：任何非增量帧之前，先把窗口里的增量吐出去。
    // 否则 block_end / finish 会先于正文到达，前端按完整块重建时会把窗口内的字覆盖掉。
    if (!isMergeableDelta(event.type)) {
      this.flushPendingDeltas(sessionId, stream);
    }

    // 收到 finish 事件时，清理该 content 的中间事件
    if (event.type === "finish" && event.messageId) {
      this.cleanupIntermediateEvents(stream, event.messageId);
    }

    // 在飞块绝对态：delta 只累积、不进 buffer（缓冲不再随 token 数增长）；
    // block_end 用完整块覆盖；finish 清掉该消息的记录（终态由 assistant/message 收口）。
    // 返回值 = "已被绝对态吸收" → 跳过 eventBuffer，但仍照常转发给在线订阅者。
    const absorbedByBlockState = this.accumulateBlockState(stream, event);

    // 增量帧进窗口（拼接后统一出帧；绝对态已在上面即时累积，补发不受窗口影响）
    if (isMergeableDelta(event.type)) {
      this.enqueueDelta(stream, event);
      return;
    }

    // absorbed=true 表示"已被绝对态吸收" → 不进 buffer（取反后用 storeInBuffer 表达）
    this.publishNow(stream, sessionId, event, !absorbedByBlockState);
  }

  /**
   * 把一个事件真正发出去（盖戳 → 可选入 buffer → 扇出 → relay）。
   *
   * 从 `publish` 拆出来是为了让窗口 flush 复用同一条出帧路径：
   * 位置戳必须在**出帧时**计算（窗口内可能跨过一次落库，base 要前进）。
   */
  private publishNow(
    stream: ActiveStream,
    sessionId: string,
    event: StreamEvent,
    storeInBuffer: boolean,
  ): void {
    // 真实落库游标（生产者赋值、未钳制）：终态墓碑与 SSE logSeq 共用
    const rawLog =
      typeof event.logSeq === "number" && Number.isFinite(event.logSeq)
        ? event.logSeq
        : undefined;

    // 传输位置 = 落库区间(base) + 区间内帧序号(ord)。
    // base 取 logSeq（发布时刻的入库游标）；并发 publishStream 可能乱序，回退时
    // 钳制到当前 base 并递增 ord，保证 (base, ord) 字典序严格单调。
    const prevPos = this.chunkPosBySession.get(sessionId);
    const rawBase = rawLog ?? prevPos?.base ?? 0;
    const base = prevPos ? Math.max(rawBase, prevPos.base) : rawBase;
    const ord = prevPos && base === prevPos.base ? prevPos.ord + 1 : 1;
    this.chunkPosBySession.set(sessionId, { base, ord });

    // baseSeq = 钳制后的传输基座（只用于重放去重，不能代表日志尾）；
    // logSeq 由生产者给出、原样透传（日志回绕后它会随日志尾下降，客户端据此推进水位）。
    // 裸运行时帧（生产者未给 logSeq）不携带它，客户端水位保持不动。
    const stamped: StreamEvent = {
      ...event,
      baseSeq: base,
      chunkSeq: ord,
      streamBootId: this.bootId,
    };

    // 缓存事件（增量帧与已被绝对态吸收的帧不进 buffer：补发改由 block_state 承担）
    if (storeInBuffer) {
      stream.eventBuffer.push(stamped);
      if (stream.eventBuffer.length > stream.maxBufferSize) {
        stream.eventBuffer.shift();
      }
    }

    // 广播到所有订阅者
    for (const subscriber of stream.subscribers.values()) {
      try {
        subscriber.subject.next(stamped);
      } catch (error) {
        this.logger.warn(
          `Failed to send to subscriber ${subscriber.id}, removing`,
        );
        stream.subscribers.delete(subscriber.id);
      }
    }

    // SSE 直投：所有在线客户端（单账户，多窗口）
    this.streamRelay?.(sessionId, stamped);
  }

  /** 增量入窗口：按块拼接，窗口到期统一出帧（首帧不动，后续片累加） */
  private enqueueDelta(stream: ActiveStream, event: StreamEvent): void {
    const anyEvent = event as { messageId?: string; index?: number };
    const key = `${event.type}\u0000${anyEvent.messageId ?? ""}\u0000${
      anyEvent.index ?? ""
    }`;
    const prev = stream.pendingDeltas.get(key);
    stream.pendingDeltas.set(key, prev ? mergeDelta(prev, event) : { ...event });
    stream.pendingBytes += deltaContentBytes(event);

    // 体积上限：不等窗口，立即出帧（避免单帧过大）
    if (stream.pendingBytes >= DELTA_MERGE_MAX_BYTES) {
      this.flushPendingDeltas(stream.sessionId, stream);
      return;
    }

    if (stream.pendingTimer) return;
    const timer = setTimeout(() => {
      stream.pendingTimer = null;
      this.flushPendingDeltas(stream.sessionId, stream);
    }, DELTA_FLUSH_MS);
    // CLI/测试进程退出不被窗口定时器挂住
    timer.unref?.();
    stream.pendingTimer = timer;
  }

  /**
   * 排空窗口：清定时器 + 逐帧出帧。
   *
   * 出帧时按块在 Map 中的顺序发（同一块的先后由拼接保证），位置戳在出帧时计算。
   */
  private flushPendingDeltas(
    sessionId: string,
    stream?: ActiveStream,
  ): void {
    const target = stream ?? this.activeStreams.get(sessionId);
    if (!target) return;
    if (target.pendingTimer) {
      clearTimeout(target.pendingTimer);
      target.pendingTimer = null;
    }
    if (target.pendingDeltas.size === 0) return;

    const frames = [...target.pendingDeltas.values()];
    target.pendingDeltas.clear();
    target.pendingBytes = 0;
    target.lastFlushAt = Date.now();

    for (const frame of frames) {
      // 增量帧不进 buffer（补发由 block_state 承担），但仍要出帧
      this.publishNow(target, sessionId, frame, false);
    }
  }

  /** 宿主/测试驱动：立即把窗口内的增量出帧（不等定时器） */
  flushDeltaWindow(sessionId: string): void {
    this.flushPendingDeltas(sessionId);
  }

  /**
   * 维护"在飞块绝对态"（补发 / 快照尾部的数据源）。
   *
   * - 三类 delta 累积成全文 / 全参数，**返回 true**（不进 eventBuffer）；
   * - `block_start` 只打首见时间点（不建记录，仍进 buffer）；
   * - `block_end` 用完整块覆盖记录（权威值），仍进 buffer（新订阅者可用它直接建块）；
   * - `finish` 清掉该消息的全部记录（终态已由 assistant/message 收口）。
   */
  private accumulateBlockState(
    stream: ActiveStream,
    event: StreamEvent,
  ): boolean {
    if (event.type === "block_start") {
      const { messageId, index } = event as {
        messageId?: string;
        index?: number;
      };
      if (!messageId || typeof index !== "number") return false;
      // 首见即打点（与 BlockAssembler 的 timing.startedAt 同口径）；不在此建块记录：
      // 开块的类型名与增量不一致，且尚无内容可补发
      const key = blockStateKey(messageId, index);
      if (!stream.blockStartedAt.has(key)) {
        stream.blockStartedAt.set(key, Date.now());
      }
      return false;
    }

    if (
      event.type === "text_delta" ||
      event.type === "reasoning_delta" ||
      event.type === "tool_call_delta"
    ) {
      const { messageId, index, turnId } = event as {
        messageId?: string;
        index?: number;
        turnId?: string;
      };
      if (!messageId || typeof index !== "number") return true;
      const key = blockStateKey(messageId, index);
      const kind: BlockStateRecord["blockType"] =
        event.type === "tool_call_delta"
          ? "tool"
          : event.type === "text_delta"
            ? "text"
            : "reasoning";
      let record = stream.blockStates.get(key);
      if (!record) {
        record = {
          turnId: turnId ?? "",
          messageId,
          index,
          blockType: kind,
          completed: false,
          startedAt: stream.blockStartedAt.get(key) ?? Date.now(),
        };
        stream.blockStates.set(key, record);
      }
      // 同一 index 换块类型不应发生：保持首个记录的类型，避免内容串块
      if (record.blockType !== kind) return true;
      // 已收 block_end（完整块）之后到达的迟到 delta：忽略，避免把权威值再拼长
      if (record.completed) return true;
      if (!record.turnId && turnId) record.turnId = turnId;
      if (kind === "tool") {
        const { toolCallId, name, argumentsDelta } = event as {
          toolCallId?: string;
          name?: string;
          argumentsDelta?: string;
        };
        if (toolCallId) record.toolCallId = toolCallId;
        if (name) record.name = name;
        if (argumentsDelta) {
          record.arguments = (record.arguments ?? "") + argumentsDelta;
        }
      } else {
        const { text } = event as { text?: string };
        record.text = (record.text ?? "") + (text ?? "");
      }
      return true;
    }

    if (event.type === "block_end") {
      const { messageId, index, turnId, block } = event as {
        messageId?: string;
        index?: number;
        turnId?: string;
        block?: {
          type?: string;
          text?: string;
          summary?: string;
          toolCallId?: string;
          name?: string;
          arguments?: string;
        };
      };
      if (!messageId || typeof index !== "number" || !block) return false;
      const kind =
        block.type === "tool-call"
          ? ("tool" as const)
          : block.type === "reasoning"
            ? ("reasoning" as const)
            : block.type === "text"
              ? ("text" as const)
              : null;
      // 图片 / KB 引用等块不需要"在飞绝对态"（终态消息会带完整块）
      if (!kind) return false;
      const key = blockStateKey(messageId, index);
      const prev = stream.blockStates.get(key);
      const record: BlockStateRecord = {
        turnId: turnId ?? prev?.turnId ?? "",
        messageId,
        index,
        blockType: kind,
        completed: true,
        startedAt: prev?.startedAt ?? stream.blockStartedAt.get(key) ?? Date.now(),
      };
      if (kind === "tool") {
        record.toolCallId = block.toolCallId ?? prev?.toolCallId;
        record.name = block.name ?? prev?.name;
        record.arguments = block.arguments ?? prev?.arguments ?? "";
      } else if (kind === "reasoning") {
        record.text = block.summary ?? block.text ?? prev?.text ?? "";
      } else {
        record.text = block.text ?? "";
      }
      stream.blockStates.set(key, record);
      return false;
    }

    if (event.type === "finish") {
      const { messageId } = event as { messageId?: string };
      if (messageId) {
        for (const [key, record] of [...stream.blockStates]) {
          if (record.messageId === messageId) stream.blockStates.delete(key);
        }
        const prefix = `${messageId}\u0000`;
        for (const key of [...stream.blockStartedAt.keys()]) {
          if (key.startsWith(prefix)) stream.blockStartedAt.delete(key);
        }
      }
      return false;
    }

    return false;
  }

  /** 把当前在飞块导出为绝对态帧（补发 / 快照尾部共用；不带传输位置，客户端按幂等覆盖应用） */
  private blockStateFrames(stream: ActiveStream): StreamEvent[] {
    if (stream.blockStates.size === 0) return [];
    const frames: StreamEvent[] = [];
    const now = Date.now();
    for (const record of stream.blockStates.values()) {
      const base = {
        type: "block_state" as const,
        turnId: record.turnId,
        messageId: record.messageId,
        index: record.index,
        blockType: record.blockType,
        completed: record.completed,
        // 未完成块带"已输出时长"：客户端的秒表起点只存在内存里，整页重建后会丢，
        // 只能由服务端告知。发时长而非时间戳，不依赖前后端时钟一致。
        // 已完成块不带——权威时长由 block_end 的 timing 给出。
        ...(record.completed
          ? {}
          : { elapsedMs: Math.max(0, now - record.startedAt) }),
      };
      if (record.blockType === "tool") {
        frames.push({
          ...base,
          ...(record.toolCallId ? { toolCallId: record.toolCallId } : {}),
          ...(record.name ? { name: record.name } : {}),
          arguments: record.arguments ?? "",
        } as StreamEvent);
      } else {
        frames.push({ ...base, text: record.text ?? "" } as StreamEvent);
      }
    }
    return frames;
  }

  /**
   * 清理指定 messageId 在 eventBuffer 中的中间事件
   *
   * block_end 携带该块的权威终态，新订阅者只需回合级事件 + block_end + finish 即可重建，
   * 因此移除 block_start/text_delta/reasoning_delta/tool_call_delta 等中间增量事件。
   */
  private cleanupIntermediateEvents(
    stream: ActiveStream,
    messageId: string,
  ): void {
    stream.eventBuffer = stream.eventBuffer.filter((e) => {
      if ((e as { messageId?: string }).messageId !== messageId) return true;
      return !(
        e.type === "block_start" ||
        e.type === "text_delta" ||
        e.type === "reasoning_delta" ||
        e.type === "tool_call_delta"
      );
    });

    this.logger.debug(
      `Cleaned up intermediate events for message ${messageId}`,
    );
  }

  /**
   * 取消订阅
   *
   * @param sessionId 会话 ID
   * @param subscriberId 订阅者 ID
   */
  unsubscribe(sessionId: string, subscriberId: string): void {
    const stream = this.activeStreams.get(sessionId);
    if (!stream) {
      return;
    }

    const existed = stream.subscribers.delete(subscriberId);
    if (existed) {
      this.logger.debug(
        `Subscriber ${subscriberId} left stream ${sessionId}, remaining: ${stream.subscribers.size}`,
      );
    }
  }

  /**
   * 中止底层 LLM 请求（不关闭流）
   *
   * 仅触发 abortController.abort()，让 Agent 引擎捕获中止后
   * 生成 finish 事件并广播，再由 runAgentEngine 自然结束流。
   * 与 stopStream 的区别：不关闭订阅者连接，保留 finish 事件的传输通道。
   */
  abortStream(sessionId: string): void {
    const stream = this.activeStreams.get(sessionId);
    if (!stream) {
      return;
    }
    try {
      stream.abortController.abort();
    } catch (error) {
      this.logger.warn(`Error aborting stream for ${sessionId}:`, error);
    }
    this.logger.log(`Stream aborted for session ${sessionId}`);
  }

  /**
   * 停止流式任务
   *
   * expected 用于身份校验：只停止调用方自己启动的那一类流/那个 controller。
   * 防止陈旧回合或维护任务按 sessionId 误停当前对话流（实测出现过 turn 仍在
   * 运行时 chat stream 被 completed 关闭，导致上层把 run 提前结算）。
   *
   * @param sessionId 会话 ID
   * @param reason 停止原因
   * @param expected 可选的流身份（kind / abortController）
   * @returns 仅实际释放当前流时为 true，迟到的任务不得再广播终态或唤醒队列。
   */
  stopStream(
    sessionId: string,
    reason: "user_cancel" | "completed" | "error",
    expected?: {
      kind?: "chat" | "maintenance";
      abortController?: AbortController;
    },
  ): boolean {
    const stream = this.activeStreams.get(sessionId);
    if (!stream?.isRunning) return false;

    if (expected?.kind && stream.kind !== expected.kind) {
      this.logger.warn(
        `Refusing to stop ${stream.kind} stream for session ${sessionId} with expected kind ${expected.kind}`,
      );
      return false;
    }
    if (
      expected?.abortController &&
      stream.abortController !== expected.abortController
    ) {
      this.logger.warn(
        `Refusing to stop stale stream for session ${sessionId} (abortController mismatch, kind: ${stream.kind})`,
      );
      return false;
    }

    // 先把窗口里的增量吐出去再关流：否则取消时最后 30ms 的文字用户看不到
    this.flushPendingDeltas(sessionId, stream);

    stream.isRunning = false;
    stream.stopReason = reason;

    // 通知所有订 阅者流已结束，然后关闭连接
    for (const subscriber of stream.subscribers.values()) {
      try {
        subscriber.subject.complete();
      } catch (error) {
        // 忽略错误，客户端可能已断开
      }
    }

    // 中止底层 LLM 请求
    try {
      stream.abortController.abort();
    } catch (error) {
      this.logger.warn(`Error aborting stream for ${sessionId}:`, error);
    }

    // complete/abort 的同步回调可能已登记下一条流，不能按 sessionId 误删。
    if (this.activeStreams.get(sessionId) !== stream) return false;
    this.activeStreams.delete(sessionId);
    this.logger.log(
      `Stream stopped for session ${sessionId}, kind: ${stream.kind}, sessionType: ${stream.sessionType}, reason: ${reason}, had ${stream.subscribers.size} subscribers, uptime: ${Date.now() - stream.startedAt.getTime()}ms`,
    );
    return true;
  }

  /**
   * 获取流状态
   *
   * @param sessionId 会话 ID
   */
  getStreamStatus(sessionId: string): {
    isRunning: boolean;
    subscriberCount: number;
    bufferedEventCount: number;
    /** 窗口内待出帧的增量条数（诊断/测试用） */
    pendingDeltaCount: number;
    /** 最近一次窗口出帧时间 */
    lastFlushAt?: number;
    startedAt?: Date;
  } | null {
    const stream = this.activeStreams.get(sessionId);
    if (!stream) {
      return null;
    }

    return {
      isRunning: stream.isRunning,
      subscriberCount: stream.subscribers.size,
      bufferedEventCount: stream.eventBuffer.length,
      pendingDeltaCount: stream.pendingDeltas.size,
      ...(stream.lastFlushAt === undefined ? {} : { lastFlushAt: stream.lastFlushAt }),
      startedAt: stream.startedAt,
    };
  }

  /**
   * 最后已入库 seq（保守下界；无记录返回 null）。
   * 终态墓碑用它告诉客户端"日志至少到这里"，供诊断与后续增量补拉。
   */
  getLastPersistedSeq(sessionId: string): number | null {
    return this.lastPersistedSeqBySession.get(sessionId) ?? null;
  }

  /**
   * 检查会话是否有活跃流
   *
   * @param sessionId 会话 ID
   */
  hasActiveStream(sessionId: string): boolean {
    const stream = this.activeStreams.get(sessionId);
    return stream !== undefined && stream.isRunning;
  }

  // ─── 回合占位（比"流"更长的生命周期）───

  /**
   * 标记一个回合开始。
   *
   * 与 activeStreams 的区别：回合覆盖"启动准备 → 引擎执行 → 收尾"整段，
   * 而流只覆盖中间一段（准备阶段尚未建流、收尾阶段流已关闭）。删除/归档
   * 这类破坏性操作必须看回合，不能只看流。
   *
   * token 用于身份校验：旧回合迟到的 finally 不能释放新回合的占位。
   */
  beginTurn(sessionId: string, token: object): void {
    this.turnTokens.set(sessionId, token);
  }

  /** 释放回合占位；token 不匹配（已换新回合）时忽略。幂等。 */
  endTurn(sessionId: string, token: object): void {
    if (this.turnTokens.get(sessionId) !== token) return;
    this.turnTokens.delete(sessionId);
  }

  hasActiveTurn(sessionId: string): boolean {
    return this.turnTokens.has(sessionId);
  }

  hasActiveTurnIn(sessionIds: Iterable<string>): boolean {
    for (const id of sessionIds) {
      if (this.turnTokens.has(id)) return true;
    }
    return false;
  }

  /**
   * 封闭会话入口（删除中）。
   *
   * 保留 CLOSING_TTL_MS 而不是删除即清：删除完成后数据已不存在，但 Bot 等路径
   * 可能拿着 `preloadedSession` 迟到启动，短窗口内继续拒绝它们。TTL 到期自动清理，
   * 避免 Map 泄漏。
   */
  markClosing(sessionId: string): void {
    const existing = this.closingSessions.get(sessionId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.closingSessions.delete(sessionId);
    }, SessionStreamManager.CLOSING_TTL_MS);
    timer.unref?.();
    this.closingSessions.set(sessionId, timer);
  }

  /** 解除封闭（删除失败、会话仍在时用）。 */
  unmarkClosing(sessionId: string): void {
    const timer = this.closingSessions.get(sessionId);
    if (timer) clearTimeout(timer);
    this.closingSessions.delete(sessionId);
  }

  isClosing(sessionId: string): boolean {
    return this.closingSessions.has(sessionId);
  }

  /**
   * 获取所有活跃流（SSE 订阅建立时补发 eventBuffer 用；单账户故无用户维度）。
   *
   * activeStreams 是 Map<sessionId, ActiveStream>；由 SessionEventsService.subscribe
   * 逐条补发缓存事件，替代前端 catchup HTTP 拉取——统一走全局 SSE 通道。
   */
  getActiveStreams(): ActiveStream[] {
    const result: ActiveStream[] = [];
    for (const stream of this.activeStreams.values()) {
      if (stream.isRunning) result.push(stream);
    }
    return result;
  }

  /**
   * 在飞尾部：活跃流 eventBuffer 中"最后一个 checkpoint（finish/turn_end）之后"的帧。
   *
   * 供带内 snapshot 使用：事件页只含已落盘内容，正在输出的 delta 只在 buffer 里，
   * 必须随快照一起下发，客户端 fold 之后才能看到当前回合的已输出部分。
   *
   * 找不到 checkpoint（该回合还没结束过 / buffer 已滚动）时返回**整个 buffer**：
   * 这些帧要么尚未落盘（需要重放），要么已被事件页覆盖（客户端按 `logSeq < endSeq`
   * 过滤掉）。前端旧的实现此时返回空，会直接放弃在飞内容——这里刻意更完整。
   *
   * 返回浅拷贝：调用方可能持有该数组跨越一次异步读页，不能与 publishes 竞争。
   */
  getInFlightTail(sessionId: string): StreamEvent[] {
    const stream = this.activeStreams.get(sessionId);
    if (!stream) return [];
    // 回合级/块级非增量帧（turn_start、block_start/end、usage、finish、subagent_link…）
    const frames = this.tailFrames(stream);
    // 在飞内容以"绝对态"下发：帧数 = 在飞块数，与 delta 数量无关；
    // 不带传输位置 → 客户端去重 fail-open，重复应用幂等（覆盖而非追加）。
    return [...frames, ...this.blockStateFrames(stream)];
  }

  /** 尾部非增量帧：最后一个 checkpoint（finish / turn_end）之后的缓冲内容 */
  private tailFrames(stream: ActiveStream): StreamEvent[] {
    for (let i = stream.eventBuffer.length - 1; i >= 0; i -= 1) {
      const type = stream.eventBuffer[i].type;
      if (type === "finish" || type === "turn_end") {
        return stream.eventBuffer.slice(i + 1);
      }
    }
    return stream.eventBuffer.slice();
  }

  /** 在飞块绝对态（连接补发用；与快照尾部同源，不带传输位置） */
  getInFlightBlockStates(sessionId: string): StreamEvent[] {
    const stream = this.activeStreams.get(sessionId);
    return stream ? this.blockStateFrames(stream) : [];
  }

  /**
   * 获取活跃流数量（用于监控）
   */
  getActiveStreamCount(): number {
    let count = 0;
    for (const stream of this.activeStreams.values()) {
      if (stream.isRunning) {
        count++;
      }
    }
    return count;
  }
}
