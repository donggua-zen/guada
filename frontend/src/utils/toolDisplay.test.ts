import { describe, it, expect, beforeEach, vi } from "vitest";
// toolDisplay 依赖链中的 locales / 图标组件在 node 测试环境不可用，mock 掉。
// t 用 vi.fn 包一层：默认仍是返回 key（既有断言不变），但可断言具名插值确实传了。
vi.mock("@/locales", () => ({ t: vi.fn((k: string) => k) }));
vi.mock("@/assets/icons/misc/terminal.svg?component", () => ({ default: {} }));
import { t } from "@/locales";
import {
  setPluginToolDisplays,
  getToolConfig,
  getToolIcon,
  TOOL_ICON_MAP,
  getToolRenderer,
  getRendererArgs,
  getArgsText,
  getArgsDisplay,
  hasToolAggregate,
  extractStringFieldFromJsonText,
  isStandaloneTool,
  isPlainToolRow,
  isStandaloneRendererKind,
  resolvePlanCardStatus,
  type ToolCall,
} from "./toolDisplay";

const tMock = vi.mocked(t);

describe("getToolIcon（共享语义映射）", () => {
  beforeEach(() => setPluginToolDisplays({}));

  it("搜索类与自定义工具按同一 search 标识复用图标，不猜测工具名", () => {
    setPluginToolDisplays(Object.fromEntries(
      ["glob", "grep", "web_search", "kb_search", "custom_lookup"].map(name => [
        name, { text: { executing: "", completed: "" }, icon: "search" },
      ]),
    ));
    for (const name of ["glob", "grep", "web_search", "kb_search", "custom_lookup"]) {
      expect(getToolIcon({ name })).toBe(TOOL_ICON_MAP.search);
    }
    expect(getToolIcon({ name: "unregistered_search" })).toBe(TOOL_ICON_MAP.generic);
  });

  it("旧别名仍指向同一组件；时间有独立钟面", () => {
    expect(TOOL_ICON_MAP.file).toBe(TOOL_ICON_MAP.read);
    expect(TOOL_ICON_MAP.console).toBe(TOOL_ICON_MAP.terminal);
    expect(TOOL_ICON_MAP.eye).toBe(TOOL_ICON_MAP.vision);
    expect(TOOL_ICON_MAP.wrench).toBe(TOOL_ICON_MAP.generic);
    expect(TOOL_ICON_MAP.tool).toBe(TOOL_ICON_MAP.generic);
    expect(TOOL_ICON_MAP.time).not.toBe(TOOL_ICON_MAP.generic);
    expect(TOOL_ICON_MAP.book).toBeDefined();
  });

  it("缺失或未知标识回退星芒；懒加载调用采用实际工具标识", () => {
    setPluginToolDisplays({
      custom: { text: { executing: "", completed: "" }, icon: "unknown_icon" },
      writer: { text: { executing: "", completed: "" }, icon: "write" },
      question: { text: { executing: "", completed: "" }, icon: "chat" },
    });
    expect(getToolIcon({ name: "custom" })).toBe(TOOL_ICON_MAP.generic);
    expect(getToolIcon({ name: "unknown" })).toBe(TOOL_ICON_MAP.generic);
    expect(getToolIcon({ name: "question" })).toBe(TOOL_ICON_MAP.chat);
    expect(getToolIcon({ name: "tool_use", arguments: { tool_name: "writer" } }))
      .toBe(TOOL_ICON_MAP.write);
    // 写入/添加文件与编辑共用触笔；查看/读取文件与搜索共用放大镜
    expect(TOOL_ICON_MAP.write).toBe(TOOL_ICON_MAP.edit);
    expect(TOOL_ICON_MAP.read).toBe(TOOL_ICON_MAP.search);
  });
});

/**
 * 工具定制渲染器配置测试
 *
 * 覆盖：
 * - getToolRenderer：内置映射兜底（edit/write/run_command + legacy remote_*）、
 *   后端声明优先、非法声明回退、未知工具返回 null
 * - getRendererArgs：语义字段提取、tool_use 懒加载二跳、流式 partial-json、
 *   无有效字段返回 null
 * - isStandaloneTool / isStandaloneRendererKind：独立成块判定（分组与行级渲染共用）
 * - resolvePlanCardStatus：计划卡终态徽标（批准/拒绝/中断/失败/不出徽标）
 */
