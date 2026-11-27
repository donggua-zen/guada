/**
 * 大纲摘要（outlinePreview）单测。
 *
 * 回归的是"注入文本进入导航卡片"这个 bug：后端把注入块追加在用户 blocks 尾部，
 * 早期实现取"最后一块"且只剥 <system_reminder> 标签 → 英文系统叙事 / XML 片段
 * 以明文出现在 hover 卡片里。
 */
import { describe, it, expect } from "vitest";
import { cleanMarkdown, dropSystemReminder, previewTextOf } from "./outlinePreview";
import type { MessageBundle, MessageContent } from "@/types/message";

const block = (id: string, content: string | null, extra: any = {}): MessageContent =>
  ({ id, content, state: { isStreaming: false }, ...extra }) as MessageContent;

const bundle = (
  blocks: MessageContent[],
  role: MessageBundle["role"] = "user",
): MessageBundle => ({
  messageId: "m-1",
  role,
  metadata: {},
  blocks: blocks as MessageBundle["blocks"],
});

const MODE_NARRATION =
  "<system_reminder>\nThe user has enabled unrestricted editing (danger-full-access). " +
  "All path restrictions on file tools are lifted — you may read and write ANY file on the system.\n</system_reminder>";

describe("previewTextOf：用户提问摘要", () => {
  it("注入块在尾部时，摘要取真实提问（不取最后一块）", () => {
    const b = bundle([
      block("u", "分析这个项目的导航锚点 bug"),
      block("inj", MODE_NARRATION, { origin: "system" }),
    ]);
    expect(previewTextOf(b)).toBe("分析这个项目的导航锚点 bug");
  });

  it("只有注入块时摘要为空（由组件回落到占位文案）", () => {
    const b = bundle([block("inj", MODE_NARRATION, { origin: "system" })]);
    expect(previewTextOf(b)).toBe("");
  });

  it("skill 全文注入块不泄漏 XML 标记", () => {
    const b = bundle([
      block("u", "用技能重排这篇文章"),
      block(
        "skill",
        "<skill_content name='formatter'><skill_instructions>…长文…</skill_instructions></skill_content>",
        { origin: "system" },
      ),
    ]);
    const preview = previewTextOf(b);
    expect(preview).toBe("用技能重排这篇文章");
    expect(preview).not.toContain("skill_content");
  });

  it("选区（Snippet）注入块不泄漏路径与代码", () => {
    const b = bundle([
      block("u", "这段为什么慢"),
      block("snip", "Snippet: src/utils/messageUtils.ts L15-L22\nconst a = 1;", {
        origin: "system",
      }),
    ]);
    expect(previewTextOf(b)).toBe("这段为什么慢");
  });

  it("历史数据无 origin，但整块是 reminder：同样不入摘要", () => {
    const b = bundle([
      block("u", "继续"),
      block("legacy", MODE_NARRATION),
    ]);
    expect(previewTextOf(b)).toBe("继续");
  });

  it("同一块内 正文 + reminder：保留正文，丢掉 reminder 段落", () => {
    const b = bundle([
      block("mixed", `继续修 ${"\n"}${MODE_NARRATION}`),
    ]);
    const preview = previewTextOf(b);
    expect(preview).toContain("继续修");
    expect(preview).not.toContain("unrestricted editing");
  });

  it("纯附件提问（只有 image/file 块）摘要为空", () => {
    const b = bundle([
      block("img", null, { files: [{ id: "f1", name: "a.png", url: "/a.png" }] }),
    ]);
    expect(previewTextOf(b)).toBe("");
  });

  it("多段正文聚合，Markdown 标记被清洗（换行保留，卡片按行裁剪）", () => {
    const b = bundle([
      block("a", "## 标题\n"),
      block("b", "- 第一项\n- 第二项"),
    ]);
    expect(previewTextOf(b)).toBe("标题\n第一项\n第二项");
  });
});

describe("previewTextOf：助手回复摘要", () => {
  it("尾块是工具结果时不把工具输出当摘要", () => {
    const b = bundle(
      [
        block("r", "已经把结论整理好了。", {}),
        block("tool", "file1.ts\n1\timport x from 'y'", {
          metadata: { toolCallId: "tc1", name: "read" },
        }),
      ],
      "assistant",
    );
    expect(previewTextOf(b)).toBe("已经把结论整理好了。");
  });

  it("尾块是事件卡（压缩摘要）时不取事件正文", () => {
    const b = bundle(
      [
        block("r", "正文回复"),
        block("ev", "# 压缩摘要正文", {
          role: "event",
          metadata: { eventType: "compaction" },
        }),
      ],
      "assistant",
    );
    expect(previewTextOf(b)).toBe("正文回复");
  });

  it("超长正文按 220 字截断并带省略号", () => {
    const long = "啊".repeat(400);
    const preview = previewTextOf(bundle([block("r", long)], "assistant"));
    expect(preview).toHaveLength(220);
    expect(preview.endsWith("...")).toBe(true);
  });
});

describe("cleanMarkdown / dropSystemReminder", () => {
  it("代码块折叠为占位标记（换行保留，卡片 pre-line 下按行显示）", () => {
    expect(cleanMarkdown("前\n```ts\nconst a = 1\n```\n后")).toBe(
      "前\n[代码块]\n后",
    );
  });

  it("dropSystemReminder 丢掉整段（与 stripSystemReminder 保留内容不同）", () => {
    const text = "我的问题\n<system_reminder>系统提示</system_reminder>";
    expect(dropSystemReminder(text).trim()).toBe("我的问题");
    // 对照：messageUtils.stripSystemReminder 保留标签内文字
    expect(dropSystemReminder("<system_reminder>通知</system_reminder>").trim()).toBe(
      "",
    );
  });
});
