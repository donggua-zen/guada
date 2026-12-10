/**
 * Markdown → 朗读文本，并按停顿模型切段。
 *
 * 处理原则：
 * - 用 Markdown token 树还原块结构：段落/标题/列表项/hard break 输出 `\n`，
 *   soft break 变空格；代码、表格、HTML、图片丢弃；
 * - `\n` 与句末标点同为 strong mark，逗号为 weak mark；按估算时长累计，
 *   只在 strong mark 处收段，短段落合并，避免每句一次请求。
 *
 * 复用既有 `marked` 依赖建 token 树，不新增解析器。
 */

import { marked, type Token } from "marked";

/** 单段字符上限（后端单次合成上限 2000，400 兼顾首段延迟与请求数） */
export const SPEECH_SEGMENT_MAX_CHARS = 400;

/** 目标段时长：每段合成完才播放，20s 在首段等待与停顿自然度之间折中 */
export const SPEECH_SEGMENT_TARGET_MS = 20_000;

/**
 * 首段目标时长：首段必须等完整合成后才开始播放，因此单独压到 5s，
 * 避免短段落合并成 20s 音频后起播要等 5-6 秒。
 * 首段仍会在 strong mark 处收段，不会切断句子。
 */
export const SPEECH_FIRST_SEGMENT_TARGET_MS = 5_000;

/** 单条消息最多朗读的段数（约 8000 字预算） */
export const SPEECH_MAX_SEGMENTS = 80;

/** 单条消息最多朗读的字符数，保持原有计费预算 */
export const SPEECH_MAX_TOTAL_CHARS = 8000;

/** 单个 unit 的最大长度（code units），避免无标点长文本无法切分 */
const UNIT_MAX_CHARS = 100;

const STRONG_MARKS = new Set([
  "。",
  "！",
  "？",
  "；",
  ".",
  "!",
  "?",
  ";",
]);
const WEAK_MARKS = new Set(["，", ","]);
const NEUTRAL_PAUSE_MARKS = new Set(["、", "："]);

interface AnyToken {
  type?: string;
  text?: string;
  raw?: string;
  tokens?: Token[];
  items?: Token[];
}

function softBreak(text: string): string {
  return text.replace(/\s*\n\s*/g, " ");
}

function inlineText(token: Token): string {
  const item = token as AnyToken;
  if (item.tokens?.length) {
    return item.tokens.map(spokenInline).join("");
  }
  return softBreak(item.text ?? item.raw ?? "");
}

/** 行内 token → 朗读文字；图片/HTML 丢弃，链接/强调只取文字 */
function spokenInline(token: Token): string {
  const item = token as AnyToken;
  switch (item.type) {
    case "text":
      return inlineText(token);
    case "br":
      return "\n";
    case "strong":
    case "em":
    case "del":
    case "link":
    case "linkReference":
      return inlineText(token);
    case "codespan":
      return item.text ?? "";
    case "escape":
      return item.text ?? "";
    case "image":
    case "html":
      return "";
    default:
      if (item.tokens?.length) return inlineText(token);
      return typeof item.text === "string" ? softBreak(item.text) : "";
  }
}

/** 块级 token → 朗读文字；每个可读块以 `\n` 结束（作为 strong mark） */
function spokenBlock(token: Token): string {
  const item = token as AnyToken;
  switch (item.type) {
    case "heading":
    case "paragraph":
      return `${inlineText(token)}\n`;
    case "text": {
      const text = inlineText(token);
      return text ? `${text}\n` : "";
    }
    case "blockquote":
      return (item.tokens ?? []).map(spokenBlock).join("");
    case "list":
      return (item.items ?? []).map(spokenBlock).join("");
    case "list_item": {
      const text =
        (item.tokens ?? []).map(spokenBlock).join("") || inlineText(token);
      return text.endsWith("\n") ? text : `${text}\n`;
    }
    // code / table / html / hr / space / def / footnotes 等一律不读
    default:
      return "";
  }
}

/**
 * 预处理：移除朗读不应接触的块级公式/脚注定义，语法与现有实现保持一致。
 * 行内公式在最终归一化时去掉 `$` 标记。
 */
function preprocess(markdown: string): string {
  return markdown
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\$\$[\s\S]*?\$\$/g, "")
    .replace(/\\\[[\s\S]*?\\\]/g, "")
    .replace(/\\begin\{[^}]+\}[\s\S]*?\\end\{[^}]+\}/g, "")
    .replace(/^\[\^[^\]]+\]:.*$/gm, "")
    .replace(/\[\^[^\]]+\]/g, "");
}

/**
 * 把 Markdown 清洗为适合朗读的纯文本。
 * 块边界（段落/标题/列表项/引用/hard break）统一为 `\n`。
 */
