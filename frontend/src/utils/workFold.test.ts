import { describe, it, expect } from "vitest";
import type { DisplayGroup, DisplayItem } from "./messageUtils";
import { planWorkFold, isPlanGroup, isContentGroup } from "./workFold";

/** 有独立错误/恢复提示的异常收尾；用户主动停止单独走平铺。 */
const noticeReasons = [
  "error", "network_error", "timeout", "rate_limited", "interrupted", "content_filtered",
];

let seq = 0;

/** 正文组 */
function contentGroup(text = "最终回答"): DisplayGroup {
  seq += 1;
  const item: DisplayItem = {
    id: `c${seq}`,
    type: "content",
    content: text,
    source: { id: `c${seq}`, content: text, state: {} } as DisplayItem["source"],
  };
  return { id: `content-c${seq}`, type: "content", items: [item], isCollapsible: false, isExpanded: true };
}

/** 过程组（think / tool 任意） */
function processGroup(toolNames: string[] = ["read"]): DisplayGroup {
  seq += 1;
  const id = `p${seq}`;
  const items: DisplayItem[] =
    toolNames.length === 0
      ? [
          {
            id: `${id}-think`,
            type: "think",
            reasoningContent: "思考",
            source: { id, content: null, state: {} } as DisplayItem["source"],
          },
        ]
      : [
          {
            id: `${id}-tool`,
            type: "tool",
            toolCalls: toolNames.map((name, index) => ({
              id: `${id}-tc${index}`,
              index,
              name,
              arguments: "{}",
            })) as NonNullable<DisplayItem["toolCalls"]>,
            source: { id, content: null, state: {} } as DisplayItem["source"],
          },
        ];
  return { id: `process-${id}`, type: "process", items, isCollapsible: true, isExpanded: false };
}

describe("planWorkFold：折叠锚点", () => {
  it("以正文收尾：正文留在折叠区外，之前的工作进折叠区", () => {
    const groups = [processGroup(["read"]), processGroup(), contentGroup()];
    const plan = planWorkFold({ groups, isStreaming: false, finishReason: "stop" });

    expect(plan.enabled).toBe(true);
    expect(plan.reason).toBe("foldable");
    expect(plan.historyGroups).toHaveLength(2);
    expect(plan.tailGroups).toHaveLength(1);
    expect(isContentGroup(plan.tailGroups[0]!)).toBe(true);
    expect(plan.anchorIndex).toBe(2);
    expect(plan.tailStartIndex).toBe(2);
  });

  it("中间正文也进折叠区（只有最后一个正文是锚点）", () => {
    const groups = [contentGroup("中间解说"), processGroup(["glob"]), contentGroup("最终回答")];
    const plan = planWorkFold({ groups, isStreaming: false, finishReason: "stop" });

    expect(plan.enabled).toBe(true);
    expect(plan.historyGroups).toHaveLength(2);
    expect(plan.historyGroups[0]!.type).toBe("content");
    expect(plan.tailGroups[0]!.items[0]!.content).toBe("最终回答");
  });

  it("以计划卡收尾：计划卡不进折叠区", () => {
    const groups = [processGroup(["read"]), processGroup(["submit_plan"])];
    const plan = planWorkFold({ groups, isStreaming: false, finishReason: "stop" });

    expect(plan.enabled).toBe(true);
    expect(plan.historyGroups).toHaveLength(1);
    expect(plan.tailGroups).toHaveLength(1);
    expect(isPlanGroup(plan.tailGroups[0]!)).toBe(true);
  });

  it("计划卡在前、正文在后：计划随工作一起折叠（审批后它不是最后一个）", () => {
    const groups = [
      processGroup(["read"]),
      processGroup(["submit_plan"]),
      processGroup(["write"]),
      contentGroup(),
    ];
    const plan = planWorkFold({ groups, isStreaming: false, finishReason: "stop" });

    expect(plan.enabled).toBe(true);
    expect(plan.historyGroups).toHaveLength(3);
    expect(plan.historyGroups.some(isPlanGroup)).toBe(true);
    expect(plan.tailGroups).toHaveLength(1);
    expect(isContentGroup(plan.tailGroups[0]!)).toBe(true);
  });

  it("以工具调用收尾：不折叠（否则整轮只剩一行「已工作」）", () => {
    const groups = [processGroup(["read"]), contentGroup("中间解说"), processGroup(["write"])];
    const plan = planWorkFold({ groups, isStreaming: false, finishReason: "stop" });

    expect(plan.enabled).toBe(false);
    expect(plan.reason).toBe("no-anchor");
    expect(plan.historyGroups).toHaveLength(0);
    expect(plan.tailGroups).toHaveLength(3);
  });

  it("只有锚点一组：没有可折叠的工作", () => {
    const plan = planWorkFold({ groups: [contentGroup()], isStreaming: false, finishReason: "stop" });

    expect(plan.enabled).toBe(false);
    expect(plan.reason).toBe("nothing-to-fold");
    expect(plan.tailGroups).toHaveLength(1);
  });

  it("空分组：不折叠", () => {
    const plan = planWorkFold({ groups: [], isStreaming: false });
    expect(plan.enabled).toBe(false);
    expect(plan.reason).toBe("nothing-to-fold");
  });
});

