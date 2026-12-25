import { describe, it, expect } from "vitest";
import type { DisplayGroup, DisplayItem } from "./messageUtils";
import { planWorkFold, isFoldableFinishReason, isPlanGroup, isContentGroup } from "./workFold";

/**
 * 工作段折叠判定。
 *
 * 核心语义：最后一个锚点（正文 / 计划卡）留在折叠区外，它之前的工作整体收起；
 * 以工具收尾、流式中、异常终态都不折叠。
 */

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

describe("planWorkFold：不该折叠的时机", () => {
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
    "error",
    "network_error",
    "timeout",
    "rate_limited",
    "user_cancel",
    "interrupted",
    "max_iterations",
    "handoff",
    "stream_recovery_discarded",
    // 上游内容安全终止：正文可能半截或为空，保留上下文可见
    "content_filtered",
  ])("异常终态 %s 不折叠（保留中断上下文）", (finishReason) => {
    const groups = [processGroup(["read"]), contentGroup()];
    const plan = planWorkFold({ groups, isStreaming: false, finishReason });

    expect(plan.enabled).toBe(false);
    expect(plan.reason).toBe("abnormal");
    expect(plan.historyGroups).toHaveLength(0);
    expect(plan.tailGroups).toHaveLength(2);
  });

  it.each(["stop", "tool_calls", "tool-calls", "plan_rejected"])("正常收尾 %s 折叠", (finishReason) => {
    const groups = [processGroup(["read"]), contentGroup()];
    const plan = planWorkFold({ groups, isStreaming: false, finishReason });
    expect(plan.enabled).toBe(true);
  });
});

describe("isFoldableFinishReason", () => {
  it("缺省按正常处理（旧数据每次收口必写，缺失只出现在极旧历史）", () => {
    expect(isFoldableFinishReason(undefined)).toBe(true);
    expect(isFoldableFinishReason(null)).toBe(true);
    expect(isFoldableFinishReason("")).toBe(true);
    expect(isFoldableFinishReason("   ")).toBe(true);
  });

  it("未知原因按异常处理（不折叠，宁可平铺）", () => {
    expect(isFoldableFinishReason("some_future_reason")).toBe(false);
  });
});
