import {
  buildPlanModeTurnInjection,
  findLatestPlanModeMarker,
  PLAN_MODE_REMINDER_VERSION,
} from "../../src/modules/plugins/builtins/plan-mode-reminder.util";
import type { ISessionContext } from "../../src/modules/chat/session-context";
import type { Message } from "../../src/common/types/conversation.types";
import type { ResolvedPluginInfo } from "../../src/modules/plugins/types/plugin.types";

/**
 * 计划模式 reminder provider：
 * - 完整提醒按 epoch 落库一份，后续迭代只给稀疏临时提醒；
 * - 压缩遮蔽后重新落库；
 * - 退出后靠历史标记补一条持久化退出说明，不再依赖一次性 flag。
 */
describe("buildPlanModeTurnInjection", () => {
  function createContext(options: {
    planEnabled?: boolean;
    epoch?: string | null;
    pluginEnabled?: boolean;
    sessionType?: string;
    /** 本会话实际解析出的工具名；缺省 = 计划工具包、子代理工具、停止后台工作的工具都在册 */
    tools?: string[];
    askUser?: boolean;
    subAgentTool?: boolean;
    workStopTool?: boolean;
  }) {
    const tools = options.tools ?? [
      "submit_plan",
      ...(options.askUser === false ? [] : ["ask_user"]),
      ...(options.subAgentTool === false ? [] : ["subagent_spawn"]),
      ...(options.workStopTool === false ? [] : ["work_stop"]),
    ];
    return {
      sessionId: "s-plan",
      sessionType: options.sessionType ?? "web",
      getPlanEnabled: () => options.planEnabled === true,
      getPlanModeEpoch: () =>
        options.epoch === undefined ? "epoch-1" : options.epoch,
      getResolvedPlugins: () =>
        [
          {
            enabled: options.pluginEnabled !== false,
            effective: "default",
            plugin: { id: "plan-mode" },
            enabledTools: tools.map((name) => ({ name })),
            allTools: [],
            enabledToolKits: [],
          },
        ] as unknown as ResolvedPluginInfo[],
      generateMessageId: (() => {
        let n = 0;
        return () => `m-${++n}`;
      })(),
    } as unknown as ISessionContext;
  }

  function markerMessage(
    kind: "full" | "exit",
    epoch: string,
    extra: Record<string, any> = {},
  ): Message {
    return {
      id: `m-${kind}-${epoch}`,
      role: "user",
      kind: "model",
      source: { kind: "plugin", plugin: "plan-mode" },
      metadata: {
        planModeReminder: kind,
        planModeEpoch: epoch,
        planModeReminderVersion: PLAN_MODE_REMINDER_VERSION,
        ...extra,
      },
      content: [{ type: "text", text: "marker" }],
    };
  }

  const textOf = (message: Message): string =>
    ((message.content[0] as { text?: string })?.text ?? "").toString();

  it("非计划态且无历史标记：不注入", () => {
    const result = buildPlanModeTurnInjection(createContext({}), 1, []);
    expect(result.persist ?? []).toHaveLength(0);
    expect(result.transient ?? []).toHaveLength(0);
  });

  it("计划态首迭代且无完整提醒：落库一条完整工作流", () => {
    const result = buildPlanModeTurnInjection(
      createContext({ planEnabled: true }),
      1,
      [],
    );
    expect(result.persist).toHaveLength(1);
    expect(result.transient ?? []).toHaveLength(0);
    const message = result.persist![0];
    // 结构与约定：<system_reminder> 包裹；措辞不钉
    expect(textOf(message)).toContain("<system_reminder>");
    expect(textOf(message)).toContain("</system_reminder>");
    // 交叉引用：退出说明会引用完整提醒的开头句，两处必须同步改
    expect(textOf(message)).toContain("Plan mode is active");
    // 工具名交叉引用：提醒引导调用的工具必须与注册名一致
    expect(textOf(message)).toContain("submit_plan");
    expect(message.kind).toBe("model");
    expect(message.metadata?.hidden).toBe(true);
    expect(message.metadata?.planModeReminder).toBe("full");
    expect(message.metadata?.planModeEpoch).toBe("epoch-1");
    expect(message.metadata?.transient).toBeUndefined();
  });

  it("当前 epoch 已有完整提醒：首迭代不重复注入", () => {
    const result = buildPlanModeTurnInjection(
      createContext({ planEnabled: true }),
      1,
      [markerMessage("full", "epoch-1")],
    );
    expect(result.persist ?? []).toHaveLength(0);
    expect(result.transient ?? []).toHaveLength(0);
  });

  it("当前 epoch 已有完整提醒：后续迭代只给稀疏临时提醒", () => {
    const result = buildPlanModeTurnInjection(
      createContext({ planEnabled: true }),
      2,
      [markerMessage("full", "epoch-1")],
    );
    expect(result.persist ?? []).toHaveLength(0);
    expect(result.transient).toHaveLength(1);
    const message = result.transient![0];
    expect(textOf(message)).toContain("<system_reminder>");
    expect(textOf(message)).toContain("</system_reminder>");
    // 决策钉子：稀疏提醒必须保持稀疏，不携带完整工作流
    expect(textOf(message)).not.toContain("Phase 1");
    expect(message.metadata?.transient).toBe(true);
    expect(message.metadata?.planModeReminder).toBeUndefined();
  });

  it("子代理工具不在册：稀疏提醒不提子代理", () => {
    const result = buildPlanModeTurnInjection(
      createContext({ planEnabled: true, subAgentTool: false }),
      2,
      [markerMessage("full", "epoch-1")],
    );
    const text = textOf(result.transient![0]);
    expect(text).not.toContain("sub-agent");
    expect(text).not.toContain("subagent_spawn");
  });

  it("完整提醒被压缩遮蔽（历史里找不到）：后续迭代重新落库", () => {
    const result = buildPlanModeTurnInjection(
      createContext({ planEnabled: true }),
      2,
      [],
    );
    expect(result.persist).toHaveLength(1);
    expect(result.persist![0].metadata?.planModeReminder).toBe("full");
    expect(result.transient ?? []).toHaveLength(0);
  });

  it("旧版本完整提醒视为过期：补一份当前版本的完整提醒", () => {
    const result = buildPlanModeTurnInjection(
      createContext({ planEnabled: true }),
      1,
      [
        markerMessage("full", "epoch-1", {
          planModeReminderVersion: PLAN_MODE_REMINDER_VERSION - 1,
        }),
      ],
    );
    expect(result.persist).toHaveLength(1);
    expect(result.persist![0].metadata?.planModeReminder).toBe("full");
    expect(result.persist![0].metadata?.planModeReminderVersion).toBe(
      PLAN_MODE_REMINDER_VERSION,
    );
  });

  it("旧 epoch 的完整提醒不算数：重进计划模式会落新的一份", () => {
    const result = buildPlanModeTurnInjection(
      createContext({ planEnabled: true, epoch: "epoch-2" }),
      1,
      [markerMessage("full", "epoch-1")],
    );
    expect(result.persist).toHaveLength(1);
    expect(result.persist![0].metadata?.planModeEpoch).toBe("epoch-2");
  });

  it("已退出且最近标记是 full：落一条持久化退出说明", () => {
    const result = buildPlanModeTurnInjection(
      createContext({ planEnabled: false }),
      1,
      [markerMessage("full", "epoch-1")],
    );
    expect(result.persist).toHaveLength(1);
    const message = result.persist![0];
    expect(textOf(message)).toContain("<system_reminder>");
    expect(textOf(message)).toContain("</system_reminder>");
    // 交叉引用：退出说明引用完整提醒的开头句，两处必须同步改
    expect(textOf(message)).toContain("Plan mode is active");
    expect(message.metadata?.planModeReminder).toBe("exit");
    expect(message.metadata?.planModeEpoch).toBe("epoch-1");
    expect(result.transient ?? []).toHaveLength(0);
  });

  it("已退出且最近标记是 exit：不重复落退出说明", () => {
    const result = buildPlanModeTurnInjection(
      createContext({ planEnabled: false }),
      1,
      [markerMessage("full", "epoch-1"), markerMessage("exit", "epoch-1")],
    );
    expect(result.persist ?? []).toHaveLength(0);
    expect(result.transient ?? []).toHaveLength(0);
  });

  it("submit_plan 不在册时不引导计划态（提示词与工具面一致）", () => {
    const result = buildPlanModeTurnInjection(
      createContext({ planEnabled: true, tools: ["ask_user", "subagent_spawn"] }),
      1,
      [],
    );
    expect(result.persist ?? []).toHaveLength(0);
    expect(result.transient ?? []).toHaveLength(0);
  });

  it("plan-mode 插件被禁用：即使计划态开着也不注入", () => {
    const result = buildPlanModeTurnInjection(
      createContext({ planEnabled: true, pluginEnabled: false }),
      1,
      [],
    );
    expect(result.persist ?? []).toHaveLength(0);
    expect(result.transient ?? []).toHaveLength(0);
  });

  it("子代理会话：即使计划模式开着也不注入", () => {
    const result = buildPlanModeTurnInjection(
      createContext({ planEnabled: true, sessionType: "sub_agent" }),
      1,
      [],
    );
    expect(result.persist ?? []).toHaveLength(0);
    expect(result.transient ?? []).toHaveLength(0);
  });

  // ── 工具面文案分支 ──

  it("ask_user 在册：提醒引导使用 ask_user 与 submit_plan（工具面镜像）", () => {
    const result = buildPlanModeTurnInjection(
      createContext({ planEnabled: true, askUser: true }),
      1,
      [],
    );
    const text = textOf(result.persist![0]);
    // 工具名交叉引用：在册工具才允许出现在提醒里（与下方不在册分支互为镜像）
    expect(text).toContain("ask_user");
    expect(text).toContain("submit_plan");
  });

  it("ask_user 不在册：全篇不提 ask_user（提示词与工具面一致）", () => {
    const result = buildPlanModeTurnInjection(
      createContext({ planEnabled: true, askUser: false }),
      1,
      [],
    );
    const text = textOf(result.persist![0]);
    expect(text).not.toContain("ask_user");
  });

  it("subagent_spawn 在册：提醒提及子代理，且不声称子代理自身只读", () => {
    const result = buildPlanModeTurnInjection(
      createContext({ planEnabled: true, subAgentTool: true }),
      1,
      [],
    );
    const text = textOf(result.persist![0]);
    // 工具面镜像：在册时提及子代理
    expect(text).toContain("sub-agent");
    // 决策钉子：不声称"子代理自身只读运行"（子代理不继承计划模式，只读靠任务描述）
    expect(text).not.toContain("read-only research sub-agents");
  });

  it("subagent_spawn 不在册：全篇不提子代理（提示词与工具面一致）", () => {
    const result = buildPlanModeTurnInjection(
      createContext({ planEnabled: true, subAgentTool: false }),
      1,
      [],
    );
    const text = textOf(result.persist![0]);
    expect(text).not.toContain("sub-agent");
    expect(text).not.toContain("subagent_spawn");
  });

  // ── work_stop：只读约束的唯一例外 ──
  //
  // 计划态放行 subagent_spawn，就必须放行 work_stop——否则派出去的子代理无法终止。
  // 提醒里不写这句，模型会按"不得运行 non-readonly 工具"把 work_stop 也排除掉。

  it("work_stop 在册：完整提醒把它声明为只读约束的例外", () => {
    const result = buildPlanModeTurnInjection(
      createContext({ planEnabled: true }),
      1,
      [],
    );
    const text = textOf(result.persist![0]);
    expect(text).toContain("work_stop");
    expect(text).toContain("Stopping work you started yourself");
  });

  it("work_stop 在册 + 子代理在册：例外句同时覆盖子代理与后台命令", () => {
    const text = textOf(
      buildPlanModeTurnInjection(
        createContext({ planEnabled: true, subAgentTool: true }),
        1,
        [],
      ).persist![0],
    );
    expect(text).toMatch(/work_stop[\s\S]*sub-agent/);
  });

  it("work_stop 不在册：全篇不提 work_stop（提示词与工具面一致）", () => {
    const result = buildPlanModeTurnInjection(
      createContext({ planEnabled: true, workStopTool: false }),
      1,
      [],
    );
    const text = textOf(result.persist![0]);
    expect(text).not.toContain("work_stop");
    expect(text).not.toContain("Stopping work you started yourself");
  });
});

