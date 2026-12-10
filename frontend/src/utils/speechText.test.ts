import { describe, expect, it } from "vitest";
import {
  buildSpeechPlan,
  estimateSpeechMs,
  newlinesToPause,
  segmentSpeech,
  stripMarkdownForSpeech,
  SPEECH_SEGMENT_MAX_CHARS,
} from "./speechText";

describe("stripMarkdownForSpeech", () => {
  it("标题/段落/引用/列表项各占一行，列表符号不朗读", () => {
    const markdown = [
      "# 标题",
      "",
      "第一段。",
      "",
      "> 引用的话",
      "",
      "- 甲",
      "- 乙",
      "",
      "1. 丙",
      "",
      "```js",
      "console.log(1)",
      "```",
      "",
      "| 列A | 列B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "",
      "![图](a.png)",
    ].join("\n");

    expect(stripMarkdownForSpeech(markdown)).toBe(
      ["标题", "第一段。", "引用的话", "甲", "乙", "丙"].join("\n"),
    );
  });

  it("段落内 soft break 变空格，hard break 保留换行", () => {
    expect(stripMarkdownForSpeech("第一行\n第二行")).toBe("第一行 第二行");
    expect(stripMarkdownForSpeech("第一行  \n第二行")).toBe(
      "第一行\n第二行",
    );
    expect(stripMarkdownForSpeech("第一行\\\n第二行")).toBe(
      "第一行\n第二行",
    );
  });

  it("保留链接文字与行内代码，丢弃图片/HTML/代码块", () => {
    const markdown =
      '参见[文档](https://example.com)，执行 `pnpm test`。<span>忽略</span>\n\n```\nsecret\n```';
    expect(stripMarkdownForSpeech(markdown)).toBe(
      "参见文档，执行 pnpm test。忽略",
    );
  });

  it("空输入返回空串", () => {
    expect(stripMarkdownForSpeech("")).toBe("");
    expect(stripMarkdownForSpeech("   \n\n ")).toBe("");
  });
});

describe("segmentSpeech", () => {
  it("短段落/列表项合并为同一段，段内保留换行", () => {
    const text = "标题\n第一段。\n第二段！\n列表项一\n列表项二";
    const segments = segmentSpeech(text);
    expect(segments).toHaveLength(1);
    expect(segments[0]).toBe(text);
  });

  it("达到目标时长后只在句末标点收段，短句合并", () => {
    const text = "甲乙丙丁。".repeat(6);
    const segments = segmentSpeech(text, { targetMs: 1000 });
    expect(segments.length).toBeGreaterThan(1);
    for (const segment of segments) {
      expect(segment.endsWith("。")).toBe(true);
    }
    expect(segments[0]).toBe("甲乙丙丁。".repeat(1));
  });

  it("不在逗号处收段（weak mark 需要 1.5× 目标）", () => {
    const text = "甲乙，丙丁，戊己。".repeat(5);
    const segments = segmentSpeech(text, { targetMs: 1000 });
    expect(segments.length).toBeGreaterThan(0);
    expect(segments[0]).toContain("，");
    expect(segments[0].endsWith("。")).toBe(true);
  });

  it("首段更短（约 5s），后续段按 20s 合并", () => {
    const text = "甲乙丙丁。".repeat(10);
    const segments = segmentSpeech(text);
    expect(segments.length).toBe(2);
    expect(segments[0]).toBe("甲乙丙丁。".repeat(5));
    expect(segments[1]).toBe("甲乙丙丁。".repeat(5));
    expect(estimateSpeechMs(segments[0]!)).toBeLessThanOrEqual(6_000);
  });

  it("无标点长文本仍不超过 400 字符", () => {
    const segments = segmentSpeech("甲".repeat(1000), SPEECH_SEGMENT_MAX_CHARS);
    expect(segments.length).toBeGreaterThan(1);
    for (const segment of segments) {
      expect(segment.length).toBeLessThanOrEqual(SPEECH_SEGMENT_MAX_CHARS);
    }
  });

  it("跳过段首纯换行，不产生空段", () => {
    const segments = segmentSpeech("\n\n\n甲。\n");
    expect(segments).toEqual(["甲。"]);
  });

  it("估算函数对 CJK/标点给出递增时长", () => {
    expect(estimateSpeechMs("甲")).toBe(200);
    expect(estimateSpeechMs("甲。")).toBe(500);
    expect(estimateSpeechMs("abc")).toBe(210);
  });
});

describe("buildSpeechPlan", () => {
  it("超过段数/总字数上限时截断并标记", () => {
    const markdown = `${"甲".repeat(150)}。\n`.repeat(100);
    const plan = buildSpeechPlan(markdown);
    expect(plan.truncated).toBe(true);
    expect(plan.segments.length).toBeLessThanOrEqual(80);
    expect(plan.segments.join("").length).toBeLessThanOrEqual(8000);
  });

  it("纯代码消息没有可读内容", () => {
    const plan = buildSpeechPlan("```js\nconsole.log(1)\n```");
    expect(plan.segments).toHaveLength(0);
    expect(plan.truncated).toBe(false);
  });
});

describe("newlinesToPause", () => {
  it("换行转句号，前一个字符已是句末标点时去掉换行", () => {
    expect(newlinesToPause("甲\n乙。")).toBe("甲。乙。");
    expect(newlinesToPause("甲。\n乙")).toBe("甲。乙");
    expect(newlinesToPause("甲\n\n乙")).toBe("甲。乙");
  });
});