describe("getToolRenderer", () => {
  beforeEach(() => {
    setPluginToolDisplays({});
  });

  it("内置映射：edit → diff（默认字段映射）", () => {
    const cfg = getToolRenderer({ name: "edit" });
    expect(cfg?.kind).toBe("diff");
    expect(cfg?.fields).toEqual({
      file: "file_path",
      oldValue: "old_text",
      newValue: "new_text",
    });
  });

  it("内置映射：write → content、run_command → terminal", () => {
    expect(getToolRenderer({ name: "write" })?.kind).toBe("content");
    expect(getToolRenderer({ name: "run_command" })?.kind).toBe("terminal");
  });

  it("内置映射覆盖 legacy remote_* 历史工具", () => {
    expect(getToolRenderer({ name: "remote_edit" })?.kind).toBe("diff");
    expect(getToolRenderer({ name: "remote_write" })?.kind).toBe("content");
    expect(getToolRenderer({ name: "remote_bash" })?.kind).toBe("terminal");
  });

  it("未知工具返回 null", () => {
    expect(getToolRenderer({ name: "web_search" })).toBeNull();
  });

  it("后端声明优先于内置映射", () => {
    setPluginToolDisplays({
      edit: {
        text: { executing: "", completed: "" },
        renderer: { kind: "terminal", fields: { command: "cmd" } },
      },
    });
    const cfg = getToolRenderer({ name: "edit" });
    expect(cfg?.kind).toBe("terminal");
    expect(cfg?.fields.command).toBe("cmd");
  });

  it("后端声明的 fields 与默认映射合并（未声明的字段用默认值）", () => {
    setPluginToolDisplays({
      custom_diff: {
        text: { executing: "", completed: "" },
        renderer: { kind: "diff", fields: { oldValue: "before" } },
      },
    });
    const cfg = getToolRenderer({ name: "custom_diff" });
    expect(cfg?.fields.oldValue).toBe("before");
    expect(cfg?.fields.newValue).toBe("new_text");
  });

  it("后端非法 kind 回退内置映射", () => {
    setPluginToolDisplays({
      edit: {
        text: { executing: "", completed: "" },
        renderer: { kind: "bogus" } as any,
      },
    });
    expect(getToolRenderer({ name: "edit" })?.kind).toBe("diff");
  });

  it("tool_use 懒加载二跳：按真实工具名解析", () => {
    const tool: ToolCall = {
      name: "tool_use",
      arguments: JSON.stringify({ tool_name: "edit" }),
    };
    expect(getToolRenderer(tool)?.kind).toBe("diff");
  });
});

describe("getRendererArgs", () => {
  it("从 arguments JSON 字符串提取语义字段", () => {
    const tool: ToolCall = {
      name: "edit",
      arguments: JSON.stringify({
        file_path: "/a/b.ts",
        old_text: "foo",
        new_text: "bar",
      }),
    };
    const cfg = getToolRenderer(tool)!;
    expect(getRendererArgs(tool, cfg)).toEqual({
      file: "/a/b.ts",
      oldValue: "foo",
      newValue: "bar",
    });
  });

  it("arguments 为对象时直接提取", () => {
    const tool: ToolCall = {
      name: "run_command",
      arguments: { command: "pnpm test" },
    };
    const cfg = getToolRenderer(tool)!;
    expect(getRendererArgs(tool, cfg)).toEqual({ command: "pnpm test" });
  });

  it("流式 partial-json：解析已到达的部分字段", () => {
    const tool: ToolCall = {
      name: "edit",
      arguments: '{"file_path": "/a.ts", "old_text": "foo", "new_te',
    };
    const cfg = getToolRenderer(tool)!;
    const args = getRendererArgs(tool, cfg);
    expect(args?.oldValue).toBe("foo");
  });

  it("diff 缺少 old/new 两侧字段返回 null（回退通用渲染）", () => {
    const tool: ToolCall = { name: "edit", arguments: { file_path: "/a.ts" } };
    const cfg = getToolRenderer(tool)!;
    expect(getRendererArgs(tool, cfg)).toBeNull();
  });

  it("arguments 不可解析返回 null", () => {
    const tool: ToolCall = { name: "write", arguments: "{invalid json" };
    const cfg = getToolRenderer(tool)!;
    expect(getRendererArgs(tool, cfg)).toBeNull();
  });
});

