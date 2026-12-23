/**
 * 微压缩（一级，本地无 LLM）：工具结果头尾裁剪 + 思考轮次剥离。
 *
 * 设计要点：
 * - 纯计算：不改写消息对象、不落库；写入由调用方（MicrocompactService）经 CompactionDataSource 执行。
 * - 保护规则：
 *   A. 最后真实用户消息（source.kind==='user'）起（含）到末尾全部保护——工具裁剪适用；
 *   B. 思考剥离按轮次保留：最新真实用户轮次无条件保留；再向前逐轮判断，
 *      上一轮异常结束（含手动停止）则继续保留（下一轮可能是该任务的延续），
 *      直到遇到正常结束的轮次为止；其余整轮剥离；
 *   C. 异常判定：turn/finish.finishReason === 'stop' 为正常；无记录时看该轮最后
 *      一条消息是否为带正文的 assistant 消息（否则视为异常）；
 *   D. 自动注入消息（kind='model' / source.kind!=='user'）不算轮次，向前判断时跳过；
 *   E. 思考剥离按整轮为界，写成一条 thinking/prune 分界事件（throughMessageId），
 *      不再逐消息落库。
 * - 收益门槛由 MicrocompactService 判定：本次计划节省必须达到“计划压缩量的 1/3”才执行；
 *   不达标时整批放弃（不写库、不打断前缀缓存），由调用方转二级 LLM 压缩。
 * - 收益范围：思考剥离对有思考能力的历史思考真实有效——默认策略下同模型历史轮次
 *   全部保留思考，此处才有块可剥；模型无思考能力时读取管线
 *   （message-transform.pipeline 的 reasoningPolicyStep）已把思考从视图剥离，
 *   此处无块可剥。这是预期行为，不是漏判。
 */
import type { Message, ToolResultBlock } from '../../../common/types/conversation.types';
import { isUserFacingMessage } from '../../../common/types/conversation.types';
import { PRUNE_STRATEGY_HEAD_TAIL } from '../../../common/persistence/types';

/** 工具结果裁剪阈值（字符）：超过才进入候选 */
export const PRUNING_TOOL_RESULT_MAX_LENGTH = 1000;
/**
 * 裁剪最小收益（字符）：候选内容必须比"头尾保留 + 省略标记"多出这么多才裁剪。
 * 保证裁剪后必然更短——已裁剪内容不再入候选（幂等），不会写出零收益/变长事件。
 */
export const MIN_PRUNE_GAIN = 200;
/** 最小收益门槛（token）：整批估算节省低于此值则放弃本次微压缩 */
export const MICROCOMPACT_MIN_TOKEN_SAVINGS = 256;
/** 恒不裁剪的工具结果（学习/待办类，裁剪会让模型失忆） */
const SKIPPED_TOOL_NAMES = new Set(['tool_learn', 'todo']);
/**
 * 工具技能正文的完整性标记：skill_learn 返回懒加载工具包定义时首尾各带一个。
 * 只要标记俱在就不裁剪——头尾截断会把 <tool_definition> 切成残片，模型按残片
 * 传参会持续触发参数校验失败。真实技能（无标记）仍按原规则裁剪。
 */
const TOOL_SKILL_MARKER = '<!-- tool-skill:';

/**
 * 微压缩输入消息：视图消息（getHistory），运行时节点带 turnId（replayer MessageNode）。
 * turnId 缺失的消息不参与轮次判定（无法判定轮次原子性，保守保留）。
 */
export interface MicrocompactMessage extends Message {
  turnId?: string | null;
  /** 回合结束原因：turn/finish 折叠时挂在该回合最后一条可见节点上（replayer MessageNode） */
  turnFinishReason?: string;
}

export interface MicrocompactPlanEntry {
  /** 视图消息 index（与 TokenMeasurement.nodes[].index 同口径） */
  index: number;
  messageId: string;
  strategy: typeof PRUNE_STRATEGY_HEAD_TAIL;
  newContent: string;
  prunedBytes: number;
  /** 估算节省 token（可 <= 0；总门槛只累计正值） */
  prunedTokens: number;
}

/**
 * 思考剥离分界计划：一条 thinking/prune 事件覆盖 [0..throughMessageId]。
 * throughMessageId 是分界线消息（第一个保留轮次之前的那条），按 id 而不是 seq
 * 定位——side_chat/inherit 与分支/克隆导入会重编 seq，但保留 messageId。
 */
