import {
  SESSION_TITLE_SYSTEM_PROMPT,
  buildTitleUserMessage,
  cleanGeneratedTitle,
  pickTitleInput,
  titleMaxTokens,
} from "../../src/modules/chat/session-title.util";
import type { Message } from "../../src/common/types/conversation.types";

function message(opts: {
  id: string;
  role?: "user" | "assistant" | "tool";
  kind?: "user" | "model";
  sourceKind?: string;
  text?: string;
  hidden?: boolean;
}): Message {
  return {
    id: opts.id,
    role: opts.role ?? "user",
    kind: opts.kind ?? "user",
    source: { kind: (opts.sourceKind ?? "user") as any },
    metadata: opts.hidden ? { hidden: true } : {},
    content: [{ type: "text", text: opts.text ?? opts.id }],
  } as Message;
}

describe("pickTitleInput", () => {
  it("不把用户消息尾部的系统注入、远程绑定和技能内容当成标题素材", () => {
    const first = message({ id: "u", text: "修复登录问题" });
    first.content.push({ type: "text", text: "系统注入，不是用户输入", origin: "system" });
    expect(pickTitleInput([first])).toBe("修复登录问题");
    expect(pickTitleInput([{ ...first, content: first.content.slice(1) }])).toBeNull();
  });

  it("取首条真实用户输入的文本，折叠空白与截断", () => {
    const input = pickTitleInput([
      message({
        id: "u1",
        text: `  修复  \n  登录  问题 ${"x".repeat(1300)}`,
      }),
      message({ id: "a1", role: "assistant", kind: "model", sourceKind: "model" }),
    ]);
    expect(input?.startsWith("修复 登录 问题")).toBe(true);
    expect(input).toHaveLength(1200);
  });

  it("跳过 hidden / 插件 / 子代理 / 定时任务等非人类消息与空文本", () => {
    expect(
      pickTitleInput([
        message({ id: "hidden", hidden: true }),
        message({ id: "plugin", sourceKind: "plugin", kind: "model" }),
        message({ id: "sub", sourceKind: "sub_agent" }),
        message({ id: "empty", text: "   " }),
        message({ id: "real", text: "真实问题" }),
        message({ id: "later", text: "第二条问题" }),
      ]),
    ).toBe("真实问题");
  });

  it("老数据无 source 时回退按 kind 判定", () => {
    const legacy = {
      id: "legacy",
      role: "user",
      kind: "user",
      metadata: {},
      content: [{ type: "text" as const, text: "旧数据问题" }],
    } as unknown as Message;
    expect(pickTitleInput([legacy])).toBe("旧数据问题");
  });

  it("无可输入文本时返回 null", () => {
    expect(pickTitleInput([])).toBeNull();
    expect(pickTitleInput([message({ id: "p", sourceKind: "plugin" })])).toBeNull();
  });
});

describe("buildTitleUserMessage", () => {
  it("只构造一条 user 消息，文本原样传入", () => {
    const msg = buildTitleUserMessage("标题素材");
    expect(msg.role).toBe("user");
    expect(msg.source.kind).toBe("user");
    expect(msg.content).toEqual([{ type: "text", text: "标题素材" }]);
    expect(SESSION_TITLE_SYSTEM_PROMPT).toContain("Generate a concise title");
  });
});

describe("titleMaxTokens", () => {
  it("min(5000, 模型 maxOutputTokens)", () => {
    expect(titleMaxTokens({ maxOutputTokens: 384000 })).toBe(5000);
    expect(titleMaxTokens({ maxOutputTokens: 1024 })).toBe(1024);
    expect(titleMaxTokens({})).toBe(5000);
  });
});

describe("cleanGeneratedTitle", () => {
  it("解析纯 JSON 标题", () => {
    expect(cleanGeneratedTitle('{"title":"  审计轨迹改版方案  "}')).toBe("审计轨迹改版方案");
  });

  it("解析 fenced JSON 并剥离 <think>", () => {
    const raw = '<think>内部思考</think>\n```json\n{"title":"多租户隔离架构"}\n```';
    expect(cleanGeneratedTitle(raw)).toBe("多租户隔离架构");
  });

  it("JSON 解析失败时退回首行并清洗包装", () => {
    expect(cleanGeneratedTitle('# 标题: "登录问题修复。"')).toBe("登录问题修复");
    expect(cleanGeneratedTitle("Title: Deploy pipeline failure!")).toBe("Deploy pipeline failure");
    expect(cleanGeneratedTitle("**标题**")).toBe("标题");
  });

  it("取首个非空行，忽略后续解释", () => {
    expect(cleanGeneratedTitle("\n\n会话标题\n这是对标题的说明")).toBe("会话标题");
  });

  it("超长标题截断到 100 字符", () => {
    const result = cleanGeneratedTitle("标".repeat(120));
    expect(result).toHaveLength(100);
    expect(result?.endsWith("...")).toBe(true);
  });

  it("无有效字符返回 null", () => {
    expect(cleanGeneratedTitle("   ")).toBeNull();
    expect(cleanGeneratedTitle("!!!???")).toBeNull();
    expect(cleanGeneratedTitle(null)).toBeNull();
  });
});