describe("isStandaloneTool / isStandaloneRendererKind", () => {
  beforeEach(() => {
    setPluginToolDisplays({});
  });

  it("内置映射：submit_plan 按 kind 独立成块", () => {
    expect(isStandaloneTool({ name: "submit_plan" })).toBe(true);
    expect(isStandaloneRendererKind("plan")).toBe(true);
  });

  it("内置映射：ExitPlanMode（旧转录名）同样独立成块（兜底双名兼容）", () => {
    expect(isStandaloneTool({ name: "ExitPlanMode" })).toBe(true);
  });

  it("普通工具不独立（回归）", () => {
    expect(isStandaloneTool({ name: "edit" })).toBe(false);
    expect(isStandaloneTool({ name: "write" })).toBe(false);
    expect(isStandaloneTool({ name: "run_command" })).toBe(false);
    expect(isStandaloneTool({ name: "web_search" })).toBe(false);
  });

  it("子代理派生按工具名独立（无 renderer 也独立）", () => {
    expect(isStandaloneTool({ name: "subagent_spawn" })).toBe(true);
  });

  it("工作流运行按工具名独立（进度卡在调用处原地渲染）", () => {
    expect(isStandaloneTool({ name: "workflow_run" })).toBe(true);
  });

  it("TODO 既独立成段也是卡面行（待办卡自带卡面、不套通用行头）", () => {
    expect(isStandaloneTool({ name: "todo" })).toBe(true);
    expect(isPlainToolRow({ name: "todo" })).toBe(true);
  });

  it("ask_user 独立成段但沿用通用行外观（不是卡面行）", () => {
    expect(isStandaloneTool({ name: "ask_user" })).toBe(true);
    expect(isPlainToolRow({ name: "ask_user" })).toBe(false);
  });

  it("计划卡既独立成段也是卡面行", () => {
    expect(isStandaloneTool({ name: "submit_plan" })).toBe(true);
    expect(isPlainToolRow({ name: "submit_plan" })).toBe(true);
  });

  it("普通工具既不成段也不是卡面行", () => {
    expect(isStandaloneTool({ name: "read" })).toBe(false);
    expect(isPlainToolRow({ name: "read" })).toBe(false);
  });

  it("子代理管理工具不独立（仍并入过程组）", () => {
    expect(isStandaloneTool({ name: "subagent_manager" })).toBe(false);
  });

  it("legacy tool_use 二跳后子代理派生同样独立", () => {
    const tool: ToolCall = {
      name: "tool_use",
      arguments: JSON.stringify({ tool_name: "subagent_spawn" }),
    };
    expect(isStandaloneTool(tool)).toBe(true);
  });

  it("tool_use 懒加载二跳后同样按真实工具名判定", () => {
    const tool: ToolCall = {
      name: "tool_use",
      arguments: JSON.stringify({ tool_name: "submit_plan" }),
    };
    expect(isStandaloneTool(tool)).toBe(true);
  });

  it("按 kind 判定而非工具名：后端声明 kind: plan 的任意工具都独立", () => {
    setPluginToolDisplays({
      custom_plan: {
        text: { executing: "", completed: "" },
        renderer: { kind: "plan", fields: {} },
      },
    });
    expect(isStandaloneTool({ name: "custom_plan" })).toBe(true);
  });

  it("非 plan 的 kind 不独立", () => {
    expect(isStandaloneRendererKind("diff")).toBe(false);
    expect(isStandaloneRendererKind("content")).toBe(false);
    expect(isStandaloneRendererKind("terminal")).toBe(false);
  });
});