export interface ThinkingStripPlan {
  throughMessageId: string;
  /** 分界线所在回合 id（诊断用） */
  throughTurnId?: string;
  /** 被剥离的回合数（连续消息段数，含注入型回合） */
  strippedTurns: number;
  /** 被剥离消息数（含非空 reasoning 的消息数） */
  strippedMessages: number;
  /** 剥离字符数 */
  prunedBytes: number;
  /** 估算节省 token（仅正收益求和） */
  prunedTokens: number;
  /** 按视图 index 的节省（占用锚点扣减用，不落库） */
  savings: Array<{ index: number; tokens: number }>;
}

export interface MicrocompactPlan {
  /** 工具结果裁剪条目（逐条 message/prune） */
  entries: MicrocompactPlanEntry[];
  /** 工具结果裁剪条数 */
  toolPruneCount: number;
  /** 思考剥离条数（消息数） */
  thinkingStripCount: number;
  /** 思考剥离分界（无可见思考可剥时为 null） */
  thinkingStrip: ThinkingStripPlan | null;
  /** 估算总节省 token（仅正收益求和） */
  totalTokenSavings: number;
}

export interface MicrocompactPlanOptions {
  maxLength?: number;
  headTailChars?: number;
  minPruneGain?: number;
}

/**
 * 计算本次本地裁剪所需的最小收益（token）。
 *
 * 按当前档位的实际保留比例估算 LLM 压缩会压缩掉的总量：
 *   plannedCompressedTokens = beforeTokens × (1 − retainRatio)
 *   requiredSavings = ceil(plannedCompressedTokens / 3)
 *
 * 例：保留 25% → 计划压缩 75% → 至少裁掉总占用的 25% 才只走一级裁剪。
 * 保留现有 MICROCOMPACT_MIN_TOKEN_SAVINGS 作为绝对下限。
 */
export function computeRequiredPruneSavings(
  beforeTokens: number,
  retainRatio: number,
): number {
  const safeBeforeTokens = Number.isFinite(beforeTokens)
    ? Math.max(0, beforeTokens)
    : 0;
  const safeRetainRatio = Number.isFinite(retainRatio)
    ? Math.min(1, Math.max(0, retainRatio))
    : 0.2;
  // 用 beforeTokens − floor(beforeTokens × retainRatio) 计算计划压缩量，
  // 避免 1 − retainRatio 的浮点尾差把恰好整除的值向上多取 1。
  const retainTokens = Math.floor(safeBeforeTokens * safeRetainRatio);
  const plannedCompressedTokens = Math.max(0, safeBeforeTokens - retainTokens);
  return Math.max(
    MICROCOMPACT_MIN_TOKEN_SAVINGS,
    Math.ceil(plannedCompressedTokens / 3),
  );
}

/**
 * 构建微压缩计划（纯计算）。
 * @param input.messages 视图消息（与主请求一致；回合结束原因挂在各回合最后一条可见节点上）
 * @param input.estimateTextTokens 文本 token 估算（注入以便测试；与快照同一 meter）
 */
export async function buildMicrocompactPlan(input: {
  messages: readonly MicrocompactMessage[];
  estimateTextTokens: (text: string) => Promise<number>;
  options?: MicrocompactPlanOptions;
}): Promise<MicrocompactPlan> {
  const { messages, estimateTextTokens } = input;
  const options = input.options ?? {};
  const maxLength = options.maxLength ?? PRUNING_TOOL_RESULT_MAX_LENGTH;
  const headTailChars = options.headTailChars ?? Math.floor(maxLength / 2);
  const minPruneGain = options.minPruneGain ?? MIN_PRUNE_GAIN;

  // A. 最后真实用户消息起（含）全部保护；找不到真实用户消息 → 全部保护（protectedFromIndex=0）
  const lastRealUserIndex = findLastRealUserMessageIndex(messages);
  const protectedFromIndex = lastRealUserIndex < 0 ? 0 : lastRealUserIndex;

  const entries: MicrocompactPlanEntry[] = [];

  // ① 工具结果裁剪（单条候选条件；只处理保护区之前）
  for (let i = 0; i < protectedFromIndex; i++) {
    const entry = await buildToolPruneEntry({
      message: messages[i]!,
      index: i,
      maxLength,
      headTailChars,
      minPruneGain,
      estimateTextTokens,
    });
    if (entry) entries.push(entry);
  }

  // ② 思考剥离（轮次保留 + 单条分界事件）
  const thinkingStrip = await buildThinkingStripPlan({
    messages,
    estimateTextTokens,
  });

  const toolSavings = entries.reduce((acc, e) => acc + Math.max(0, e.prunedTokens), 0);
  return {
    entries,
    toolPruneCount: entries.length,
    thinkingStripCount: thinkingStrip?.strippedMessages ?? 0,
    thinkingStrip,
    totalTokenSavings: toolSavings + (thinkingStrip?.prunedTokens ?? 0),
  };
}