describe("findLatestPlanModeMarker", () => {
  const marker = (
    kind: "full" | "exit",
    epoch: string,
  ): Message => ({
    id: `${kind}-${epoch}`,
    role: "user",
    kind: "model",
    source: { kind: "plugin", plugin: "plan-mode" },
    metadata: {
      planModeReminder: kind,
      planModeEpoch: epoch,
      planModeReminderVersion: PLAN_MODE_REMINDER_VERSION,
    },
    content: [{ type: "text", text: "x" }],
  });

  it("返回最近一条标记", () => {
    expect(
      findLatestPlanModeMarker([
        marker("full", "e1"),
        { id: "u", role: "user", kind: "user", content: [] } as Message,
        marker("exit", "e1"),
      ]),
    ).toEqual({
      kind: "exit",
      epoch: "e1",
      version: PLAN_MODE_REMINDER_VERSION,
    });
  });

  it("无版本号的旧标记：version 返回 null", () => {
    expect(
      findLatestPlanModeMarker([
        {
          id: "old",
          role: "user",
          kind: "model",
          source: { kind: "plugin", plugin: "plan-mode" },
          metadata: { planModeReminder: "full", planModeEpoch: "e1" },
          content: [{ type: "text", text: "x" }],
        } as Message,
      ]),
    ).toEqual({ kind: "full", epoch: "e1", version: null });
  });

  it("没有标记返回 null", () => {
    expect(findLatestPlanModeMarker([])).toBeNull();
    expect(
      findLatestPlanModeMarker([
        { id: "u", role: "user", kind: "user", content: [] } as Message,
      ]),
    ).toBeNull();
  });
});