describe("getArgsText（行内参数摘要）", () => {
  beforeEach(() => {
    setPluginToolDisplays({});
  });

  it("argsKey 指向数组：渲染「项数 + NLS 单位」（已询问用户 3 个问题）", () => {
    setPluginToolDisplays({
      ask_user: {
        text: { executing: "正在询问用户", completed: "已询问用户" },
        argsKey: "questions",
        argsCountUnit: "个问题",
      },
    });
    const tool = {
      name: "ask_user",
      arguments: { questions: [{ question: "A" }, { question: "B" }, { question: "C" }] },
    } as ToolCall;
    expect(getArgsText(tool)).toBe("3 个问题");
  });

  it("argsKey 指向数组但无单位：只给项数", () => {
    setPluginToolDisplays({
      ask_user: { text: { executing: "", completed: "" }, argsKey: "questions" },
    });
    const tool = { name: "ask_user", arguments: { questions: ["A", "B"] } } as ToolCall;
    expect(getArgsText(tool)).toBe("2");
  });

  it("argsKey 指向对象：不显示摘要（绝不 String(value) 打出 [object Object]）", () => {
    setPluginToolDisplays({
      weird_tool: { text: { executing: "", completed: "" }, argsKey: "payload" },
    });
    const tool = {
      name: "weird_tool",
      arguments: { payload: { a: 1, b: 2 } },
    } as ToolCall;
    expect(getArgsText(tool)).toBeUndefined();
  });

  it("argsKey 指向标量：字符串截断展示 / 数字转字符串", () => {
    setPluginToolDisplays({
      read: { text: { executing: "", completed: "" }, argsKey: "file_path" },
      task_output: { text: { executing: "", completed: "" }, argsKey: "timeout" },
    });
    expect(
      getArgsText({ name: "read", arguments: { file_path: "src/a.ts" } } as ToolCall),
    ).toBe("src/a.ts");
    expect(
      getArgsText({ name: "task_output", arguments: { timeout: 30000 } } as ToolCall),
    ).toBe("30000");
  });

  it("descriptionKey 优先于 argsKey：命令折叠行显示语义描述而非命令原文", () => {
    setPluginToolDisplays({
      run_command: {
        text: { executing: "正在执行命令", completed: "已执行命令" },
        argsKey: "command",
        descriptionKey: "description",
      },
    });
    expect(
      getArgsText({
        name: "run_command",
        arguments: { command: "git status", description: "Show working tree status" },
      } as ToolCall),
    ).toBe("Show working tree status");
  });

  it("descriptionKey 未给出/为空时回退 argsKey（命令原文）", () => {
    setPluginToolDisplays({
      run_command: {
        text: { executing: "", completed: "" },
        argsKey: "command",
        descriptionKey: "description",
      },
    });
    // 模型没写 description
    expect(
      getArgsText({ name: "run_command", arguments: { command: "ls -la" } } as ToolCall),
    ).toBe("ls -la");
    // description 是空白串
    expect(
      getArgsText({
        name: "run_command",
        arguments: { command: "ls -la", description: "   " },
      } as ToolCall),
    ).toBe("ls -la");
  });

  it("descriptionKey 在流式半截 JSON 里也能提前提取（不必等 command 解析完）", () => {
    setPluginToolDisplays({
      run_command: {
        text: { executing: "", completed: "" },
        argsKey: "command",
        descriptionKey: "description",
      },
    });
    const raw =
      '{"command":"npm test && very long command that streams slowly", "description":"Run the test suite", "encoding":';
    expect(getArgsText({ name: "run_command", arguments: raw } as ToolCall)).toBe(
      "Run the test suite",
    );
  });
});

describe("getArgsDisplay（结构化参数摘要：文件路径拆分）", () => {
  beforeEach(() => {
    setPluginToolDisplays({});
  });

  it("argsKey = file_path：拆成文件名 + 目录（Windows 反斜杠）", () => {
    setPluginToolDisplays({
      read: { text: { executing: "", completed: "" }, argsKey: "file_path" },
    });
    const d = getArgsDisplay({
      name: "read",
      arguments: { file_path: "D:\\proj\\frontend\\src\\main.ts" },
    } as ToolCall);
    expect(d?.file).toBeDefined();
    expect(d?.file!.fileName).toBe("main.ts");
    expect(d?.file!.dirPath).toBe("D:/proj/frontend/src/");
    expect(d?.file!.fullPath).toBe("D:\\proj\\frontend\\src\\main.ts");
    expect(d?.text).toBeUndefined();
  });

  it("argsKey = file_path 但值为空：不走 file 分支", () => {
    setPluginToolDisplays({
      read: { text: { executing: "", completed: "" }, argsKey: "file_path" },
    });
    expect(getArgsDisplay({ name: "read", arguments: { file_path: "" } } as ToolCall)).toBeUndefined();
  });

  it("argsKey = pattern（glob/grep）：保持纯文本，不做路径拆分", () => {
    setPluginToolDisplays({
      glob: { text: { executing: "", completed: "" }, argsKey: "pattern" },
    });
    const d = getArgsDisplay({
      name: "glob",
      arguments: { pattern: "src/**/*.test.ts" },
    } as ToolCall);
    expect(d?.text).toBe("src/**/*.test.ts");
    expect(d?.file).toBeUndefined();
  });

  it("未知工具兜底：第一个非空字符串参数仍为 text", () => {
    const d = getArgsDisplay({
      name: "mcp__whois",
      arguments: { query: "example.com" },
    } as ToolCall);
    expect(d?.text).toBe("example.com");
    expect(d?.file).toBeUndefined();
  });

  it("getArgsText 兼容包装：file 场景返回完整原始路径", () => {
    setPluginToolDisplays({
      read: { text: { executing: "", completed: "" }, argsKey: "file_path" },
    });
    const tool = { name: "read", arguments: { file_path: "src/a/b.ts" } } as ToolCall;
    expect(getArgsText(tool)).toBe("src/a/b.ts");
  });
});