/** 从后往前找最后一条真实用户消息（source.kind==='user'）；找不到返回 -1（调用方按"全部保护"处理） */
function findLastRealUserMessageIndex(messages: readonly MicrocompactMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== 'user') continue;
    if (isUserFacingMessage(message)) return i;
  }
  return -1;
}

/** 视图节点的轮次归属（replayer MessageNode）；缺失返回 null */
function readTurnId(message: MicrocompactMessage | undefined): string | null {
  return message?.turnId ?? null;
}

/** 真实用户消息：role=user 且 source.kind==='user'（注入/队列投递不算轮次） */
function isRealUserMessage(message: MicrocompactMessage): boolean {
  return message.role === 'user' && isUserFacingMessage(message);
}

/** 同一 turnId 的连续消息段（turn run） */
interface TurnRun {
  turnId: string;
  firstIndex: number;
  lastIndex: number;
  /** 段内是否含真实用户消息 → 该段是一个"真实用户轮次" */
  hasRealUser: boolean;
}

/** 按视图顺序切连续 turn run；无 turnId 的消息跳过（不参与轮次判定） */
function buildTurnRuns(messages: readonly MicrocompactMessage[]): TurnRun[] {
  const runs: TurnRun[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    const turnId = readTurnId(message);
    if (!turnId) continue;
    const last = runs[runs.length - 1];
    if (last && last.turnId === turnId) {
      last.lastIndex = i;
      if (!last.hasRealUser && isRealUserMessage(message)) last.hasRealUser = true;
      continue;
    }
    runs.push({
      turnId,
      firstIndex: i,
      lastIndex: i,
      hasRealUser: isRealUserMessage(message),
    });
  }
  return runs;
}

/**
 * 轮次是否正常结束：
 * 1. 已记录的结束原因优先（turn/finish 折叠时挂在回合最后一条可见节点上）：
 *    仅 finishReason === 'stop' 视为正常；
 * 2. 无记录值 → 回退到"最后一条消息是否为带正文的 assistant 消息"。
 *    最后是 tool 结果 / 只有 tool-call / user 消息 → 视为异常（任务未收口）。
 */
function turnEndedNormally(
  run: TurnRun,
  messages: readonly MicrocompactMessage[],
): boolean {
  const last = messages[run.lastIndex];
  const reason = last?.turnFinishReason?.trim();
  if (reason) return reason === 'stop';
  if (!last || last.role !== 'assistant') return false;
  return last.content.some(
    (block) => block.type === 'text' && block.text.trim().length > 0,
  );
}

/**
 * 计算思考剥离分界：
 * - 最新真实用户轮次无条件保留；
 * - 向前逐轮：异常结束 → 该轮也保留并继续向前；正常结束 → 到此为止（该轮剥离）；
 * - 分界 = 第一个保留轮次之前的那条消息（落在回合边缘，保证整轮为界）。
 */
function resolveThinkingStripBoundary(input: {
  messages: readonly MicrocompactMessage[];
}): { boundaryIndex: number; runs: TurnRun[] } | null {
  const { messages } = input;
  const runs = buildTurnRuns(messages);
  const rounds = runs.filter((run) => run.hasRealUser);
  if (rounds.length === 0) return null;

  let keepFrom = rounds.length - 1;
  while (keepFrom > 0 && !turnEndedNormally(rounds[keepFrom - 1]!, messages)) {
    keepFrom--;
  }

  const frontier = rounds[keepFrom]!;
  const boundaryIndex = frontier.firstIndex - 1;
  if (boundaryIndex < 0) return null;
  return { boundaryIndex, runs };
}

/** 分界线及之前最后一个 turn run（诊断用 throughTurnId） */
function findLastRunBefore(
  runs: readonly TurnRun[],
  boundaryIndex: number,
): TurnRun | undefined {
  let found: TurnRun | undefined;
  for (const run of runs) {
    if (run.lastIndex > boundaryIndex) break;
    found = run;
  }
  return found;
}

/**
 * 生成思考剥离计划：分界区内所有非空 reasoning 汇总为一条分界事件。
 * 幂等：已剥离（读取管线填充空 summary）的块不计入；无可见思考 → 返回 null。
 */