describe("planWorkFold：运行与收尾", () => {
  it("流式中不折叠（内容还在长）", () => {
    const groups = [processGroup(["read"]), contentGroup()];
    const plan = planWorkFold({ groups, isStreaming: true });

    expect(plan.enabled).toBe(false);
    expect(plan.reason).toBe("streaming");
    // 不折叠 = 全部平铺：模板只有「折叠区 + 折叠区外」两段，前者禁用时必须把全部分组交给后者
    expect(plan.historyGroups).toHaveLength(0);
    expect(plan.tailGroups).toHaveLength(2);
    expect(plan.tailStartIndex).toBe(0);
    // 锚点位置仍然给出，便于排障与后续接上折叠
    expect(plan.anchorIndex).toBe(1);
  });

  it.each([
    ...noticeReasons, "max_iterations", "handoff", "stream_recovery_discarded", "some_future_reason",
    "stop", "tool_calls", "tool-calls", "plan_rejected", undefined, null, "", "   ",
  ])("%s 收尾：折叠过程，保留最后一段正文（包括半截回复）", (finishReason) => {
    const groups = [processGroup([]), contentGroup("正在检查"), processGroup(), contentGroup("已检查到")];
    const plan = planWorkFold({ groups, isStreaming: false, finishReason });
    expect(plan).toMatchObject({ enabled: true, reason: "foldable", anchorIndex: 3, tailStartIndex: 3 });
    expect(plan.historyGroups).toEqual(groups.slice(0, 3));
    expect(plan.tailGroups).toEqual([groups[3]]);
  });

  it.each(noticeReasons)("%s 停在工具调用时：已有步骤全部可展开，外部显示结束提示", (finishReason) => {
    const groups = [contentGroup("正在检查"), processGroup(["read"])];
    const plan = planWorkFold({ groups, isStreaming: false, finishReason });
    expect(plan).toMatchObject({ enabled: true, reason: "foldable", anchorIndex: -1, tailStartIndex: 2 });
    expect(plan.historyGroups).toEqual(groups);
    expect(plan.tailGroups).toEqual([]);
  });

  it.each([
    { scene: "只有思考", groups: [processGroup([])] },
    { scene: "工具执行中", groups: [contentGroup("正在检查"), processGroup()] },
    { scene: "已输出部分正文", groups: [processGroup(), contentGroup("当前结果")] },
    { scene: "计划卡收尾", groups: [processGroup(), processGroup(["submit_plan"])] },
    { scene: "独立卡片收尾", groups: [processGroup(), { ...processGroup(["ask_user"]), isCollapsible: false }] },
  ])("手动终止（$scene）：全部分组保持原顺序，不生成工作记录入口", ({ groups }) => {
    const plan = planWorkFold({ groups, isStreaming: false, finishReason: "user_cancel" });
    expect(plan).toMatchObject({
      enabled: false, reason: "user-cancel", historyGroups: [], tailGroups: groups, tailStartIndex: 0,
    });
  });

  it("恢复执行时优先显示运行态，不沿用上次的手动终止", () => {
    const groups = [contentGroup("检查中"), processGroup()];
    expect(planWorkFold({ groups, isStreaming: true, finishReason: "user_cancel" })).toMatchObject({
      enabled: false, reason: "streaming", historyGroups: [], tailGroups: groups, tailStartIndex: 0,
    });
  });

  it("意外中断仍可收起思考；没有内容或只有正文时不生成空入口", () => {
    const end = (groups: DisplayGroup[]) => planWorkFold({ groups, isStreaming: false, finishReason: "interrupted" });
    const thinking = processGroup([]);
    expect(end([thinking])).toMatchObject({ enabled: true, historyGroups: [thinking], tailGroups: [] });
    expect(end([])).toMatchObject({ enabled: false, reason: "nothing-to-fold" });
    const text = contentGroup("回复中断在这里");
    expect(end([text])).toMatchObject({ enabled: false, historyGroups: [], tailGroups: [text] });
  });

  it.each(["submit_plan", "ExitPlanMode", "ask_user"])("中断时保留末尾的独立卡片 %s", name => {
    const step = processGroup();
    const card = { ...processGroup([name]), isCollapsible: false };
    const plan = planWorkFold({ groups: [step, card], isStreaming: false, finishReason: "interrupted" });
    expect(plan).toMatchObject({ enabled: true, historyGroups: [step], tailGroups: [card], anchorIndex: 1 });
  });

  it("恢复流式时，即使还有旧的结束原因也要重新平铺", () => {
    const groups = [contentGroup("正在检查"), processGroup()];
    const input = { groups, finishReason: "network_error" };
    expect(planWorkFold({ ...input, isStreaming: false }).enabled).toBe(true);
    expect(planWorkFold({ ...input, isStreaming: true })).toMatchObject({
      enabled: false, historyGroups: [], tailGroups: groups, tailStartIndex: 0,
    });
  });

  it.each(["stop", "tool_calls", "handoff", "some_future_reason", undefined])("%s 仅有工具且无结束提示时保留原展示", finishReason => {
    const groups = [processGroup()];
    expect(planWorkFold({ groups, isStreaming: false, finishReason })).toMatchObject({
      enabled: false, reason: "no-anchor", historyGroups: [], tailGroups: groups,
    });
  });
});