describe("resolvePlanCardStatus", () => {
  it("执行中（无 outcome）不出徽标", () => {
    expect(resolvePlanCardStatus(undefined, undefined)).toBeUndefined();
  });

  it("结果 meta 是权威口径：批准 / 拒绝", () => {
    expect(resolvePlanCardStatus("success", true)).toBe("approved");
    expect(resolvePlanCardStatus("error", false)).toBe("rejected");
  });

  it("无 meta 时按 outcome：rejected 判拒绝、error 判失败", () => {
    expect(resolvePlanCardStatus("rejected", undefined)).toBe("rejected");
    expect(resolvePlanCardStatus("error", undefined)).toBe("error");
  });

  it("中断优先于其它状态", () => {
    expect(resolvePlanCardStatus("aborted", undefined)).toBe("aborted");
    expect(resolvePlanCardStatus("aborted", true)).toBe("aborted");
  });

  it("成功但没有批准标记不出徽标（如历史数据缺 meta）", () => {
    expect(resolvePlanCardStatus("success", undefined)).toBeUndefined();
  });
});

describe("extractStringFieldFromJsonText（流式参数快速取字段）", () => {
  it("字段在首部 / 尾部都能取到，并解码转义", () => {
    expect(
      extractStringFieldFromJsonText('{"file_path":"src/a.ts","content":"x"}', "file_path"),
    ).toBe("src/a.ts");
    expect(
      extractStringFieldFromJsonText('{"content":"x","file_path":"src/a.ts"}', "file_path"),
    ).toBe("src/a.ts");
    expect(
      extractStringFieldFromJsonText(
        '{"file_path":"D:\\\\proj\\\\a.ts","content":"x"}',
        "file_path",
      ),
    ).toBe("D:\\proj\\a.ts");
  });

  it("允许键与值之间带空白", () => {
    expect(
      extractStringFieldFromJsonText('{ "file_path" : \n "/a/b.ts" }', "file_path"),
    ).toBe("/a/b.ts");
  });

  it("content 里出现同名文字（已转义）不会误匹配", () => {
    const raw = '{"content":"say \\"file_path\\": \\"fake.ts\\"","file_path":"real.ts"}';
    expect(extractStringFieldFromJsonText(raw, "file_path")).toBe("real.ts");
  });

  it("值还没流完时返回 undefined（调用方回退完整解析）", () => {
    expect(extractStringFieldFromJsonText('{"file_path":"src/ma', "file_path")).toBeUndefined();
    expect(extractStringFieldFromJsonText('{"file_path":', "file_path")).toBeUndefined();
  });

  it("getArgsDisplay 走快速通道：arguments 为流式字符串时文件 chip 仍可用", () => {
    setPluginToolDisplays({
      write: { text: { executing: "", completed: "" }, argsKey: "file_path" },
    });
    const tool: ToolCall = {
      name: "write",
      // content 很长且尚未收尾，行头只需要 file_path
      arguments: '{"file_path":"frontend/src/components/icons/toolIcons.ts","content":"export const x',
    };
    const display = getArgsDisplay(tool);
    expect(display?.file?.fileName).toBe("toolIcons.ts");
    expect(display?.file?.dirPath).toBe("frontend/src/components/icons/");
  });
});