export function stripMarkdownForSpeech(markdown: string): string {
  if (!markdown) return "";

  const tokens = marked.lexer(preprocess(markdown), { gfm: true });
  return tokens
    .map(spokenBlock)
    .join("")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{2,}/g, "\n")
    .replace(/\$([^$\n]+)\$/g, "$1")
    .replace(/\*\*|__|~~/g, "")
    .trim();
}

interface SpeechUnit {
  start: number;
  end: number;
  ms: number;
  tail: "strong" | "weak" | "hard";
  readable: boolean;
}

function isCjk(codePoint: number): boolean {
  return (
    (codePoint >= 0x3400 && codePoint <= 0x4dbf) ||
    (codePoint >= 0x4e00 && codePoint <= 0x9fff) ||
    (codePoint >= 0x3040 && codePoint <= 0x30ff) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7af)
  );
}

function isDigit(codePoint: number): boolean {
  return codePoint >= 0x30 && codePoint <= 0x39;
}

function isLatinLetter(codePoint: number): boolean {
  return (
    (codePoint >= 0x41 && codePoint <= 0x5a) ||
    (codePoint >= 0x61 && codePoint <= 0x7a) ||
    (codePoint >= 0x00c0 && codePoint <= 0x024f)
  );
}

function charWeight(codePoint: number): number {
  if (isDigit(codePoint) || isCjk(codePoint)) return 200;
  if (isLatinLetter(codePoint)) return 70;
  return 0;
}

function isAsciiPunctuationBeforeLetter(
  text: string,
  index: number,
  length: number,
): boolean {
  const next = text[index + length] ?? "";
  return /[A-Za-z0-9]/.test(next);
}

function buildUnits(text: string): SpeechUnit[] {
  const units: SpeechUnit[] = [];
  let start = 0;
  let ms = 0;
  let readable = false;
  let index = 0;

  const flush = (end: number, tail: SpeechUnit["tail"], extraMs: number) => {
    units.push({
      start,
      end,
      ms: ms + extraMs,
      tail,
      readable,
    });
    start = end;
    ms = 0;
    readable = false;
  };

  while (index < text.length) {
    const codePoint = text.codePointAt(index) as number;
    const length = codePoint > 0xffff ? 2 : 1;
    const char = text.slice(index, index + length);

    if (char === "\n") {
      flush(index + length, "strong", 300);
      index += length;
      continue;
    }
    if (
      STRONG_MARKS.has(char) &&
      !isAsciiPunctuationBeforeLetter(text, index, length)
    ) {
      flush(index + length, "strong", 300);
      index += length;
      continue;
    }
    if (
      WEAK_MARKS.has(char) &&
      !isAsciiPunctuationBeforeLetter(text, index, length)
    ) {
      flush(index + length, "weak", 150);
      index += length;
      continue;
    }
    if (NEUTRAL_PAUSE_MARKS.has(char)) {
      ms += 150;
      index += length;
      continue;
    }

    const weight = charWeight(codePoint);
    ms += weight;
    if (weight > 0) readable = true;
    index += length;

    // 无标点长文本按固定上限切成 hard unit，避免无法收段
    if (index - start >= UNIT_MAX_CHARS) {
      flush(index, "hard", 0);
    }
  }

  if (start < text.length) flush(text.length, "hard", 0);
  return units;
}

/** 估算一段文本的语音时长（与分段器相同的权重） */
export function estimateSpeechMs(text: string): number {
  let total = 0;
  for (let index = 0; index < text.length; ) {
    const codePoint = text.codePointAt(index) as number;
    const length = codePoint > 0xffff ? 2 : 1;
    const char = text.slice(index, index + length);
    if (char === "\n") total += 300;
    else if (STRONG_MARKS.has(char)) total += 300;
    else if (WEAK_MARKS.has(char)) total += 150;
    else if (NEUTRAL_PAUSE_MARKS.has(char)) total += 150;
    else total += charWeight(codePoint);
    index += length;
  }
  return total;
}

function safeCut(text: string, cut: number): number {
  if (cut <= 0) return Math.min(1, text.length);
  // 不要在 surrogate pair 中间切开
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) return Math.max(1, cut - 1);
  return cut;
}

/** 超长文本优先在 strong 标点切，其次 weak，最后空格；避免优先切在逗号 */
function findCut(text: string, limit: number): number {
  const min = Math.floor(limit * 0.4);
  const strongCandidates = ["\n", "。", "！", "？", "；", ".", "!", "?", ";"];
  let strongCut = -1;
  for (const mark of strongCandidates) {
    strongCut = Math.max(strongCut, text.lastIndexOf(mark, limit));
  }
  if (strongCut >= min) return safeCut(text, strongCut + 1);

  let weakCut = -1;
  for (const mark of ["，", ","]) {
    weakCut = Math.max(weakCut, text.lastIndexOf(mark, limit));
  }
  if (weakCut >= min) return safeCut(text, weakCut + 1);

  const spaceCut = text.lastIndexOf(" ", limit);
  if (spaceCut >= min) return safeCut(text, spaceCut + 1);
  return safeCut(text, limit);
}