async function buildThinkingStripPlan(input: {
  messages: readonly MicrocompactMessage[];
  estimateTextTokens: (text: string) => Promise<number>;
}): Promise<ThinkingStripPlan | null> {
  const { messages, estimateTextTokens } = input;
  const boundary = resolveThinkingStripBoundary({ messages });
  if (!boundary) return null;

  const { boundaryIndex, runs } = boundary;
  const boundaryMessage = messages[boundaryIndex];
  if (!boundaryMessage) return null;

  const emptyTokens = await estimateTextTokens('');
  const savings: Array<{ index: number; tokens: number }> = [];
  let strippedChars = 0;
  let strippedMessages = 0;
  let savedTokens = 0;

  for (let i = 0; i <= boundaryIndex; i++) {
    const message = messages[i]!;
    let messageChars = 0;
    let messageTokens = 0;
    for (const block of message.content) {
      if (block.type !== 'reasoning') continue;
      // 已剥离（读取管线把空 summary 填成 ' '）→ 幂等跳过
      if (block.summary.trim().length === 0) continue;
      messageChars += block.summary.length;
      const blockTokens = (await estimateTextTokens(block.summary)) - emptyTokens;
      if (blockTokens > 0) messageTokens += blockTokens;
    }
    if (messageChars === 0) continue;
    strippedMessages++;
    strippedChars += messageChars;
    savedTokens += messageTokens;
    savings.push({ index: i, tokens: messageTokens });
  }

  if (strippedMessages === 0) return null;

  const throughTurnId = findLastRunBefore(runs, boundaryIndex)?.turnId;
  return {
    throughMessageId: boundaryMessage.id,
    ...(throughTurnId ? { throughTurnId } : {}),
    strippedTurns: runs.filter((run) => run.lastIndex <= boundaryIndex).length,
    strippedMessages,
    prunedBytes: strippedChars,
    prunedTokens: savedTokens,
    savings,
  };
}

async function buildToolPruneEntry(input: {
  message: MicrocompactMessage;
  index: number;
  maxLength: number;
  headTailChars: number;
  minPruneGain: number;
  estimateTextTokens: (text: string) => Promise<number>;
}): Promise<MicrocompactPlanEntry | null> {
  const { message, index, maxLength, headTailChars, minPruneGain } = input;
  if (message.source.kind !== 'tool') return null;
  const toolResult = message.content.find(
    (b): b is ToolResultBlock => b.type === 'tool-result',
  );
  if (!toolResult) return null;
  if (SKIPPED_TOOL_NAMES.has(toolResult.name)) return null;
  const content = toolResult.content;
  // 工具技能正文（懒加载工具包定义）自带完整性标记，被头尾裁剪等于报废
  if (toolResult.name === 'skill_learn' && content.includes(TOOL_SKILL_MARKER)) {
    return null;
  }
  if (content.length <= maxLength) return null;

  const marker = buildPruneMarker(content.length, maxLength);
  // 收益门槛：候选必须比"头尾保留 + 标记"多出 minPruneGain —— 保证裁剪后必然更短
  if (content.length < maxLength + marker.length + minPruneGain) return null;
  // 头尾预算按实际长度夹紧（配置异常时也保证更短）
  const head = Math.min(
    headTailChars,
    Math.floor((content.length - marker.length - minPruneGain) / 2),
  );
  if (head <= 0) return null;
  const newContent = `${safeSubstring(content, 0, head)}${marker}${safeTail(content, head)}`;
  if (newContent.length >= content.length) return null;

  const savedTokens =
    (await input.estimateTextTokens(content)) - (await input.estimateTextTokens(newContent));
  return {
    index,
    messageId: message.id,
    strategy: PRUNE_STRATEGY_HEAD_TAIL,
    newContent,
    prunedBytes: content.length - newContent.length,
    prunedTokens: Math.max(0, savedTokens),
  };
}

function safeSubstring(str: string, start: number, length: number): string {
  if (str.length <= start) return '';
  return str.substring(start, Math.min(str.length, start + length));
}

function safeTail(str: string, length: number): string {
  if (str.length <= length) return str;
  return str.substring(str.length - length);
}

/** 裁剪省略标记：报告被省略的字符数（与 llm-summary.provider 的截断标记同风格） */
function buildPruneMarker(originalLength: number, maxLength: number): string {
  const omitted = Math.max(0, originalLength - maxLength);
  return `...[omitted ${omitted} chars]...`;
}