describe("无 display 文案的工具（MCP 等）降级为显示工具名", () => {
  beforeEach(() => {
    setPluginToolDisplays({});
    tMock.mockClear();
  });

  it("未注册工具：文案带工具原始名（保留 mcp__ 前缀）", () => {
    const tool: ToolCall = { name: "mcp__binary_overview", arguments: "{}" };
    const config = getToolConfig(tool);
    expect(config.text.completed).toBe("common.tool.calledNamed");
    expect(config.text.executing).toBe("common.tool.callingNamed");
    expect(tMock).toHaveBeenCalledWith("common.tool.calledNamed", {
      name: "mcp__binary_overview",
    });
    expect(tMock).toHaveBeenCalledWith("common.tool.callingNamed", {
      name: "mcp__binary_overview",
    });
    // 聚合与图标保持通用兜底（不因工具有没有名字而变）
    expect(config.aggregate!.completed).toBe("common.tool.executedSteps");
    expect(config.icon).toBe("wrench");
  });

  it("已注册且带文案的工具不受影响", () => {
    setPluginToolDisplays({
      read: { text: { executing: "正在读取", completed: "已读取" }, icon: "read" },
    });
    const tool: ToolCall = { name: "read" };
    expect(getToolConfig(tool).text.completed).toBe("已读取");
    expect(getToolConfig(tool).icon).toBe("read");
  });

  it("已注册但没配 text 的工具：同样降级到带名字的文案", () => {
    setPluginToolDisplays({
      mcp__ping: { text: undefined, icon: "wrench" } as any,
    });
    expect(getToolConfig({ name: "mcp__ping" }).text.completed).toBe(
      "common.tool.calledNamed",
    );
    expect(tMock).toHaveBeenCalledWith("common.tool.calledNamed", { name: "mcp__ping" });
  });

  it("legacy tool_use 二跳后显示真实工具名", () => {
    const tool: ToolCall = {
      name: "tool_use",
      arguments: JSON.stringify({ tool_name: "mcp__binary_overview", arguments: {} }),
    };
    expect(getToolConfig(tool).text.completed).toBe("common.tool.calledNamed");
    expect(tMock).toHaveBeenCalledWith("common.tool.calledNamed", {
      name: "mcp__binary_overview",
    });
  });

  it("空配置条目被过滤：参数摘要兜底不再被抑制（回归）", () => {
    // 后端对没声明 display 的工具会下发 {}；过滤前 isKnownTool 为 true 会把摘要吞掉
    setPluginToolDisplays({ mcp__binary_overview: {} } as any);
    expect(
      getArgsText({ name: "mcp__binary_overview", arguments: '{"query":"hello"}' }),
    ).toBe("hello");
  });
});

describe("hasToolAggregate（是否声明了带 {n} 的聚合模板）", () => {
  beforeEach(() => {
    setPluginToolDisplays({});
  });

  it("插件声明了带 {n} 的聚合：true（单个也走「正在执行1条命令」）", () => {
    setPluginToolDisplays({
      run_command: {
        text: { executing: "正在执行命令", completed: "已执行命令" },
        aggregate: { executing: "正在执行{n}条命令", completed: "已执行{n}条命令" },
      },
    });
    expect(hasToolAggregate({ name: "run_command" })).toBe(true);
  });

  it("聚合模板没有 {n}（单项式文案）：false，保留工具自己的动作文案", () => {
    setPluginToolDisplays({
      computer_run: {
        text: { executing: "正在执行桌面脚本", completed: "已执行桌面脚本" },
        aggregate: { executing: "执行桌面脚本", completed: "已执行桌面脚本" },
      },
    });
    expect(hasToolAggregate({ name: "computer_run" })).toBe(false);
  });

  it("未注册工具：false（getToolConfig 的通用兜底不算聚合）", () => {
    expect(hasToolAggregate({ name: "mcp__whois" })).toBe(false);
  });

  it("tool_use 二跳后按真实工具名判定", () => {
    setPluginToolDisplays({
      read: {
        text: { executing: "正在读取文件", completed: "已读取文件" },
        aggregate: { executing: "正在读取{n}个文件", completed: "已读取{n}个文件" },
      },
    });
    const tool = {
      name: "tool_use",
      arguments: JSON.stringify({ tool_name: "read", arguments: { file_path: "a.ts" } }),
    } as ToolCall;
    expect(hasToolAggregate(tool)).toBe(true);
  });
});