function splitOversized(text: string, limit: number): string[] {
  if (text.length <= limit) return [text];
  const parts: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const cut = findCut(rest, limit);
    const piece = rest.slice(0, cut).trim();
    if (piece) parts.push(piece);
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts.filter(Boolean);
}

export interface SpeechSegmentOptions {
  maxChars?: number;
  targetMs?: number;
  /** 首段目标时长（缺省 5s）；首段合成完才开始播放，故更短 */
  firstTargetMs?: number;
}

/**
 * 把朗读文本按 strong/weak 停顿模型切段。
 * - 达到目标时长后，只在 strong mark（句末标点/换行）收段；
 * - weak mark 需 1.5× 目标，无标点 hard run 需 2× 目标；
 * - 短段落/列表项合并进同一段，内部 `\n` 保留给 TTS 产生停顿。
 */
export function segmentSpeech(
  input: string,
  options: number | SpeechSegmentOptions = {},
): string[] {
  const config =
    typeof options === "number" ? { maxChars: options } : options;
  const limit = Math.max(60, Math.floor(config.maxChars ?? SPEECH_SEGMENT_MAX_CHARS));
  const targetMs = Math.max(
    1000,
    config.targetMs ?? SPEECH_SEGMENT_TARGET_MS,
  );
  const firstTargetMs = Math.min(
    targetMs,
    Math.max(
      1000,
      config.firstTargetMs ?? SPEECH_FIRST_SEGMENT_TARGET_MS,
    ),
  );

  const units = buildUnits(input);
  const segments: string[] = [];
  let start = 0;
  let ms = 0;
  let lastReadableEnd = -1;

  const push = (end: number) => {
    const piece = input.slice(start, end).trim();
    if (piece) segments.push(piece);
    start = end;
    ms = 0;
    lastReadableEnd = -1;
  };

  for (const unit of units) {
    if (!unit.readable && lastReadableEnd < 0) {
      // 段首的纯换行/标点 unit 跳过，避免产生空段
      start = unit.end;
      continue;
    }

    ms += unit.ms;
    if (unit.readable) lastReadableEnd = unit.end;
    const end = lastReadableEnd >= 0 ? lastReadableEnd : unit.end;

    const full = end - start > limit;
    // 首段用更短的目标，尽快出第一块音频；后续段再按 20s 合并
    const currentTargetMs =
      segments.length === 0 ? firstTargetMs : targetMs;
    const due =
      ms >= currentTargetMs &&
      (unit.tail === "strong" ||
        (unit.tail === "weak" && ms >= currentTargetMs * 1.5) ||
        (unit.tail === "hard" && ms >= currentTargetMs * 2));

    if (full || due) push(end);
  }

  if (lastReadableEnd > start) push(lastReadableEnd);

  const result = segments.flatMap((segment) => splitOversized(segment, limit));

  // 尾部过短时并入前一段，避免最后一句单独成一个音频块。
  // 至少保留 3 段才合并：两段时前一段就是首段，合并会重新拉长起播等待。
  if (result.length > 2) {
    const last = result[result.length - 1];
    const previous = result[result.length - 2];
    if (
      estimateSpeechMs(last) <= targetMs / 2 &&
      previous.length + 1 + last.length <= limit
    ) {
      result[result.length - 2] = `${previous} ${last}`;
      result.pop();
    }
  }

  return result.filter(Boolean);
}

export interface SpeechPlan {
  segments: string[];
  /** 是否因段数/总字数上限截断（前端提示用户） */
  truncated: boolean;
}

/** 从原始 Markdown 生成朗读计划（清洗 + 切段 + 总量保护） */
export function buildSpeechPlan(
  markdown: string,
  maxSegments = SPEECH_MAX_SEGMENTS,
): SpeechPlan {
  const text = stripMarkdownForSpeech(markdown);
  if (!text) return { segments: [], truncated: false };

  const all = segmentSpeech(text);
  const segments: string[] = [];
  let total = 0;
  let truncated = false;

  for (const segment of all) {
    if (
      segments.length >= maxSegments ||
      total + segment.length > SPEECH_MAX_TOTAL_CHARS
    ) {
      truncated = true;
      break;
    }
    segments.push(segment);
    total += segment.length;
  }

  return { segments, truncated };
}

/**
 * 浏览器 speechSynthesis 通常忽略换行；把换行转成停顿标点。
 * 前一个字符已是句末标点时直接去掉换行，避免出现「。。」。
 */
export function newlinesToPause(text: string): string {
  return text.replace(/\n+/g, (_match: string, offset: number, whole: string) => {
    const before = whole.slice(0, offset).trimEnd();
    const last = before.slice(-1);
    return /[。！？；.!?;]/.test(last) ? "" : "。";
  });
}
